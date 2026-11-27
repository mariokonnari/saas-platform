import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  browserStorageUses,
  LAST_USED_FILE,
  LAST_USED_KEY,
  scanWebSource,
} from "../src/policy/web-browser-storage.js";

// Auth stop 7a: apps/web/src uses no browser storage and no console, so no token, CSRF token or password can be kept there or printed.
// Each form the scan claims to see has a sample that must be flagged, each innocent look-alike one that must not, and the real tree is read.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const names = (source: string, file = "x.ts") =>
  browserStorageUses(file, source).map((use) => use.name);

describe("what the scan flags", () => {
  it.each([
    ['localStorage.setItem("k", v);', "localStorage"],
    ['window.sessionStorage.setItem("k", v);', "sessionStorage"],
    ['const db = indexedDB.open("x");', "indexedDB"],
    ['await caches.open("x");', "caches"],
    ['await cookieStore.set("k", v);', "cookieStore"],
    ['document.cookie = "k=" + v;', "cookie"],
    ["const all = document.cookie;", "cookie"],
    ['window["localStorage"].getItem("k");', "localStorage"],
    ['document["cookie"] = v;', "cookie"],
    ["console.log(v);", "console"],
    ['console["error"](v);', "console"],
    ["const c = console;", "console"],
    ["const { setItem } = sessionStorage;", "sessionStorage"],
  ])("%s", (source, name) => {
    expect(names(source)).toContain(name);
  });

  it("in a .tsx file too", () => {
    expect(names("export const A = () => <p>{localStorage.length}</p>;", "a.tsx")).toEqual([
      "localStorage",
    ]);
  });
});

describe("what it does not flag (controls)", () => {
  it.each([
    "// localStorage is never used, nor console.log",
    "/* sessionStorage */ const x = 1;",
    'const text = "do not use localStorage or document.cookie";',
    "const cookie = parse(header);",
    "function f(cookie: string) { return cookie; }",
    "const o = { cookie: 1, console: 2 };",
    "const t = `a ${'console'} b`;",
  ])("%s", (source) => {
    expect(names(source)).toEqual([]);
  });
});

// Orgs-and-invites stop 6a, the owner's decision N373: ONE file may use localStorage, for ONE key, through three calls. Every way around
// that must still be flagged, and the same calls in any other file are flagged as before.
describe("the one exception: the last-used organization's file and key", () => {
  const declaration = `export const LAST_ORGANIZATION_KEY = "${LAST_USED_KEY}";\n`;
  const inFile = (body: string, decl = declaration) => names(decl + body, LAST_USED_FILE);

  it("the three calls with the declared key are allowed there, and only there", () => {
    const body = [
      "localStorage.getItem(LAST_ORGANIZATION_KEY);",
      "localStorage.setItem(LAST_ORGANIZATION_KEY, value);",
      "localStorage.removeItem(LAST_ORGANIZATION_KEY);",
    ].join("\n");
    expect(inFile(body)).toEqual([]);
    // Control: the very same text in any other file of the app is three findings.
    expect(names(declaration + body, "apps/web/src/screens/landing.tsx")).toEqual([
      "localStorage",
      "localStorage",
      "localStorage",
    ]);
  });

  it.each([
    ["another method: clear", "localStorage.clear();"],
    // Mutation M15 of stop 6a survived without these two: a method that ignores its argument would pass with the key as its argument.
    ["clear, even given the key", "localStorage.clear(LAST_ORGANIZATION_KEY);"],
    ["key(), even given the key", "localStorage.key(LAST_ORGANIZATION_KEY);"],
    ["another method: key", "localStorage.key(0);"],
    ["a property: length", "const n = localStorage.length;"],
    ["another key, as a literal", 'localStorage.getItem("saas.other");'],
    [
      "the key's text written out instead of its name",
      `localStorage.setItem("${LAST_USED_KEY}", v);`,
    ],
    ["another name for a key", "localStorage.removeItem(OTHER_KEY);"],
    ["no key at all", "localStorage.getItem();"],
    ["through window", "window.localStorage.getItem(LAST_ORGANIZATION_KEY);"],
    ["a bracket", 'localStorage["getItem"](LAST_ORGANIZATION_KEY);'],
    ["an alias", "const s = localStorage;\ns.getItem(LAST_ORGANIZATION_KEY);"],
    ["a method taken out", "const { getItem } = localStorage;"],
    ["a method not called", "const read = localStorage.getItem;"],
  ])("still flagged in that file: %s", (_case, body) => {
    expect(inFile(body)).toContain("localStorage");
  });

  it.each([
    [
      "sessionStorage, even with the key",
      "sessionStorage.getItem(LAST_ORGANIZATION_KEY);",
      "sessionStorage",
    ],
    ["the console", "console.log(LAST_ORGANIZATION_KEY);", "console"],
    ["a cookie", "document.cookie = LAST_ORGANIZATION_KEY;", "cookie"],
  ])("every other banned name is still flagged in that file: %s", (_case, body, name) => {
    expect(inFile(body)).toEqual([name]);
  });

  it.each([
    ["missing", ""],
    ["another value", 'export const LAST_ORGANIZATION_KEY = "saas.other";\n'],
    [
      "a let, which could be reassigned",
      `export let LAST_ORGANIZATION_KEY = "${LAST_USED_KEY}";\n`,
    ],
    ["declared twice", `${declaration}const LAST_ORGANIZATION_KEY = "${LAST_USED_KEY}";\n`],
    ["not a string literal", 'export const LAST_ORGANIZATION_KEY = prefix + "x";\n'],
  ])("without the exact declaration (%s), every use in the file is a finding", (_case, decl) => {
    expect(inFile("localStorage.getItem(LAST_ORGANIZATION_KEY);", decl)).toEqual(["localStorage"]);
  });

  it("the constants name the real file and the key the app declares", () => {
    const source = readFileSync(new URL(`../../${LAST_USED_FILE}`, import.meta.url), "utf8");
    expect(source).toContain(declaration.trim());
    expect(LAST_USED_KEY).toBe("saas.lastOrganization");
  });
});

describe("the real apps/web/src", () => {
  it("has no use of browser storage or the console, but the last-used organization's three calls", () => {
    const { files, uses } = scanWebSource(repoRoot);
    expect(files.length).toBeGreaterThan(20);
    expect(uses).toEqual([]);
    // Control: the exception is in use (the file really calls localStorage), so an empty result is not a file that stopped doing so.
    const lastUsed = readFileSync(new URL(`../../${LAST_USED_FILE}`, import.meta.url), "utf8");
    expect(
      lastUsed.match(/localStorage\.(getItem|setItem|removeItem)\(LAST_ORGANIZATION_KEY/g)?.length,
    ).toBe(3);
  });

  it("control: the files of stop 7a that hold secrets in memory are among the files read", () => {
    const { files } = scanWebSource(repoRoot);
    const relative = files.map((file) => file.split("\\").join("/"));
    for (const name of [
      "src/api/client.ts",
      "src/verify/fragment-token.ts",
      "src/screens/verify.tsx",
      "src/screens/login.tsx",
    ]) {
      expect(relative.some((file) => file.endsWith(`apps/web/${name}`))).toBe(true);
    }
  });
});
