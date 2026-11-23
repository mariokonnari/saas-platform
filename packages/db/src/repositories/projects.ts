import { and, asc, eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded } from "../data-error.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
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
// If the event cannot be written the write fails with it (rule 3). The three are guarded: a failure leaves as a
// DataError with the operation and the SQLSTATE only.

export interface ProjectsScope {
  /** The organization and the creator come from the context. The input holds the name and nothing else. */
  create(input: { name: ProjectName }, audit: AuditRequest): Promise<Project>;
  get(id: string): Promise<Project | null>;
  list(): Promise<Project[]>;
  /** Sets `updated_at` explicitly: nothing refreshes it (no trigger), and the role may write the column. */
  rename(id: string, name: ProjectName, audit: AuditRequest): Promise<Project | null>;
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

export function projectsRepository(tx: Tx, context: VerifiedContext): ProjectsScope {
  const organizationId = context.organizationId;
  /** The one predicate of every statement that targets a row: this organization, then this id. */
  const mine = (id: string) =>
    and(eq(projects.organizationId, organizationId), eq(projects.id, id));

  return {
    create({ name }, audit) {
      return dataGuarded("projects.create", async () => {
        const [row] = await tx
          .insert(projects)
          .values({ organizationId, name, createdByUserId: context.userId })
          .returning(columns);
        await recordEvent(
          tx,
          context,
          { action: "project.created", targetId: row!.id, metadata: {} },
          audit,
        );
        return row!;
      });
    },

    async get(id) {
      if (!isUuid(id)) return null;
      const [row] = await tx.select(columns).from(projects).where(mine(id));
      return row ?? null;
    },

    async list() {
      return tx
        .select(columns)
        .from(projects)
        .where(eq(projects.organizationId, organizationId))
        .orderBy(asc(projects.createdAt), asc(projects.id));
    },

    rename(id, name, audit) {
      return dataGuarded("projects.rename", async () => {
        if (!isUuid(id)) return null;
        const [row] = await tx
          .update(projects)
          .set({ name, updatedAt: new Date() })
          .where(mine(id))
          .returning(columns);
        if (row === undefined) return null;
        await recordEvent(
          tx,
          context,
          { action: "project.renamed", targetId: row.id, metadata: {} },
          audit,
        );
        return row;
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
