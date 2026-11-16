import type { z } from "zod";
import { AUDIT_TARGETS, type AuditEventDefinition } from "./audit.js";

// The rules an audit event registry must satisfy (audit foundation stop 4), as functions that return the problems
// they find, like jobs-policy.ts for the queue registry. Not exported from the package entry: the registry test calls
// them on the real registry (no problem) and on hand-made bad ones (each reported). They read the Zod schemas as
// data, so a metadata field that could carry personal data or a secret is found from the schema.

/**
 * A WORD of a key that names personal data or a secret: pass..., token, secret, hash, email, card, agent, ip, and any
 * word ending in "name" (username, nickname). A key is split into words at `_`, `-` and camelCase, and each word is
 * matched whole, so `membershipId` (member-sh-ip) or `recipient` is not mistaken for an `ip`, as a plain substring
 * test would (note N270).
 */
const FORBIDDEN_WORD = /^(?:pass|token|secret|hash|e?mail|card|agent)|name$|^ips?$/;

/** The words of a key: `ipAddress` -> ip, address; `user_name` -> user, name; `membershipId` -> membership, id. */
export function wordsOf(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());
}

export const forbiddenKey = (key: string): boolean =>
  wordsOf(key).some((word) => FORBIDDEN_WORD.test(word));

const EVENT_NAME = /^[a-z][a-z_]{0,39}\.[a-z][a-z_]{0,39}$/;
/** The top-level metadata object is depth 1; one nested object is depth 2; deeper is refused. */
const MAX_DEPTH = 2;

interface Def {
  type: string;
  format?: string;
  shape?: Record<string, z.ZodType>;
  catchall?: z.ZodType;
  innerType?: z.ZodType;
  element?: z.ZodType;
  options?: z.ZodType[];
}
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** A field may be a uuid, an enum, a literal, a number, a boolean, or those in an optional, nullable, array or union. */
function fieldProblems(field: z.ZodType, path: string, depth: number): string[] {
  const def = defOf(field);
  switch (def.type) {
    case "string":
      return def.format === "uuid"
        ? []
        : [`${path}: a string that is not a uuid or an enum (format: ${def.format ?? "none"})`];
    case "enum":
    case "literal":
    case "number":
    case "boolean":
      return [];
    case "optional":
    case "nullable":
      return fieldProblems(def.innerType!, path, depth);
    case "array":
      return fieldProblems(def.element!, `${path}[]`, depth);
    case "union":
      return def.options!.flatMap((option) => fieldProblems(option, path, depth));
    case "object":
      return objectProblems(field, path, depth + 1);
    default:
      return [`${path}: type "${def.type}" is not allowed in audit metadata`];
  }
}

function objectProblems(schema: z.ZodType, path: string, depth: number): string[] {
  const def = defOf(schema);
  const where = path || "metadata";
  const problems: string[] = [];
  if (depth > MAX_DEPTH) problems.push(`${where}: nested deeper than ${MAX_DEPTH}`);
  if (def.catchall === undefined || defOf(def.catchall).type !== "never") {
    problems.push(`${where}: the object is not strict, so an undeclared field is not refused`);
  }
  for (const [key, field] of Object.entries(def.shape ?? {})) {
    const here = path === "" ? key : `${path}.${key}`;
    if (forbiddenKey(key)) problems.push(`${here}: the key names personal data or a secret`);
    problems.push(...fieldProblems(field, here, depth));
  }
  return problems;
}

/** The problems of one metadata schema. Empty means strict, ids, roles and keys only, at most 2 deep. */
export function metadataProblems(schema: z.ZodType): string[] {
  return defOf(schema).type === "object"
    ? objectProblems(schema, "", 1)
    : ["the metadata is not an object schema"];
}

/** The problems of a whole registry. Empty means every event is named, targeted, has actors and clean metadata. */
export function auditRegistryProblems(
  registry: Readonly<Record<string, AuditEventDefinition>>,
): string[] {
  const problems: string[] = [];
  const names = Object.keys(registry);
  if (names.length === 0) problems.push("the registry has no event");
  for (const name of names) {
    const event = registry[name]!;
    const say = (text: string) => problems.push(`${name}: ${text}`);
    if (!EVENT_NAME.test(name)) say("the name is not entity.action in lower case");
    if (!(AUDIT_TARGETS as readonly string[]).includes(event.target))
      say("the target is not a known kind");
    if (event.actors.length === 0) say("no actor type may cause it");
    for (const actor of event.actors) {
      if (actor !== "user" && actor !== "system") say(`"${actor}" is not an actor type`);
    }
    if (event.metadata === undefined) {
      say("there is no metadata schema");
      continue;
    }
    for (const problem of metadataProblems(event.metadata)) say(problem);
  }
  return problems;
}
