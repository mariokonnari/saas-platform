import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { migrateDatabase } from "../src/migrate.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import {
  compareGrants,
  describeDiff,
  isClean,
  MANIFEST_PATH,
  readManifest,
  snapshotGrants,
  writeManifest,
} from "./support/grants.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { makeScratchFolder } from "./support/kit.js";

// The grants manifest (step c2, sub-step 3; decision D2 of note N81). `packages/db/grants-manifest.txt` lists
// every schema, table, sequence and function outside the system schemas, with its owner and the privileges of
// everyone but the owner. These tests read the same facts from the catalog of a freshly migrated clone and
// compare them with the file in both directions, and the controls show that each kind of difference is seen:
//   * a scratch migration that adds a table and grants nothing (the case the manifest exists for);
//   * a table that WAS granted, but nobody wrote it into the manifest;
//   * a privilege added, and a privilege taken away, by hand;
//   * a manifest line for an object that does not exist.
// The manifest says what we intend, so its text is also checked on its own: a rewrite that gave the erasure
// role anything, or PUBLIC a table, fails here even though it would match the database.

const SLOW = { timeout: 300_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
afterAll(() => clones.finish(), 120_000);

async function snapshotOf(clone: CloneDatabase): Promise<string[]> {
  const admin = await clone.connect("admin");
  try {
    return await snapshotGrants(admin);
  } finally {
    await admin.end();
  }
}

async function asMigration<T>(clone: CloneDatabase, run: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = await clone.connect("migration");
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const manifestText = () => readManifest();
const lineFor = (key: string) =>
  manifestText()
    .split("\n")
    .find((line) => line.startsWith(`${key} owner=`));

describe(
  "the committed manifest matches a freshly migrated clone, in both directions",
  SLOW,
  () => {
    it("every object in the database is in the manifest with the same owner and privileges, and the reverse", async () => {
      const clone = await clones.create();
      const actual = await snapshotOf(clone);
      if (process.env["GRANTS_MANIFEST_WRITE"] === "1") {
        writeManifest(actual);
        throw new Error(
          `GRANTS_MANIFEST_WRITE=1: ${MANIFEST_PATH} was rewritten from a migrated clone (${actual.length} objects). ` +
            "This test fails on purpose, so a rewrite never passes by itself: read `git diff`, then run again without the variable.",
        );
      }
      const diff = compareGrants(manifestText(), actual);
      expect(
        isClean(diff),
        `the grants manifest and the database differ:\n${describeDiff(diff)}`,
      ).toBe(true);
      expect(actual.length).toBeGreaterThan(20); // the comparison saw the real schema, not an empty one
    });

    it("the migration has been run on the clone's template exactly as `ops migrate` does: a second run changes no grant", async () => {
      const clone = await clones.create();
      const before = await snapshotOf(clone);
      await migrateDatabase({ connectionString: clone.url.migration }); // the same code path as the command
      expect(await snapshotOf(clone)).toEqual(before); // idempotent: nothing was added, nothing taken
    });
  },
);

describe("the manifest says what we intend (checked on the file, not on the database)", () => {
  const lines = () =>
    manifestText()
      .split("\n")
      .filter((l) => l && !l.startsWith("#"));

  it("the runtime role has data access on the pg-boss tables and on nothing else but the schema it must use", () => {
    const tables = lines().filter((l) => /^(table|partitioned-table) pgboss\./.test(l));
    expect(tables.length).toBeGreaterThan(5);
    for (const line of tables) {
      expect(line, line).toContain(`${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE `.trimEnd());
      expect(line, line).not.toMatch(/TRUNCATE|TRIGGER|REFERENCES/);
    }
    expect(lineFor("schema pgboss")).toContain(`${ROLE_NAMES.runtime}=USAGE`);
    expect(lineFor("schema pgboss")).not.toContain(`${ROLE_NAMES.runtime}=CREATE`);
    expect(lineFor("schema public")).not.toMatch(new RegExp(`${ROLE_NAMES.runtime}=[A-Z,]*CREATE`));
    // Nothing in the drizzle bookkeeping schema is reachable by the runtime role.
    for (const line of lines().filter((l) => /^\S+ drizzle[.\s]/.test(l))) {
      expect(line, line).not.toContain(ROLE_NAMES.runtime);
    }
  });

  it("the tables: exactly the grants of migrations 0002, 0004, 0007 and 0008, and no UPDATE on a whole table in public except rate_limits", () => {
    expect(lineFor("table public.users")).toContain(`grants: ${ROLE_NAMES.runtime}=INSERT,SELECT`);
    expect(lineFor("table public.user_credentials")).toContain(
      `grants: ${ROLE_NAMES.runtime}=INSERT,SELECT`,
    );
    expect(lineFor("table public.sessions")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
    );
    expect(lineFor("table public.auth_tokens")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
    );
    expect(lineFor("table public.rate_limits")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE`,
    );
    // Orgs-and-invites stop 3 (migration 0008): memberships gains INSERT and DELETE, organizations INSERT (table-level, as projects:
    // Drizzle's insert names every column, note N341); their UPDATEs are column-level (the column lines below). Organizations has
    // no DELETE (ADR 0014 D11).
    expect(lineFor("table public.organizations")).toContain(
      `grants: ${ROLE_NAMES.runtime}=INSERT,SELECT`,
    );
    expect(lineFor("table public.organizations")).not.toMatch(/DELETE/);
    expect(lineFor("table public.memberships")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
    );
    expect(lineFor("table public.invitations")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,SELECT`,
    );
    expect(lineFor("table public.projects")).toContain(
      `grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
    );
    // Going-public stop 6 (migration 0011): the demo tables are created and read, never changed or deleted by the runtime role. A demo's
    // times come only from their defaults (the column INSERT below), and demo_inbox is read only until the worker writes it (6.3).
    expect(lineFor("table public.demo_organizations")).toMatch(
      new RegExp(`grants: ${ROLE_NAMES.runtime}=SELECT$`),
    );
    expect(lineFor("table public.demo_members")).toMatch(
      new RegExp(`grants: ${ROLE_NAMES.runtime}=INSERT,SELECT$`),
    );
    expect(lineFor("table public.demo_inbox")).toMatch(
      new RegExp(`grants: ${ROLE_NAMES.runtime}=SELECT$`),
    );
    // rate_limits is the one table whose every column changes through its single upsert (migration 0004 says why).
    for (const line of lines().filter(
      (l) => l.startsWith("table public.") && !l.startsWith("table public.rate_limits "),
    )) {
      expect(line, line).not.toMatch(/UPDATE|TRUNCATE|TRIGGER|REFERENCES/);
    }
    for (const line of lines().filter((l) => l.startsWith("table public."))) {
      expect(line, line).not.toMatch(/TRUNCATE|TRIGGER|REFERENCES/);
    }
  });

  it("the immutable-column guard: UPDATE only on the listed columns, and no other column of public carries a privilege", () => {
    const columns = lines().filter((l) => l.startsWith("column public."));
    expect(columns.map((l) => l.split(" owner=")[0])).toEqual([
      "column public.auth_tokens.consumed_at",
      // Migration 0011 (going-public stop 6): a demo row names its organization; both of its times are the database's.
      "column public.demo_organizations.organization_id",
      "column public.invitations.email",
      "column public.invitations.invited_by_user_id",
      "column public.invitations.organization_id",
      "column public.invitations.role",
      "column public.invitations.token_hash",
      "column public.memberships.role",
      "column public.organizations.name",
      "column public.organizations.updated_at",
      "column public.projects.name",
      "column public.projects.updated_at",
      "column public.sessions.idle_expires_at",
      "column public.sessions.last_seen_at",
      "column public.user_credentials.password_changed_at",
      "column public.user_credentials.password_hash",
      "column public.users.email_verified_at",
      // Migration 0009 (orgs-and-invites stop 4b): register adopts an unverified account and replaces its name (N324, the owner's decision).
      "column public.users.name",
      "column public.users.updated_at",
    ]);
    // Every column privilege, exactly. A column-level INSERT names the columns a new row is given, so the others come from
    // their defaults: invitations (migration 0007). Every other column line is an UPDATE only (memberships.role and
    // organizations' name and updated_at among them, migration 0008).
    const EXACT: Record<string, string> = {
      "column public.demo_organizations.organization_id": "INSERT",
      "column public.invitations.email": "INSERT",
      "column public.invitations.invited_by_user_id": "INSERT",
      "column public.invitations.organization_id": "INSERT",
      "column public.invitations.role": "INSERT",
    };
    for (const line of columns) {
      const column = line.split(" owner=")[0]!;
      expect(line, line).toMatch(
        new RegExp(`grants: ${ROLE_NAMES.runtime}=${EXACT[column] ?? "UPDATE"}$`),
      );
    }
    // The columns that must never change for the runtime role are absent from the list.
    const never: Record<string, string[]> = {
      projects: ["id", "organization_id", "created_by_user_id", "created_at"],
      // Never the address or the id: who an account belongs to cannot be rewritten (migrations 0004 and 0009).
      users: ["id", "email", "created_at"],
      sessions: ["id_hash", "user_id", "csrf_token", "created_at", "absolute_expires_at"],
      auth_tokens: ["token_hash", "user_id", "purpose", "expires_at", "created_at"],
      user_credentials: ["user_id"],
      // No privilege of its own at all: the id and both times are the database's (migration 0007).
      invitations: ["id", "created_at", "expires_at"],
      // A membership's role is its one changeable column (migration 0008): never its organization, its person or its dates.
      memberships: ["id", "organization_id", "user_id", "created_at"],
      organizations: ["id", "created_at"],
      // A demo's length is the database's, and its members and messages are never rewritten (migration 0011).
      demo_organizations: ["created_at", "expires_at"],
      demo_members: ["user_id", "organization_id"],
      demo_inbox: ["id", "organization_id", "invitation_id", "link_token", "created_at"],
    };
    for (const [table, immutableColumns] of Object.entries(never)) {
      for (const immutable of immutableColumns) {
        expect(manifestText(), `${table}.${immutable}`).not.toContain(
          `column public.${table}.${immutable} `,
        );
      }
    }
  });

  it("the erasure role appears on exactly two lines: USAGE on schema audit, and SELECT and DELETE on audit.audit_subjects (migration 0005)", () => {
    expect(lines().filter((l) => l.includes(ROLE_NAMES.erasure))).toEqual([
      `partitioned-table audit.audit_subjects owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.erasure}=DELETE,SELECT ${ROLE_NAMES.runtime}=INSERT,SELECT`,
      `schema audit owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.erasure}=USAGE ${ROLE_NAMES.runtime}=USAGE`,
    ]);
  });

  it("the audit schema: exactly the grants of migration 0005, an INSERT on the log that leaves out id and occurred_at, nothing on a partition or a trigger function", () => {
    expect(lines().filter((l) => / audit\.|^schema audit /.test(l))).toEqual([
      ...[
        "action",
        "actor_label",
        "actor_role",
        "actor_type",
        "actor_user_id",
        "correlation_id",
        "metadata",
        "organization_id",
        "target_id",
        "target_type",
      ].map(
        (column) =>
          `column audit.audit_logs.${column} owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=INSERT`,
      ),
      `function audit.refuse_change() owner=${ROLE_NAMES.migration} grants: none`,
      `function audit.refuse_subject_change() owner=${ROLE_NAMES.migration} grants: none`,
      `partitioned-table audit.audit_logs owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=SELECT`,
      `partitioned-table audit.audit_subjects owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.erasure}=DELETE,SELECT ${ROLE_NAMES.runtime}=INSERT,SELECT`,
      `schema audit owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.erasure}=USAGE ${ROLE_NAMES.runtime}=USAGE`,
      // The month partitions that ops migrate creates ahead (stop 3), one line for all of them: nothing granted.
      `table audit.audit_logs_YYYYMM owner=${ROLE_NAMES.migration} grants: none`,
      `table audit.audit_logs_default owner=${ROLE_NAMES.migration} grants: none`,
      `table audit.audit_subjects_YYYYMM owner=${ROLE_NAMES.migration} grants: none`,
      `table audit.audit_subjects_default owner=${ROLE_NAMES.migration} grants: none`,
    ]);
    for (const column of ["id", "occurred_at"]) {
      expect(manifestText(), column).not.toContain(`column audit.audit_logs.${column} `);
    }
  });

  it("an audit month partition is written audit_logs_YYYYMM: two more months fold into the template's line, and a partition with a grant of its own is a line of its own", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      for (const [month, from, to] of [
        ["204001", "2040-01-01", "2040-02-01"],
        ["204002", "2040-02-01", "2040-03-01"],
      ]) {
        await c.query(
          `CREATE TABLE audit.audit_logs_${month} PARTITION OF audit.audit_logs FOR VALUES FROM ('${from} 00:00:00+00') TO ('${to} 00:00:00+00')`,
        );
      }
    });
    const two = compareGrants(manifestText(), await snapshotOf(clone));
    expect(isClean(two), describeDiff(two)).toBe(true); // nine months now, still the one line of the manifest
    // CONTROL: one month granted to the runtime role directly is not hidden by the normalization.
    await asMigration(clone, (c) =>
      c.query(`GRANT SELECT ON audit.audit_logs_204002 TO ${ROLE_NAMES.runtime}`),
    );
    const granted = compareGrants(manifestText(), await snapshotOf(clone));
    expect(granted.notInManifest).toEqual([]);
    // compareGrants lists every pair of a key whose lines differ in number; the granted month is the new one.
    expect(granted.differs).toContainEqual({
      manifest: "(no such line)",
      database: `table audit.audit_logs_YYYYMM owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=SELECT`,
    });
    expect(isClean(granted)).toBe(false);
  });

  it("PUBLIC holds nothing on a schema, table or sequence: it appears only on functions (the known limit of note N83)", () => {
    const withPublic = lines().filter((l) => l.includes("PUBLIC="));
    expect(withPublic.length).toBeGreaterThan(0); // the limit is real and listed, not hidden
    for (const line of withPublic) {
      expect(line, line).toMatch(/^function /);
      expect(line, line).toMatch(/PUBLIC=EXECUTE/);
    }
  });

  it("every object has an owner that is the migration role, except the public schema, which PostgreSQL gives to the database owner", () => {
    for (const line of lines()) {
      const owner = /owner=(\S+)/.exec(line)![1];
      if (line.startsWith("schema public ")) expect(owner).toBe("pg_database_owner");
      else expect(owner, line).toBe(ROLE_NAMES.migration);
    }
  });
});

describe("controls: each kind of difference is seen", SLOW, () => {
  it("a scratch migration that adds a table and grants nothing is reported as in the database and not in the manifest", async () => {
    const clone = await clones.create();
    const scratch = makeScratchFolder();
    try {
      const folder = path.join(scratch.dir, "drizzle");
      cpSync(path.join(path.dirname(MANIFEST_PATH), "drizzle"), folder, { recursive: true });
      writeFileSync(
        path.join(folder, "0099_scratch_no_grant.sql"),
        "CREATE TABLE scratch_no_grant (id int PRIMARY KEY, note text);\n",
      );
      const journalPath = path.join(folder, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: Array<{
          idx: number;
          version: string;
          when: number;
          tag: string;
          breakpoints: boolean;
        }>;
      };
      const last = journal.entries[journal.entries.length - 1]!;
      journal.entries.push({
        idx: last.idx + 1,
        version: last.version,
        when: last.when + 1000,
        tag: "0099_scratch_no_grant",
        breakpoints: true,
      });
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));

      // The real migrate path, on the clone, as the migration role.
      await migrateDatabase({ connectionString: clone.url.migration, migrationsFolder: folder });

      const diff = compareGrants(manifestText(), await snapshotOf(clone));
      expect(isClean(diff)).toBe(false);
      expect(diff.notInManifest).toEqual([
        `table public.scratch_no_grant owner=${ROLE_NAMES.migration} grants: none`,
      ]);
      expect(diff.notInDatabase).toEqual([]);
      expect(diff.differs).toEqual([]);

      // And the missing grant is real: the runtime role cannot read the new table.
      const runtime = await clone.connect();
      try {
        const failure = await refused(() => runtime.query("SELECT 1 FROM scratch_no_grant"));
        expect(failure.code).toBe(PERMISSION_DENIED);
      } finally {
        await runtime.end();
      }
    } finally {
      scratch.remove();
    }
  });

  it("a table that WAS granted but is not in the manifest is still reported: the manifest is edited on purpose", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query("CREATE TABLE reviewed_table (id int PRIMARY KEY)");
      await c.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON reviewed_table TO ${ROLE_NAMES.runtime}`,
      );
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest).toEqual([
      `table public.reviewed_table owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE`,
    ]);
  });

  it("a privilege added by hand is reported as a difference, and so is one taken away", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query(`GRANT TRUNCATE ON pgboss.job TO ${ROLE_NAMES.runtime}`);
      await c.query(`REVOKE DELETE ON pgboss.queue FROM ${ROLE_NAMES.runtime}`);
      await c.query(`GRANT SELECT ON pgboss.version TO ${ROLE_NAMES.erasure}`);
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest).toEqual([]);
    expect(diff.notInDatabase).toEqual([]);
    expect(diff.differs.map((d) => d.database.split(" owner=")[0]).sort()).toEqual([
      "partitioned-table pgboss.job",
      "table pgboss.queue",
      "table pgboss.version",
    ]);
    const job = diff.differs.find((d) => d.database.startsWith("partitioned-table pgboss.job "))!;
    expect(job.database).toContain("DELETE,INSERT,SELECT,TRUNCATE,UPDATE");
    const queue = diff.differs.find((d) => d.database.startsWith("table pgboss.queue "))!;
    expect(queue.database).toContain(`${ROLE_NAMES.runtime}=INSERT,SELECT,UPDATE`);
    const version = diff.differs.find((d) => d.database.startsWith("table pgboss.version "))!;
    expect(version.database).toContain(`${ROLE_NAMES.erasure}=SELECT`);
  });

  it("a grant on a function and on a sequence is seen too, and a dropped object is reported as in the manifest only", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query("CREATE SEQUENCE scratch_seq");
      await c.query(`GRANT USAGE ON SEQUENCE scratch_seq TO ${ROLE_NAMES.runtime}`);
      await c.query("CREATE FUNCTION scratch_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      await c.query("REVOKE EXECUTE ON FUNCTION scratch_fn() FROM PUBLIC");
      await c.query("DROP TABLE pgboss.warning");
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest.sort()).toEqual([
      `function public.scratch_fn() owner=${ROLE_NAMES.migration} grants: none`,
      `sequence public.scratch_seq owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=USAGE`,
    ]);
    expect(diff.notInDatabase).toHaveLength(1);
    expect(diff.notInDatabase[0]).toMatch(/^table pgboss\.warning owner=/);
  });

  it("CONTROL: the clone of an untouched template is clean, so the differences above are the changes and nothing else", async () => {
    const clone = await clones.create();
    expect(isClean(compareGrants(manifestText(), await snapshotOf(clone)))).toBe(true);
  });
});

// Data foundation sub-step 3 (landing row "strengthen the two thinly covered comparison mutations", accepted by
// the owner on 2026-10-26). Before the first real tables, "in the manifest, not in the database" was seen by one
// test and "differs" by one test, so a change to either test could leave a direction unchecked. Each direction
// now has at least two tests that use REAL tables with real grants, one that edits the database and one that
// edits a copy of the manifest, and the mutation proofs show each ignored direction is caught by at least two.
describe(
  "on the real tables, every direction of the comparison is seen at least twice",
  SLOW,
  () => {
    const lineOf = (key: string): string => {
      const line = lineFor(key);
      if (line === undefined) throw new Error(`no manifest line for ${key}`);
      return line;
    };
    /** The manifest text without the lines that start with `key`, and with `extra` lines added. */
    const edited = (options: { drop?: string[]; add?: string[]; replace?: [string, string][] }) => {
      let lines = manifestText().split("\n");
      for (const key of options.drop ?? []) {
        expect(
          lines.some((l) => l.startsWith(`${key} owner=`)),
          `drop ${key}`,
        ).toBe(true);
        lines = lines.filter((l) => !l.startsWith(`${key} owner=`));
      }
      for (const [from, to] of options.replace ?? []) {
        expect(lines.includes(from), `replace ${from}`).toBe(true);
        lines = lines.map((l) => (l === from ? to : l));
      }
      return [...lines, ...(options.add ?? [])].join("\n");
    };
    const actualOf = async () => snapshotOf(await clones.create());

    describe("in the database, not in the manifest (an object whose access nobody reviewed)", () => {
      it("a real table's line removed from a copy of the manifest", async () => {
        const diff = compareGrants(edited({ drop: ["table public.projects"] }), await actualOf());
        expect(diff.notInManifest).toEqual([lineOf("table public.projects")]);
        expect(diff.notInDatabase).toEqual([]);
        expect(diff.differs).toEqual([]);
      });

      it("a real column-privilege line removed from a copy of the manifest", async () => {
        const diff = compareGrants(
          edited({ drop: ["column public.projects.name"] }),
          await actualOf(),
        );
        expect(diff.notInManifest).toEqual([lineOf("column public.projects.name")]);
        expect(diff.notInDatabase).toEqual([]);
        expect(diff.differs).toEqual([]);
      });

      it("a column privilege granted by hand on a column the guard must keep immutable", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) =>
          c.query(`GRANT UPDATE ("organization_id") ON public.projects TO ${ROLE_NAMES.runtime}`),
        );
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        expect(diff.notInManifest).toEqual([
          `column public.projects.organization_id owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=UPDATE`,
        ]);
        expect(diff.notInDatabase).toEqual([]);
      });
    });

    describe("in the manifest, not in the database (a manifest that drifted from the migrations)", () => {
      it("a line for a table that does not exist, added to a copy of the manifest", async () => {
        const ghost = `table public.ghost_table owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=SELECT`;
        const diff = compareGrants(edited({ add: [ghost] }), await actualOf());
        expect(diff.notInDatabase).toEqual([ghost]);
        expect(diff.notInManifest).toEqual([]);
        expect(diff.differs).toEqual([]);
      });

      it("a real table dropped from the clone", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) => c.query("DROP TABLE public.projects"));
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        // The table's line and the two column lines that belonged to it.
        expect(diff.notInDatabase.map((l) => l.split(" owner=")[0]).sort()).toEqual([
          "column public.projects.name",
          "column public.projects.updated_at",
          "table public.projects",
        ]);
        expect(diff.notInManifest).toEqual([]);
      });

      it("the column privilege revoked from the clone", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) =>
          c.query(`REVOKE UPDATE ("name") ON public.projects FROM ${ROLE_NAMES.runtime}`),
        );
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        expect(diff.notInDatabase).toEqual([lineOf("column public.projects.name")]);
        expect(diff.notInManifest).toEqual([]);
        expect(diff.differs).toEqual([]);
      });
    });

    describe("in both, with different privileges (a grant widened or narrowed)", () => {
      it("a real table widened in the clone: DELETE on users", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) =>
          c.query(`GRANT DELETE ON public.users TO ${ROLE_NAMES.runtime}`),
        );
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        expect(diff.differs).toEqual([
          {
            manifest: lineOf("table public.users"),
            database: `table public.users owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
          },
        ]);
        expect(diff.notInManifest).toEqual([]);
        expect(diff.notInDatabase).toEqual([]);
      });

      it("a real table narrowed in the clone: DELETE taken from projects", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) =>
          c.query(`REVOKE DELETE ON public.projects FROM ${ROLE_NAMES.runtime}`),
        );
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        expect(diff.differs.map((d) => d.database)).toEqual([
          `table public.projects owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=INSERT,SELECT`,
        ]);
        expect(diff.notInManifest).toEqual([]);
        expect(diff.notInDatabase).toEqual([]);
      });

      it("a column privilege widened in the clone: INSERT added next to UPDATE on projects.name", async () => {
        const clone = await clones.create();
        await asMigration(clone, (c) =>
          c.query(`GRANT INSERT ("name") ON public.projects TO ${ROLE_NAMES.runtime}`),
        );
        const diff = compareGrants(manifestText(), await snapshotOf(clone));
        expect(diff.differs.map((d) => d.database)).toEqual([
          `column public.projects.name owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=INSERT,UPDATE`,
        ]);
      });

      it("a stale line in a copy of the manifest: users listed without INSERT", async () => {
        const stale = lineOf("table public.users").replace("INSERT,SELECT", "SELECT");
        const diff = compareGrants(
          edited({ replace: [[lineOf("table public.users"), stale]] }),
          await actualOf(),
        );
        expect(diff.differs).toEqual([{ manifest: stale, database: lineOf("table public.users") }]);
        expect(diff.notInManifest).toEqual([]);
        expect(diff.notInDatabase).toEqual([]);
      });
    });
  },
);

// Auth step, stop 1a (ADR 0013): the same comparison on the NEW tables, in both directions, so the access of the auth
// tables is reviewed by the manifest test like the first four. Each test edits the database or a copy of the manifest.
describe("the auth tables are in the manifest comparison, in both directions", SLOW, () => {
  const lineOf = (key: string): string => {
    const line = lineFor(key);
    if (line === undefined) throw new Error(`no manifest line for ${key}`);
    return line;
  };

  it("a column privilege widened on sessions (UPDATE on user_id) is in the database and not in the manifest", async () => {
    const clone = await clones.create();
    await asMigration(clone, (c) =>
      c.query(`GRANT UPDATE ("user_id") ON public.sessions TO ${ROLE_NAMES.runtime}`),
    );
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest).toEqual([
      `column public.sessions.user_id owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=UPDATE`,
    ]);
    expect(diff.notInDatabase).toEqual([]);
    expect(diff.differs).toEqual([]);
  });

  it("a table widened: DELETE on user_credentials shows as a difference", async () => {
    const clone = await clones.create();
    await asMigration(clone, (c) =>
      c.query(`GRANT DELETE ON public.user_credentials TO ${ROLE_NAMES.runtime}`),
    );
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.differs).toEqual([
      {
        manifest: lineOf("table public.user_credentials"),
        database: `table public.user_credentials owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT`,
      },
    ]);
    expect(diff.notInManifest).toEqual([]);
    expect(diff.notInDatabase).toEqual([]);
  });

  it("a column privilege taken away (UPDATE on auth_tokens.consumed_at) is in the manifest and not in the database", async () => {
    const clone = await clones.create();
    await asMigration(clone, (c) =>
      c.query(`REVOKE UPDATE ("consumed_at") ON public.auth_tokens FROM ${ROLE_NAMES.runtime}`),
    );
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInDatabase).toEqual([lineOf("column public.auth_tokens.consumed_at")]);
    expect(diff.notInManifest).toEqual([]);
    expect(diff.differs).toEqual([]);
  });

  it("an auth table's line removed from a copy of the manifest is in the database and not in the manifest", async () => {
    const copy = manifestText()
      .split("\n")
      .filter((line) => !line.startsWith("table public.rate_limits owner="))
      .join("\n");
    const diff = compareGrants(copy, await snapshotOf(await clones.create()));
    expect(diff.notInManifest).toEqual([lineOf("table public.rate_limits")]);
    expect(diff.notInDatabase).toEqual([]);
  });

  it("the erasure role holds nothing on the auth tables, and PUBLIC holds nothing on them (checked in the database, not in the file)", async () => {
    const clone = await clones.create();
    const admin = await clone.connect("admin");
    try {
      for (const table of ["user_credentials", "sessions", "auth_tokens", "rate_limits", "users"]) {
        const { rows } = await admin.query(
          `SELECT has_table_privilege($1, 'public.${table}', 'SELECT') AS erasure_select,
                  has_any_column_privilege($1, 'public.${table}', 'SELECT,INSERT,UPDATE,REFERENCES') AS erasure_any,
                  has_table_privilege('public', 'public.${table}', 'SELECT') AS public_select`,
          [ROLE_NAMES.erasure],
        );
        expect(rows[0], table).toEqual({
          erasure_select: false,
          erasure_any: false,
          public_select: false,
        });
      }
    } finally {
      await admin.end();
    }
  });
});
