// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { errorBody, json } from "../support/fake-api.js";
import { clearStorageAfterEach, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Create an organization (orgs-and-invites stop 6a; POST /organizations, register row 11): the name checked as the server checks it, one
// request, the new organization's page after a 201, and every failure on the field or in the form's alert.

clearStorageAfterEach();

const field = () => screen.getByLabelText(/^Organization name/);
const submit = () => screen.getByRole("button", { name: "Create organization" });

describe("create an organization", () => {
  it("is accessible (axe, classified pairs, with its control)", async () => {
    renderApp("/organizations/new", signedInApi());
    await findPage("Create an organization");
    await expectAccessibleScreen();
  });

  it("a name creates it, sends the CSRF token and the trimmed name, and opens the new organization", async () => {
    const api = signedInApi();
    const view = renderApp("/organizations/new", api);
    await findPage("Create an organization");
    await view.user.type(field(), "  Ada's team  ");
    await view.user.click(submit());
    await findPage("Ada's team");
    const sent = api.to("POST /api/organizations");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ name: "Ada's team" });
    expect(sent[0]!.headers["x-csrf-token"]).toBe(api.csrfToken);
    expect(pathOf(view.router)).toBe(organizationPage(api.organizations[0]!.id));
  });

  it("an empty name, or one over 200 characters, is refused on the field and nothing is sent", async () => {
    const view = renderApp("/organizations/new", signedInApi());
    await findPage("Create an organization");
    await view.user.click(submit());
    await waitFor(() => expect(field().getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(field());
    expect(screen.getByText("Enter a name for the organization.")).toBeTruthy();
    await view.user.click(field());
    await view.user.paste("x".repeat(201));
    await view.user.click(submit());
    expect(await screen.findByText("Use at most 200 characters.")).toBeTruthy();
    expect(view.api.to("POST /api/organizations")).toEqual([]);
    await expectAccessibleScreen();
  });

  it("control: exactly 200 characters is accepted", async () => {
    const api = signedInApi();
    const view = renderApp("/organizations/new", api);
    await findPage("Create an organization");
    await view.user.click(field());
    await view.user.paste("y".repeat(200));
    await view.user.click(submit());
    await waitFor(() => expect(api.to("POST /api/organizations")).toHaveLength(1));
  });

  it("the server's 400 goes on the field; its 429 is the form's alert with the wait, focused", async () => {
    const api = signedInApi();
    api.override("POST /organizations", () => json(400, errorBody("bad_request")));
    const view = renderApp("/organizations/new", api);
    await findPage("Create an organization");
    await view.user.type(field(), "Name");
    await view.user.click(submit());
    expect(await screen.findByText("Check the name and try again.")).toBeTruthy();

    api.override("POST /organizations", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "120" }),
    );
    await view.user.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many attempts. Try again in 2 minutes.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(pathOf(view.router)).toBe("/organizations/new");
  });
});
