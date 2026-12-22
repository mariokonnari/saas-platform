import { withOrganization, type Database } from "@saas/db";
import {
  createProjectBodySchema,
  projectIdParamsSchema,
  projectResponseSchema,
  projectsResponseSchema,
  projectView,
  renameProjectBodySchema,
  type RateLimitBucket,
} from "@saas/shared";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { errorBody } from "../errors.js";
import { contextOf, refuse } from "./answers.js";
import { authorizeOwnedResource } from "./membership-hook.js";

// The projects of one organization (projects step, stop 3; ADR 0015 "The routes" and its sequence diagram 0015-project-rename-sequence.mmd).
// Think of a shared workshop: every member may look at every bench (project:read), anyone but a visitor may set one up (project:create), you
// may relabel your own bench, and a supervisor may relabel or clear away any (project:update:own and :any, project:delete; ADR 0004).
//
//   GET    /projects             project:read          200 { projects }, every project of the organization, unpaged (D5)
//   POST   /projects             project:create        201; 400; 409 project_name_taken; 429
//   GET    /projects/:projectId  project:read          200; the one 404 (an id of another organization is the same as an id of nobody)
//   PATCH  /projects/:projectId  project:update:own    200; 400; 404; 403 another member's project; 409; 429 (ownership "resource")
//   DELETE /projects/:projectId  project:delete        204; 404; 429
//
// THE RENAME is the first own-scoped route. The group's hook cannot know whose project it is before the row is loaded, so it asks the weaker
// question, `holdsAtSomeScope` (could this role ever rename a project?): a viewer gets 403 before any project is read. The handler then asks
// the real one, in ONE transaction of the organization scope: it reads the row (404 when it is not this organization's), calls
// `authorizeOwnedResource(request, row)` with that row (403 when it says no: nothing written, no event), and only then renames.
// `created_by_user_id` cannot change (the runtime role may update only `name` and `updated_at`, migration 0002), so the input of the check
// cannot change between the check and the write. The ownership guard of the group turns a success that never asked into a 500 (D5).
//
// Every answer is built by `projectView` of packages/shared, with the request's context as the viewer: what each row OFFERS is decided by
// `authorize` with the row, and no file of apps/*/src reads a role (tools/src/policy/authorization-reach.ts). The three writes share ONE
// per-user bucket, `project-write-user` (D3 = A), counted by the limiter's `preValidation` hook after the group's hook admitted the caller
// (so a stranger's 404 and a viewer's 403 are not counted) and before the handler, so a body the handler refuses is counted too. Each write
// records its event in the same transaction (the data layer); a refused write records none. `Cache-Control: no-store` is forced on every
// response under /organizations by security-headers.ts, and the CSRF guard checks every non-GET (ADR 0013 D3).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Since going-public stop 6.2, also the caller's demo-write bucket (50 audited writes a demo a UTC day, N450): it counts nothing for a
// real account.
const WRITES: readonly RateLimitBucket[] = ["project-write-user", "demo-write"];

/** The project id of the path, or null when it is not a uuid (the one 404, before any statement). */
function projectIdOf(request: FastifyRequest): string | null {
  const params = projectIdParamsSchema.safeParse(request.params);
  return params.success && UUID.test(params.data.projectId) ? params.data.projectId : null;
}

const badRequest = (request: FastifyRequest, reply: FastifyReply) =>
  reply.code(400).send(errorBody(400, request.id));

export function projectRoutes(database: Database): FastifyPluginAsync {
  return async (group) => {
    group.get(
      "/projects",
      { config: { policy: "organization", permission: "project:read" } },
      async (request) => {
        const context = contextOf(request.organization);
        const rows = await withOrganization(database, context, (scope) => scope.projects.list());
        return projectsResponseSchema.parse({
          projects: rows.map((row) => projectView(row, context)),
        });
      },
    );

    group.post(
      "/projects",
      { config: { policy: "organization", permission: "project:create", rateLimit: WRITES } },
      async (request, reply) => {
        const body = createProjectBodySchema.safeParse(request.body);
        if (!body.success) return badRequest(request, reply);
        const context = contextOf(request.organization);
        const result = await withOrganization(database, context, (scope) =>
          scope.projects.create(body.data, { correlationId: request.id }),
        );
        if (!result.ok) return refuse(request, reply, result.reason);
        return reply
          .code(201)
          .send(projectResponseSchema.parse(projectView(result.project, context)));
      },
    );

    group.get(
      "/projects/:projectId",
      { config: { policy: "organization", permission: "project:read" } },
      async (request, reply) => {
        const id = projectIdOf(request);
        if (id === null) return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        const row = await withOrganization(database, context, (scope) => scope.projects.get(id));
        if (row === null) return refuse(request, reply, "not_found");
        return projectResponseSchema.parse(projectView(row, context));
      },
    );

    group.patch(
      "/projects/:projectId",
      {
        config: {
          policy: "organization",
          permission: "project:update:own",
          ownership: "resource",
          rateLimit: WRITES,
        },
      },
      async (request, reply) => {
        const body = renameProjectBodySchema.safeParse(request.body);
        if (!body.success) return badRequest(request, reply);
        const id = projectIdOf(request);
        if (id === null) return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        const result = await withOrganization(database, context, async (scope) => {
          const row = await scope.projects.get(id);
          if (row === null) return { ok: false, reason: "not_found" } as const;
          // The real question, with the row just loaded and BEFORE any write (ADR 0004 rule 3, decision D5).
          if (!authorizeOwnedResource(request, { createdByUserId: row.createdByUserId })) {
            return { ok: false, reason: "forbidden" } as const;
          }
          return scope.projects.rename(id, body.data.name, { correlationId: request.id });
        });
        if (!result.ok) return refuse(request, reply, result.reason);
        return projectResponseSchema.parse(projectView(result.project, context));
      },
    );

    group.delete(
      "/projects/:projectId",
      { config: { policy: "organization", permission: "project:delete", rateLimit: WRITES } },
      async (request, reply) => {
        const id = projectIdOf(request);
        if (id === null) return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        const removed = await withOrganization(database, context, (scope) =>
          scope.projects.remove(id, { correlationId: request.id }),
        );
        return removed ? reply.code(204).send() : refuse(request, reply, "not_found");
      },
    );
  };
}
