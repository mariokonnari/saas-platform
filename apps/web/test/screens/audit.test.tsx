// @vitest-environment jsdom
import { focusManager } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AUDIT_ACTION_WORDS } from "../../src/audit/actions.js";
import { localMidnight } from "../../src/audit/filters.js";
import { A_DELETED_PROJECT, DETAILS_EXPIRED, THIS_ORGANIZATION } from "../../src/audit/names.js";
import { organizationPage } from "../../src/navigation/paths.js";
import {
  FORMER_MEMBERS_HINT,
  IGNORED_FILTERS,
  NEWER_EVENTS_HINT,
  NO_AUDIT_ACCESS,
  NO_EVENTS_YET,
  NO_MATCHING_EVENTS,
  OLDEST_EVENT,
  TIME_ZONE_NOTE,
} from "../../src/screens/organization-audit.js";
import { findPage, pathOf, renderApp, type RenderedApp } from "../support/app.js";
import { errorBody, json, type FakeApi, type FakeOrganization } from "../support/fake-api.js";
import { clearStorageAfterEach, held, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The audit log's screen (projects stop 5; ADR 0015 D4 = B; the plan's section 4, "Screens"). The fake API answers the route with the REAL
// query schema and the real permission, pages of 50 with a cursor that holds a position only, and the UNKIND defaults of N394: an event's
// actor is a former member whose details EXPIRED, and its target expired or a project NOT in the list, unless a test says otherwise.
// The hide-versus-show cases, each with the server's refusal beside it:
//   hidden   the "Audit log" entry and every request, for a member and a viewer (no audit:read)
//            server: packages/db/test/api-audit-events.test.ts and api-organization-routes.test.ts, the 403 of the route for those roles
//   shown    the entry and the log for an owner and an admin (audit:read)
// The mutation proofs of the brief: the entry without audit:read; "expired" rendered blank; the cursor ignored on Load more; a filter kept
// out of the address; a project named from another organization's list; an action with no words (test/audit/actions.test.ts).

clearStorageAfterEach();

const navigation = () => screen.getByRole("navigation", { name: "Organization" });
const auditLink = () => within(navigation()).queryByRole("link", { name: "Audit log" });
const table = () => screen.getByRole("table", { name: "Audit events, newest first" });
const rows = () => within(table()).getAllByRole("row").slice(1);
/** A row's four cells as text: when, actor, action, target. */
const cellsOf = (row: HTMLElement) =>
  [...row.querySelectorAll("td, th")].map((cell) => cell.textContent ?? "");
const actionsShown = () => rows().map((row) => cellsOf(row)[2]);

/** The GETs of the audit route for one organization, each with its query read back. */
const auditRequests = (api: FakeApi, a: FakeOrganization) =>
  api.requests
    .filter(
      (r) => r.method === "GET" && r.path.startsWith(`/api/organizations/${a.id}/audit-events`),
    )
    .map((r) => Object.fromEntries(new URL(r.path, "http://web.test").searchParams));
const otherRequests = (api: FakeApi, a: FakeOrganization, page: string) =>
  api.to(`GET /api/organizations/${a.id}/${page}`);

async function onAudit(
  role: "owner" | "admin" = "owner",
  seed: (api: FakeApi, a: FakeOrganization) => void = () => undefined,
  query = "",
): Promise<{ api: FakeApi; a: FakeOrganization; view: RenderedApp }> {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", role);
  seed(api, a);
  const view = renderApp(`${organizationPage(a.id, "audit")}${query}`, api);
  await findPage("Audit log");
  return { api, a, view };
}

/** Chooses an option of one of the filter's Selects, by the Select's label and the option's text. */
async function choose(view: RenderedApp, label: string, option: string) {
  const form = screen.getByRole("form", { name: "Filters" });
  await view.user.click(within(form).getByRole("button", { name: new RegExp(label) }));
  await view.user.click(await screen.findByRole("option", { name: option }));
}
const apply = (view: RenderedApp) =>
  view.user.click(screen.getByRole("button", { name: "Apply filters" }));

describe("who has the screen", () => {
  it("an owner and an admin have the Audit log entry, and it opens the log; focus moves to the heading", async () => {
    for (const role of ["owner", "admin"] as const) {
      const api = signedInApi();
      const a = api.addOrganization("Alpha Works", role);
      const view = renderApp(organizationPage(a.id), api);
      await findPage("Alpha Works");
      const link = auditLink();
      expect(link?.getAttribute("href")).toBe(organizationPage(a.id, "audit"));
      await view.user.click(link!);
      const heading = await findPage("Audit log");
      await waitFor(() => expect(document.activeElement).toBe(heading));
      view.unmount();
    }
  });

  it("a member and a viewer have NO Audit log entry; typed into the address, a sentence and NO request at all (audit, projects, members)", async () => {
    for (const role of ["member", "viewer"] as const) {
      const api = signedInApi();
      const a = api.addOrganization("Alpha Works", role);
      api.addAuditEvent(a, "project.created");
      const view = renderApp(organizationPage(a.id, "audit"), api);
      await findPage("Audit log");
      expect(screen.getByRole("status").textContent).toBe(NO_AUDIT_ACCESS);
      expect(auditLink()).toBeNull();
      expect(auditRequests(api, a)).toEqual([]);
      expect(otherRequests(api, a, "projects")).toEqual([]);
      expect(otherRequests(api, a, "members")).toEqual([]);
      expect(screen.queryByRole("table")).toBeNull();
      expect(screen.queryByRole("form", { name: "Filters" })).toBeNull();
      await expectAccessibleScreen();
      view.unmount();
    }
  });

  it("the server refuses the route to a member as well (the fake answers as the route does: 403), so hiding is not the only defence", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "member");
    const answer = await api.fetch(`/api/organizations/${a.id}/audit-events`, { method: "GET" });
    expect(answer.status).toBe(403);
  });
});

describe("the events, named", () => {
  it(
    "newest first: the actor and target from the snapshots, 'Details expired' in words, a system actor by its label, a project by its CURRENT name or 'A deleted project'",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { a } = await onAudit("owner", (api, a) => {
        const cora = api.addMember(a, "Cora Colleague", "member");
        const harbour = api.addProject(a, "Harbour plan", { by: cora });
        api.addAuditEvent(a, "project.created", { actor: cora, target: harbour });
        api.addAuditEvent(a, "project.renamed", { actor: "account", target: harbour });
        // Renamed AFTER both events: the log holds the id only, so both rows show the name it has NOW (D4 = B).
        harbour.name = "Harbour plan, phase two";
        api.addAuditEvent(a, "project.deleted", { actor: "account" }); // a project that is in no list
        api.addAuditEvent(a, "invite.created", {
          actor: "account",
          target: { invitationEmail: "new-person@example.test" },
        });
        api.addAuditEvent(a, "membership.added"); // the unkind default: actor AND target expired
        api.addAuditEvent(a, "plan.changed", { actor: { system: "Billing webhook" } });
        api.addAuditEvent(a, "organization.settings_changed", { actor: cora });
      });
      await screen.findByRole("table", { name: "Audit events, newest first" });
      expect(screen.getByText(NEWER_EVENTS_HINT, { exact: false })).toBeTruthy();
      const shown = rows().map((row) => cellsOf(row).slice(1));
      expect(shown).toEqual([
        [expect.stringContaining("Cora Colleague"), "Settings changed", THIS_ORGANIZATION],
        ["Billing webhookSystem", "Plan changed", THIS_ORGANIZATION],
        [DETAILS_EXPIRED, "Member added", DETAILS_EXPIRED],
        [expect.stringContaining("Ada Example"), "Invitation created", "new-person@example.test"],
        [expect.stringContaining("Ada Example"), "Project deleted", A_DELETED_PROJECT],
        [expect.stringContaining("Ada Example"), "Project renamed", "Harbour plan, phase two"],
        [expect.stringContaining("Cora Colleague"), "Project created", "Harbour plan, phase two"],
      ]);
      // A person's address is under the name; the system's word is a badge beside its label.
      expect(cellsOf(rows()[0]!)[1]).toMatch(/^Cora Colleague.+@example\.test$/);
      expect(within(rows()[1]!).getByText("System")).toBeTruthy();
      // The time is a real <time> with the database's instant.
      const time = rows()[0]!.querySelector("time");
      expect(time?.getAttribute("dateTime")).toBe(a.auditEvents.at(-1)!.occurredAt);
      expect(screen.getByRole("status").textContent).toBe("Showing 7 events.");
      await expectAccessibleScreen();
    },
  );

  it('"expired" is NEVER blank: every cell of an expired actor and target holds the words', async () => {
    await onAudit("admin", (api, a) => {
      api.addAuditEvent(a, "role.changed");
      api.addAuditEvent(a, "invite.revoked");
    });
    await screen.findByRole("table", { name: "Audit events, newest first" });
    for (const row of rows()) {
      const [, actor, , target] = cellsOf(row);
      expect(actor).toBe(DETAILS_EXPIRED);
      expect(target).toBe(DETAILS_EXPIRED);
    }
    expect(rows()).toHaveLength(2);
  });

  it(
    "a project is named from THIS organization's list only: an id that is only in another organization's list, already in the cache, is 'A deleted project'; CONTROL: the same event naming this organization's project shows its name",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = signedInApi();
      const a = api.addOrganization("Alpha Works", "owner");
      const b = api.addOrganization("Beta Labs", "owner");
      const onlyInBeta = api.addProject(b, "Beta secret");
      const inAlpha = api.addProject(a, "Alpha project");
      // An event of A whose target id is B's project: a hand-made id would do the same; B's real id is the hard case.
      api.addAuditEvent(a, "project.renamed", { actor: "account", target: onlyInBeta });
      api.addAuditEvent(a, "project.created", { actor: "account", target: inAlpha });
      const view = renderApp(organizationPage(b.id), api);
      await findPage("Beta Labs");
      // B's list is now in the cache, holding the id.
      expect(await screen.findByRole("link", { name: "Beta secret" })).toBeTruthy();
      await view.router.navigate(organizationPage(a.id, "audit"));
      await findPage("Audit log");
      await screen.findByRole("table", { name: "Audit events, newest first" });
      expect(rows().map((row) => cellsOf(row).slice(2))).toEqual([
        ["Project created", "Alpha project"],
        ["Project renamed", A_DELETED_PROJECT],
      ]);
      expect(screen.queryByText("Beta secret")).toBeNull();
    },
  );

  it('an empty log: "No events yet" with its sentence, no table and no Load more', async () => {
    await onAudit("owner");
    expect(await screen.findByRole("heading", { name: "No events yet" })).toBeTruthy();
    expect(screen.getByText(NO_EVENTS_YET)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    await expectAccessibleScreen();
  });
});

describe("Load more", () => {
  const seedMany = (count: number) => (api: FakeApi, a: FakeOrganization) => {
    for (let n = 0; n < count; n += 1)
      api.addAuditEvent(a, "project.created", { actor: "account" });
  };

  it(
    "asks the next page WITH the cursor the first page gave, KEEPS the first page, and stops at the end: the button is gone and focus is on 'That is the oldest event.'",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onAudit("owner", seedMany(55));
      await screen.findByRole("table", { name: "Audit events, newest first" });
      expect(rows()).toHaveLength(50);
      // The data layer's cursor of the fiftieth newest event: base64url of "time|id" (packages/db/src/repositories/audit.ts).
      const fiftieth = [...a.auditEvents].reverse()[49]!;
      const cursor = Buffer.from(`${fiftieth.occurredAt}|${fiftieth.id}`, "utf8").toString(
        "base64url",
      );
      const firstTimes = rows().map((row) => row.querySelector("time")!.getAttribute("dateTime"));
      await view.user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(rows()).toHaveLength(55));
      const sent = auditRequests(api, a);
      expect(sent).toEqual([{}, { cursor }]);
      // The first fifty are still there, in place, and the five older ones follow: every event once, newest first.
      const times = rows().map((row) => row.querySelector("time")!.getAttribute("dateTime"));
      expect(times.slice(0, 50)).toEqual(firstTimes);
      expect(new Set(times).size).toBe(55);
      expect([...times].sort().reverse()).toEqual(times);
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      const end = screen.getByText(OLDEST_EVENT);
      await waitFor(() => expect(document.activeElement).toBe(end));
      expect(screen.getByRole("status").textContent).toBe("Showing 55 events.");
    },
  );

  it("never page numbers: no request carries a page or offset, and the only paging parameter is the cursor", async () => {
    const { api, a, view } = await onAudit("owner", seedMany(51));
    await screen.findByRole("table", { name: "Audit events, newest first" });
    await view.user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(rows()).toHaveLength(51));
    for (const query of auditRequests(api, a))
      expect(Object.keys(query).every((key) => key === "cursor")).toBe(true);
  });

  it(
    "keeps the filters on the next page: the cursor is a position, so the filter is sent again with it, and every row stays that action",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onAudit(
        "owner",
        (api, a) => {
          for (let n = 0; n < 60; n += 1) {
            api.addAuditEvent(a, "project.renamed", { actor: "account" });
            api.addAuditEvent(a, "project.created", { actor: "account" });
          }
        },
        "?action=project.renamed",
      );
      await screen.findByRole("table", { name: "Audit events, newest first" });
      await view.user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(rows()).toHaveLength(60));
      const sent = auditRequests(api, a);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual({ action: "project.renamed", cursor: expect.any(String) });
      expect(new Set(actionsShown())).toEqual(new Set(["Project renamed"]));
    },
  );

  it("a failed next page: the rows already shown stay, the refusal is said, and Load more asks again", async () => {
    const { api, a, view } = await onAudit("owner", seedMany(52));
    await screen.findByRole("table", { name: "Audit events, newest first" });
    // The fake's own two pages, read before the override; then the next page fails ONCE and the retry gets the real second page.
    const base = `/api/organizations/${a.id}/audit-events`;
    const first = (await (await api.fetch(base, { method: "GET" })).json()) as {
      nextCursor: string;
    };
    const second: unknown = await (
      await api.fetch(`${base}?cursor=${first.nextCursor}`, { method: "GET" })
    ).json();
    let failed = false;
    api.override(`GET /organizations/${a.id}/audit-events`, (r) => {
      if (!r.path.includes("cursor=")) return json(500, errorBody("internal_error"));
      if (!failed) {
        failed = true;
        return json(500, errorBody("internal_error"));
      }
      return json(200, second);
    });
    await view.user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("The next events were not loaded")).toBeTruthy();
    expect(rows()).toHaveLength(50);
    await view.user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(rows()).toHaveLength(52));
    expect(screen.queryByText("The next events were not loaded")).toBeNull();
  });
});

describe("the filters live in the address", () => {
  it(
    "choosing an action and applying it puts it IN THE ADDRESS, asks the first page with it, and focus stays on Apply; CONTROL: Clear filters empties the address and asks again without it",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onAudit("owner", (api, a) => {
        api.addAuditEvent(a, "project.created", { actor: "account" });
        api.addAuditEvent(a, "project.renamed", { actor: "account" });
      });
      await screen.findByRole("table", { name: "Audit events, newest first" });
      await choose(view, "Action", "Project renamed");
      await apply(view);
      await waitFor(() => expect(actionsShown()).toEqual(["Project renamed"]));
      expect(pathOf(view.router)).toBe(`${organizationPage(a.id, "audit")}?action=project.renamed`);
      expect(auditRequests(api, a).at(-1)).toEqual({ action: "project.renamed" });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Apply filters" }));
      await view.user.click(screen.getByRole("button", { name: "Clear filters" }));
      await waitFor(() => expect(rows()).toHaveLength(2));
      expect(pathOf(view.router)).toBe(organizationPage(a.id, "audit"));
      expect(auditRequests(api, a).at(-1)).toEqual({});
      expect(
        within(screen.getByRole("form", { name: "Filters" })).getByRole("button", {
          name: /Action/,
        }).textContent,
      ).toContain("Any action");
    },
  );

  it("opening an address with filters applies them and shows them in the fields; Back undoes an applied filter", async () => {
    const { api, a, view } = await onAudit(
      "owner",
      (api, a) => {
        api.addAuditEvent(a, "project.created", { actor: "account" });
        api.addAuditEvent(a, "project.deleted", { actor: "account" });
      },
      "?action=project.deleted",
    );
    await screen.findByRole("table", { name: "Audit events, newest first" });
    expect(actionsShown()).toEqual(["Project deleted"]);
    expect(auditRequests(api, a)).toEqual([{ action: "project.deleted" }]);
    const form = screen.getByRole("form", { name: "Filters" });
    expect(within(form).getByRole("button", { name: /Action/ }).textContent).toContain(
      "Project deleted",
    );
    await choose(view, "Action", "Project created");
    await apply(view);
    await waitFor(() => expect(actionsShown()).toEqual(["Project created"]));
    await view.router.navigate(-1);
    await waitFor(() => expect(actionsShown()).toEqual(["Project deleted"]));
    expect(within(form).getByRole("button", { name: /Action/ }).textContent).toContain(
      "Project deleted",
    );
  });

  it(
    "a filter change starts from the FIRST page: after Load more, applying a filter asks without a cursor and shows only that query's first page",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onAudit("owner", (api, a) => {
        for (let n = 0; n < 55; n += 1)
          api.addAuditEvent(a, "project.created", { actor: "account" });
        for (let n = 0; n < 3; n += 1)
          api.addAuditEvent(a, "project.renamed", { actor: "account" });
      });
      await screen.findByRole("table", { name: "Audit events, newest first" });
      await view.user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(rows()).toHaveLength(58));
      await choose(view, "Action", "Project renamed");
      await apply(view);
      await waitFor(() => expect(rows()).toHaveLength(3));
      expect(auditRequests(api, a).at(-1)).toEqual({ action: "project.renamed" });
      expect(screen.getByText(OLDEST_EVENT)).toBeTruthy();
    },
  );

  it(
    "the actor: the current members to choose from, the sentence that former members are not listed, and the choice sent as actorUserId and kept in the address",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      let cora = null as unknown as ReturnType<FakeApi["addMember"]>;
      const { api, a, view } = await onAudit("owner", (api, a) => {
        cora = api.addMember(a, "Cora Colleague", "member");
        api.addAuditEvent(a, "project.created", { actor: cora });
        api.addAuditEvent(a, "project.created", { actor: "account" });
        api.addAuditEvent(a, "project.created"); // a former member
      });
      await screen.findByRole("table", { name: "Audit events, newest first" });
      expect(screen.getByText(FORMER_MEMBERS_HINT)).toBeTruthy();
      const form = screen.getByRole("form", { name: "Filters" });
      await view.user.click(within(form).getByRole("button", { name: /Actor/ }));
      const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
      expect(options[0]).toBe("Anyone");
      expect(options.slice(1).sort()).toEqual(
        [`Ada Example (${api.account.email})`, `Cora Colleague (${cora.email})`].sort(),
      );
      await view.user.click(screen.getByRole("option", { name: `Cora Colleague (${cora.email})` }));
      await apply(view);
      await waitFor(() => expect(rows()).toHaveLength(1));
      expect(cellsOf(rows()[0]!)[1]).toContain("Cora Colleague");
      expect(auditRequests(api, a).at(-1)).toEqual({ actorUserId: cora.userId });
      expect(pathOf(view.router)).toBe(`${organizationPage(a.id, "audit")}?actor=${cora.userId}`);
    },
  );

  it(
    "the days: From and Before as the browser's local days, sent as the UTC instants of their midnights, with the time zone stated; From included, Before not",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const at = (day: string, hour: number) => {
        const midnight = localMidnight(day)!;
        return new Date(midnight.getTime() + hour * 3_600_000).toISOString();
      };
      const { api, a, view } = await onAudit("owner", (api, a) => {
        api.addAuditEvent(a, "project.created", { actor: "account", at: at("2026-11-02", 23) });
        api.addAuditEvent(a, "project.renamed", { actor: "account", at: at("2026-11-03", 0) });
        api.addAuditEvent(a, "project.deleted", { actor: "account", at: at("2026-11-04", 23) });
        api.addAuditEvent(a, "invite.created", { actor: "account", at: at("2026-11-05", 0) });
      });
      await screen.findByRole("table", { name: "Audit events, newest first" });
      expect(screen.getByText(TIME_ZONE_NOTE)).toBeTruthy();
      expect(TIME_ZONE_NOTE).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
      fireEvent.change(screen.getByLabelText(/^From/), { target: { value: "2026-11-03" } });
      fireEvent.change(screen.getByLabelText(/^Before/), { target: { value: "2026-11-05" } });
      await apply(view);
      await waitFor(() => expect(actionsShown()).toEqual(["Project deleted", "Project renamed"]));
      expect(auditRequests(api, a).at(-1)).toEqual({
        occurredFrom: localMidnight("2026-11-03")!.toISOString(),
        occurredBefore: localMidnight("2026-11-05")!.toISOString(),
      });
      expect(pathOf(view.router)).toBe(
        `${organizationPage(a.id, "audit")}?from=2026-11-03&before=2026-11-05`,
      );
    },
  );

  it('an action filtered to nothing: "No matching events", its sentence, and Clear filters brings the log back', async () => {
    const { a, view } = await onAudit(
      "owner",
      (api, a) => {
        api.addAuditEvent(a, "project.created", { actor: "account" });
      },
      "?action=plan.changed",
    );
    expect(await screen.findByRole("heading", { name: "No matching events" })).toBeTruthy();
    expect(screen.getByText(NO_MATCHING_EVENTS)).toBeTruthy();
    await expectAccessibleScreen();
    const empty = screen.getByRole("heading", { name: "No matching events" }).parentElement!
      .parentElement!;
    await view.user.click(within(empty).getByRole("button", { name: "Clear filters" }));
    await screen.findByRole("table", { name: "Audit events, newest first" });
    expect(actionsShown()).toEqual(["Project created"]);
    expect(pathOf(view.router)).toBe(organizationPage(a.id, "audit"));
  });

  it("filters in the address that are not understood are said, and NOT sent", async () => {
    const { api, a } = await onAudit(
      "owner",
      undefined,
      "?action=project.exploded&from=2026-02-30",
    );
    expect(await screen.findByText(IGNORED_FILTERS)).toBeTruthy();
    await waitFor(() => expect(auditRequests(api, a)).toEqual([{}]));
  });
});

describe("states, the cache and the layout", () => {
  it("loading: a polite status while the log is asked; then the events", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const answer = held();
    api.override(`GET /organizations/${a.id}/audit-events`, answer.handler);
    renderApp(organizationPage(a.id, "audit"), api);
    await findPage("Audit log");
    expect((await screen.findByText("Loading events…")).getAttribute("role")).toBe("status");
    await waitFor(() => expect(answer.waiting).toBe(1));
    answer.release(() => json(200, { events: [], nextCursor: null }));
    expect(await screen.findByRole("heading", { name: "No events yet" })).toBeTruthy();
  });

  it("an error: the fixed sentence and Try again, which asks again; CONTROL: the second answer shows the events", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.addAuditEvent(a, "project.created", { actor: "account" });
    api.override(`GET /organizations/${a.id}/audit-events`, () =>
      json(500, errorBody("internal_error")),
    );
    const view = renderApp(organizationPage(a.id, "audit"), api);
    await findPage("Audit log");
    expect(await screen.findByText("Something went wrong on our side. Try again.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    const event = a.auditEvents[0]!;
    api.override(`GET /organizations/${a.id}/audit-events`, () =>
      json(200, { events: [event], nextCursor: null }),
    );
    await view.user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("table", { name: "Audit events, newest first" });
    expect(actionsShown()).toEqual([AUDIT_ACTION_WORDS["project.created"]]);
  });

  it("the projects list failing is an error too (a name it cannot check is never guessed as 'A deleted project')", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.addAuditEvent(a, "project.created", { actor: "account" });
    api.override(`GET /organizations/${a.id}/projects`, () =>
      json(500, errorBody("internal_error")),
    );
    await onAuditWith(api, a);
    expect(await screen.findByText("Something went wrong on our side. Try again.")).toBeTruthy();
    expect(screen.queryByText(A_DELETED_PROJECT)).toBeNull();
  });

  it("coming back to the tab does NOT ask the log again (newer events appear on refresh); CONTROL: the projects list, on the app's default, is asked again", async () => {
    const { api, a } = await onAudit("owner", (api, a) => {
      api.addAuditEvent(a, "project.created", { actor: "account" });
    });
    await screen.findByRole("table", { name: "Audit events, newest first" });
    const audits = auditRequests(api, a).length;
    const projects = otherRequests(api, a, "projects").length;
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => expect(otherRequests(api, a, "projects").length).toBe(projects + 1));
    expect(auditRequests(api, a).length).toBe(audits);
    focusManager.setFocused(undefined);
  });

  it("on a phone (390 px) the page does not scroll sideways: the table scrolls inside its own box, every name cell wraps, and the filters are one column below md (jsdom: the classes; the browser pass is stop 6)", async () => {
    await onAudit("owner", (api, a) => {
      api.addAuditEvent(a, "project.created", { actor: "account" });
    });
    const box = await screen.findByRole("group", { name: "Audit events, newest first" });
    expect(box.className.split(" ")).toContain("overflow-x-auto");
    const wrapping = rows()[0]!.querySelectorAll(".wrap-anywhere");
    expect(wrapping.length).toBeGreaterThanOrEqual(3);
    const grid = screen.getByRole("form", { name: "Filters" }).firstElementChild!;
    const classes = grid.className.split(" ");
    expect(classes).toContain("grid");
    expect(classes).toContain("md:grid-cols-2");
    expect(classes.filter((c) => c.startsWith("grid-cols-"))).toEqual([]);
  });
});

async function onAuditWith(api: FakeApi, a: FakeOrganization) {
  const view = renderApp(organizationPage(a.id, "audit"), api);
  await findPage("Audit log");
  return view;
}
