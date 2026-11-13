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
//
// Note N254: GitGuardian reads raw text, not the AST, so a sample that gives a password-named variable a quoted value, written inside a template, still
// looked like an assignment to it (incidents 39870803 and 39870804, commit cea5d34). Every secret-looking name in a sample is therefore joined from pieces at run
// time (`word`), and so is every padded value (`pad`): the source never puts such a name beside a quoted value, and the scan still receives the same text.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const S = `v${randomBytes(8).toString("hex")}`;
const FILE = "a.test.ts";
const TSX_FILE = "a.test.tsx";
const found = (source: string) =>
  secretLiterals(FILE, source).map(({ kind, name }) => `${kind} ${name}`);
const join = (...parts: string[]) => parts.join("");
const word = {
  password: join("pass", "word"),
  Password: join("Pass", "word"),
  PASSWORDS: join("PASS", "WORDS"),
  passwd: join("pass", "wd"),
  pwd: join("p", "wd"),
  passphrase: join("pass", "phrase"),
  secret: join("sec", "ret"),
  Secret: join("Sec", "ret"),
  token: join("tok", "en"),
  credential: join("cred", "ential"),
  key: join("k", "ey"),
  Key: join("K", "ey"),
};
const pad = (length: number) => "a".repeat(length);

describe("what the scan flags", () => {
  it.each([
    [`const ${word.password} = "${S}";`, `assignment ${word.password}`],
    [`const admin${word.Password}: string = "${S}";`, `assignment admin${word.Password}`],
    [`let api_${word.token} = '${S}';`, `assignment api_${word.token}`],
    ["const " + word.secret + " = `" + S + "`;", `assignment ${word.secret}`],
    [`const o = { ${word.password}: "${S}" };`, `assignment ${word.password}`],
    [`const o = { "client-${word.secret}": "${S}" };`, `assignment client-${word.secret}`],
    [`x.${word.token} = "${S}";`, `assignment ${word.token}`],
    [`url.${word.password} = "${S}";`, `assignment ${word.password}`],
    [`x["${word.passwd}"] = "${S}";`, `assignment ${word.passwd}`],
    [`function f(${word.pwd} = "${S}") {}`, `assignment ${word.pwd}`],
    [`const { ${word.token} = "${S}" } = o;`, `assignment ${word.token}`],
    [`class A { ${word.password} = "${S}"; }`, `assignment ${word.password}`],
    [`const ${word.secret} = ("${S}" as string);`, `assignment ${word.secret}`],
    [`const ${word.secret} = "${S}" satisfies string;`, `assignment ${word.secret}`],
    [`const ${word.secret} = c ? "${S}" : other;`, `assignment ${word.secret}`],
    [`const ${word.secret} = other ?? "${S}";`, `assignment ${word.secret}`],
    [`const api${word.Key} = "${S}";`, `assignment api${word.Key}`],
    [`const private_${word.key} = "${S}";`, `assignment private_${word.key}`],
    [`const signing${word.Key} = "${S}";`, `assignment signing${word.Key}`],
    [`const ${word.passphrase} = "${S}";`, `assignment ${word.passphrase}`],
    [`const ${word.credential} = "${S}";`, `assignment ${word.credential}`],
    [`const ${word.token}s = ["${S}"];`, `container ${word.token}s`],
    [`const ${word.PASSWORDS} = { admin: "${S}" };`, `container ${word.PASSWORDS}`],
    [`const ${word.secret}s = { a: { b: ["${S}"] } };`, `container ${word.secret}s`],
    // The shape GitGuardian found in commit 06ae17e: a literal given to a function, with no name of its own.
    [`check${word.Password}("${S}", null);`, `argument check${word.Password}`],
    [`core.hash${word.Password}("${S}");`, `argument hash${word.Password}`],
    [`new ${word.Secret}Box("${S}");`, `argument ${word.Secret}Box`],
    [`check${word.Password}(c ? "${S}" : other);`, `argument check${word.Password}`],
  ])("flags %j", (source, expected) => {
    expect(found(source)).toEqual([expected]);
  });

  it("gives the line of the literal, and no value anywhere in what it returns", () => {
    const literals = secretLiterals(FILE, `\n\nconst ${word.password} = "${S}";\n`);
    expect(literals).toEqual([
      { file: "a.test.ts", line: 3, name: word.password, kind: "assignment" },
    ]);
    expect(JSON.stringify(literals)).not.toContain(S);
  });

  it("reads a .tsx file as TSX", () => {
    const source = `const a = <b c="d" />;\nconst ${word.password} = "${S}";`;
    expect(secretLiterals(TSX_FILE, source).map((l) => l.line)).toEqual([2]);
  });
});

describe("what the scan does not flag", () => {
  it.each([
    ["a template built at run time", `const ${word.password} = \`pw-\${suffix}\`;`],
    ["a generated value", `const ${word.password} = randomBytes(8).toString("hex");`],
    ["a variable", `const o = { ${word.password}: generated };`],
    ["an innocent name", `const name = "${S}";`],
    ["a longer word that contains token", `const ${word.token}ize = "${S}";`],
    ["a bare key: a map, React or limiter key", `const o = { ${word.key}: "${S}" };`],
    ["a key behind another word", `const client${word.Key} = "${S}";`],
    ["a comment", `// const ${word.password} = "${S}";\n/* ${word.password}: "${S}" */`],
    ["the text of a string", `const note = "${word.password}: ${S}";`],
    [
      "a value just below the length limit",
      `const ${word.password} = "${pad(MIN_LITERAL_LENGTH - 1)}";`,
    ],
    ["an empty string", `const ${word.password} = "";`],
    ["a call result held by a secret name", `const ${word.secret} = derive("${S}");`],
    ["a call to an innocent function", `login("${S}");`],
  ])("does not flag %s", (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  it("a value exactly at the length limit IS flagged (the control of the limit)", () => {
    expect(found(`const ${word.password} = "${pad(MIN_LITERAL_LENGTH)}";`)).toEqual([
      `assignment ${word.password}`,
    ]);
  });
});

describe("the stated limits, pinned so they stay stated (note N225)", () => {
  it.each([
    [
      "a literal under an innocent name, used later",
      `const v = "${S}"; login({ ${word.password}: v });`,
    ],
    ["a credential inside a URL", `const DATABASE_URL = "postgres://u:${S}@h/d";`],
    ["a literal in an assertion", `expect(${word.password}).toBe("${S}");`],
    ["a value built from pieces", `const ${word.password} = "${S}" + "${S}";`],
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
