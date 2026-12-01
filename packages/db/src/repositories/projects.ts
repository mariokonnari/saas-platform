import { and, asc, eq, sql } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded, isUniqueViolationOf } from "../data-error.js";
import { isUuid } from "../guards.js";
import { inSavepoint, type Tx } from "../handle.js";
import type { Project, ProjectName } from "../models.js";
import { projects } from "../schema/tables.js";
import { recordEvent, type AuditRequest } from "./audit.js";

// Projects of ONE organization: the one the verified context names. Read this file top to bottom for one rule:
// there is no organization parameter anywhere, and every statement that reads, changes or deletes a row is
// restricted by `organizationId` first, taken from the context when the repository was built. A project id that
// belongs to another organization is therefore "no row", the same as an id that does not exist (ADR 0011 rule 6,
// "nested resource ids are looked up with both ids").
//
// The column-level UPDATE grant of migration 0002 is the second lock: even a bug here could not move a project to
// another organization or change its creator, because the runtime role may update only `name` and `updated_at`.
//
// The three writes are AUDITED (ADR 0010, the owner's decision D4, audit foundation stop 4): each takes a REQUIRED
// `AuditRequest` (leaving it out is a type error, test/audit-writer-types.test.ts) and records `project.created`,
// `project.renamed` or `project.deleted` in the SAME transaction, ids only: the project is the target and no name is
// ever recorded (rule 14). A write that changes no row (an id of another organization, a malformed id) records nothing.
// If the event cannot be written the write fails with it (rule 3).
//
// EVERY function is guarded (projects step, stop 2: `get` and `list` were the last two of the frozen pending list): a
// failure leaves as a DataError with the operation and the SQLSTATE only.
//
// THE CLOCK (ADR 0015 D2 = A; register row 33): a rename sets `updated_at` to the database's `now()` through the `sql`
// tag, the clock `created_at` defaults to, so one row never holds two clocks and no API instance's skew reaches it.
// The `sql` tag is used for that one fragment and nothing else; the statement is the query builder.
//
// THE NAME (ADR 0015, `409 project_name_taken`): a name is unique per organization, CASE-SENSITIVELY ("Alpha" and "alpha"
// may both exist; a stated limit, note N120). The database decides it (`projects_organization_id_name_unique`), so two
// writes at once cannot both pass a check: the second waits for the first and is then refused. A unique violation of
// exactly that constraint is a RESULT, `{ ok: false, reason: "project_name_taken" }`, not an error; any other failure
// stays a DataError. The one statement that can collide runs in a SAVEPOINT (`inSavepoint`, handle.ts; the owner's
// decision at this stop): its failure is rolled back to the savepoint, so the caller's transaction is NOT aborted, the
// statements after it run, and the COMMIT is a real commit (the hardening step's landing row, a COMMIT answered as
// ROLLBACK, stays a bug to catch and never becomes this path). The event is recorded only after the savepoint succeeded,
// so a refused write records nothing.

/** The unique constraint on (organization_id, name) of schema/tables.ts: the only 23505 mapped to a result. */
const NAME_UNIQUE = "projects_organization_id_name_unique";

/** A name another project of this organization holds (compared exactly, case included). */
export type ProjectNameTaken = { ok: false; reason: "project_name_taken" };
export type ProjectCreate = { ok: true; project: Project } | ProjectNameTaken;
/** `not_found`: no project with this id in this organization (an id of another organization is the same as an id of nobody). */
export type ProjectRename =
  { ok: true; project: Project } | ProjectNameTaken | { ok: false; reason: "not_found" };

export interface ProjectsScope {
  /** The organization and the creator come from the context. The input holds the name and nothing else. */
  create(input: { name: ProjectName }, audit: AuditRequest): Promise<ProjectCreate>;
  get(id: string): Promise<Project | null>;
  list(): Promise<Project[]>;
  /** Sets `updated_at` to the database's `now()`: nothing else refreshes it (no trigger), and the role may write the column. */
  rename(id: string, name: ProjectName, audit: AuditRequest): Promise<ProjectRename>;
  /** True when a row of this organization was deleted. */
  remove(id: string, audit: AuditRequest): Promise<boolean>;
}

const columns = {
  id: projects.id,
  organizationId: projects.organizationId,
  name: projects.name,
  createdByUserId: projects.createdByUserId,
  createdAt: projects.createdAt,
  updatedAt: projects.updatedAt,
};

const NAME_TAKEN: ProjectNameTaken = Object.freeze({ ok: false, reason: "project_name_taken" });
const NOT_FOUND: ProjectRename = Object.freeze({ ok: false, reason: "not_found" });

/**
 * Runs the one statement that can collide on the name inside a savepoint of `tx`; that collision, and only it, becomes
 * `NAME_TAKEN`, with the transaction still usable. Anything else is rethrown after the rollback to the savepoint.
 */
async function unlessNameTaken<T>(
  tx: Tx,
  run: (savepoint: Tx) => Promise<T>,
): Promise<T | ProjectNameTaken> {
  try {
    return await inSavepoint(tx, run);
  } catch (error) {
    if (isUniqueViolationOf(error, NAME_UNIQUE)) return NAME_TAKEN;
    throw error;
  }
}

export function projectsRepository(tx: Tx, context: VerifiedContext): ProjectsScope {
  const organizationId = context.organizationId;
  /** The one predicate of every statement that targets a row: this organization, then this id. */
  const mine = (id: string) =>
    and(eq(projects.organizationId, organizationId), eq(projects.id, id));

  return {
    create({ name }, audit) {
      return dataGuarded("projects.create", async (): Promise<ProjectCreate> => {
        const inserted = await unlessNameTaken(tx, (savepoint) =>
          savepoint
            .insert(projects)
            .values({ organizationId, name, createdByUserId: context.userId })
            .returning(columns),
        );
        if (!Array.isArray(inserted)) return inserted;
        const row = inserted[0]!;
        await recordEvent(
          tx,
          context,
          { action: "project.created", targetId: row.id, metadata: {} },
          audit,
        );
        return { ok: true, project: row };
      });
    },

    get(id) {
      return dataGuarded("projects.get", async () => {
        if (!isUuid(id)) return null;
        const [row] = await tx.select(columns).from(projects).where(mine(id));
        return row ?? null;
      });
    },

    list() {
      return dataGuarded("projects.list", () =>
        tx
          .select(columns)
          .from(projects)
          .where(eq(projects.organizationId, organizationId))
          .orderBy(asc(projects.createdAt), asc(projects.id)),
      );
    },

    rename(id, name, audit) {
      return dataGuarded("projects.rename", async (): Promise<ProjectRename> => {
        if (!isUuid(id)) return NOT_FOUND;
        const updated = await unlessNameTaken(tx, (savepoint) =>
          savepoint
            .update(projects)
            .set({ name, updatedAt: sql`now()` })
            .where(mine(id))
            .returning(columns),
        );
        if (!Array.isArray(updated)) return updated;
        const row = updated[0];
        if (row === undefined) return NOT_FOUND;
        await recordEvent(
          tx,
          context,
          { action: "project.renamed", targetId: row.id, metadata: {} },
          audit,
        );
        return { ok: true, project: row };
      });
    },

    remove(id, audit) {
      return dataGuarded("projects.remove", async () => {
        if (!isUuid(id)) return false;
        // Record BEFORE the delete (ADR 0014 D7): the writer checks that the target is a project of this organization,
        // so the row must still be there. The row is locked first, so nothing deletes it between the event and the
        // DELETE; the locks are taken in the order projects, then audit_logs and audit_subjects, as before the reorder.
        const found = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(mine(id))
          .for("update");
        if (found.length !== 1) return false;
        await recordEvent(
          tx,
          context,
          { action: "project.deleted", targetId: found[0]!.id, metadata: {} },
          audit,
        );
        const rows = await tx.delete(projects).where(mine(id)).returning({ id: projects.id });
        if (rows.length !== 1) throw new DataError("projects.remove", "UNKNOWN");
        return true;
      });
    },
  };
}
