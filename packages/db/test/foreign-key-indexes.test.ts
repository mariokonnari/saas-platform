import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { unindexedForeignKeys } from "./support/foreign-key-indexes.js";

// Every foreign key of the product schemas has an index that leads with its columns, or a line below with the reason it
// does not (orgs-and-invites stop 2; the landing row "an index on memberships (user_id)", note N335). Read from the catalog
// of a migrated clone, so a new table whose foreign key has no index fails here in the change that adds it, and the
// author writes either the index or the reason. The controls build scratch tables in the clone and show each rule of
// "leads with": no index, a partial index, an index that has the column second, and the fix.

const SLOW = { timeout: 120_000 };

/**
 * The foreign keys that deliberately have no leading index, `schema.table.columns`, each with the reason. A line that no
 * longer matches a real foreign key is reported too, so this list cannot go stale.
 */
// Pairs, not an object keyed by the foreign key: a key such as public.auth_tokens.user_id holding a string reads as a
// password-like literal to the repository's scan (CLAUDE.md rule 15, tools/test/test-secret-literals.test.ts).
const ALLOWED_PAIRS: readonly (readonly [string, string])[] = [
  [
    "audit.audit_subjects.organization_id",
    "No read selects subjects by organization alone (reads and erasure go by audit_log_id or subject_user_id), and an organization with events can never be deleted (audit_logs RESTRICT, note N322 F4), so the check on delete never runs.",
  ],
  [
    "audit.audit_subjects.organization_id,audit_log_id,occurred_at",
    "An event row is never deleted one by one (the refuse_change trigger) and retention drops whole partitions, so the check per deleted row never runs; reads join on audit_log_id, which the primary key leads with.",
  ],
  [
    "public.auth_tokens.user_id",
    "Its only index on user_id is partial (live tokens, the reads it serves), which does not count here; users are never deleted by the application (the runtime role has no DELETE on users; account deletion is out of scope, ADR 0002), so the check on delete never runs; revisit with account deletion.",
  ],
  [
    "public.invitations.invited_by_user_id",
    "No read selects invitations by inviter; users are never deleted by the application (the runtime role has no DELETE on users; account deletion is out of scope, ADR 0002), so the check on delete never runs; revisit with account deletion.",
  ],
  [
    "public.projects.created_by_user_id",
    "No read selects projects by creator (the own scope compares a loaded row); users are never deleted by the application (the runtime role has no DELETE on users; account deletion is out of scope, ADR 0002), so the check on delete never runs; revisit with account deletion.",
  ],
];
const ALLOWED_WITHOUT_INDEX: ReadonlyMap<string, string> = new Map(ALLOWED_PAIRS);

const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
}, SLOW.timeout);
afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

describe("foreign keys and the indexes that lead with them", SLOW, () => {
  it("every foreign key of public and audit has a leading index or an allowed reason, and every allowed line is real", async () => {
    const found = (await unindexedForeignKeys(owner)).map((row) => row.key);
    expect(found.filter((key) => !ALLOWED_WITHOUT_INDEX.has(key))).toEqual([]);
    expect([...ALLOWED_WITHOUT_INDEX.keys()].filter((key) => !found.includes(key))).toEqual([]);
    // A pair listed twice would collapse in the map and hide a stale line.
    expect(ALLOWED_WITHOUT_INDEX.size).toBe(ALLOWED_PAIRS.length);
  });

  it("the new index of stop 2 is the one the list-my-organizations read needs: memberships.user_id is not reported", async () => {
    const found = (await unindexedForeignKeys(owner)).map((row) => row.key);
    expect(found).not.toContain("public.memberships.user_id");
    expect(found).not.toContain("public.memberships.organization_id");
    expect(found).not.toContain("public.invitations.organization_id");
  });
});

describe('controls: what "leads with" means, on scratch tables in the clone', SLOW, () => {
  const scratch = (sql: string) => owner.query(sql);
  beforeAll(async () => {
    await scratch("CREATE SCHEMA scratch_fk");
    await scratch(
      "CREATE TABLE scratch_fk.parent (id int PRIMARY KEY, other int, UNIQUE (id, other))",
    );
  });
  afterAll(async () => {
    await scratch("DROP SCHEMA scratch_fk CASCADE");
  });
  const keysIn = async () =>
    (await unindexedForeignKeys(owner, ["scratch_fk"])).map((row) => row.key);

  it("a foreign key with no index is reported, and a leading index removes it", async () => {
    await scratch(
      "CREATE TABLE scratch_fk.plain (id int, parent_id int REFERENCES scratch_fk.parent(id))",
    );
    expect(await keysIn()).toContain("scratch_fk.plain.parent_id");
    await scratch("CREATE INDEX ON scratch_fk.plain (parent_id, id)");
    expect(await keysIn()).not.toContain("scratch_fk.plain.parent_id");
  });

  it("a PARTIAL index does not count", async () => {
    await scratch(
      "CREATE TABLE scratch_fk.partial (id int, parent_id int REFERENCES scratch_fk.parent(id))",
    );
    await scratch("CREATE INDEX ON scratch_fk.partial (parent_id) WHERE id > 0");
    expect(await keysIn()).toContain("scratch_fk.partial.parent_id");
  });

  it("an index that has the column SECOND does not count", async () => {
    await scratch(
      "CREATE TABLE scratch_fk.second (id int, parent_id int REFERENCES scratch_fk.parent(id))",
    );
    await scratch("CREATE INDEX ON scratch_fk.second (id, parent_id)");
    expect(await keysIn()).toContain("scratch_fk.second.parent_id");
  });

  it("a composite foreign key is led by an index of the same columns in another order, and not by one of them alone", async () => {
    await scratch(
      "CREATE TABLE scratch_fk.pair (a int, b int, FOREIGN KEY (a, b) REFERENCES scratch_fk.parent(id, other))",
    );
    await scratch("CREATE INDEX ON scratch_fk.pair (a)");
    expect(await keysIn()).toContain("scratch_fk.pair.a,b");
    await scratch("CREATE INDEX ON scratch_fk.pair (b, a)");
    expect(await keysIn()).not.toContain("scratch_fk.pair.a,b");
  });
});
