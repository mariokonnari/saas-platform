import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { databaseFromPool } from "../src/database.js";
import { createSender } from "../src/jobs/sender.js";
import {
  createDemoOrganization,
  registerByInvitation,
  verifyMembership,
  withOrganization,
  withUnscoped,
  withUser,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { csrf, digest, phc } from "./support/auth.js";
import { createFaultyPool, type FaultyPool } from "./support/faulty-pool.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { testScopes } from "./support/job-registry.js";
import { addMember, newOrganization, newUser } from "./support/seed.js";

// No data function may let a value out in an error (auth stop 5a, the owner's condition; note N224). Drizzle writes the statement and its
// parameters into the message of the error it wraps, so an unguarded failure carries them into a log line.
//
// WHY A TEST THAT ENUMERATES AND NOT A TEXT SCAN. A scan can see the word `guarded`; this runs every function of the real scopes on a
// connection whose statements fail and looks at what comes out, so it holds the property. The scope objects are enumerated at run time, as
// the leak registry does, so a new function with no entry in `CALLS` fails.
//
// THE PENDING LIST IS FROZEN, AND EMPTY. It named the functions that were still unguarded, each with the step that had to empty it (a
// landing row of the brief); the last two, `projects.get` and `projects.list`, were wrapped in stop 2 of the projects step, and its ceiling
// is pinned at 0. The test stays as the guard against new unwrapped functions: every function of every scope is enumerated from the real
// objects and must fail guarded, and the list cannot take an entry back (the ceiling) or take one that was never in the snapshot.

const SLOW = { timeout: 120_000 };
const INJECTED_SQLSTATE = "58030";

/** The snapshot of the day the list was frozen. Not to be extended: `PENDING_UNGUARDED` may only lose entries. */
const FROZEN_SNAPSHOT: readonly string[] = [
  "verifyMembership",
  "unscoped.jobs.enqueue",
  "organization.jobs.enqueue",
  "organization.organization.get",
  "organization.memberships.get",
  "organization.memberships.list",
  "organization.projects.create",
  "organization.projects.get",
  "organization.projects.list",
  "organization.projects.rename",
  "organization.projects.remove",
];

/**
 * What is still unguarded: nothing. Remove an entry in the same commit that wraps its function. `projects.create`, `rename` and
 * `remove` left in audit foundation stop 4 (the owner's decision D4): they are audited and wrapped with the neutral
 * DataError, and `audit.record` was born guarded. `verifyMembership` left in the authorization foundation's stop 2,
 * wrapped with the same DataError (8 to 7). `organization.get`, `memberships.get` and `memberships.list` left in orgs-and-invites
 * stop 3, wrapped with the DataError when their writes arrived (7 to 4). Both `jobs.enqueue` left in stop 4a, when the first tenant
 * job arrived: the database part of an enqueue is wrapped with the DataError, its refusals stay JobEnqueueError (4 to 2).
 * `projects.get` and `projects.list` left in stop 2 of the projects step, wrapped with the same DataError (2 to 0).
 */
const PENDING_UNGUARDED: readonly string[] = [];
/** The ceiling: the list is empty, and a new entry, even one taken from the snapshot, fails. */
const PENDING_CEILING = 0;

type Arguments = () => unknown[];
const demoSession = () => ({
  idHash: digest(),
  csrfToken: csrf(),
  idleSeconds: 60,
  absoluteSeconds: 120,
});
const demoSwap = () => ({ current: digest(), next: demoSession() });
const email = () => `s${randomBytes(8).toString("hex")}@example.test`;

const UNSCOPED_CALLS: Readonly<Record<string, Arguments>> = {
  "users.findById": () => [randomUUID()],
  "users.findByEmail": () => [email()],
  "users.ensureByEmail": () => [{ email: email(), name: "A person" }],
  "users.markEmailVerified": () => [randomUUID()],
  "credentials.get": () => [randomUUID()],
  "credentials.set": () => [randomUUID(), phc()],
  "credentials.replaceIfUnchanged": () => [randomUUID(), phc(), phc()],
  "sessions.create": () => [
    {
      idHash: digest(),
      userId: randomUUID(),
      csrfToken: csrf(),
      idleSeconds: 60,
      absoluteSeconds: 120,
    },
  ],
  "sessions.findValid": () => [digest(), { touchEverySeconds: 60, idleSeconds: 60 }],
  "sessions.delete": () => [digest()],
  "sessions.deleteAllForUser": () => [randomUUID()],
  "sessions.deleteExpired": () => [100],
  "authTokens.issue": () => [
    { userId: randomUUID(), purpose: "email_verification", tokenHash: digest(), ttlSeconds: 60 },
  ],
  "authTokens.consume": () => ["email_verification", digest()],
  "authTokens.deleteExpired": () => [100],
  "rateLimits.hit": () => [{ bucket: "login-address", keyHash: digest(), windowSeconds: 60 }],
  "rateLimits.deleteExpired": () => [3600, 100],
  "jobs.enqueue": () => ["email.send", { userId: randomUUID(), template: "test-email" }],
};

const ORGANIZATION_CALLS: Readonly<Record<string, Arguments>> = {
  "organization.get": () => [],
  "organization.rename": () => [{ name: "Another name" }, { correlationId: null }],
  "memberships.get": () => [randomUUID()],
  "memberships.list": () => [],
  "memberships.changeRole": () => [randomUUID(), { role: "viewer" }, { correlationId: null }],
  "memberships.remove": () => [randomUUID(), { correlationId: null }],
  "memberships.leave": () => [{ correlationId: null }],
  "projects.create": () => [{ name: "A project" }, { correlationId: null }],
  "projects.get": () => [randomUUID()],
  "projects.list": () => [],
  "projects.rename": () => [randomUUID(), "Another name", { correlationId: null }],
  "projects.remove": () => [randomUUID(), { correlationId: null }],
  "audit.record": () => [
    { action: "project.created", targetId: randomUUID(), metadata: {} },
    { correlationId: randomUUID() },
  ],
  // Born guarded in stop 5, like record: a failed read leaves as `audit.list failed (SQLSTATE)`.
  "audit.list": () => [{ limit: 10, action: "project.created" }],
  // Born guarded in orgs-and-invites stop 4a. The address and the role are what a failed statement would carry into a message.
  "invitations.create": () => [{ email: email(), role: "member" }, { correlationId: null }],
  "invitations.list": () => [],
  "invitations.revoke": () => [randomUUID(), { correlationId: null }],
  // A TENANT queue: the organization scope refuses a system queue before any statement (JobEnqueueError), which would test nothing
  // about a failing statement. Until stop 4a this entry named email.send and was pending, so the refusal went unnoticed.
  "jobs.enqueue": () => ["invitation.send", { invitationId: randomUUID() }],
  // Born guarded in going-public stop 6.1 (register row 38): the Demo inbox of the context's organization.
  "demoInbox.list": () => [],
};

/** The job scope of a tenant job (register row 24, orgs-and-invites stop 4a), born guarded. */
const JOB_CALLS: Readonly<Record<string, Arguments>> = {
  "organization.get": () => [],
  "memberships.verifyActor": () => [randomUUID(), "invitation:create"],
  "invitations.findForSend": () => [randomUUID()],
  "invitations.storeTokenHash": () => [randomUUID(), digest()],
};

/** The named user-scoped functions (withUser, orgs-and-invites stop 3), born guarded. */
const USER_CALLS: Readonly<Record<string, Arguments>> = {
  "myOrganizations.list": () => [],
  "myOrganizations.create": () => [{ name: "A new organization" }, { correlationId: null }],
  // Born guarded in orgs-and-invites stop 4b (register row 12).
  "invitations.accept": () => [digest(), { correlationId: null }],
  // Born guarded in going-public stop 6.1 (register rows 36 and 37): a session's digest and a new session are what a failed
  // statement would carry into a message.
  "demo.identity": () => [],
  "demo.switchMember": () => [randomUUID(), demoSwap(), { correlationId: null }],
  "demo.acceptInvitation": () => [digest(), demoSwap(), { correlationId: null }],
};

type Scope = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;

/** The name of every function of a scope, read from the real object. */
const functionsOf = (scope: Scope): string[] =>
  Object.entries(scope).flatMap(([group, members]) =>
    Object.keys(members).map((name) => `${group}.${name}`),
  );

const call = (scope: Scope, name: string, args: unknown[]) => {
  const [group, fn] = name.split(".") as [string, string];
  return scope[group]![fn]!(...args);
};

/** True when the error holds only the operation and the SQLSTATE of the failed statement: nothing a log line could leak. */
function isGuardedFailure(error: unknown): boolean {
  // AuthDataError (the auth repositories) or DataError (the neutral one of the tenant repositories, audit foundation
  // stop 4): the same shape, an operation and a SQLSTATE and nothing else.
  if (!(error instanceof Error) || !["AuthDataError", "DataError"].includes(error.name))
    return false;
  const own = Object.getOwnPropertyNames(error).sort();
  return (
    own.join(",") === "code,message,name,operation,stack" &&
    (error as Error & { code: string }).code === INJECTED_SQLSTATE &&
    /^[A-Za-z.]+ failed \(\w+\)$/.test(error.message)
  );
}

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let faulty: FaultyPool;
let database: Database;
let context: VerifiedContext;
let unscopedFunctions: string[];
let organizationFunctions: string[];
let userFunctions: string[];
let jobFunctions: string[];
let userId: string;
let organizationIdOfJob: string;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  clones.reserve(3, "the faulty pool and a job sender");
  faulty = createFaultyPool({ connectionString: clone.url.runtime, max: 2 });
  // A real sender (its own connection, which never fails): the enqueue's INSERT runs on the faulty transaction, so its failure is
  // the injected one, and the wrapping of stop 4a is what is tested.
  database = databaseFromPool(
    faulty,
    () => undefined,
    createSender({ connectionString: clone.url.runtime, onError: () => undefined }),
  );
  const user = await newUser(owner);
  userId = user.id;
  const organization = await newOrganization(owner);
  await addMember(owner, organization.id, user.id, "owner");
  context = (await verifyMembership(database, user.id, organization.id)) as VerifiedContext;
  await withUnscoped(database, async (scope) => {
    unscopedFunctions = functionsOf(scope as unknown as Scope);
  });
  await withOrganization(database, context, async (scope) => {
    organizationFunctions = functionsOf(scope as unknown as Scope);
  });
  await withUser(database, user.id, async (scope) => {
    userFunctions = functionsOf(scope as unknown as Scope);
  });
  organizationIdOfJob = organization.id;
  await testScopes.withJob(
    database,
    (await testScopes.issueJobContext(database, organization.id))!,
    async (scope) => {
      jobFunctions = functionsOf(scope as unknown as Scope);
    },
  );
}, SLOW.timeout);
afterAll(async () => {
  faulty.failQueries = false;
  await database?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

/** Runs one function with every statement failing, and says what kind of error came out. */
async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  faulty.failQueries = INJECTED_SQLSTATE;
  try {
    await run();
    throw new Error("the function did not fail, so it ran no statement");
  } catch (error) {
    return error;
  } finally {
    faulty.failQueries = false;
  }
}

const expectation = (key: string, error: unknown): void => {
  const pending = PENDING_UNGUARDED.includes(key);
  const guarded = isGuardedFailure(error);
  if (pending) {
    expect(guarded, `${key} is wrapped now: remove it from PENDING_UNGUARDED`).toBe(false);
  } else {
    expect(
      guarded,
      `${key} is not guarded and not on the pending list: wrap it (the list may not grow)`,
    ).toBe(true);
  }
};

describe("the table is complete: a new function with no entry fails", () => {
  it("every function of the real unscoped scope has an entry, and no entry is stale", SLOW, () => {
    expect([...unscopedFunctions].sort()).toEqual(Object.keys(UNSCOPED_CALLS).sort());
  });
  it(
    "every function of the real organization scope has an entry, and no entry is stale",
    SLOW,
    () => {
      expect([...organizationFunctions].sort()).toEqual(Object.keys(ORGANIZATION_CALLS).sort());
    },
  );
  it("every function of the real user scope has an entry, and no entry is stale", SLOW, () => {
    expect([...userFunctions].sort()).toEqual(Object.keys(USER_CALLS).sort());
  });
  it("every function of the job scope has an entry, and no entry is stale", SLOW, () => {
    expect([...jobFunctions].sort()).toEqual(Object.keys(JOB_CALLS).sort());
  });
});

describe("the pending list is frozen", () => {
  it(
    "it may only shrink, and it is empty: every entry is in the frozen snapshot, none is repeated, and the ceiling is 0",
    SLOW,
    () => {
      for (const entry of PENDING_UNGUARDED) expect(FROZEN_SNAPSHOT).toContain(entry);
      expect(new Set(PENDING_UNGUARDED).size).toBe(PENDING_UNGUARDED.length);
      expect(PENDING_UNGUARDED.length).toBeLessThanOrEqual(PENDING_CEILING);
      expect(PENDING_CEILING).toBe(0);
    },
  );
});

describe("a failing statement lets no value out", () => {
  it.each(Object.entries(UNSCOPED_CALLS))("unscoped %s", SLOW, async (name, args) => {
    const error = await failureOf(() =>
      withUnscoped(database, (scope) => call(scope as unknown as Scope, name, args())),
    );
    expectation(`unscoped.${name}`, error);
  });

  it.each(Object.entries(ORGANIZATION_CALLS))("organization %s", SLOW, async (name, args) => {
    const error = await failureOf(() =>
      withOrganization(database, context, (scope) => call(scope as unknown as Scope, name, args())),
    );
    expectation(`organization.${name}`, error);
  });

  it.each(Object.entries(USER_CALLS))("user %s", SLOW, async (name, args) => {
    const error = await failureOf(() =>
      withUser(database, userId, (scope) => call(scope as unknown as Scope, name, args())),
    );
    expectation(`user.${name}`, error);
  });

  it.each(Object.entries(JOB_CALLS))("job %s", SLOW, async (name, args) => {
    // The context is issued while statements still succeed; only the job scope's own statement fails.
    const context = (await testScopes.issueJobContext(database, organizationIdOfJob))!;
    const error = await failureOf(() =>
      testScopes.withJob(database, context, (scope) =>
        call(scope as unknown as Scope, name, args()),
      ),
    );
    expectation(`job.${name}`, error);
  });

  it(
    "registerByInvitation (the second named function of register row 12, born guarded in stop 4b)",
    SLOW,
    async () => {
      const error = await failureOf(() =>
        registerByInvitation(
          database,
          { tokenHash: digest(), name: "A person", passwordHash: phc() },
          { correlationId: null },
        ),
      );
      expect(isGuardedFailure(error)).toBe(true);
    },
  );

  it(
    "createDemoOrganization (the named function of register row 35, born guarded in going-public stop 6.1)",
    SLOW,
    async () => {
      const error = await failureOf(() =>
        createDemoOrganization(database, demoSession(), { correlationId: null }),
      );
      expect(isGuardedFailure(error)).toBe(true);
    },
  );

  it("verifyMembership", SLOW, async () => {
    const error = await failureOf(() => verifyMembership(database, randomUUID(), randomUUID()));
    expectation("verifyMembership", error);
  });
});

describe("the detector itself", () => {
  it("recognizes a guarded failure and refuses a raw one (controls)", SLOW, async () => {
    const guarded = await failureOf(() =>
      withUnscoped(database, (scope) => scope.users.findByEmail(email())),
    );
    expect(isGuardedFailure(guarded)).toBe(true);
    const raw = Object.assign(new Error("Failed query: select params: a value"), {
      query: "select",
      params: ["a value"],
    });
    expect(isGuardedFailure(raw)).toBe(false);
  });

  it(
    "the address of a failed sign-up statement is not in the error (the leak this guard exists for)",
    SLOW,
    async () => {
      const address = email();
      const error = await failureOf(() =>
        withUnscoped(database, (scope) => scope.users.ensureByEmail({ email: address, name: "A" })),
      );
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain(
        address,
      );
    },
  );
});
