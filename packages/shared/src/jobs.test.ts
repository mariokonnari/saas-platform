import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  JOB_QUEUES,
  PAYLOAD_VERSION,
  systemPayload,
  systemQueue,
  tenantPayload,
  tenantQueue,
  type InputOf,
  type QueuePolicy,
  type QueueRegistry,
  type SystemQueue,
  type SystemQueuesOf,
  type TenantQueue,
  type TenantQueuesOf,
} from "./jobs.js";
import { payloadProblems, registryProblems } from "./jobs-policy.js";
import { policyFor, TEST_REGISTRY, type TestRegistry } from "./test-support/job-registries.js";

// ADR 0005 rules 3 and 8 and the queue registry (note N146): one list of queues, ids-only strict payloads, a policy
// for each, and a walker that finds a field that could carry personal data. Every check has a control that must be
// reported, so a walker that reports nothing cannot pass. Sentinels are made at run time (CLAUDE.md rule 15).

// This package has no Node types on purpose (a process.env access would not compile), so the run-time randomness
// comes from the Web Crypto global that Node provides.
const webCrypto = (
  globalThis as unknown as {
    crypto: { randomUUID(): string; getRandomValues(bytes: Uint8Array): Uint8Array };
  }
).crypto;
const randomUUID = () => webCrypto.randomUUID();
const sentinel = (label: string) =>
  `${label}-${Array.from(webCrypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
const validEmailSend = () => ({
  v: PAYLOAD_VERSION,
  correlationId: randomUUID(),
  userId: randomUUID(),
  template: "test-email" as const,
});
const email = JOB_QUEUES["email.send"];

describe("the real registry", () => {
  it("has no problem: every queue has a clean schema and a valid policy", () => {
    expect(registryProblems(JOB_QUEUES)).toEqual([]);
  });

  it("has exactly three queues: two system queues and ONE tenant queue, invitation.send (orgs-and-invites stop 4a; until then two, decision D2)", () => {
    expect(Object.keys(JOB_QUEUES).sort()).toEqual([
      "auth.cleanup",
      "email.send",
      "invitation.send",
    ]);
    expect(email.scope).toBe("system");
    expect(JOB_QUEUES["auth.cleanup"].scope).toBe("system");
    expect(JOB_QUEUES["invitation.send"].scope).toBe("tenant");
    const systemNames: SystemQueue[] = ["auth.cleanup", "email.send"];
    const tenantNames: TenantQueue[] = ["invitation.send"];
    expect(systemNames).toHaveLength(2);
    expect(tenantNames).toHaveLength(1);
  });

  it("invitation.send carries ids only: the envelope, the organization and the invitation; an address, a token or a role is refused (ADR 0005 rule 3)", () => {
    const queue = JOB_QUEUES["invitation.send"];
    const ok = {
      v: 1,
      correlationId: randomUUID(),
      organizationId: randomUUID(),
      invitationId: randomUUID(),
    };
    expect(queue.payload.safeParse(ok).success).toBe(true);
    const address = `${sentinel("a")}@example.test`;
    for (const extra of [{ email: address }, { token: sentinel("t") }, { role: "member" }]) {
      expect(queue.payload.safeParse({ ...ok, ...extra }).success).toBe(false);
    }
    expect(queue.payload.safeParse({ ...ok, invitationId: address }).success).toBe(false);
    expect(queue.policy).toMatchObject({
      deadLetter: "invitation.send.dead",
      queuePolicy: "short",
      concurrency: 2,
    });
    expect(registryProblems(JOB_QUEUES)).toEqual([]);
  });

  it("the policy of auth.cleanup is the one stop 6 decided (note N229): every 10 minutes, policy short, the envelope as its payload", () => {
    const cleanup = JOB_QUEUES["auth.cleanup"];
    expect(cleanup.policy).toEqual({
      retryLimit: 2,
      retryDelaySeconds: 60,
      retryBackoff: false,
      expireInSeconds: 600,
      concurrency: 1,
      deadLetter: "auth.cleanup.dead",
      queuePolicy: "short",
      cron: "*/10 * * * *",
    });
    expect(
      cleanup.payload.safeParse({ v: PAYLOAD_VERSION, correlationId: randomUUID() }).success,
    ).toBe(true);
    // Strict: a schedule's fixed payload can hold nothing else.
    expect(
      cleanup.payload.safeParse({
        v: PAYLOAD_VERSION,
        correlationId: randomUUID(),
        userId: randomUUID(),
      }).success,
    ).toBe(false);
  });

  it.each(Object.keys(JOB_QUEUES))("%s has a schema and a policy", (name) => {
    const queue = JOB_QUEUES[name as keyof typeof JOB_QUEUES];
    expect(queue.payload).toBeDefined();
    expect(queue.policy).toBeDefined();
    expect(queue.policy.deadLetter).toBe(`${name}.dead`);
  });

  it("the policy of email.send is the one the plan approved", () => {
    expect(email.policy).toEqual({
      retryLimit: 5,
      retryDelaySeconds: 30,
      retryBackoff: true,
      retryDelayMaxSeconds: 900,
      expireInSeconds: 120,
      concurrency: 4,
      deadLetter: "email.send.dead",
      queuePolicy: "short",
    });
  });
});

describe("the payload of email.send: ids only, strict", () => {
  it("accepts the envelope, a user id and a template name", () => {
    expect(email.payload.safeParse(validEmailSend()).success).toBe(true);
  });

  it("the input type has the user and the template and neither the envelope nor an organization", () => {
    const input: InputOf<"email.send"> = { userId: randomUUID(), template: "test-email" };
    // @ts-expect-error a system queue takes no organizationId from the caller
    const withOrganization: InputOf<"email.send"> = { ...input, organizationId: randomUUID() };
    expect(input.template).toBe("test-email");
    expect(withOrganization).toBeDefined();
  });

  it.each(["address", "email", "token", "password", "body", "name", "link", "url"])(
    "rejects a payload that carries a field named %s (strict), and does not echo its value",
    (field) => {
      const secret = sentinel("secret");
      const result = email.payload.safeParse({ ...validEmailSend(), [field]: secret });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain(secret);
    },
  );

  it("rejects a payload that carries a context-shaped object", () => {
    const result = email.payload.safeParse({
      ...validEmailSend(),
      context: { organizationId: randomUUID(), userId: randomUUID(), role: "owner" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a context-shaped object put where the user id belongs, without echoing it", () => {
    const secret = sentinel("secret");
    const result = email.payload.safeParse({ ...validEmailSend(), userId: { role: secret } });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain(secret);
  });

  it.each([
    ["no correlation id", (p: Record<string, unknown>) => ({ ...p, correlationId: undefined })],
    ["another version", (p: Record<string, unknown>) => ({ ...p, v: 2 })],
    ["a user id that is not a uuid", (p: Record<string, unknown>) => ({ ...p, userId: "alice" })],
    ["an unknown template", (p: Record<string, unknown>) => ({ ...p, template: "welcome" })],
    ["an address in the user id", (p: Record<string, unknown>) => ({ ...p, userId: "a@b.test" })],
  ])("rejects %s", (_label, change) => {
    expect(email.payload.safeParse(change(validEmailSend())).success).toBe(false);
  });
});

describe("the walker (payloadProblems) reports what could carry personal data", () => {
  const good = () => systemPayload({ userId: z.uuid(), template: z.enum(["a", "b"]) });

  it("control: a clean schema has no problem, with uuids, enums, literals, numbers, arrays and optionals", () => {
    const schema = systemPayload({
      userId: z.uuid(),
      ids: z.array(z.uuid()),
      kind: z.enum(["a", "b"]),
      count: z.number().int(),
      maybe: z.uuid().optional(),
      fixed: z.literal("x"),
    });
    expect(payloadProblems(schema)).toEqual([]);
    expect(payloadProblems(good())).toEqual([]);
  });

  it.each(["email", "token", "password", "body", "name", "link", "url"])(
    "reports a field named %s, even when it is a uuid",
    (field) => {
      const schema = systemPayload({ [field]: z.uuid() });
      expect(payloadProblems(schema).join("\n")).toContain(`${field}: the field name looks like`);
    },
  );

  it.each([
    "Email",
    "userEmail",
    "resetToken",
    "newPassword",
    "templateName",
    "inviteLink",
    "callbackUrl",
    "context",
    "role",
  ])("reports a field named %s (a name that contains the word)", (field) => {
    expect(payloadProblems(systemPayload({ [field]: z.uuid() })).length).toBeGreaterThan(0);
  });

  it.each([
    ["a free string", z.string()],
    ["an email string", z.email()],
    ["a url string", z.url()],
    ["a free string that is optional", z.string().optional()],
    ["a free string in an array", z.array(z.string())],
    ["a free string in a union", z.union([z.uuid(), z.string()])],
    ["any", z.any()],
    ["unknown", z.unknown()],
    ["a record", z.record(z.string(), z.uuid())],
    ["a date", z.date()],
  ])("reports %s", (_label, field) => {
    expect(payloadProblems(systemPayload({ ids: field })).length).toBeGreaterThan(0);
  });

  it("reports a forbidden field inside a nested object", () => {
    const schema = systemPayload({ inner: z.strictObject({ link: z.uuid() }) });
    expect(payloadProblems(schema).join("\n")).toContain("inner.link");
  });

  it("reports an object that is not strict, at the top and nested", () => {
    expect(payloadProblems(z.object({ userId: z.uuid() })).join("\n")).toContain("not strict");
    expect(
      payloadProblems(systemPayload({ inner: z.object({ id: z.uuid() }) })).join("\n"),
    ).toContain("inner");
    expect(payloadProblems(z.object({ userId: z.uuid() }).strict())).toEqual([]);
  });

  it("reports a schema that is not an object", () => {
    expect(payloadProblems(z.uuid())).toEqual(["the payload is not an object schema"]);
  });
});

describe("the registry rules (registryProblems) have a control each", () => {
  const withQueue = (name: string, queue: QueueRegistry[string]): QueueRegistry => ({
    [name]: queue,
  });
  const queueWith = (
    policy: Partial<QueuePolicy>,
    payload: z.ZodObject = systemPayload({ userId: z.uuid() }),
  ) => systemQueue({ payload, policy: { ...policyFor("a.b"), ...policy } });

  it("control: a good queue has no problem", () => {
    expect(registryProblems(withQueue("a.b", queueWith({})))).toEqual([]);
  });

  it("reports an empty registry", () => {
    expect(registryProblems({})).toContain("the registry has no queue");
  });

  it.each([
    ["a name with no dot", "ab"],
    ["upper case", "A.b"],
    ["a space", "a.b c"],
  ])("reports %s in a queue name", (_label, name) => {
    const problems = registryProblems(withQueue(name, queueWith({ deadLetter: `${name}.dead` })));
    expect(problems.join("\n")).toContain("the name is not");
  });

  it.each<[string, Partial<QueuePolicy>]>([
    ["retryLimit -1", { retryLimit: -1 }],
    ["retryLimit 21", { retryLimit: 21 }],
    ["retryLimit 1.5", { retryLimit: 1.5 }],
    ["retryDelaySeconds 0", { retryDelaySeconds: 0 }],
    ["expireInSeconds 0", { expireInSeconds: 0 }],
    ["expireInSeconds 3601", { expireInSeconds: 3601 }],
    ["concurrency 0", { concurrency: 0 }],
    ["concurrency 17", { concurrency: 17 }],
    ["a delay maximum below the delay", { retryDelaySeconds: 30, retryDelayMaxSeconds: 10 }],
    ["an unknown queue policy", { queuePolicy: "stately" as never }],
    ["a dead-letter queue with another name", { deadLetter: "other.dead" }],
    ["a cron with six fields", { cron: "* * * * * *" }],
  ])("reports %s", (_label, change) => {
    expect(registryProblems(withQueue("a.b", queueWith(change))).length).toBeGreaterThan(0);
  });

  it("reports a cron on a queue whose payload has more than the envelope, and a cron on a tenant queue; control: a cron with the envelope alone is fine", () => {
    const withId = systemQueue({
      payload: systemPayload({ userId: z.uuid() }),
      policy: policyFor("a.b", { cron: "* * * * *" }),
    });
    expect(registryProblems(withQueue("a.b", withId)).join("\n")).toContain(
      "a queue with a cron must have the envelope alone as its payload (a schedule cannot fill userId)",
    );
    const tenant = tenantQueue({
      payload: tenantPayload({}),
      policy: policyFor("a.b", { cron: "* * * * *" }),
    });
    expect(registryProblems(withQueue("a.b", tenant)).join("\n")).toContain(
      "only a system queue may have a cron",
    );
    const envelopeOnly = systemQueue({
      payload: systemPayload({}),
      policy: policyFor("a.b", { cron: "* * * * *" }),
    });
    expect(registryProblems(withQueue("a.b", envelopeOnly))).toEqual([]);
  });

  it("reports a dead-letter queue that is a queue of the registry", () => {
    const registry: QueueRegistry = {
      ...withQueue("a.b", queueWith({ deadLetter: "a.b.dead" })),
      "a.b.dead": systemQueue({ payload: systemPayload({}), policy: policyFor("a.b.dead") }),
    };
    expect(registryProblems(registry).join("\n")).toContain("must not be a queue of the registry");
  });

  it("reports a queue with no policy and a queue with no schema", () => {
    const noPolicy = {
      scope: "system",
      payload: systemPayload({}),
    } as unknown as QueueRegistry[string];
    const noSchema = {
      scope: "system",
      policy: policyFor("a.b"),
    } as unknown as QueueRegistry[string];
    expect(registryProblems(withQueue("a.b", noPolicy))).toContain("a.b: there is no policy");
    expect(registryProblems(withQueue("a.b", noSchema))).toContain(
      "a.b: there is no payload schema",
    );
  });

  it("reports a queue whose payload schema is not strict", () => {
    const loose = queueWith({}, z.object({ v: z.literal(1), correlationId: z.uuid() }));
    expect(registryProblems(withQueue("a.b", loose)).join("\n")).toContain("not strict");
  });

  it("reports an envelope with the wrong version or no correlation id", () => {
    const wrongVersion = queueWith(
      {},
      z.strictObject({ v: z.literal(2), correlationId: z.uuid() }),
    );
    const noCorrelation = queueWith({}, z.strictObject({ v: z.literal(1) }));
    expect(registryProblems(withQueue("a.b", wrongVersion)).join("\n")).toContain("needs v: 1");
    expect(registryProblems(withQueue("a.b", noCorrelation)).join("\n")).toContain("correlationId");
  });

  it("reports a tenant queue without an organizationId and a system queue with one", () => {
    const tenantWithout = tenantQueue({ payload: systemPayload({}), policy: policyFor("a.b") });
    const systemWith = systemQueue({ payload: tenantPayload({}), policy: policyFor("a.b") });
    expect(registryProblems(withQueue("a.b", tenantWithout)).join("\n")).toContain(
      "needs a uuid organizationId",
    );
    expect(registryProblems(withQueue("a.b", systemWith)).join("\n")).toContain(
      "must not carry an organizationId",
    );
  });
});

describe("the registry for tests (decision D2): a tenant queue and a recurring queue, outside the entry", () => {
  it("has no problem, one tenant queue and one recurring system queue", () => {
    expect(registryProblems(TEST_REGISTRY)).toEqual([]);
    expect(TEST_REGISTRY["test.tenant-touch"].scope).toBe("tenant");
    expect(TEST_REGISTRY["test.recurring"].scope).toBe("system");
    expect(TEST_REGISTRY["test.recurring"].policy.cron).toBe("* * * * *");
    const tenant: TenantQueuesOf<TestRegistry> = "test.tenant-touch";
    const system: SystemQueuesOf<TestRegistry> = "test.recurring";
    expect([tenant, system]).toHaveLength(2);
  });

  it("the tenant payload requires an organization id", () => {
    const queue = TEST_REGISTRY["test.tenant-touch"];
    const ok = {
      v: 1,
      correlationId: randomUUID(),
      organizationId: randomUUID(),
      projectId: randomUUID(),
    };
    expect(queue.payload.safeParse(ok).success).toBe(true);
    expect(queue.payload.safeParse({ ...ok, organizationId: undefined }).success).toBe(false);
  });

  it("is not reachable from the package entry", async () => {
    const entry = await import("./index.js");
    expect(Object.keys(entry)).not.toContain("TEST_REGISTRY");
    expect(Object.keys(entry)).not.toContain("registryProblems");
    expect(Object.keys(entry)).not.toContain("payloadProblems");
  });
});
