import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { maintainAuditPartitions } from "../src/audit-maintenance.js";
import {
  verifyMembership,
  withOrganization,
  type AuditListOptions,
  type AuditPage,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { relationLocks, untilSomeoneWaits, waitingLocks } from "./support/locks.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { seedProject } from "./support/audit-targets.js";

// The read of the audit log, `scope.audit.list` (audit foundation stop 5; ADR 0010 rules 10 and 18, "Reading the log",
// "Known gaps"), through the real data layer as the RUNTIME role, on clones of the template. Every expectation is
// computed by the OWNER on a separate connection (`probe`) with its own SQL, never through the function under test,
// and each claim has a control. The cross-tenant attacks on the read are in test/leak/audit.test.ts.
// Nothing here is a credential; names are made at run time (CLAUDE.md rule 15).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const token = () => randomBytes(6).toString("hex");
const INVALID = { code: "INVALID_INPUT", message: "audit.list failed (INVALID_INPUT)" };

interface World {
  clone: CloneDatabase;
  probe: pg.Client;
  database: Database;
  close(): Promise<void>;
  actor: { id: string; email: string; name: string };
  colleague: { id: string; email: string; name: string };
  /** The template's first month partition, "2026-11": events written now land in it. */
  firstMonth: string;
}

async function openWorld(max = 4): Promise<World> {
  const clone = await clones.create();
  const probe = await clone.connect("migration");
  const actor = await newUser(probe, `Actor ${token()}`);
  const colleague = await newUser(probe, `Colleague ${token()}`);
  const opened = openDatabase(clones, clone, max);
  const { rows } = await probe.query<{ m: string }>(
    `SELECT min(substring(relname FROM '\\d{6}$')) AS m FROM pg_class
      WHERE relnamespace = 'audit'::regnamespace AND relname ~ '^audit_logs_\\d{6}$'`,
  );
  return {
    clone,
    probe,
    database: opened.database,
    actor,
    colleague,
    firstMonth: `${rows[0]!.m.slice(0, 4)}-${rows[0]!.m.slice(4)}`,
    async close() {
      await opened.close();
      await probe.end();
    },
  };
}

/** A new organization of this world, with the actor as admin and the colleague as member: its own events only. */
async function freshOrganization(world: World) {
  const id = (await newOrganization(world.probe)).id;
  await addMember(world.probe, id, world.actor.id, "admin");
  await addMember(world.probe, id, world.colleague.id, "member");
  return {
    id,
    actor: (await verifyMembership(world.database, world.actor.id, id))!,
    colleague: (await verifyMembership(world.database, world.colleague.id, id))!,
  };
}

/** Writes `count` events in ONE transaction: they share one occurred_at (now() is the transaction's start, D3). */
async function writeTogether(world: World, context: VerifiedContext, count: number) {
  // The targets first, as the owner and outside the writer's transaction: its now() is when it starts (D3).
  const targets: string[] = [];
  for (let i = 0; i < count; i += 1) targets.push(await seedProject(world.probe, context));
  await withOrganization(world.database, context, async (scope) => {
    for (let i = 0; i < count; i += 1) {
      await scope.audit.record(
        { action: "project.created", targetId: targets[i]!, metadata: {} },
        { correlationId: null },
      );
    }
  });
}

const list = (world: World, context: VerifiedContext, options?: AuditListOptions) =>
  withOrganization(world.database, context, (scope) => scope.audit.list(options));

/** Every page of a listing, following nextCursor until it is null. */
async function allPages(
  world: World,
  context: VerifiedContext,
  options: AuditListOptions = {},
): Promise<AuditPage[]> {
  const pages: AuditPage[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 500; guard += 1) {
    const page = await list(world, context, { ...options, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("the listing did not end");
}

/** The owner's answer: the organization's event ids, newest first, by (occurred_at DESC, id DESC), with a predicate. */
async function ownerOrder(
  world: World,
  organizationId: string,
  extra = "",
  values: unknown[] = [],
): Promise<string[]> {
  const { rows } = await world.probe.query<{ id: string }>(
    `SELECT id::text AS id FROM audit.audit_logs WHERE organization_id = $1 ${extra}
      ORDER BY occurred_at DESC, id DESC`,
    [organizationId, ...values],
  );
  return rows.map((row) => row.id);
}

/** The owner inserts an event with a chosen id and time (the owner may; the runtime role may not, migration 0005). */
async function seedEvent(
  world: World,
  organizationId: string,
  occurredAt: string,
  fields: { id?: string; action?: string; actorUserId?: string } = {},
): Promise<string> {
  const { rows } = await world.probe.query<{ id: string }>(
    `INSERT INTO audit.audit_logs
       (id, occurred_at, organization_id, action, actor_type, actor_user_id, actor_role, target_type, target_id, metadata)
     VALUES (coalesce($1::uuid, gen_random_uuid()), $2::timestamptz, $3, $4, 'user', $5, 'admin', 'project',
             gen_random_uuid(), '{}')
     RETURNING id::text AS id`,
    [
      fields.id ?? null,
      occurredAt,
      organizationId,
      fields.action ?? "project.created",
      fields.actorUserId ?? world.actor.id,
    ],
  );
  return rows[0]!.id;
}

const idsOf = (pages: readonly AuditPage[]) =>
  pages.flatMap((page) => page.events.map((e) => e.id));

let world: World;

beforeAll(async () => {
  world = await openWorld();
}, SLOW.timeout);
afterAll(async () => {
  await world?.close();
  await clones.finish();
}, 120_000);

describe("paging: every event exactly once, newest first, ties broken by id", () => {
  it(
    "17 real events, 7 and 5 of them sharing one occurred_at each: every limit pages through all of them exactly once, in the owner's (occurred_at DESC, id DESC) order",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      await writeTogether(world, org.actor, 7);
      for (let i = 0; i < 5; i += 1) await writeTogether(world, org.colleague, 1);
      await writeTogether(world, org.actor, 5);
      const expected = await ownerOrder(world, org.id);
      expect(expected).toHaveLength(17);
      // CONTROL: the ties are real. 17 events, 7 distinct times: two groups of 7 and 5 share theirs.
      const { rows } = await world.probe.query<{ n: number; biggest: number }>(
        `SELECT count(DISTINCT occurred_at)::int AS n,
                (SELECT max(c)::int FROM (SELECT count(*) AS c FROM audit.audit_logs WHERE organization_id = $1
                                           GROUP BY occurred_at) g) AS biggest
           FROM audit.audit_logs WHERE organization_id = $1`,
        [org.id],
      );
      expect(rows[0]).toEqual({ n: 7, biggest: 7 });
      for (const limit of [1, 2, 3, 4, 5, 6, 7, 16, 17, 100]) {
        const pages = await allPages(world, org.actor, { limit });
        const ids = idsOf(pages);
        expect(ids, `limit ${limit}`).toEqual(expected);
        expect(new Set(ids).size, `limit ${limit}`).toBe(17);
        expect(pages.length, `limit ${limit}`).toBe(Math.ceil(17 / limit));
        expect(
          pages.slice(0, -1).every((page) => page.events.length === limit),
          `limit ${limit}`,
        ).toBe(true);
        expect(pages.at(-1)!.nextCursor).toBeNull();
      }
    },
  );

  it(
    "microseconds: six events in the same millisecond, 100 microseconds apart, and a tie of four at one instant page through exactly once (a cursor rounded to milliseconds would skip them)",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      const base = `${world.firstMonth}-03T04:05:06.123`;
      for (let us = 1; us <= 6; us += 1) await seedEvent(world, org.id, `${base}${us}00Z`);
      const tied = [
        "00000000-0000-4000-8000-0000000000a1",
        "00000000-0000-4000-8000-0000000000a2",
        "00000000-0000-4000-8000-0000000000a3",
      ];
      for (const id of tied) await seedEvent(world, org.id, `${base}400Z`, { id });
      const expected = await ownerOrder(world, org.id);
      // CONTROL: the nine differ only below the millisecond, in six distinct instants.
      const { rows } = await world.probe.query<{ ms: number; us: number }>(
        `SELECT count(DISTINCT date_trunc('milliseconds', occurred_at))::int AS ms,
                count(DISTINCT occurred_at)::int AS us
           FROM audit.audit_logs WHERE organization_id = $1`,
        [org.id],
      );
      expect(rows[0]).toEqual({ ms: 1, us: 6 });
      for (const limit of [1, 2, 3]) {
        expect(idsOf(await allPages(world, org.actor, { limit })), `limit ${limit}`).toEqual(
          expected,
        );
      }
      // The time each event carries is the database's, at full precision, as text.
      const page = await list(world, org.actor, { limit: 9 });
      // The fourth of the six shares .123400 with the three tied ones: a tie of four.
      expect(page.events.map((e) => e.occurredAt.slice(-7))).toEqual([
        "123600Z",
        "123500Z",
        "123400Z",
        "123400Z",
        "123400Z",
        "123400Z",
        "123300Z",
        "123200Z",
        "123100Z",
      ]);
      expect(page.events[0]!.occurredAt).toBe(`${base}600Z`);
    },
  );

  it(
    "a listing that ends exactly at a page boundary has no next cursor (one row more is read to know), and an organization with no event gives one empty page",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      await writeTogether(world, org.actor, 4);
      const pages = await allPages(world, org.actor, { limit: 2 });
      expect(pages.map((page) => [page.events.length, page.nextCursor === null])).toEqual([
        [2, false],
        [2, true],
      ]);
      expect((await list(world, org.actor, { limit: 4 })).nextCursor).toBeNull();
      expect((await list(world, org.actor, { limit: 3 })).nextCursor).not.toBeNull();
      const empty = await freshOrganization(world);
      expect(await list(world, empty.actor)).toEqual({ events: [], nextCursor: null });
    },
  );

  it(
    "each event as the read returns it: the organization, the actor with its role and snapshot, the target, ids only in the metadata",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      const correlationId = randomUUID();
      await withOrganization(world.database, org.actor, (scope) =>
        scope.audit.record(
          {
            action: "membership.added",
            targetId: world.colleague.id,
            metadata: { role: "member" },
          },
          { correlationId },
        ),
      );
      const { events } = await list(world, org.actor);
      expect(events).toEqual([
        {
          id: expect.any(String),
          organizationId: org.id,
          occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
          action: "membership.added",
          actor: {
            type: "user",
            userId: world.actor.id,
            label: null,
            role: "admin",
            details: { email: world.actor.email, displayName: world.actor.name },
          },
          target: {
            type: "user",
            id: world.colleague.id,
            details: { email: world.colleague.email, displayName: world.colleague.name },
          },
          metadata: { role: "member" },
          correlationId,
        },
      ]);
      // The text is the owner's own reading of the same instant.
      const { rows } = await world.probe.query<{ t: string }>(
        `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t
           FROM audit.audit_logs WHERE id = $1`,
        [events[0]!.id],
      );
      expect(events[0]!.occurredAt).toBe(rows[0]!.t);
    },
  );
});

describe("the limit: 50 by default, at most 100", () => {
  it(
    "105 events: no limit gives 50, 100 gives 100 and a cursor to the last 5; 101, 0, -1, 2.5, '10', NaN, Infinity and null are refused with the neutral error",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      await writeTogether(world, org.actor, 105);
      expect((await list(world, org.actor)).events).toHaveLength(50);
      const full = await list(world, org.actor, { limit: 100 });
      expect(full.events).toHaveLength(100);
      const rest = await list(world, org.actor, { limit: 100, cursor: full.nextCursor! });
      expect(rest.events).toHaveLength(5);
      expect(rest.nextCursor).toBeNull();
      for (const limit of [101, 0, -1, 2.5, "10", Number.NaN, Number.POSITIVE_INFINITY, null]) {
        expect(
          await refused(() => list(world, org.actor, { limit } as unknown as AuditListOptions)),
          String(limit),
        ).toEqual(INVALID);
      }
    },
  );
});

describe("filters: action, actor and a time range, alone and combined", () => {
  let org: Awaited<ReturnType<typeof freshOrganization>>;
  const day = (d: number) => `${world.firstMonth}-${String(d).padStart(2, "0")}T12:00:00.000000Z`;

  beforeAll(async () => {
    org = await freshOrganization(world);
    // 12 events over 6 days, two a day: the actions and the actors alternate.
    for (let d = 1; d <= 6; d += 1) {
      await seedEvent(world, org.id, day(d), {
        action: d % 2 === 0 ? "project.renamed" : "project.created",
        actorUserId: world.actor.id,
      });
      await seedEvent(world, org.id, day(d).replace("12:00", "18:00"), {
        action: d % 3 === 0 ? "project.deleted" : "project.created",
        actorUserId: world.colleague.id,
      });
    }
  }, SLOW.timeout);

  const cases = (): Array<[string, AuditListOptions, string, unknown[]]> => [
    ["action", { action: "project.created" }, "AND action = $2", ["project.created"]],
    ["actor", { actorUserId: world.colleague.id }, "AND actor_user_id = $2", [world.colleague.id]],
    ["from (inclusive)", { occurredFrom: day(4) }, "AND occurred_at >= $2", [day(4)]],
    ["before (exclusive)", { occurredBefore: day(3) }, "AND occurred_at < $2", [day(3)]],
    [
      "a range",
      { occurredFrom: day(2), occurredBefore: day(5) },
      "AND occurred_at >= $2 AND occurred_at < $3",
      [day(2), day(5)],
    ],
    [
      "action and actor",
      { action: "project.created", actorUserId: world.actor.id },
      "AND action = $2 AND actor_user_id = $3",
      ["project.created", world.actor.id],
    ],
    [
      "action and a range",
      { action: "project.created", occurredFrom: day(1), occurredBefore: day(4) },
      "AND action = $2 AND occurred_at >= $3 AND occurred_at < $4",
      ["project.created", day(1), day(4)],
    ],
    [
      "all four",
      {
        action: "project.created",
        actorUserId: world.colleague.id,
        occurredFrom: day(2),
        occurredBefore: day(6),
      },
      "AND action = $2 AND actor_user_id = $3 AND occurred_at >= $4 AND occurred_at < $5",
      ["project.created", world.colleague.id, day(2), day(6)],
    ],
  ];

  it(
    "each filter and each combination returns exactly the owner's matching events, across pages of 2; CONTROL: each one keeps some events and drops others",
    SLOW,
    async () => {
      const everything = await ownerOrder(world, org.id);
      expect(everything).toHaveLength(12);
      for (const [label, options, extra, values] of cases()) {
        const expected = await ownerOrder(world, org.id, extra, values);
        expect(expected.length, label).toBeGreaterThan(0);
        expect(expected.length, label).toBeLessThan(12);
        expect(idsOf(await allPages(world, org.actor, { ...options, limit: 2 })), label).toEqual(
          expected,
        );
      }
    },
  );

  it(
    "the range is half-open: an event AT occurredFrom is in, one AT occurredBefore is out; an empty range gives an empty page",
    SLOW,
    async () => {
      const at = await list(world, org.actor, { occurredFrom: day(6), occurredBefore: day(6) });
      expect(at.events).toEqual([]);
      const from = await list(world, org.actor, { occurredFrom: day(6) });
      expect(from.events.map((e) => e.occurredAt)).toContain(day(6));
      const before = await list(world, org.actor, { occurredBefore: day(6) });
      expect(before.events.map((e) => e.occurredAt)).not.toContain(day(6));
      // A filter time may carry fewer fractional digits, or none.
      const short = await list(world, org.actor, { occurredFrom: day(6).replace(".000000", "") });
      expect(short.events.map((e) => e.id)).toEqual(from.events.map((e) => e.id));
    },
  );

  it(
    "a filter that is not one is refused before any statement, with the neutral error; CONTROL: 29 February of a leap year is accepted",
    SLOW,
    async () => {
      const bad: Array<[string, unknown]> = [
        ["an unknown action", { action: "project.stolen" }],
        ["an action that is not text", { action: 1 }],
        ["an actor that is not a uuid", { actorUserId: "someone" }],
        ["a time with no Z", { occurredFrom: "2026-11-01T00:00:00" }],
        ["a time with an offset", { occurredFrom: "2026-11-01T00:00:00+02:00" }],
        ["seven fractional digits", { occurredFrom: "2026-11-01T00:00:00.1234567Z" }],
        ["a date only", { occurredBefore: "2026-11-01" }],
        ["month 13", { occurredFrom: "2026-13-01T00:00:00Z" }],
        ["30 February", { occurredFrom: "2026-02-30T00:00:00Z" }],
        ["29 February of a common year", { occurredFrom: "2027-02-29T00:00:00Z" }],
        ["24:00", { occurredBefore: "2026-11-01T24:00:00Z" }],
        ["year 0", { occurredBefore: "0000-01-01T00:00:00Z" }],
        ["an organizationId key", { organizationId: randomUUID() }],
        ["any unknown key", { orderBy: "id" }],
        ["null options", null],
        ["an array", []],
        ["a null cursor", { cursor: null }],
      ];
      for (const [label, options] of bad) {
        expect(
          await refused(() => list(world, org.actor, options as AuditListOptions)),
          label,
        ).toEqual(INVALID);
      }
      expect(
        (await list(world, org.actor, { occurredFrom: "2028-02-29T00:00:00Z" })).events,
      ).toEqual([]);
    },
  );
});

describe("the cursor: opaque, and anything this function did not make is one neutral error", () => {
  const encode = (text: string) => Buffer.from(text, "utf8").toString("base64url");
  // Hex letters, so that its upper-case form differs (a digits-only id upper-cases to itself).
  const realId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it(
    "malformed and tampered cursors are refused with INVALID_INPUT, never a database error; CONTROL: the real cursor works, and PostgreSQL itself would have answered month 13 with 22008",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      await writeTogether(world, org.actor, 3);
      const real = (await list(world, org.actor, { limit: 1 })).nextCursor!;
      const cases: Array<[string, unknown]> = [
        ["empty", ""],
        ["not base64url", "not a cursor!"],
        ["padding added", `${real}=`],
        ["one character more (not canonical)", `${real}A`],
        ["one character less", real.slice(0, -1)],
        ["too long", "A".repeat(201)],
        ["a number", 12],
        ["an object", { at: real }],
        ["no separator", encode(`2026-11-01T00:00:00.000000Z${realId}`)],
        ["three parts", encode(`2026-11-01T00:00:00.000000Z|${realId}|x`)],
        ["milliseconds only", encode(`2026-11-01T00:00:00.000Z|${realId}`)],
        ["no Z", encode(`2026-11-01T00:00:00.000000|${realId}`)],
        ["month 13", encode(`2026-13-01T00:00:00.000000Z|${realId}`)],
        ["30 February", encode(`2026-02-30T00:00:00.000000Z|${realId}`)],
        ["hour 24", encode(`2026-11-01T24:00:00.000000Z|${realId}`)],
        ["an upper-case id", encode(`2026-11-01T00:00:00.000000Z|${realId.toUpperCase()}`)],
        ["a short id", encode(`2026-11-01T00:00:00.000000Z|${realId.slice(1)}`)],
        ["SQL in the id", encode(`2026-11-01T00:00:00.000000Z|' OR 1=1 --`)],
        ["JSON", encode(JSON.stringify({ occurredAt: "2026-11-01T00:00:00.000000Z", id: realId }))],
        ["spaces", encode(` 2026-11-01T00:00:00.000000Z|${realId}`)],
      ];
      // Every case's outcome, collected, so a failure names each case that was not refused.
      const outcomes: Record<string, unknown> = {};
      for (const [label, cursor] of cases) {
        try {
          const page = await list(world, org.actor, { cursor } as unknown as AuditListOptions);
          outcomes[label] = `ACCEPTED, ${page.events.length} event(s)`;
        } catch (error) {
          const { code, message } = error as { code?: string; message?: string };
          outcomes[label] = { code, message };
        }
      }
      expect(outcomes).toEqual(Object.fromEntries(cases.map(([label]) => [label, INVALID])));
      expect((await list(world, org.actor, { cursor: real })).events).toHaveLength(2);
      const failure = await refused(() =>
        world.probe.query("SELECT '2026-13-01T00:00:00.000000Z'::timestamptz"),
      );
      expect(failure.code).toBe("22008");
    },
  );

  it(
    "a well-formed position made by hand is only a position: it returns this organization's events older than it, and nothing else",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      const early = await seedEvent(world, org.id, `${world.firstMonth}-02T00:00:00.000000Z`);
      await seedEvent(world, org.id, `${world.firstMonth}-04T00:00:00.000000Z`);
      const cursor = encode(`${world.firstMonth}-03T00:00:00.000000Z|${realId}`);
      expect((await list(world, org.actor, { cursor })).events.map((e) => e.id)).toEqual([early]);
    },
  );
});

describe("the late-commit gap of ADR 0010 (a stated limit, accepted; shown, not hidden)", () => {
  it(
    "an event whose transaction began before an event already paged past, and commits after that page was read, is not on the next page; a refresh shows it",
    SLOW,
    async () => {
      const org = await freshOrganization(world);
      await writeTogether(world, org.actor, 1); // the oldest, committed: it keeps a next page after the first
      await writeTogether(world, org.actor, 1); // e0, committed
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let written!: () => void;
      const wrote = new Promise<void>((resolve) => (written = resolve));
      // e1: its transaction starts now (its occurred_at), writes, and stays open.
      const lateTarget = await seedProject(world.probe, org.actor);
      const late = withOrganization(world.database, org.actor, async (scope) => {
        await scope.audit.record(
          { action: "project.created", targetId: lateTarget, metadata: {} },
          { correlationId: null },
        );
        written();
        await gate;
      });
      await wrote;
      await writeTogether(world, org.colleague, 1); // e2, later, committed first
      const first = await list(world, org.actor, { limit: 2 });
      expect(first.events).toHaveLength(2); // e2 and e0: e1 is not committed yet
      release();
      await late;
      const [e2, e1, e0, oldest] = await ownerOrder(world, org.id);
      expect(first.events.map((e) => e.id)).toEqual([e2, e0]);
      expect(first.nextCursor).not.toBeNull();
      // The order of the times is real: e0 < e1 < e2.
      const { rows } = await world.probe.query<{ ordered: boolean }>(
        `SELECT (SELECT occurred_at FROM audit.audit_logs WHERE id = $1) < (SELECT occurred_at FROM audit.audit_logs WHERE id = $2)
            AND (SELECT occurred_at FROM audit.audit_logs WHERE id = $2) < (SELECT occurred_at FROM audit.audit_logs WHERE id = $3)
            AS ordered`,
        [e0, e1, e2],
      );
      expect(rows[0]!.ordered).toBe(true);
      const next = await list(world, org.actor, { limit: 2, cursor: first.nextCursor! });
      // e1 is committed now and newer than the oldest, yet the next page holds the oldest alone: the accepted gap.
      expect(next.events.map((e) => e.id)).toEqual([oldest]);
      const refreshed = await list(world, org.actor, { limit: 10 });
      expect(refreshed.events.map((e) => e.id)).toEqual([e2, e1, e0, oldest]);
    },
  );
});

describe("details expired (ADR 0010 rule 10): after erasure, and after the subjects partition is dropped by retention", () => {
  let own: World;
  beforeAll(async () => {
    own = await openWorld(3);
  }, SLOW.timeout);
  afterAll(async () => {
    await own?.close();
  }, 120_000);

  it(
    "an erased target says expired while its actor stays; after retention drops the month's subjects, every person says expired, a system actor and a project target stay null, and every event is still listed",
    SLOW,
    async () => {
      const org = await freshOrganization(own);
      const added = randomUUID();
      await withOrganization(own.database, org.actor, async (scope) => {
        await scope.audit.record(
          { action: "membership.added", targetId: own.colleague.id, metadata: { role: "member" } },
          { correlationId: added },
        );
        await scope.audit.record(
          {
            action: "project.created",
            targetId: await seedProject(own.probe, org.actor),
            metadata: {},
          },
          { correlationId: null },
        );
      });
      // A system event, written by the owner (its writer is a landing row): no person is expected on either side.
      await own.probe.query(
        `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_label, target_type, target_id, metadata)
         VALUES ($1, 'plan.changed', 'system', 'stripe-webhook', 'organization', $1, '{}')`,
        [org.id],
      );
      const view = async () => {
        const { events } = await list(own, org.actor);
        return Object.fromEntries(
          events.map((e) => [e.action, { actor: e.actor.details, target: e.target.details }]),
        );
      };
      const person = (who: { email: string; name: string }) => ({
        email: who.email,
        displayName: who.name,
      });
      // CONTROL: before anything is gone, every expected person is there.
      expect(await view()).toEqual({
        "membership.added": { actor: person(own.actor), target: person(own.colleague) },
        "project.created": { actor: person(own.actor), target: null },
        "plan.changed": { actor: null, target: null },
      });

      // Erasure (stop 7 builds the command): the erasure role deletes the colleague's subject rows of this organization.
      const erasure = await own.clone.connect("erasure");
      try {
        const deleted = await erasure.query(
          "DELETE FROM audit.audit_subjects WHERE organization_id = $1 AND subject_user_id = $2",
          [org.id, own.colleague.id],
        );
        expect(deleted.rowCount).toBe(1);
      } finally {
        await erasure.end();
      }
      expect(await view()).toEqual({
        "membership.added": { actor: person(own.actor), target: "expired" },
        "project.created": { actor: person(own.actor), target: null },
        "plan.changed": { actor: null, target: null },
      });

      // Retention: 13 months on, the real command drops this month's subjects partition and keeps its events.
      const at = Number(own.firstMonth.slice(0, 4)) * 12 + Number(own.firstMonth.slice(5)) - 1 + 13;
      const report = await maintainAuditPartitions({
        connectionString: own.clone.url.migration,
        now: new Date(Date.UTC(Math.floor(at / 12), at % 12, 15, 12)),
      });
      expect(report.failures).toEqual([]);
      expect(report.droppedSubjectsMonths).toContain(own.firstMonth);
      expect(report.droppedLogsMonths).toEqual([]);
      expect(await view()).toEqual({
        "membership.added": { actor: "expired", target: "expired" },
        "project.created": { actor: "expired", target: null },
        "plan.changed": { actor: null, target: null },
      });
      expect((await list(own, org.actor)).events).toHaveLength(3);
    },
  );
});

describe("locks: a read never blocks the writer; a maintenance run with work waits for it (the corrected claim, see the brief)", () => {
  let own: World;
  let at: (months: number) => Date;
  beforeAll(async () => {
    own = await openWorld(4);
    at = (months) => {
      const index =
        Number(own.firstMonth.slice(0, 4)) * 12 + Number(own.firstMonth.slice(5)) - 1 + months;
      return new Date(Date.UTC(Math.floor(index / 12), index % 12, 15, 12));
    };
  }, SLOW.timeout);
  afterAll(async () => {
    await own?.close();
  }, 120_000);

  /** Opens a read and keeps its transaction open until `release` is called. */
  async function openRead(context: VerifiedContext) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let opened!: () => void;
    const ready = new Promise<void>((resolve) => (opened = resolve));
    const done = withOrganization(own.database, context, async (scope) => {
      await scope.audit.list();
      opened();
      await gate;
    });
    await ready;
    return { release, done };
  }
  /**
   * The distinct lock modes on audit relations held or asked for by this database's other sessions. Through
   * test/support/locks.ts: pg_locks is server-wide and the clones share oids (note N277).
   */
  const auditLocks = async () => {
    const seen = new Map<string, { mode: string; granted: boolean }>();
    for (const { mode, granted } of await relationLocks(own.probe, "audit")) {
      seen.set(`${mode}:${granted}`, { mode, granted });
    }
    return [...seen.values()];
  };
  const someoneWaits = () => untilSomeoneWaits(own.probe);
  const waitingHere = () => waitingLocks(own.probe);
  const settled = async (promise: Promise<unknown>, ms: number) =>
    Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  const partitionCount = async () =>
    (
      await own.probe.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'audit.audit_logs'::regclass",
      )
    ).rows[0]!.n;

  it(
    "the lock helpers read THIS database only: another clone of the same template, with an open INSERT and a waiting lock on its own audit_logs (same oid), is not seen here; CONTROL: a server-wide read of pg_locks sees both (the CI failure after stop 5, note N277)",
    SLOW,
    async () => {
      const other = await clones.create();
      const holder = await other.connect("migration");
      const waiter = await other.connect("migration");
      const org = await freshOrganization(own);
      let waiting: Promise<unknown> | undefined;
      const read = await openRead(org.actor);
      try {
        // The two clones' audit_logs share one oid: the catalog is a copy of the template's.
        const oid = async (client: pg.Client) =>
          (
            await client.query<{ rel: number; db: number }>(
              `SELECT 'audit.audit_logs'::regclass::oid::int AS rel,
                      (SELECT oid::int FROM pg_database WHERE datname = current_database()) AS db`,
            )
          ).rows[0]!;
        const [mine, theirs] = [await oid(own.probe), await oid(holder)];
        expect(theirs.rel).toBe(mine.rel);
        expect(theirs.db).not.toBe(mine.db);
        // In the other clone: an open INSERT (ROW EXCLUSIVE on its audit_logs) and a LOCK TABLE that waits behind it.
        const otherOrg = await newOrganization(holder);
        await holder.query("BEGIN");
        await holder.query(
          `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_label, target_type, metadata)
           VALUES ($1, 'plan.changed', 'system', 'stripe-webhook', 'organization', '{}')`,
          [otherOrg.id],
        );
        await waiter.query("BEGIN");
        waiting = waiter
          .query("LOCK TABLE audit.audit_logs IN ACCESS EXCLUSIVE MODE")
          .catch(() => undefined);
        for (let i = 0; i < 400; i += 1) {
          const { rows } = await holder.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_locks
              WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          );
          if (rows[0]!.n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        // CONTROL, the shape of the CI failure: read server-wide, the other clone's locks look like locks on this table.
        const serverWide = (
          await own.probe.query<{ mode: string; granted: boolean }>(
            `SELECT DISTINCT l.mode, l.granted FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
              WHERE c.relnamespace = 'audit'::regnamespace AND l.pid <> pg_backend_pid() ORDER BY 1, 2`,
          )
        ).rows;
        expect(serverWide).toEqual(
          expect.arrayContaining([
            { mode: "RowExclusiveLock", granted: true },
            { mode: "AccessExclusiveLock", granted: false },
          ]),
        );
        expect(
          (
            await own.probe.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted",
            )
          ).rows[0]!.n,
        ).toBeGreaterThan(0);
        // The helpers: only this database's open read, and nobody waiting here.
        expect(await auditLocks()).toEqual([{ mode: "AccessShareLock", granted: true }]);
        expect(await waitingHere()).toBe(0);
      } finally {
        read.release();
        await read.done;
        await holder.query("ROLLBACK").catch(() => undefined);
        await waiting;
        await waiter.query("ROLLBACK").catch(() => undefined);
        await waiter.end();
        await holder.end();
      }
    },
  );

  it(
    "an open read holds ACCESS SHARE and nothing else, and a write finishes while it is open; CONTROL: a SHARE lock held the same way makes the write wait",
    SLOW,
    async () => {
      const org = await freshOrganization(own);
      await writeTogether(own, org.actor, 2);
      const read = await openRead(org.actor);
      try {
        expect(await auditLocks()).toEqual(
          expect.arrayContaining([{ mode: "AccessShareLock", granted: true }]),
        );
        expect((await auditLocks()).filter((l) => l.mode !== "AccessShareLock")).toEqual([]);
        const write = writeTogether(own, org.colleague, 1);
        expect(await settled(write, 5000)).toBe(true);
      } finally {
        read.release();
        await read.done;
      }
      expect(await ownerOrder(own, org.id)).toHaveLength(3);

      const blocker = await own.clone.connect("migration");
      try {
        await blocker.query("BEGIN");
        await blocker.query("LOCK TABLE audit.audit_logs IN SHARE MODE");
        const write = writeTogether(own, org.colleague, 1);
        await someoneWaits();
        expect(await settled(write, 500)).toBe(false);
        await blocker.query("COMMIT");
        await write;
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        await blocker.end();
      }
    },
  );

  it(
    "a maintenance run with nothing to do completes while a read is open (it takes no table lock)",
    SLOW,
    async () => {
      const org = await freshOrganization(own);
      const read = await openRead(org.actor);
      try {
        const run = maintainAuditPartitions({ connectionString: own.clone.url.migration });
        expect(await settled(run, 10_000)).toBe(true);
        const report = await run;
        expect(report.failures).toEqual([]);
        expect(report.createdMonths).toEqual([]);
      } finally {
        read.release();
        await read.done;
      }
    },
  );

  it(
    "THE LIMIT: a run that has months to create waits for an open read; with a short lock_timeout it fails 55P03 and creates nothing, with a long one it completes once the read ends",
    SLOW,
    async () => {
      const org = await freshOrganization(own);
      const before = await partitionCount();
      const read = await openRead(org.actor);
      try {
        const short = await maintainAuditPartitions({
          connectionString: own.clone.url.migration,
          now: at(9),
          lockTimeoutMs: 300,
        });
        expect(short.failures).toEqual([{ stage: "create-ahead", code: "55P03" }]);
        expect(await partitionCount()).toBe(before);

        const run = maintainAuditPartitions({
          connectionString: own.clone.url.migration,
          now: at(9),
          lockTimeoutMs: 20_000,
        });
        await someoneWaits();
        expect(await settled(run, 500)).toBe(false);
        read.release();
        await read.done;
        const report = await run;
        expect(report.failures).toEqual([]);
        expect(report.createdMonths.length).toBeGreaterThan(0);
        expect(await partitionCount()).toBeGreaterThan(before);
      } finally {
        read.release();
        await read.done;
      }
    },
  );
});
