import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ROLE_NAMES } from "../src/roles/names.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The pin of the documented limit "PUBLIC keeps EXECUTE on pg-boss's functions" (jobs-and-email sub-step 5b; notes N83 and
// N149; the landing row "EXECUTE on pg-boss's functions is PUBLIC's" of the security hardening step). PostgreSQL gives
// every role EXECUTE on a new function, and pg-boss creates its functions as the migration role, so PUBLIC (and with it
// the runtime role) can run all of them. That is accepted for now. This test lists, from the catalog of a migrated
// database, the functions of the `pgboss` schema that PUBLIC can execute, and compares them with the list below: a
// pg-boss upgrade that adds a function, a `REVOKE` that removes the privilege, or a function that goes away fails here,
// with a message that says which decision is waiting. The grants manifest (`grants-manifest.txt`) lists the same six
// lines and its test fails on the same changes; this test adds the explanation and the proof that the runtime role can
// really call one of them.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let migration: pg.Client;
let runtime: pg.Client;

/** The functions of the `pgboss` schema of pg-boss 12.38.0 (schema version 46) that PUBLIC may execute. */
const EXPECTED_PUBLIC_EXECUTE = [
  "pgboss.create_queue(text,jsonb)",
  "pgboss.delete_queue(text)",
  "pgboss.job_now()",
  "pgboss.job_table_format(text,text)",
  "pgboss.job_table_run(text,text,text)",
  "pgboss.job_table_run_async(text,integer,text,text,text)",
];

const LIMIT_EXPLAINED =
  "PUBLIC's EXECUTE on the functions of the pgboss schema is a DOCUMENTED LIMIT (notes N83 and N149): PostgreSQL grants it to every role on a new function, and the runtime role can therefore call these functions. This list pins the current state. If you changed it on purpose (a REVOKE, the security hardening step, or a pg-boss upgrade), decide it in the landing row \"EXECUTE on pg-boss's functions is PUBLIC's\" of docs/project-brief.md, then update this list and packages/db/grants-manifest.txt together. If you did not, something changed the privileges by accident.";

const PUBLIC_EXECUTE_QUERY = `
  SELECT p.oid::regprocedure::text AS signature
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'pgboss'
    AND has_function_privilege('public', p.oid, 'EXECUTE')`;

// Sorted here, not by the database: its collation put "job_table_run_async(" before "job_table_run(".
const publicExecute = async () =>
  (await migration.query<{ signature: string }>(PUBLIC_EXECUTE_QUERY)).rows
    .map((row) => row.signature)
    .sort();

beforeAll(async () => {
  clone = await clones.create();
  migration = await clone.connect("migration");
  runtime = await clone.connect("runtime");
}, SLOW.timeout);

afterAll(async () => {
  await runtime?.end();
  await migration?.end();
  await clones.finish();
}, SLOW.timeout);

describe("PUBLIC EXECUTE on the functions of the pgboss schema (a documented limit, pinned)", () => {
  it("the functions that PUBLIC can execute are exactly the expected six", async () => {
    expect(await publicExecute(), LIMIT_EXPLAINED).toEqual(EXPECTED_PUBLIC_EXECUTE);
  });

  it("the limit is real: the runtime role holds EXECUTE on every one of them, only through PUBLIC, and can call one", async () => {
    const rows = (
      await migration.query<{ signature: string; runtime_exec: boolean; direct: boolean }>(
        `SELECT p.oid::regprocedure::text AS signature,
                has_function_privilege($1, p.oid, 'EXECUTE') AS runtime_exec,
                coalesce(
                  (SELECT bool_or(a.grantee = r.oid AND a.privilege_type = 'EXECUTE')
                   FROM aclexplode(p.proacl) a, pg_roles r WHERE r.rolname = $1),
                  false) AS direct
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'pgboss'`,
        [ROLE_NAMES.runtime],
      )
    ).rows.sort((a, b) => (a.signature < b.signature ? -1 : 1));
    expect(rows.map((row) => row.signature)).toEqual(EXPECTED_PUBLIC_EXECUTE);
    expect(
      rows.every((row) => row.runtime_exec),
      LIMIT_EXPLAINED,
    ).toBe(true);
    // Not granted to the runtime role by name: the privilege comes through PUBLIC, which is what a REVOKE would remove.
    expect(rows.every((row) => !row.direct)).toBe(true);
    const now = await runtime.query<{ t: Date }>("SELECT pgboss.job_now() AS t");
    expect(now.rows[0]!.t).toBeInstanceOf(Date);
  });

  it("CONTROL: a function with no PUBLIC EXECUTE is not listed, and one that PUBLIC can execute is (the query sees both)", async () => {
    await migration.query(
      "CREATE FUNCTION pgboss.pin_control_private() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    );
    await migration.query("REVOKE EXECUTE ON FUNCTION pgboss.pin_control_private() FROM PUBLIC");
    await migration.query(
      "CREATE FUNCTION pgboss.pin_control_open() RETURNS int LANGUAGE sql AS 'SELECT 2'",
    );
    try {
      const listed = await publicExecute();
      expect(listed).not.toContain("pgboss.pin_control_private()");
      expect(listed).toContain("pgboss.pin_control_open()");
      // The pin would have gone red for the new open function: the list differs from the expected one.
      expect(listed).not.toEqual(EXPECTED_PUBLIC_EXECUTE);
    } finally {
      await migration.query("DROP FUNCTION pgboss.pin_control_private()");
      await migration.query("DROP FUNCTION pgboss.pin_control_open()");
    }
    expect(await publicExecute()).toEqual(EXPECTED_PUBLIC_EXECUTE);
  });
});
