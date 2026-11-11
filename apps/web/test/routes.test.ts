import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appRoutes, PATHS } from "../src/routes.js";

// The landing row "The links in the emails name pages that do not exist yet" (note N222): the router serves the paths the worker writes
// into its emails. The worker's paths are read from its source (apps/web may not import the worker), every `link("/...")` call of
// apps/worker/src/handlers.ts. Stop 7a serves /verify and /login; /forgot-password and /reset are stop 7b, on a list that may only shrink:
// the test fails as soon as one of them is served, so 7b must delete its entry (the pattern of note N192, addendum).

const PENDING_UNTIL_STOP_7B = ["/forgot-password", "/reset"];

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
    expect(linkPaths(handlers)).toEqual(["/forgot-password", "/login", "/reset", "/verify"]);
  });

  it("every link path is served, except the ones pending until stop 7b", () => {
    const missing = linkPaths(handlers).filter((path) => !served.includes(path));
    expect(missing).toEqual(PENDING_UNTIL_STOP_7B);
  });

  it("the pending list expires by itself: none of its paths may be served yet", () => {
    for (const path of PENDING_UNTIL_STOP_7B) expect(served).not.toContain(path);
  });

  it("control: a new link path in the worker that nobody serves is reported", () => {
    const withNew = `${handlers}\nlink("/invite", { token });`;
    const missing = linkPaths(withNew).filter((path) => !served.includes(path));
    expect(missing).toEqual(["/forgot-password", "/invite", "/reset"]);
  });

  it("the route list is the PATHS table plus the catch-all, nothing else", () => {
    expect([...served].sort()).toEqual(Object.values(PATHS).sort());
  });
});
