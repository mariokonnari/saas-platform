import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isMembershipKey, organizationOfKey, queryKeys } from "../../src/queries/keys.js";

// The query keys (orgs-and-invites stop 6a; D12, note N323). Every key names its person, and every key of an organization's data names the
// organization, read back by `organizationOfKey` for the 404 rule. Each claim has a control that must fail. The behaviour this protects (B's
// screen never shows A's data) is tested on the screen in organization-switch.test.tsx.

const USER = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const PROJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const organizationKeys = (id: string) => [
  queryKeys.membership(USER, id),
  queryKeys.settings(USER, id),
  // Projects stop 4: the list and one project.
  queryKeys.projects(USER, id),
  queryKeys.project(USER, id, PROJECT),
  // Projects stop 5: the audit log, with and without filters.
  queryKeys.auditEvents(USER, id, {}),
  queryKeys.auditEvents(USER, id, { action: "project.renamed" }),
];

describe("the keys name whose data they are", () => {
  it("every key starts with the person", () => {
    for (const key of [queryKeys.myOrganizations(USER), ...organizationKeys(A)]) {
      expect(key.slice(0, 2)).toEqual(["user", USER]);
    }
  });

  it("every key of an organization's data holds the organization id, read back by organizationOfKey", () => {
    for (const key of organizationKeys(A)) {
      expect(key).toContain(A);
      expect(organizationOfKey(key)).toBe(A);
    }
    expect(organizationOfKey(queryKeys.myOrganizations(USER))).toBeUndefined();
  });

  it("the same kind of data of two organizations has two different keys", () => {
    expect(queryKeys.settings(USER, A)).not.toEqual(queryKeys.settings(USER, B));
    expect(queryKeys.membership(USER, A)).not.toEqual(queryKeys.membership(USER, B));
    expect(queryKeys.projects(USER, A)).not.toEqual(queryKeys.projects(USER, B));
    expect(queryKeys.project(USER, A, PROJECT)).not.toEqual(queryKeys.project(USER, B, PROJECT));
  });

  it("a project's key is NOT below the list's key, so invalidating the list exactly never touches a project (projects stop 4)", () => {
    const list = queryKeys.projects(USER, A);
    const one = queryKeys.project(USER, A, PROJECT);
    expect(one.slice(0, list.length)).not.toEqual(list);
  });

  it("the audit log's key holds the organization and the FILTERS: another organization or another set of filters is another entry (projects stop 5)", () => {
    const filters = {
      action: "project.renamed" as const,
      occurredFrom: "2026-11-29T22:00:00.000Z",
    };
    expect(queryKeys.auditEvents(USER, A, filters)).not.toEqual(
      queryKeys.auditEvents(USER, B, filters),
    );
    expect(queryKeys.auditEvents(USER, A, filters)).not.toEqual(queryKeys.auditEvents(USER, A, {}));
    expect(queryKeys.auditEvents(USER, A, filters).at(-1)).toEqual(filters);
    // CONTROL: the same organization and filters is the same entry (so Load more adds to it).
    expect(queryKeys.auditEvents(USER, A, { ...filters })).toEqual(
      queryKeys.auditEvents(USER, A, filters),
    );
  });

  it("the same organization for two people has two different keys (the user id is part of every key)", () => {
    const other = "22222222-2222-4222-8222-222222222222";
    expect(queryKeys.settings(USER, A)).not.toEqual(queryKeys.settings(other, A));
  });

  it("control: a key without the organization id is not read as an organization's (so its 404 would ask nothing)", () => {
    expect(organizationOfKey(["user", USER, "settings"])).toBeUndefined();
    expect(organizationOfKey(["organization", A, "settings"])).toBeUndefined();
  });

  it("only the membership key is the membership key (its own 404 is the answer, query-client.ts)", () => {
    expect(isMembershipKey(queryKeys.membership(USER, A))).toBe(true);
    expect(isMembershipKey(queryKeys.settings(USER, A))).toBe(false);
    expect(isMembershipKey(queryKeys.myOrganizations(USER))).toBe(false);
    // Control: a longer key that merely contains "membership" is not it.
    expect(isMembershipKey([...queryKeys.membership(USER, A), "extra"])).toBe(false);
  });
});

describe("every query key of the app comes from keys.ts", () => {
  const srcDir = path.join(import.meta.dirname, "../../src");
  const sources = readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));

  /** The files that write a `queryKey:` themselves, with anything but a call of queryKeys. */
  const handWritten = (text: string) => /queryKey\s*:(?!\s*queryKeys\.)/.test(text);

  it("no source file writes a query key by hand", () => {
    expect(sources.length).toBeGreaterThan(40);
    const found = sources
      .filter((file) => handWritten(readFileSync(file, "utf8")))
      .map((file) => path.relative(srcDir, file).split(path.sep).join("/"));
    expect(found).toEqual([]);
  });

  it("control: a hand-written key is found", () => {
    expect(handWritten('useQuery({ queryKey: ["settings"], queryFn })')).toBe(true);
    expect(handWritten("queryOptions({ queryKey: queryKeys.settings(u, o), queryFn })")).toBe(
      false,
    );
  });
});
