import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appRoutes, PATHS } from "../src/routes.js";

// The landing row "The links in the emails name pages that do not exist yet" (note N222): the router serves the paths the worker writes
// into its emails. The worker's paths are read from its source (apps/web may not import the worker), every `link("/...")` call of
// apps/worker/src/handlers.ts. Stop 7a served /verify and /login and held /forgot-password and /reset on a list that could only shrink;
// stop 7b serves both, so the list is empty and deleted: every link path must be served now.
//
// The list came back for one path in orgs-and-invites stop 4a (note N353 (6)): /invitations/accept, the invitation email's link. Stop 6b
// serves its page, so the list is empty and deleted again (note N380): every link path must be served now.

const handlers = readFileSync(new URL("../../worker/src/handlers.ts", import.meta.url), "utf8");

function linkPaths(source: string): string[] {
  return [
    ...new Set([...source.matchAll(/\blink\(\s*"(\/[^"]*)"/g)].map((match) => match[1] as string)),
  ].sort();
}

const served = appRoutes()
  .map((route) => route.path)
  .filter((path): path is string => path !== undefined && path !== "*");

describe("the router serves the paths of the email links", () => {
  it("the worker's links are found (the read is not empty)", () => {
    expect(linkPaths(handlers)).toEqual([
      "/forgot-password",
      "/invitations/accept",
      "/login",
      "/reset",
      "/verify",
    ]);
  });

  it("every link path of the worker is served, /invitations/accept included (orgs-and-invites stop 6b)", () => {
    const missing = linkPaths(handlers).filter((path) => !served.includes(path));
    expect(missing).toEqual([]);
    expect(served).toContain("/invitations/accept");
  });

  it("control: a new link path in the worker that nobody serves is reported", () => {
    const withNew = `${handlers}\nlink("/invite", { token });`;
    const missing = linkPaths(withNew).filter((path) => !served.includes(path));
    expect(missing).toEqual(["/invite"]);
  });

  it("the route list is the PATHS table, the organization layout (orgs-and-invites stop 6a) and the catch-all, nothing else", () => {
    expect([...served].sort()).toEqual(
      [...Object.values(PATHS), `${PATHS.organizations}/:organizationId`].sort(),
    );
  });
});
