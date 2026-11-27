import { describe, expect, it } from "vitest";
import type { Actor } from "./authorization.js";
import {
  PROJECT_NAME_TAKEN_CODE,
  createProjectBodySchema,
  projectIdParamsSchema,
  projectResponseSchema,
  projectView,
  projectsResponseSchema,
  renameProjectBodySchema,
  type ProjectRow,
} from "./projects-api.js";
import { ROLES, type Role } from "./roles.js";

// The view builder of the projects API (projects step, stop 2; ADR 0015 "What each row offers"): EVERY viewer role, as the creator of the
// row and not. Every expected flag below is WRITTEN BY HAND from ADR 0004's matrix (owner and admin hold project:update:any and
// project:delete; a member holds project:update:own; a viewer holds neither), never computed with `authorize`, so a builder that decided by
// a role name, by the wrong permission or without the row is caught (the lesson of orgs-and-invites stop 3). Ids from the Web Crypto
// global (rule 15: no literal that looks like a credential).

const uuid = () =>
  (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID();

type Flags = { createdByYou: boolean; canRename: boolean; canDelete: boolean };

/** By hand: [viewer role][creator of the row?]. */
const EXPECTED: Record<Role, { creator: Flags; notCreator: Flags }> = {
  owner: {
    creator: { createdByYou: true, canRename: true, canDelete: true },
    notCreator: { createdByYou: false, canRename: true, canDelete: true },
  },
  admin: {
    creator: { createdByYou: true, canRename: true, canDelete: true },
    notCreator: { createdByYou: false, canRename: true, canDelete: true },
  },
  member: {
    creator: { createdByYou: true, canRename: true, canDelete: false },
    notCreator: { createdByYou: false, canRename: false, canDelete: false },
  },
  // A viewer can be the creator: a member who created it and was later made a viewer. The badge stays, the rights do not.
  viewer: {
    creator: { createdByYou: true, canRename: false, canDelete: false },
    notCreator: { createdByYou: false, canRename: false, canDelete: false },
  },
};

const row = (createdByUserId: string): ProjectRow => ({
  id: uuid(),
  name: "Roadmap",
  createdByUserId,
  createdAt: new Date("2026-11-01T10:00:00.000Z"),
  updatedAt: new Date("2026-11-02T11:30:00.000Z"),
});

const flags = (view: Flags): Flags => ({
  createdByYou: view.createdByYou,
  canRename: view.canRename,
  canDelete: view.canDelete,
});

describe("projectView: every viewer role, as the creator and not (expected flags by hand)", () => {
  it("the table covers every role there is, and no other", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ROLES].sort());
  });

  it.each(ROLES.flatMap((role) => [[role, "creator"] as const, [role, "notCreator"] as const]))(
    "the %s, %s of the row",
    (role, relation) => {
      const viewer: Actor = { userId: uuid(), role };
      const creatorId = relation === "creator" ? viewer.userId : uuid();
      expect(flags(projectView(row(creatorId), viewer))).toEqual(EXPECTED[role][relation]);
    },
  );
});

describe("projectView: the shape", () => {
  it("sends exactly the seven fields of ADR 0015, ISO times, and never the organization or the creator's id", () => {
    const viewer: Actor = { userId: uuid(), role: "member" };
    const source = row(viewer.userId);
    const view = projectView(source, viewer);
    expect(view).toEqual({
      id: source.id,
      name: "Roadmap",
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-02T11:30:00.000Z",
      createdByYou: true,
      canRename: true,
      canDelete: false,
    });
    expect(projectResponseSchema.parse(view)).toEqual(view);
    expect(projectsResponseSchema.parse({ projects: [view] })).toEqual({ projects: [view] });
    // The strict schemas refuse a field the builder must never send.
    expect(
      projectResponseSchema.safeParse({ ...view, createdByUserId: viewer.userId }).success,
    ).toBe(false);
    expect(projectResponseSchema.safeParse({ ...view, organizationId: uuid() }).success).toBe(
      false,
    );
  });

  it("denies by default: an unknown role gets no action, and an empty user id is nobody's creator", () => {
    const unknown = { userId: uuid(), role: "superuser" } as unknown as Actor;
    expect(flags(projectView(row(unknown.userId), unknown))).toEqual({
      createdByYou: true,
      canRename: false,
      canDelete: false,
    });
    const nobody: Actor = { userId: "", role: "member" };
    expect(flags(projectView(row(""), nobody))).toEqual({
      createdByYou: false,
      canRename: false,
      canDelete: false,
    });
  });
});

describe("the request schemas", () => {
  it("a name is trimmed, 1 to 200 characters, with no control character, and nothing else is accepted", () => {
    for (const schema of [createProjectBodySchema, renameProjectBodySchema]) {
      expect(schema.parse({ name: "  Roadmap  " })).toEqual({ name: "Roadmap" });
      expect(schema.parse({ name: "x".repeat(200) }).name).toHaveLength(200);
      expect(schema.safeParse({ name: "x".repeat(201) }).success).toBe(false);
      expect(schema.safeParse({ name: "   " }).success).toBe(false);
      expect(schema.safeParse({ name: "a\u0000b" }).success).toBe(false);
      expect(schema.safeParse({ name: "a\nb" }).success).toBe(false);
      expect(schema.safeParse({ name: 7 }).success).toBe(false);
      expect(schema.safeParse({}).success).toBe(false);
      expect(schema.safeParse({ name: "Roadmap", organizationId: uuid() }).success).toBe(false);
      expect(schema.safeParse({ name: "Roadmap", createdByUserId: uuid() }).success).toBe(false);
    }
  });

  it("case is kept as typed: the schema does not fold it (uniqueness is case-sensitive, a stated limit)", () => {
    expect(createProjectBodySchema.parse({ name: "Alpha" }).name).toBe("Alpha");
    expect(createProjectBodySchema.parse({ name: "alpha" }).name).toBe("alpha");
  });

  it("the path parameters are the organization and the project, and nothing else", () => {
    const params = { organizationId: uuid(), projectId: "not-a-uuid" };
    expect(projectIdParamsSchema.parse(params)).toEqual(params); // the route turns a non-uuid into the one 404
    expect(projectIdParamsSchema.safeParse({ ...params, extra: "1" }).success).toBe(false);
  });

  it("the 409 code is project_name_taken, the data layer's reason", () => {
    expect(PROJECT_NAME_TAKEN_CODE).toBe("project_name_taken");
  });
});
