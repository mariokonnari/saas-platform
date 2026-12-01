// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PROJECT_NAME_TAKEN_MESSAGE } from "../../src/api/errors.js";
import { organizationPage, projectPage, PATHS } from "../../src/navigation/paths.js";
import { PROJECT_NOT_FOUND } from "../../src/screens/project.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { errorBody, json, type FakeProject } from "../support/fake-api.js";
import { clearStorageAfterEach, notFound, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// A project's page (projects stop 4; ADR 0015; the plan's section 4, "Screens"). The fake answers with the REAL projectView, so `canRename`
// and `canDelete` are the shared rules' for the caller and the row, and its default project is one SOMEONE ELSE created (N394).
// The hide-versus-show cases, each with the server's refusal beside it (packages/db/test/api-projects.test.ts):
//   hidden    rename on another member's project, for a member          server: "a member renaming ANOTHER member's project: 403 … nothing written"
//   hidden    rename and delete for a viewer                            server: "a viewer: the hook's 403 BEFORE any project is read"
//   hidden    delete for a member, even on their own project            server: "a member: the hook's 403, even on a project the member created"
// The mutation proofs of the brief: rename shown when canRename is false; delete without the confirmation.

clearStorageAfterEach();

type Role = "owner" | "admin" | "member" | "viewer";

async function onProject(role: Role, whose: "mine" | "colleague" = "colleague") {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", role);
  const colleague = api.addMember(a, "Cora Colleague", "member");
  api.addProject(a, "Taken name", { by: colleague });
  const project: FakeProject =
    whose === "mine"
      ? api.addProject(a, "Harbour plan", { byAccount: true })
      : api.addProject(a, "Harbour plan", { by: colleague });
  const view = renderApp(projectPage(a.id, project.id), api);
  await findPage("Harbour plan");
  return { api, a, project, view };
}

const nameField = () => screen.queryByRole("textbox", { name: /^Project name/ });
const saveButton = () => screen.queryByRole("button", { name: "Save name" });
const deleteTrigger = () => screen.queryByRole("button", { name: "Delete this project" });
const projectRoute = (organizationId: string, projectId: string) =>
  `/api/organizations/${organizationId}/projects/${projectId}`;

describe("what the page offers is what the server says for this caller and this row", () => {
  it("a member on ANOTHER member's project: the name as text; no rename field, no Save, no delete (hidden, not disabled)", async () => {
    await onProject("member", "colleague");
    expect(nameField()).toBeNull();
    expect(saveButton()).toBeNull();
    expect(deleteTrigger()).toBeNull();
    expect(screen.getAllByText("Harbour plan").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("Created by you")).toBeNull();
    await expectAccessibleScreen();
  });

  it("CONTROL: the same member on THEIR OWN project: the rename form and the badge; still no delete (project:delete is for admins and owners)", async () => {
    await onProject("member", "mine");
    expect(nameField()).not.toBeNull();
    expect(saveButton()).not.toBeNull();
    expect(screen.getByText("Created by you")).toBeTruthy();
    expect(deleteTrigger()).toBeNull();
  });

  it("a viewer: the name as text and nothing to press but the way back", async () => {
    await onProject("viewer", "colleague");
    expect(nameField()).toBeNull();
    expect(deleteTrigger()).toBeNull();
    expect(screen.queryAllByRole("button").filter((b) => b.closest("main") !== null)).toEqual([]);
    expect(screen.getByRole("link", { name: "All projects" })).toBeTruthy();
  });

  it.each(["owner", "admin"] as const)(
    "the %s on a member's project: rename and delete both offered",
    async (role) => {
      await onProject(role, "colleague");
      expect(nameField()).not.toBeNull();
      expect(deleteTrigger()).not.toBeNull();
      await expectAccessibleScreen();
    },
  );
});

describe("rename", () => {
  it(
    "Save is disabled WITH ITS REASON while the name is unchanged; a new name is sent alone, the heading and the list follow, and exactly the list and the project are asked again",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, project, view } = await onProject("member", "mine");
      const save = saveButton()!;
      expect(save.getAttribute("aria-disabled") ?? save.getAttribute("disabled")).not.toBeNull();
      expect(screen.getByText("Change the name to save it.")).toBeTruthy();
      const others = [
        `GET /api/organizations/${a.id}/membership`,
        "GET /api/organizations",
        `GET /api/organizations/${a.id}/members`,
      ];
      const counts = others.map((route) => api.to(route).length);
      const field = nameField()!;
      await view.user.clear(field);
      await view.user.type(field, "Harbour plan, phase two");
      expect(screen.queryByText("Change the name to save it.")).toBeNull();
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      expect(await screen.findByText("The project is renamed.")).toBeTruthy();
      expect(api.to(`PATCH ${projectRoute(a.id, project.id)}`).map((r) => r.body)).toEqual([
        { name: "Harbour plan, phase two" },
      ]);
      await findPage("Harbour plan, phase two");
      expect(others.map((route) => api.to(route).length)).toEqual(counts);
      // Back on the list, the new name is there (the list was invalidated, so it is asked again on the way back).
      await view.user.click(screen.getByRole("link", { name: "All projects" }));
      expect(await screen.findByRole("link", { name: "Harbour plan, phase two" })).toBeTruthy();
    },
  );

  it(
    "a name another project holds: 409 on the field in words; the name is unchanged; CONTROL: a free name is saved",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { project, view } = await onProject("owner", "colleague");
      const field = nameField()!;
      await view.user.clear(field);
      await view.user.type(field, "Taken name");
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      expect(await screen.findByText(PROJECT_NAME_TAKEN_MESSAGE)).toBeTruthy();
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(project.name).toBe("Harbour plan");
      await view.user.clear(field);
      await view.user.type(field, "Free name");
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      expect(await screen.findByText("The project is renamed.")).toBeTruthy();
      expect(project.name).toBe("Free name");
    },
  );

  it(
    "a refusal the screen did not expect (403: the role changed since the page was read) is said on the form, and the name stays",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, project, view } = await onProject("member", "mine");
      api.override(`PATCH /organizations/${a.id}/projects/${project.id}`, () =>
        json(403, errorBody("forbidden")),
      );
      const field = nameField()!;
      await view.user.clear(field);
      await view.user.type(field, "Not allowed now");
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      expect(await screen.findByText("The name was not changed")).toBeTruthy();
      expect(project.name).toBe("Harbour plan");
    },
  );
});

describe("delete", () => {
  it(
    "the danger button opens an alert dialog that starts on Cancel; Cancel sends nothing; Delete project sends ONE delete, goes back to the list and says so in a toast",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, project, view } = await onProject("owner", "colleague");
      const route = `DELETE ${projectRoute(a.id, project.id)}`;
      await view.user.click(deleteTrigger()!);
      const dialog = await screen.findByRole("alertdialog", { name: "Delete this project?" });
      await waitFor(() =>
        expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
      );
      await expectAccessibleScreen(document.body, dialog);
      expect(api.to(route)).toEqual([]);
      await view.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(api.to(route)).toEqual([]);
      await view.user.click(deleteTrigger()!);
      const again = await screen.findByRole("alertdialog", { name: "Delete this project?" });
      const reads = api.to(`GET ${projectRoute(a.id, project.id)}`).length;
      await view.user.click(within(again).getByRole("button", { name: "Delete project" }));
      await findPage("Alpha Works");
      expect(pathOf(view.router)).toBe(organizationPage(a.id));
      expect(api.to(route)).toHaveLength(1);
      const toasts = screen.getByRole("region", { name: "Notifications" });
      expect(within(toasts).getByText("The project Harbour plan is deleted.")).toBeTruthy();
      expect(await screen.findByRole("link", { name: "Taken name" })).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Harbour plan" })).toBeNull();
      // The deleted project's own query was removed, not asked again (it would only be the 404).
      expect(api.to(`GET ${projectRoute(a.id, project.id)}`)).toHaveLength(reads);
    },
  );

  it(
    "a delete that fails stays on the page and says why in words",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, project, view } = await onProject("admin", "colleague");
      api.override(`DELETE /organizations/${a.id}/projects/${project.id}`, () =>
        json(500, errorBody("internal_error")),
      );
      await view.user.click(deleteTrigger()!);
      const dialog = await screen.findByRole("alertdialog", { name: "Delete this project?" });
      await view.user.click(within(dialog).getByRole("button", { name: "Delete project" }));
      expect(await screen.findByText("The project was not deleted")).toBeTruthy();
      expect(pathOf(view.router)).toBe(projectPage(a.id, project.id));
      expect(screen.getByRole("heading", { level: 1, name: "Harbour plan" })).toBeTruthy();
    },
  );
});

describe("the states of the page", () => {
  it("a 404 with the membership still there (the rule of stop 6a): the membership asked once, the page says the project is not available, the way back; the cache kept", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const missing = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const view = renderApp(projectPage(a.id, missing), api);
    await findPage("Project not found");
    expect(screen.getByText(PROJECT_NOT_FOUND)).toBeTruthy();
    // One membership request by the layout, one by the 404 rule.
    await waitFor(() =>
      expect(api.to(`GET /api/organizations/${a.id}/membership`)).toHaveLength(2),
    );
    expect(view.queryClient.getQueryCache().getAll().length).toBeGreaterThan(0);
    await view.user.click(screen.getByRole("link", { name: "All projects" }));
    await findPage("Alpha Works");
    await expectAccessibleScreen();
  });

  it("CONTROL: a 404 whose membership is gone too: the cache is cleared and the page goes to the chooser", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const project = api.addProject(a, "Harbour plan");
    api.override(`GET /organizations/${a.id}/projects/${project.id}`, () => {
      a.role = null;
      return notFound();
    });
    const view = renderApp(projectPage(a.id, project.id), api);
    await waitFor(() => expect(pathOf(view.router)).toBe(PATHS.organizations));
  });

  it("an error that is not a 404: the fixed sentence and Try again, which asks again", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const project = api.addProject(a, "Harbour plan");
    api.override(`GET /organizations/${a.id}/projects/${project.id}`, () =>
      json(500, errorBody("internal_error")),
    );
    const view = renderApp(projectPage(a.id, project.id), api);
    await findPage("Project");
    expect(screen.getByText("Something went wrong on our side. Try again.")).toBeTruthy();
    api.override(`GET /organizations/${a.id}/projects/${project.id}`, () =>
      json(200, {
        id: project.id,
        name: "Harbour plan",
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
        createdByYou: false,
        canRename: true,
        canDelete: true,
      }),
    );
    await view.user.click(screen.getByRole("button", { name: "Try again" }));
    await findPage("Harbour plan");
  });

  it("loading: a polite status before the answer", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const project = api.addProject(a, "Harbour plan");
    api.override(
      `GET /organizations/${a.id}/projects/${project.id}`,
      () => new Promise<Response>(() => undefined),
    );
    renderApp(projectPage(a.id, project.id), api);
    await waitFor(async () =>
      expect((await screen.findByRole("status")).textContent).toBe("Loading…"),
    );
  });

  it("focus is on the heading after coming from the list, and a long name wraps instead of scrolling sideways at 390 px (jsdom: the classes)", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const long = `Harbour${"x".repeat(150)}`;
    api.addProject(a, long);
    const view = renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    await view.user.click(await screen.findByRole("link", { name: long }));
    const heading = await findPage(long);
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(heading.className.split(" ")).toContain("wrap-anywhere");
  });
});
