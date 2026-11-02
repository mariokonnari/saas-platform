import { and, asc, eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { Project, ProjectName } from "../models.js";
import { projects } from "../schema/tables.js";

// Projects of ONE organization: the one the verified context names. Read this file top to bottom for one rule:
// there is no organization parameter anywhere, and every statement that reads, changes or deletes a row is
// restricted by `organizationId` first, taken from the context when the repository was built. A project id that
// belongs to another organization is therefore "no row", the same as an id that does not exist (ADR 0011 rule 6,
// "nested resource ids are looked up with both ids").
//
// The column-level UPDATE grant of migration 0002 is the second lock: even a bug here could not move a project to
// another organization or change its creator, because the runtime role may update only `name` and `updated_at`.

export interface ProjectsScope {
  /** The organization and the creator come from the context. The input holds the name and nothing else. */
  create(input: { name: ProjectName }): Promise<Project>;
  get(id: string): Promise<Project | null>;
  list(): Promise<Project[]>;
  /** Sets `updated_at` explicitly: nothing refreshes it (no trigger), and the role may write the column. */
  rename(id: string, name: ProjectName): Promise<Project | null>;
  /** True when a row of this organization was deleted. */
  remove(id: string): Promise<boolean>;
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
    async create({ name }) {
      const [row] = await tx
        .insert(projects)
        .values({ organizationId, name, createdByUserId: context.userId })
        .returning(columns);
      return row!;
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

    async rename(id, name) {
      if (!isUuid(id)) return null;
      const [row] = await tx
        .update(projects)
        .set({ name, updatedAt: new Date() })
        .where(mine(id))
        .returning(columns);
      return row ?? null;
    },

    async remove(id) {
      if (!isUuid(id)) return false;
      const rows = await tx.delete(projects).where(mine(id)).returning({ id: projects.id });
      return rows.length === 1;
    },
  };
}
