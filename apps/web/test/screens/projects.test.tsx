// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PROJECT_NAME_TAKEN_MESSAGE } from "../../src/api/errors.js";
import { organizationPage, projectPage } from "../../src/navigation/paths.js";
import {
  NO_PROJECTS_CREATE,
  NO_PROJECTS_READ_ONLY,
} from "../../src/screens/organization-overview.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { errorBody, json, type FakeApi } from "../support/fake-api.js";
import { clearStorageAfterEach, held, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The projects list, an organization's first page (projects stop 4; ADR 0015; the plan's section 4, "Screens"). The fake API answers with
// the REAL projectView and membershipView, so every flag and permission is the shared rules', and its defaults are the UNKIND case (N394):
// no project until one is added, projects created by SOMEONE ELSE, a 409 for a name the organization already holds.
// The hide-versus-show cases, each with the server's refusal beside it (packages/db/test/api-projects.test.ts):
//   hidden    "New project" for a viewer (no project:create)          server: "as the viewer: the hook's 403 … no row, no event"
//   shown     "Created by you" only where the server says so          server: the view test of every role by creator (projects-api.test.ts)
// The mutation proofs of the brief: New project shown to a viewer; a create that does not invalidate the list; a key without the organization.

clearStorageAfterEach();

const table = () => screen.getByRole("table", { name: "Projects" });
const rows = () => within(table()).getAllByRole("row").slice(1);
const rowOf = (name: string) => rows().find((row) => row.textContent?.includes(name))!;
const newProjectButton = () => screen.queryByRole("button", { name: "New project" });
const projectsPath = (api: FakeApi, id: string) => `GET /api/organizations/${id}/projects`;

async function onOverview(role: "owner" | "admin" | "member" | "viewer", withProjects = true) {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", role);
  const colleague = api.addMember(a, "Cora Colleague", "member");
  const theirs = withProjects ? api.addProject(a, "Harbour plan", { by: colleague }) : null;
  const mine = withProjects ? api.addProject(a, "Mine first", { byAccount: true }) : null;
  const stranger = withProjects ? api.addProject(a, "Old import") : null;
  const view = renderApp(organizationPage(a.id), api);
  await findPage("Alpha Works");
  return { api, a, theirs, mine, stranger, view };
}

async function openNewProject(view: Awaited<ReturnType<typeof onOverview>>["view"]) {
  await view.user.click(screen.getByRole("button", { name: "New project" }));
  return screen.findByRole("dialog", { name: "New project" });
}

describe("the projects list", () => {
  it('as the owner: every project oldest first, each name a link to its page, the dates, and "Created by you" ONLY on the row the server says', async () => {
    const { a, theirs, mine, stranger } = await onOverview("owner");
    await screen.findByRole("table", { name: "Projects" });
    expect(rows().map((row) => within(row).getByRole("link").textContent)).toEqual([
      "Harbour plan",
      "Mine first",
      "Old import",
    ]);
    expect(within(rowOf("Harbour plan")).getByRole("link").getAttribute("href")).toBe(
      projectPage(a.id, theirs!.id),
    );
    expect(within(rowOf("Mine first")).queryByText("Created by you")).not.toBeNull();
    for (const name of ["Harbour plan", "Old import"])
      expect(within(rowOf(name)).queryByText("Created by you")).toBeNull();
    // Created and Updated, as dates in words.
    const cells = within(rowOf("Mine first")).getAllByRole("cell");
    expect(cells).toHaveLength(2);
    for (const cell of cells) expect(cell.textContent).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    expect(mine).not.toBeNull();
    expect(stranger).not.toBeNull();
    expect(newProjectButton()).not.toBeNull();
    await expectAccessibleScreen();
  });

  it("as a member: the same rows, the badge only on the one row the account created, and New project offered (project:create)", async () => {
    const { api, a } = await onOverview("member");
    await screen.findByRole("table", { name: "Projects" });
    // Two of the fake's projects were made by others (the unkind default); "Mine first" is the account's own, so exactly one badge.
    expect(screen.getAllByText("Created by you")).toHaveLength(1);
    expect(newProjectButton()).not.toBeNull();
    expect(api.to(projectsPath(api, a.id))).toHaveLength(1);
  });

  it("as a viewer with projects: the list, and NO New project button (hidden, not disabled)", async () => {
    await onOverview("viewer");
    await screen.findByRole("table", { name: "Projects" });
    expect(newProjectButton()).toBeNull();
    expect(screen.queryAllByRole("button", { name: /project/i })).toEqual([]);
  });

  it('as a viewer with no project: "No projects yet", the read-only sentence, and no button at all', async () => {
    await onOverview("viewer", false);
    expect(await screen.findByRole("heading", { name: "No projects yet" })).toBeTruthy();
    expect(screen.getByText(NO_PROJECTS_READ_ONLY)).toBeTruthy();
    expect(screen.queryByText(NO_PROJECTS_CREATE)).toBeNull();
    expect(newProjectButton()).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    await expectAccessibleScreen();
  });

  it("CONTROL: the owner with no project sees the same empty state with the sentence to create, and New project", async () => {
    await onOverview("owner", false);
    expect(await screen.findByRole("heading", { name: "No projects yet" })).toBeTruthy();
    expect(screen.getByText(NO_PROJECTS_CREATE)).toBeTruthy();
    expect(newProjectButton()).not.toBeNull();
  });

  it("loading: a polite status while the list is asked; then the list", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.addProject(a, "Harbour plan");
    const answer = held();
    api.override(`GET /organizations/${a.id}/projects`, answer.handler);
    renderApp(organizationPage(a.id), api);
    expect((await screen.findByRole("status")).textContent).toBe("Loading…");
    await waitFor(() => expect(answer.waiting).toBe(1));
    answer.release(() =>
      json(200, {
        projects: [],
      }),
    );
    expect(await screen.findByRole("heading", { name: "No projects yet" })).toBeTruthy();
  });

  it("an error: the fixed sentence and Try again, which asks again; CONTROL: the second answer shows the list", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.addProject(a, "Harbour plan");
    api.override(`GET /organizations/${a.id}/projects`, () =>
      json(500, errorBody("internal_error")),
    );
    const view = renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    expect(await screen.findByText("Something went wrong on our side. Try again.")).toBeTruthy();
    api.override(`GET /organizations/${a.id}/projects`, (r) => {
      void r;
      return json(200, {
        projects: [
          {
            id: a.projects[0]!.id,
            name: "Harbour plan",
            createdAt: a.projects[0]!.createdAt,
            updatedAt: a.projects[0]!.updatedAt,
            createdByYou: false,
            canRename: true,
            canDelete: true,
          },
        ],
      });
    });
    await view.user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Harbour plan" })).toBeTruthy();
  });

  it("the layout does not scroll sideways at 390 px: the table scrolls inside its own box and a long name wraps (jsdom: the classes; the browser pass is stop 6)", async () => {
    await onOverview("owner");
    const box = (await screen.findByRole("group", { name: "Projects" })).className.split(" ");
    expect(box).toContain("overflow-x-auto");
    const name = within(rowOf("Harbour plan")).getByRole("link").parentElement!;
    expect(name.className.split(" ")).toContain("wrap-anywhere");
  });

  it("focus moves to the page's heading when the person comes to the list from another page", async () => {
    const { view, a } = await onOverview("owner");
    await view.user.click(screen.getByRole("link", { name: "Members" }));
    await findPage("Members");
    await view.user.click(screen.getByRole("link", { name: "Overview" }));
    const heading = await findPage("Alpha Works");
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(pathOf(view.router)).toBe(organizationPage(a.id));
  });
});

describe("New project", () => {
  it(
    'create: the name is sent alone; the dialog closes, the result is said, and the list is asked again and shows the row with "Created by you"',
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onOverview("member");
      await screen.findByRole("table", { name: "Projects" });
      const before = api.to(projectsPath(api, a.id)).length;
      const dialog = await openNewProject(view);
      await expectAccessibleScreen(document.body, dialog);
      await view.user.type(within(dialog).getByLabelText(/^Project name/), "  Lighthouse  ");
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      await screen.findByText("The project Lighthouse is created.");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.to(`POST /api/organizations/${a.id}/projects`).map((r) => r.body)).toEqual([
        { name: "Lighthouse" },
      ]);
      await waitFor(() => expect(api.to(projectsPath(api, a.id)).length).toBe(before + 1));
      const row = await waitFor(() => rowOf("Lighthouse"));
      expect(within(row).getByText("Created by you")).toBeTruthy();
    },
  );

  it(
    "a create invalidates EXACTLY the list: the membership, the person's organizations and the members are not asked again",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onOverview("owner");
      await screen.findByRole("table", { name: "Projects" });
      const others = [
        `GET /api/organizations/${a.id}/membership`,
        "GET /api/organizations",
        `GET /api/organizations/${a.id}/members`,
      ];
      const counts = others.map((route) => api.to(route).length);
      const dialog = await openNewProject(view);
      await view.user.type(within(dialog).getByLabelText(/^Project name/), "Lighthouse");
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      await waitFor(() => rowOf("Lighthouse"));
      expect(others.map((route) => api.to(route).length)).toEqual(counts);
    },
  );

  it(
    "a name the organization already holds: 409 shown ON THE FIELD in words, inside the open dialog with what was typed; CONTROL: another capitalisation is a new name (case-sensitive, ADR 0015)",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onOverview("owner");
      await screen.findByRole("table", { name: "Projects" });
      const dialog = await openNewProject(view);
      const field = within(dialog).getByLabelText(/^Project name/);
      await view.user.type(field, "Harbour plan");
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      expect(await within(dialog).findByText(PROJECT_NAME_TAKEN_MESSAGE)).toBeTruthy();
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect((field as HTMLInputElement).value).toBe("Harbour plan");
      expect(screen.getByRole("dialog", { name: "New project" })).toBe(dialog);
      expect(a.projects.filter((p) => p.name === "Harbour plan")).toHaveLength(1);
      await view.user.clear(field);
      await view.user.type(field, "harbour plan");
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      await screen.findByText("The project harbour plan is created.");
      expect(api.to(`POST /api/organizations/${a.id}/projects`)).toHaveLength(2);
    },
  );

  it(
    "a blank name, and one over 200 characters, are refused on the field before anything is sent",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onOverview("owner");
      await screen.findByRole("table", { name: "Projects" });
      const dialog = await openNewProject(view);
      const field = within(dialog).getByLabelText(/^Project name/);
      await view.user.type(field, "   ");
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      expect(await within(dialog).findByText("Enter a name for the project.")).toBeTruthy();
      await view.user.clear(field);
      await view.user.click(field);
      await view.user.paste("x".repeat(201));
      await view.user.click(within(dialog).getByRole("button", { name: "Create project" }));
      expect(await within(dialog).findByText("Use at most 200 characters.")).toBeTruthy();
      expect(api.to(`POST /api/organizations/${a.id}/projects`)).toEqual([]);
    },
  );
});

describe("the list belongs to its organization (D12: every key holds the organization id)", () => {
  it("going from A's list to B's never shows A's projects on B's page, even while B's list is still being asked", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const b = api.addOrganization("Beta Labs", "owner");
    api.addProject(a, "Only in Alpha");
    api.addProject(b, "Only in Beta");
    const answer = held();
    const view = renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    expect(await screen.findByRole("link", { name: "Only in Alpha" })).toBeTruthy();
    api.override(`GET /organizations/${b.id}/projects`, answer.handler);
    await view.router.navigate(organizationPage(b.id));
    await waitFor(() => expect(answer.waiting).toBe(1));
    expect(screen.queryByText("Only in Alpha")).toBeNull();
    answer.release(() =>
      json(200, {
        projects: [
          {
            id: b.projects[0]!.id,
            name: "Only in Beta",
            createdAt: b.projects[0]!.createdAt,
            updatedAt: b.projects[0]!.updatedAt,
            createdByYou: false,
            canRename: true,
            canDelete: true,
          },
        ],
      }),
    );
    expect(await screen.findByRole("link", { name: "Only in Beta" })).toBeTruthy();
    expect(screen.queryByText("Only in Alpha")).toBeNull();
  });
});
