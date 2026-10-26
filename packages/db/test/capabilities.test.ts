import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/index.js";
import {
  spikeOrganizations,
  spikeProjects,
  spikeTaskNotes,
  spikeTasks,
  spikeUsersCitext,
  spikeUsersLower,
} from "../spike/schema.js";
import { dumpCatalog } from "./support/catalog.js";
import { trackThrowawayDatabases, type ThrowawayDatabase } from "./support/database.js";
import {
  listFiles,
  makeScratchFolder,
  pendingMigrations,
  runKit,
  spikeMigrations,
  spikeSchema,
  writeConfig,
} from "./support/kit.js";

// Runnable spike, sub-step C: what the ADRs rely on Drizzle and PostgreSQL to do (assumptions 12 and 16;
// checklist S4 and S5). Every capability has a positive case and a negative case, and every negative case
// is paired with a CONTROL: a deliberately weaker variant, built only inside the throwaway database, that
// must let the bad row through. A rejection means nothing unless the same test can see an acceptance.
// Real PostgreSQL, a throwaway database, no sleeps. The database tests fail loudly when it is down.

const SLOW = { timeout: 180_000 };

interface PgFailure {
  code: string | undefined;
  constraint: string | undefined;
  message: string;
}

/** The PostgreSQL error behind whatever Drizzle wrapped it in. */
function pgFailure(error: unknown): PgFailure {
  let current = error as { cause?: unknown; code?: string; constraint?: string; message?: string };
  while (current?.cause) current = current.cause as typeof current;
  return {
    code: current?.code,
    constraint: current?.constraint,
    message: String(current?.message),
  };
}

/** Runs a query that the database must refuse, and returns why it did. Fails if the row was accepted. */
async function refused(query: PromiseLike<unknown>): Promise<PgFailure> {
  try {
    await query;
  } catch (error) {
    return pgFailure(error);
  }
  throw new Error("The database accepted a row it should have refused.");
}

const FOREIGN_KEY_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";

const databases = trackThrowawayDatabases();
let database: ThrowawayDatabase;
let pool: pg.Pool;
let db: NodePgDatabase;

beforeAll(async () => {
  database = await databases.create();
  await runMigrations({ connectionString: database.url, migrationsFolder: spikeMigrations });
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle({ client: pool });
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await databases.finish();
}, 120_000);

let counter = 0;
const fresh = (prefix: string) =>
  `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;

async function newOrganization() {
  const [row] = await db
    .insert(spikeOrganizations)
    .values({ name: fresh("org") })
    .returning();
  return row!;
}
async function newProject(organizationId: string, name: string = fresh("project")) {
  const [row] = await db.insert(spikeProjects).values({ organizationId, name }).returning();
  return row!;
}
async function newTask(organizationId: string, projectId: string, title: string = fresh("task")) {
  const [row] = await db
    .insert(spikeTasks)
    .values({ organizationId, projectId, title })
    .returning();
  return row!;
}

describe("1. composite foreign key (organization_id, id) rejects a cross-organization reference", () => {
  it("accepts a task whose project is in the same organization", async () => {
    const org = await newOrganization();
    const project = await newProject(org.id);
    const task = await newTask(org.id, project.id);
    expect(task.projectId).toBe(project.id);
  });

  it("accepts a note whose task is in the same organization (nested resources, two levels)", async () => {
    const org = await newOrganization();
    const task = await newTask(org.id, (await newProject(org.id)).id);
    const [note] = await db
      .insert(spikeTaskNotes)
      .values({ organizationId: org.id, taskId: task.id, body: "hello" })
      .returning();
    expect(note!.taskId).toBe(task.id);
  });

  it("rejects a task of organization B that points at a project of organization A", async () => {
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const projectOfA = await newProject(orgA.id);
    const failure = await refused(
      db
        .insert(spikeTasks)
        .values({ organizationId: orgB.id, projectId: projectOfA.id, title: "x" }),
    );
    expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(failure.constraint).toBe("spike_tasks_project_fk");
  });

  it("rejects a task of organization A that points at a project of organization B", async () => {
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const projectOfB = await newProject(orgB.id);
    const failure = await refused(
      db
        .insert(spikeTasks)
        .values({ organizationId: orgA.id, projectId: projectOfB.id, title: "x" }),
    );
    expect(failure.constraint).toBe("spike_tasks_project_fk");
  });

  it("rejects a note of organization B that points at a task of organization A", async () => {
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const taskOfA = await newTask(orgA.id, (await newProject(orgA.id)).id);
    const failure = await refused(
      db.insert(spikeTaskNotes).values({ organizationId: orgB.id, taskId: taskOfA.id, body: "x" }),
    );
    expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(failure.constraint).toBe("spike_task_notes_task_fk");
  });

  it("rejects moving an existing task to another organization (an UPDATE, not only an INSERT)", async () => {
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const task = await newTask(orgA.id, (await newProject(orgA.id)).id);
    const failure = await refused(
      db.update(spikeTasks).set({ organizationId: orgB.id }).where(eq(spikeTasks.id, task.id)),
    );
    expect(failure.constraint).toBe("spike_tasks_project_fk");
  });

  it("CONTROL: a plain single-column foreign key lets the same cross-organization row through", async () => {
    await pool.query(
      "CREATE TABLE ctl_plain_fk_tasks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL REFERENCES spike_projects (id))",
    );
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const projectOfA = await newProject(orgA.id);
    const inserted = await pool.query(
      "INSERT INTO ctl_plain_fk_tasks (organization_id, project_id) VALUES ($1, $2) RETURNING id",
      [orgB.id, projectOfA.id],
    );
    expect(inserted.rowCount).toBe(1); // the leak the composite key prevents
  });

  it("the generated migration creates the parent's UNIQUE before the child's foreign key (finding 16a)", () => {
    const migration = readFileSync(
      path.join(spikeMigrations, "0002_spike_constraints.sql"),
      "utf8",
    );
    const parentUnique = migration.indexOf('CONSTRAINT "spike_tasks_organization_id_id_unique"');
    const childForeignKey = migration.indexOf('ADD CONSTRAINT "spike_task_notes_task_fk"');
    expect(parentUnique).toBeGreaterThan(-1);
    expect(childForeignKey).toBeGreaterThan(parentUnique);
  });
});

describe("2. CHECK constraint", () => {
  it("accepts a valid value", async () => {
    const org = await newOrganization();
    const project = await newProject(org.id);
    const [row] = await db
      .insert(spikeTasks)
      .values({ organizationId: org.id, projectId: project.id, title: fresh("t"), status: "done" })
      .returning();
    expect(row!.status).toBe("done");
  });

  it("rejects an invalid value on INSERT and on UPDATE", async () => {
    const org = await newOrganization();
    const project = await newProject(org.id);
    const insert = await refused(
      db.insert(spikeTasks).values({
        organizationId: org.id,
        projectId: project.id,
        title: fresh("t"),
        status: "blocked",
      }),
    );
    expect(insert.code).toBe(CHECK_VIOLATION);
    expect(insert.constraint).toBe("spike_tasks_status_check");

    const task = await newTask(org.id, project.id);
    const update = await refused(
      db.update(spikeTasks).set({ status: "blocked" }).where(eq(spikeTasks.id, task.id)),
    );
    expect(update.constraint).toBe("spike_tasks_status_check");
  });

  it("CONTROL: the same column without the CHECK accepts the invalid value", async () => {
    await pool.query("CREATE TABLE ctl_no_check (status text NOT NULL)");
    const inserted = await pool.query("INSERT INTO ctl_no_check (status) VALUES ('blocked')");
    expect(inserted.rowCount).toBe(1);
  });
});

describe("3. per-organization unique constraint", () => {
  it("allows the same project name in two organizations", async () => {
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    const name = fresh("shared-name");
    await newProject(orgA.id, name);
    const inB = await newProject(orgB.id, name);
    expect(inB.name).toBe(name);
  });

  it("rejects the same project name twice inside one organization", async () => {
    const org = await newOrganization();
    const name = fresh("dup");
    await newProject(org.id, name);
    const failure = await refused(
      db.insert(spikeProjects).values({ organizationId: org.id, name }),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.constraint).toBe("spike_projects_organization_id_name_unique");
  });

  it("CONTROL: a globally unique name rejects the same name in two organizations (the mistake ADR 0001 rule 4 forbids)", async () => {
    await pool.query(
      "CREATE TABLE ctl_global_unique (organization_id uuid NOT NULL, name text NOT NULL UNIQUE)",
    );
    const orgA = await newOrganization();
    const orgB = await newOrganization();
    await pool.query("INSERT INTO ctl_global_unique VALUES ($1, 'same')", [orgA.id]);
    const failure = await refused(
      pool.query("INSERT INTO ctl_global_unique VALUES ($1, 'same')", [orgB.id]),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
  });
});

describe("4. partial unique index, written with sql (finding 16c)", () => {
  async function projectWithOpenTask(title: string) {
    const org = await newOrganization();
    const project = await newProject(org.id);
    const task = await newTask(org.id, project.id, title);
    return { org, project, task };
  }

  it("rejects a second OPEN task with the same title in the same project", async () => {
    const { org, project } = await projectWithOpenTask("same");
    const failure = await refused(
      db
        .insert(spikeTasks)
        .values({ organizationId: org.id, projectId: project.id, title: "same" }),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.constraint).toBe("spike_tasks_open_title_unique");
  });

  it("allows the same title once the first task is done, and in another project", async () => {
    const { org, project, task } = await projectWithOpenTask("again");
    await db.update(spikeTasks).set({ status: "done" }).where(eq(spikeTasks.id, task.id));
    const reopened = await newTask(org.id, project.id, "again");
    expect(reopened.status).toBe("open");

    const otherProject = await newProject(org.id);
    const inOther = await newTask(org.id, otherProject.id, "again");
    expect(inOther.projectId).toBe(otherProject.id);
  });

  it("CONTROL: a plain (not partial) unique index would also reject the finished duplicate", async () => {
    await pool.query(
      "CREATE TABLE ctl_full_unique (title text NOT NULL, status text NOT NULL); CREATE UNIQUE INDEX ctl_full_unique_title ON ctl_full_unique (title)",
    );
    await pool.query("INSERT INTO ctl_full_unique VALUES ('x', 'done')");
    const failure = await refused(pool.query("INSERT INTO ctl_full_unique VALUES ('x', 'open')"));
    expect(failure.code).toBe(UNIQUE_VIOLATION);
  });

  it("is written with the sql template, and the generated migration holds a literal predicate", () => {
    expect(readFileSync(spikeSchema, "utf8")).toContain(".where(sql`${table.status} = 'open'`)");
    const migration = readFileSync(
      path.join(spikeMigrations, "0002_spike_constraints.sql"),
      "utf8",
    );
    expect(migration).toContain(`WHERE "spike_tasks"."status" = 'open';`);
  });

  it("NEGATIVE: the same predicate written with eq() generates a parameter placeholder, which PostgreSQL refuses", async () => {
    const scratch = makeScratchFolder();
    try {
      const original = readFileSync(spikeSchema, "utf8");
      const edited = original
        .replace('import { sql } from "drizzle-orm";', 'import { eq, sql } from "drizzle-orm";')
        .replace(".where(sql`${table.status} = 'open'`)", '.where(eq(table.status, "open"))');
      expect(edited).not.toBe(original);
      const schema = path.join(scratch.dir, "schema.ts");
      writeFileSync(schema, edited);
      const out = path.join(scratch.dir, "drizzle");
      cpSync(spikeMigrations, out, { recursive: true });
      const before = listFiles(out);
      await runKit(["generate", "--config", writeConfig(scratch.dir, { schema, out })]);
      const created = listFiles(out).find(
        (file) => !before.includes(file) && file.endsWith(".sql"),
      );
      expect(created).toBeDefined();
      const generated = readFileSync(path.join(out, created!), "utf8");
      expect(generated).toContain(`WHERE "spike_tasks"."status" = $1`);

      const statement = generated.split("--> statement-breakpoint").pop()!.trim().replace(/;$/, "");
      const failure = await refused(pool.query(statement));
      expect(failure.code).toBe("42P02"); // undefined_parameter: there is no $1 in DDL
    } finally {
      scratch.remove();
    }
  });
});

describe("5a. case-insensitive email, way 1: a unique index on lower(email)", () => {
  const users = spikeUsersLower;

  it("rejects the same address in another case, and keeps the case it was given", async () => {
    const email = `Ann.${fresh("a")}@Example.com`;
    await db.insert(users).values({ email, name: "first" });
    const failure = await refused(
      db.insert(users).values({ email: email.toUpperCase(), name: "second" }),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.constraint).toBe("spike_users_lower_email_unique");
    const [stored] = await db
      .select()
      .from(users)
      .where(eq(sql`lower(${users.email})`, email.toLowerCase()));
    expect(stored!.email).toBe(email);
  });

  it("accepts a different address", async () => {
    const [row] = await db
      .insert(users)
      .values({ email: `other.${fresh("o")}@example.com`, name: "ok" })
      .returning();
    expect(row!.name).toBe("ok");
  });

  it("PITFALL: a plain equality lookup is case-sensitive, so it must be written as lower(email) = lower(input)", async () => {
    const email = `Pit.${fresh("p")}@Example.com`;
    await db.insert(users).values({ email, name: "pitfall" });
    const plain = await db.select().from(users).where(eq(users.email, email.toUpperCase()));
    expect(plain).toHaveLength(0);
    const normalised = await db
      .select()
      .from(users)
      .where(eq(sql`lower(${users.email})`, sql`lower(${email.toUpperCase()})`));
    expect(normalised).toHaveLength(1);
  });

  describe("insert-or-update by email with onConflict", () => {
    it("onConflictDoUpdate cannot take an expression as its target: Drizzle throws inside its own code", async () => {
      const email = `up.${fresh("u")}@example.com`;
      await db.insert(users).values({ email, name: "first" });
      // Drizzle fails while it builds the statement, so the whole expression goes inside the assertion.
      await expect(
        (async () => {
          await db
            .insert(users)
            .values({ email: email.toUpperCase(), name: "second" })
            .onConflictDoUpdate({
              target: sql`lower(${users.email})` as never,
              set: { name: "second" },
            });
        })(),
      ).rejects.toThrow(TypeError);
    });

    it("onConflictDoUpdate on the plain column fails in PostgreSQL: no unique constraint matches (42P10)", async () => {
      const email = `up.${fresh("u")}@example.com`;
      await db.insert(users).values({ email, name: "first" });
      const failure = await refused(
        db
          .insert(users)
          .values({ email: email.toUpperCase(), name: "second" })
          .onConflictDoUpdate({ target: users.email, set: { name: "second" } }),
      );
      expect(failure.code).toBe("42P10");
    });

    it("onConflictDoNothing() with no target works, for any unique conflict", async () => {
      const email = `nothing.${fresh("n")}@example.com`;
      await db.insert(users).values({ email, name: "first" });
      const rows = await db
        .insert(users)
        .values({ email: email.toUpperCase(), name: "second" })
        .onConflictDoNothing()
        .returning();
      expect(rows).toEqual([]);
    });

    it("an upsert needs raw sql inside the data layer: ON CONFLICT (lower(email)) DO UPDATE", async () => {
      const email = `raw.${fresh("r")}@Example.com`;
      await db.insert(users).values({ email, name: "first" });
      const result = await db.execute(
        sql`insert into spike_users_lower (email, name) values (${email.toUpperCase()}, ${"second"})
            on conflict (lower(email)) do update set name = excluded.name
            returning email, name`,
      );
      expect(result.rows).toEqual([{ email, name: "second" }]); // updated, and the stored case is kept
      const count = await db
        .select()
        .from(users)
        .where(eq(sql`lower(${users.email})`, email.toLowerCase()));
      expect(count).toHaveLength(1);
    });
  });
});

describe("5b. case-insensitive email, way 2: the citext extension", () => {
  const users = spikeUsersCitext;

  it("rejects the same address in another case, and keeps the case it was given", async () => {
    const email = `Bob.${fresh("b")}@Example.com`;
    await db.insert(users).values({ email, name: "first" });
    const failure = await refused(
      db.insert(users).values({ email: email.toUpperCase(), name: "second" }),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.constraint).toBe("spike_users_citext_email_unique");
    const [stored] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
    expect(stored!.email).toBe(email);
  });

  it("accepts a different address", async () => {
    const [row] = await db
      .insert(users)
      .values({ email: `other.${fresh("o")}@example.com`, name: "ok" })
      .returning();
    expect(row!.name).toBe("ok");
  });

  it("a plain equality lookup is already case-insensitive (no pitfall)", async () => {
    const email = `Pit.${fresh("p")}@Example.com`;
    await db.insert(users).values({ email, name: "pitfall" });
    expect(await db.select().from(users).where(eq(users.email, email.toUpperCase()))).toHaveLength(
      1,
    );
  });

  it("onConflictDoUpdate by email works with an ordinary column target", async () => {
    const email = `up.${fresh("u")}@Example.com`;
    const [first] = await db.insert(users).values({ email, name: "first" }).returning();
    const [second] = await db
      .insert(users)
      .values({ email: email.toUpperCase(), name: "second" })
      .onConflictDoUpdate({ target: users.email, set: { name: "second" } })
      .returning();
    expect(second!.id).toBe(first!.id);
    expect(second!.name).toBe("second");
    expect(second!.email).toBe(email); // the stored case is kept
    const matching = await db
      .select()
      .from(users)
      .where(and(eq(users.email, email)));
    expect(matching).toHaveLength(1);
  });

  it("CONTROL: the same column as plain text is case-sensitive, so the duplicate gets in", async () => {
    await pool.query("CREATE TABLE ctl_text_email (email text NOT NULL UNIQUE)");
    await pool.query("INSERT INTO ctl_text_email VALUES ('Cy@Example.com')");
    const inserted = await pool.query("INSERT INTO ctl_text_email VALUES ('cy@example.com')");
    expect(inserted.rowCount).toBe(1);
  });
});

describe("drift, both prongs, for the partial index and both email designs (S5, S6)", SLOW, () => {
  it("prong 1: generate has nothing to add for the constraints, the partial index, lower(email) and citext", async () => {
    const check = await pendingMigrations();
    expect(check.output).toContain("No schema changes, nothing to migrate");
    expect(check.pending).toEqual([]);
  });

  it("prong 2: a freshly migrated database holds each object, exactly as the reviewed catalog says", async () => {
    // A database of its own: the one above also holds the ctl_* control tables of the tests.
    const clean = await databases.create();
    await runMigrations({ connectionString: clean.url, migrationsFolder: spikeMigrations });
    const client = await clean.connect();
    try {
      const dump = await dumpCatalog(client);
      for (const expected of [
        "extension citext",
        "column email citext NOT NULL",
        "constraint spike_users_citext_email_unique UNIQUE (email)",
        "btree (lower(email))",
        "WHERE (status = 'open'::text)",
        "FOREIGN KEY (organization_id, project_id) REFERENCES spike_projects(organization_id, id)",
        "FOREIGN KEY (organization_id, task_id) REFERENCES spike_tasks(organization_id, id)",
        "CHECK ((status = ANY (ARRAY['open'::text, 'done'::text])))",
        "UNIQUE (organization_id, name)",
      ]) {
        expect(dump, expected).toContain(expected);
      }
      expect(dump).toBe(
        readFileSync(path.join(spikeMigrations, "..", "expected-catalog.txt"), "utf8"),
      );
    } finally {
      await client.end();
    }
  });

  it("negative control, prong 1: a changed index predicate without a migration is detected", async () => {
    const scratch = makeScratchFolder();
    try {
      const original = readFileSync(spikeSchema, "utf8");
      const edited = original.replace(
        ".where(sql`${table.status} = 'open'`)",
        ".where(sql`${table.status} = 'done'`)",
      );
      expect(edited).not.toBe(original);
      const schema = path.join(scratch.dir, "schema.ts");
      writeFileSync(schema, edited);
      const check = await pendingMigrations(schema);
      expect(check.pending.some((file) => file.endsWith(".sql"))).toBe(true);
    } finally {
      scratch.remove();
    }
  });

  it("negative control, prong 2: a migration whose partial index lost its WHERE no longer matches, and generate cannot see it", async () => {
    const scratch = makeScratchFolder();
    const copyDatabase = await databases.create();
    try {
      const copy = path.join(scratch.dir, "drizzle");
      cpSync(spikeMigrations, copy, { recursive: true });
      const file = path.join(copy, "0002_spike_constraints.sql");
      const original = readFileSync(file, "utf8");
      const edited = original.replace(` WHERE "spike_tasks"."status" = 'open'`, "");
      expect(edited).not.toBe(original);
      writeFileSync(file, edited);

      await runMigrations({ connectionString: copyDatabase.url, migrationsFolder: copy });
      const client = await copyDatabase.connect();
      try {
        const dump = await dumpCatalog(client);
        expect(dump).not.toContain("WHERE (status = 'open'::text)");
        expect(dump).not.toBe(
          readFileSync(path.join(spikeMigrations, "..", "expected-catalog.txt"), "utf8"),
        );
      } finally {
        await client.end();
      }
      expect((await pendingMigrations(spikeSchema, copy)).pending).toEqual([]); // prong 1 is blind to it
    } finally {
      scratch.remove();
    }
  });

  it("negative control: without the hand-written CREATE EXTENSION migration, the citext table cannot be created", async () => {
    const scratch = makeScratchFolder();
    const copyDatabase = await databases.create();
    try {
      const copy = path.join(scratch.dir, "drizzle");
      cpSync(spikeMigrations, copy, { recursive: true });
      const file = path.join(copy, "0003_citext_extension.sql");
      writeFileSync(file, "-- the extension migration was emptied\n");
      const failure = await refused(
        runMigrations({ connectionString: copyDatabase.url, migrationsFolder: copy }),
      );
      expect(failure.code).toBe("42704"); // undefined_object: type "citext" does not exist
      expect((await pendingMigrations(spikeSchema, copy)).pending).toEqual([]); // generate never noticed
    } finally {
      scratch.remove();
    }
  });
});
