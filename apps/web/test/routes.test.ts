import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appRoutes, PATHS } from "../src/routes.js";

// The landing row "The links in the emails name pages that do not exist yet" (note N222): the router serves the paths the worker writes
// into its emails. The worker's paths are read from its source (apps/web may not import the worker), every `link("/...")` call of
// apps/worker/src/handlers.ts. Stop 7a served /verify and /login and held /forgot-password and /reset on a list that could only shrink;
// stop 7b serves both, so the list is empty and deleted: every link path must be served now.
//
// THE LIST IS BACK FOR ONE PATH (orgs-and-invites stop 4a, note N353 (6)), with the precedent's rules: the invitation email (the first tenant
// job) links to /invitations/accept, whose page is the web stop of the step (stop 6; its API is stops 4b and 5). No running app can create an
// invitation before stop 5's route, so no real email carries the link before then. The list is frozen at birth: an entry not born on it is
// growth and fails, a listed path that is served fails until it is removed, and it must be empty by stop 6. The owner split stop 6 into 6a
// (the shell and the organization screens) and 6b (members, invitations and the accept pages), so the path is served, and the list
// emptied, in stop 6b (note N373).
const NOT_YET_SERVED: readonly string[] = ["/invitations/accept"];
const NOT_YET_SERVED_AT_BIRTH: readonly string[] = Object.freeze(["/invitations/accept"]);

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

  it("every link path is served, but the frozen list's (which must be empty by orgs-and-invites stop 6)", () => {
    const missing = linkPaths(handlers).filter((path) => !served.includes(path));
    expect(missing).toEqual([...NOT_YET_SERVED]);
  });

  it("the not-yet-served list may only shrink: nothing joins it, and a served path leaves it", () => {
    expect(NOT_YET_SERVED.filter((path) => !NOT_YET_SERVED_AT_BIRTH.includes(path))).toEqual([]);
    expect(Object.isFrozen(NOT_YET_SERVED_AT_BIRTH)).toBe(true);
    expect(NOT_YET_SERVED.filter((path) => served.includes(path))).toEqual([]);
    // Control: a path added to the list is growth.
    const grown = [...NOT_YET_SERVED, "/invite"];
    expect(grown.filter((path) => !NOT_YET_SERVED_AT_BIRTH.includes(path))).toEqual(["/invite"]);
  });

  it("control: a new link path in the worker that nobody serves is reported", () => {
    const withNew = `${handlers}\nlink("/invite", { token });`;
    const missing = linkPaths(withNew).filter(
      (path) => !served.includes(path) && !NOT_YET_SERVED.includes(path),
    );
    expect(missing).toEqual(["/invite"]);
  });

  it("the route list is the PATHS table, the organization layout (orgs-and-invites stop 6a) and the catch-all, nothing else", () => {
    expect([...served].sort()).toEqual(
      [...Object.values(PATHS), `${PATHS.organizations}/:organizationId`].sort(),
    );
  });
});
