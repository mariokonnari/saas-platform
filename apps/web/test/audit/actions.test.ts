import { AUDIT_EVENTS } from "@saas/shared";
import { describe, expect, it } from "vitest";
import { AUDIT_ACTION_WORDS, AUDIT_ACTIONS, isAuditAction } from "../../src/audit/actions.js";

// Every registered audit action has words (projects stop 5). The map is typed `Record<AuditAction, string>`, so `tsc -b` refuses a missing
// key; a test run does not type-check, so this file checks the same claim at run time, against the REGISTRY of packages/shared (the list of
// what may be written), not against the map's own keys. Each claim has a control that must fail.

/** The registered actions with no words, and the words for actions that are not registered. */
function wordProblems(
  registry: Readonly<Record<string, unknown>>,
  words: Readonly<Record<string, string>>,
) {
  return {
    missing: Object.keys(registry).filter(
      (action) => !Object.hasOwn(words, action) || words[action]!.trim() === "",
    ),
    extra: Object.keys(words).filter((action) => !Object.hasOwn(registry, action)),
  };
}

describe("every registered action has words", () => {
  it("every key of the registry has non-empty words, and the map has no word for an unregistered action", () => {
    expect(Object.keys(AUDIT_EVENTS).length).toBeGreaterThan(0);
    expect(wordProblems(AUDIT_EVENTS, AUDIT_ACTION_WORDS)).toEqual({ missing: [], extra: [] });
  });

  it("CONTROL: a registry with one more action, and a map with an empty and an extra entry, are each reported", () => {
    const registry = { ...AUDIT_EVENTS, "project.archived": {} };
    expect(wordProblems(registry, AUDIT_ACTION_WORDS).missing).toEqual(["project.archived"]);
    expect(
      wordProblems(AUDIT_EVENTS, { ...AUDIT_ACTION_WORDS, "project.created": " " }).missing,
    ).toEqual(["project.created"]);
    expect(
      wordProblems(AUDIT_EVENTS, { ...AUDIT_ACTION_WORDS, "made.up": "Made up" }).extra,
    ).toEqual(["made.up"]);
  });

  it("no two actions share words (the action filter's choices can be told apart)", () => {
    const words = Object.values(AUDIT_ACTION_WORDS);
    expect(new Set(words).size).toBe(words.length);
  });

  it("the filter's choices are exactly the registry, in its order; isAuditAction accepts those and nothing else", () => {
    expect(AUDIT_ACTIONS).toEqual(Object.keys(AUDIT_EVENTS));
    for (const action of AUDIT_ACTIONS) expect(isAuditAction(action)).toBe(true);
    for (const text of [
      "",
      "project",
      "PROJECT.CREATED",
      "toString",
      "__proto__",
      "project.created ",
    ])
      expect(isAuditAction(text)).toBe(false);
  });
});
