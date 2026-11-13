import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { browserStorageUses, scanWebSource } from "../src/policy/web-browser-storage.js";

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

describe("the real apps/web/src", () => {
  it("has no use of browser storage or the console", () => {
    const { files, uses } = scanWebSource(repoRoot);
    expect(files.length).toBeGreaterThan(20);
    expect(uses).toEqual([]);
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
