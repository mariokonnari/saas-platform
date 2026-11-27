import { z } from "zod";
import { authorize, type Actor } from "./authorization.js";

// The wire contract of the projects API (projects step, stop 2; the routes are stop 3; ADR 0015 "The routes" and "What each row offers").
// Pure Zod, one error code and ONE VIEW BUILDER, here and not in the API for the reason of organizations-api.ts (the owner's decision N365,
// the ADR 0014 amendment of 2026-11-26): the web never reads a role, so the server sends what each row OFFERS, and the one place that
// decides it is `authorize` with the loaded row, never a comparison of role names.
//
//   createdByYou   the row's creator is the viewer (an id compared with an id; the badge "Created by you").
//   canRename      authorize(viewer, "project:update:own", { createdByUserId }): an admin or an owner on any row (they hold :any), a
//                  member on the rows they created (ADR 0004 rules 3 and 8), never a viewer.
//   canDelete      authorize(viewer, "project:delete"): an admin or an owner.
//
// These are DISPLAY, not a filter: the list is authorized by `project:read` alone (ADR 0004 rule 9) and holds every project of the
// organization. They are as fresh as the read; the server decides again on the write (403, 404, 409).

/** Control characters are refused in a name (the rule of the auth and organizations APIs). */
const NO_CONTROL_CHARACTERS = /^\P{Cc}*$/u;
/**
 * A project name: trimmed, 1 to 200 characters, no control character. The database CHECK (not blank, at most 200) is the backstop;
 * uniqueness per organization is the database's too, and it is CASE-SENSITIVE ("Alpha" and "alpha" may both exist, note N120).
 */
export const PROJECT_NAME_MAX_LENGTH = 200;
const PROJECT_NAME = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_NAME_MAX_LENGTH)
  .regex(NO_CONTROL_CHARACTERS);

/** 409: another project of this organization has this exact name (the data layer's `project_name_taken`). */
export const PROJECT_NAME_TAKEN_CODE = "project_name_taken";

// ---- Requests ----------------------------------------------------------------------------------------------------------------------------

/** `POST …/projects`: a name and nothing else (the organization and the creator come from the context). */
export const createProjectBodySchema = z.object({ name: PROJECT_NAME }).strict();
/** `PATCH …/projects/:projectId`: the new name, the one thing a rename changes. */
export const renameProjectBodySchema = z.object({ name: PROJECT_NAME }).strict();
/** Path parameters. A value that is not a uuid is the one 404, like a project of another organization. */
export const projectIdParamsSchema = z
  .object({ organizationId: z.string(), projectId: z.string() })
  .strict();

// ---- Responses ---------------------------------------------------------------------------------------------------------------------------

const ISO = z.iso.datetime();

const projectSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    createdAt: ISO,
    updatedAt: ISO,
    createdByYou: z.boolean(),
    canRename: z.boolean(),
    canDelete: z.boolean(),
  })
  .strict();
export const projectResponseSchema = projectSchema;
export const projectsResponseSchema = z.object({ projects: z.array(projectSchema) }).strict();

export type ProjectView = z.infer<typeof projectSchema>;

// ---- The view builder --------------------------------------------------------------------------------------------------------------------

/** What the data layer gives for one project (structural, so shared needs nothing of packages/db). */
export interface ProjectRow {
  id: string;
  name: string;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One project for THIS viewer: the row's fields (never its organization or its creator's id), and what the viewer may do with it, each
 * flag decided by `authorize` with the loaded row (see the top of this file).
 */
export function projectView(row: ProjectRow, viewer: Actor): ProjectView {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdByYou: viewer.userId !== "" && row.createdByUserId === viewer.userId,
    canRename: authorize(viewer, "project:update:own", { createdByUserId: row.createdByUserId }),
    canDelete: authorize(viewer, "project:delete"),
  };
}
