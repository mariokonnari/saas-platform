import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkSecretLiterals,
  isSecretName,
  isTestFile,
  MIN_LITERAL_LENGTH,
  SECRET_LITERAL_ALLOWLIST,
  scanSecretLiterals,
  secretLiterals,
  type SecretLiteral,
} from "../src/policy/test-secret-literals.js";

// CLAUDE.md rule 15 and note N225: no test or support file holds a string that looks like a credential. Every shape has a violating sample and a
// legitimate one, the limits are pinned as tests so they stay stated, and the real tree is read. The samples are built at run time, so this file obeys the rule it proves.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const S = `v${randomBytes(8).toString("hex")}`;
const FILE = "a.test.ts";
const TSX_FILE = "a.test.tsx";
const found = (source: string) =>
  secretLiterals(FILE, source).map(({ kind, name }) => `${kind} ${name}`);

describe("what the scan flags", () => {
  it.each([
    [`const password = "${S}";`, "assignment password"],
    [`const adminPassword: string = "${S}";`, "assignment adminPassword"],
    [`let api_token = '${S}';`, "assignment api_token"],
    ["const secret = `" + S + "`;", "assignment secret"],
    [`const o = { password: "${S}" };`, "assignment password"],
    [`const o = { "client-secret": "${S}" };`, "assignment client-secret"],
    [`x.token = "${S}";`, "assignment token"],
    [`url.password = "${S}";`, "assignment password"],
    [`x["passwd"] = "${S}";`, "assignment passwd"],
    [`function f(pwd = "${S}") {}`, "assignment pwd"],
    [`const { token = "${S}" } = o;`, "assignment token"],
    [`class A { password = "${S}"; }`, "assignment password"],
    [`const secret = ("${S}" as string);`, "assignment secret"],
    [`const secret = "${S}" satisfies string;`, "assignment secret"],
    [`const secret = c ? "${S}" : other;`, "assignment secret"],
    [`const secret = other ?? "${S}";`, "assignment secret"],
    [`const apiKey = "${S}";`, "assignment apiKey"],
    [`const private_key = "${S}";`, "assignment private_key"],
    [`const signingKey = "${S}";`, "assignment signingKey"],
    [`const passphrase = "${S}";`, "assignment passphrase"],
    [`const credential = "${S}";`, "assignment credential"],
    [`const tokens = ["${S}"];`, "container tokens"],
    [`const PASSWORDS = { admin: "${S}" };`, "container PASSWORDS"],
    [`const secrets = { a: { b: ["${S}"] } };`, "container secrets"],
    // The shape GitGuardian found in commit 06ae17e: a literal given to a function, with no name of its own.
    [`checkPassword("${S}", null);`, "argument checkPassword"],
    [`core.hashPassword("${S}");`, "argument hashPassword"],
    [`new SecretBox("${S}");`, "argument SecretBox"],
    [`checkPassword(c ? "${S}" : other);`, "argument checkPassword"],
  ])("flags %j", (source, expected) => {
    expect(found(source)).toEqual([expected]);
  });

  it("gives the line of the literal, and no value anywhere in what it returns", () => {
    const literals = secretLiterals(FILE, `\n\nconst password = "${S}";\n`);
    expect(literals).toEqual([
      { file: "a.test.ts", line: 3, name: "password", kind: "assignment" },
    ]);
    expect(JSON.stringify(literals)).not.toContain(S);
  });

  it("reads a .tsx file as TSX", () => {
    const source = `const a = <b c="d" />;\nconst password = "${S}";`;
    expect(secretLiterals(TSX_FILE, source).map((l) => l.line)).toEqual([2]);
  });
});

describe("what the scan does not flag", () => {
  it.each([
    ["a template built at run time", "const password = `pw-${suffix}`;"],
    ["a generated value", `const password = randomBytes(8).toString("hex");`],
    ["a variable", "const o = { password: generated };"],
    ["an innocent name", `const name = "${S}";`],
    ["a longer word that contains token", `const tokenize = "${S}";`],
    ["a bare key: a map, React or limiter key", `const o = { key: "${S}" };`],
    ["a key behind another word", `const clientKey = "${S}";`],
    ["a comment", `// const password = "${S}";\n/* password: "${S}" */`],
    ["the text of a string", `const note = "password: ${S}";`],
    [
      "a value just below the length limit",
      `const password = "${"a".repeat(MIN_LITERAL_LENGTH - 1)}";`,
    ],
    ["an empty string", `const password = "";`],
    ["a call result held by a secret name", `const secret = derive("${S}");`],
    ["a call to an innocent function", `login("${S}");`],
  ])("does not flag %s", (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  it("a value exactly at the length limit IS flagged (the control of the limit)", () => {
    expect(found(`const password = "${"a".repeat(MIN_LITERAL_LENGTH)}";`)).toEqual([
      "assignment password",
    ]);
  });
});

describe("the stated limits, pinned so they stay stated (note N225)", () => {
  it.each([
    ["a literal under an innocent name, used later", `const v = "${S}"; login({ password: v });`],
    ["a credential inside a URL", `const DATABASE_URL = "postgres://u:${S}@h/d";`],
    ["a literal in an assertion", `expect(password).toBe("${S}");`],
    ["a value built from pieces", `const password = "${S}" + "${S}";`],
  ])("cannot see %s", (_name, source) => {
    expect(found(source)).toEqual([]);
  });
});

describe("names and files", () => {
  it.each([
    "password",
    "userPassword",
    "PASSWORDS",
    "db_passwd",
    "client-secret",
    "csrfToken",
    "API_KEY",
    "apikey",
    "hmacKey",
  ])("%s is a secret name", (name) => {
    expect(isSecretName(name)).toBe(true);
  });

  it.each(["name", "tokenize", "passwordless", "key", "clientKey", "singleton_key", "monkey"])(
    "%s is not",
    (name) => {
      expect(isSecretName(name)).toBe(false);
    },
  );

  it.each([
    "apps/api/test/a.ts",
    "apps/api/test/support/b.ts",
    "packages/db/test/leak/c.test.ts",
    "apps/worker/src/env.test.ts",
    "apps/web/test/d.test.tsx",
    "tools/test/e.test.ts",
    "packages/shared/src/f.spec.ts",
  ])("%s is scanned", (file) => {
    expect(isTestFile(file)).toBe(true);
  });

  it.each([
    "apps/api/src/app.ts",
    "packages/core/src/mail/link.ts",
    "tools/src/policy/core-rules.ts",
    "tools/lint-fixtures/packages/db/test/a.ts",
    "tools/guard-fixtures/a.test.ts",
    "apps/api/test/readme.md",
  ])("%s is not", (file) => {
    expect(isTestFile(file)).toBe(false);
  });
});

describe("the allowlist check", () => {
  const literal = (name: string): SecretLiteral => ({
    file: "a.test.ts",
    line: 1,
    name,
    kind: "assignment",
  });
  const entry = (name: string, count: number) => ({
    file: "a.test.ts",
    name,
    count,
    reason: "a reason that says why this is not a credential",
  });

  it("an empty allowlist reports every literal", () => {
    expect(checkSecretLiterals([literal("password")], []).unlisted).toEqual([literal("password")]);
  });

  it("an entry with the exact number covers its literals", () => {
    expect(checkSecretLiterals([literal("a"), literal("a")], [entry("a", 2)])).toEqual({
      unlisted: [],
      wrongCount: [],
    });
  });

  it("one more literal under a listed name fails", () => {
    expect(checkSecretLiterals([literal("a"), literal("a")], [entry("a", 1)]).wrongCount).toEqual([
      { file: "a.test.ts", name: "a", expected: 1, actual: 2 },
    ]);
  });

  it("an entry that matches nothing any more fails, so it cannot go stale", () => {
    expect(checkSecretLiterals([], [entry("a", 1)]).wrongCount).toEqual([
      { file: "a.test.ts", name: "a", expected: 1, actual: 0 },
    ]);
  });

  it("another file with the same name is not covered", () => {
    const other = { ...literal("a"), file: "b.test.ts" };
    expect(checkSecretLiterals([other], [entry("a", 1)]).unlisted).toEqual([other]);
  });
});

describe("the real tree", () => {
  const scan = scanSecretLiterals(repoRoot);

  it("reads the test and support files", () => {
    expect(scan.filesRead).toBeGreaterThan(200);
  });

  it("holds no password-like literal outside the allowlist", () => {
    const { unlisted, wrongCount } = checkSecretLiterals(scan.literals);
    expect(unlisted).toEqual([]);
    expect(wrongCount).toEqual([]);
  });

  it("every allowlist entry is unique and carries a reason that is a sentence", () => {
    const keys = SECRET_LITERAL_ALLOWLIST.map(({ file, name }) => `${file} ${name}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { reason } of SECRET_LITERAL_ALLOWLIST) {
      expect(reason.length).toBeGreaterThanOrEqual(30);
      expect(reason).not.toMatch(/legacy|old file|todo|temporary/i);
    }
  });

  it("no allowlist entry names a password word: those are generated, never excused", () => {
    expect(SECRET_LITERAL_ALLOWLIST.filter(({ name }) => /passw|pwd/i.test(name))).toEqual([
      expect.objectContaining({ name: "PasswordBusyError" }),
    ]);
  });
});
