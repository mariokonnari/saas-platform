import type { z } from "zod";
import { PAYLOAD_VERSION, type QueueRegistry } from "./jobs.js";

// The rules a queue registry must satisfy, written as functions that return the problems they find. They are not
// exported from the package entry: the registry test calls them on the real registry (which must have no problem)
// and on hand-made bad ones (each of which must be reported). They read the Zod schemas as data, so a payload field
// that could carry personal data or a secret is found from the schema, not from the code that fills it.

/**
 * A payload field named like data a job must never carry (ADR 0005 rule 3): an address, a secret, a token, a body,
 * a name, a link. `context` and `role` are there too: a job never carries a VerifiedContext or a privilege (note N146).
 */
export const FORBIDDEN_FIELD =
  /email|token|password|secret|body|name|link|url|address|subject|phone|content|text|html|context|role|session|credential/i;

const QUEUE_NAME = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/;
const QUEUE_POLICIES = new Set(["standard", "short"]);

interface Def {
  type: string;
  format?: string;
  shape?: Record<string, z.ZodType>;
  catchall?: z.ZodType;
  innerType?: z.ZodType;
  element?: z.ZodType;
  options?: z.ZodType[];
  values?: unknown[];
}
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** What a field may be: a uuid, an enum, a literal, a number, a boolean, or those inside an optional, nullable, array or union. */
function fieldProblems(field: z.ZodType, path: string): string[] {
  const def = defOf(field);
  switch (def.type) {
    case "string":
      return def.format === "uuid"
        ? []
        : [`${path}: a string that is not a uuid or an enum (format: ${def.format ?? "none"})`];
    case "enum":
    case "number":
    case "boolean":
      return [];
    case "literal":
      return [];
    case "optional":
    case "nullable":
    case "default":
      return fieldProblems(def.innerType!, path);
    case "array":
      return fieldProblems(def.element!, `${path}[]`);
    case "union":
      return def.options!.flatMap((option) => fieldProblems(option, path));
    case "object":
      return objectProblems(field, path);
    default:
      return [`${path}: type "${def.type}" is not allowed in a payload`];
  }
}

function objectProblems(schema: z.ZodType, path: string): string[] {
  const def = defOf(schema);
  const problems: string[] = [];
  // A strict object (`z.strictObject`, or `.strict()`) has a catchall of type never: an unknown key is refused.
  if (def.catchall === undefined || defOf(def.catchall).type !== "never") {
    problems.push(
      `${path || "payload"}: the object is not strict, so an undeclared field is not refused`,
    );
  }
  for (const [key, field] of Object.entries(def.shape ?? {})) {
    const here = path === "" ? key : `${path}.${key}`;
    if (FORBIDDEN_FIELD.test(key)) {
      problems.push(`${here}: the field name looks like personal data, a secret or a context`);
    }
    problems.push(...fieldProblems(field, here));
  }
  return problems;
}

/** The problems of one payload schema. An empty list means it is strict, ids only and free of forbidden names. */
export function payloadProblems(schema: z.ZodType): string[] {
  return defOf(schema).type === "object"
    ? objectProblems(schema, "")
    : ["the payload is not an object schema"];
}

/** The problems of a whole registry. An empty list means every queue has a schema, a policy and a clean payload. */
export function registryProblems(registry: QueueRegistry): string[] {
  const problems: string[] = [];
  const names = Object.keys(registry);
  if (names.length === 0) problems.push("the registry has no queue");
  for (const name of names) {
    const queue = registry[name]!;
    const say = (text: string) => problems.push(`${name}: ${text}`);
    if (!QUEUE_NAME.test(name)) say("the name is not lower-case words separated by dots");
    if (queue.scope !== "system" && queue.scope !== "tenant")
      say("the scope is neither system nor tenant");
    if (queue.payload === undefined) say("there is no payload schema");
    if (queue.policy === undefined) {
      say("there is no policy");
      continue;
    }
    const policy = queue.policy;
    const whole = (value: unknown, low: number, high: number) =>
      typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;
    if (!whole(policy.retryLimit, 0, 20)) say("retryLimit must be a whole number from 0 to 20");
    if (!whole(policy.retryDelaySeconds, 1, 3600))
      say("retryDelaySeconds must be a whole number from 1 to 3600");
    if (typeof policy.retryBackoff !== "boolean") say("retryBackoff must be true or false");
    if (
      policy.retryDelayMaxSeconds !== undefined &&
      !whole(policy.retryDelayMaxSeconds, policy.retryDelaySeconds, 86_400)
    ) {
      say("retryDelayMaxSeconds must be a whole number not below retryDelaySeconds");
    }
    if (!whole(policy.expireInSeconds, 1, 3600))
      say("expireInSeconds must be a whole number from 1 to 3600");
    if (!whole(policy.concurrency, 1, 16)) say("concurrency must be a whole number from 1 to 16");
    if (!QUEUE_POLICIES.has(policy.queuePolicy))
      say("queuePolicy is not one of the known policies");
    if (policy.deadLetter !== `${name}.dead`) say(`deadLetter must be "${name}.dead"`);
    if (policy.deadLetter in registry)
      say("the dead-letter queue must not be a queue of the registry");
    if (policy.cron !== undefined && policy.cron.trim().split(/\s+/).length !== 5) {
      say("cron must have five fields");
    }
    if (queue.payload === undefined) continue;
    for (const problem of payloadProblems(queue.payload)) say(problem);
    const shape = defOf(queue.payload).shape ?? {};
    // A schedule's payload is written once, when `ensureQueues` registers it, so it can hold the envelope and nothing else.
    if (policy.cron !== undefined) {
      if (queue.scope !== "system") say("only a system queue may have a cron");
      const extra = Object.keys(shape).filter((key) => key !== "v" && key !== "correlationId");
      if (extra.length > 0)
        say(
          `a queue with a cron must have the envelope alone as its payload (a schedule cannot fill ${extra.join(", ")})`,
        );
    }
    const v = shape["v"] === undefined ? undefined : defOf(shape["v"]);
    if (v?.type !== "literal" || !v.values?.includes(PAYLOAD_VERSION))
      say(`the envelope needs v: ${PAYLOAD_VERSION}`);
    const correlation =
      shape["correlationId"] === undefined ? undefined : defOf(shape["correlationId"]);
    if (correlation?.type !== "string" || correlation.format !== "uuid")
      say("the envelope needs a uuid correlationId");
    const organization =
      shape["organizationId"] === undefined ? undefined : defOf(shape["organizationId"]);
    const hasOrganization = organization?.type === "string" && organization.format === "uuid";
    if (queue.scope === "tenant" && !hasOrganization)
      say("a tenant queue needs a uuid organizationId in its payload");
    if (queue.scope === "system" && "organizationId" in shape)
      say("a system queue must not carry an organizationId");
  }
  return problems;
}
