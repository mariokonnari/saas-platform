import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPassword } from "@saas/core";
import { describe, expect, it } from "vitest";

// The hasher of the browser suite's account pool (test/support/hash-passwords.ts), run as packages/db's seed command runs it: the COMPILED
// program, as a child process, with the accounts on standard input. The owner's conditions (N400): passwords only on standard input, only
// PHC hashes on standard output, no log line, a run-time sentinel found in no output, and never part of a shipped build.

const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(apiRoot, "../..");
const PROGRAM = path.join(apiRoot, "dist", "test", "support", "hash-passwords.js");
const SOURCE = path.join(apiRoot, "test", "support", "hash-passwords.ts");

/** A sentinel built at run time (rule 15): within the policy's length, and in no list of common passwords. */
const sentinel = () => randomBytes(18).toString("base64url");
const address = () => `pool-${randomBytes(6).toString("hex")}@e2e.example.test`;

/** The argon2id PHC string the hasher writes: version 19, the three costs, a salt and a tag in unpadded base64. */
const PHC = /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/;

function run(stdin: string, args: string[] = []) {
  if (!existsSync(PROGRAM))
    throw new Error("apps/api is not built. Run `pnpm build` from the root.");
  const result = spawnSync(process.execPath, [PROGRAM, ...args], {
    input: stdin,
    encoding: "utf8",
    // Only what Node needs to start: no database URL and no secret reaches it.
    env: { PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "" },
    timeout: 60_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the account pool's hasher (a compiled child of the seed command)", () => {
  it("hashes each password from standard input into one PHC string, in order, and writes nothing else", async () => {
    const passwords = [sentinel(), sentinel()];
    const result = run(
      JSON.stringify({ accounts: passwords.map((password) => ({ email: address(), password })) }),
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n")).toBe(true);
    const { hashes, ...rest } = JSON.parse(result.stdout) as { hashes: string[] };
    expect(rest).toEqual({});
    expect(hashes).toHaveLength(2);
    for (const hash of hashes) expect(hash).toMatch(PHC);
    // The real verifier of a login accepts each password against its own hash, and not against the other one.
    expect(await verifyPassword(passwords[0], hashes[0])).toBe(true);
    expect(await verifyPassword(passwords[1], hashes[1])).toBe(true);
    expect(await verifyPassword(passwords[0], hashes[1])).toBe(false);
    for (const password of passwords) {
      expect(result.stdout.includes(password), "a password in standard output").toBe(false);
    }
  });

  it("refuses a password the verify route would refuse (the address's local part), naming the entry and no value", () => {
    const local = sentinel();
    const result = run(
      JSON.stringify({ accounts: [{ email: `${local}@e2e.example.test`, password: local }] }),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "hash-passwords: account 1: the password was refused or could not be hashed\n",
    );
    expect(`${result.stdout}${result.stderr}`.includes(local)).toBe(false);
  });

  it.each([
    ["no JSON", "not json", "standard input is not one JSON document"],
    ["no list", JSON.stringify({ accounts: "x" }), '"accounts" must be a list of 1 to 200 entries'],
    [
      "an empty list",
      JSON.stringify({ accounts: [] }),
      '"accounts" must be a list of 1 to 200 entries',
    ],
    [
      "a missing password",
      JSON.stringify({ accounts: [{ email: "a@e2e.example.test" }] }),
      "account 1 needs a string email and a string password",
    ],
  ])("refuses %s with one fixed line", (_name, stdin, message) => {
    const result = run(stdin);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`hash-passwords: ${message}\n`);
  });

  it("takes no argument, so a password can never arrive on the command line", () => {
    const password = sentinel();
    const result = run(JSON.stringify({ accounts: [{ email: address(), password }] }), [password]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "hash-passwords: takes no argument: passwords come on standard input\n",
    );
    expect(result.stderr.includes(password)).toBe(false);
  });

  it("has no logger and writes no log line (read from its source)", () => {
    const source = readFileSync(SOURCE, "utf8");
    expect(source).not.toMatch(
      /createLogger|createLoggerOptions|console\.|\.log\(|\.info\(|\.warn\(/,
    );
    // It reads nothing from the environment either: standard input is its only input.
    expect(source).not.toMatch(/process\.env/);
  });
});

describe("the hasher is never part of a shipped build", () => {
  const filesUnder = (dir: string): string[] =>
    readdirSync(path.join(repoRoot, dir), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
      .map((entry) =>
        path.relative(repoRoot, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
      );

  it("apps/api/src (what the API runs) imports nothing from its test folder", () => {
    const files = filesUnder("apps/api/src");
    expect(files.length).toBeGreaterThan(10);
    const reaching = files.filter((file) =>
      /from\s+["'][^"']*\/test\/|import\(\s*["'][^"']*\/test\//.test(
        readFileSync(path.join(repoRoot, file), "utf8"),
      ),
    );
    expect(reaching).toEqual([]);
  });

  it("only the e2e database CLI and the suite's build check name the program (no shipped source does)", () => {
    // Every file git tracks or would track (ignored build output and node_modules excluded), new files included.
    const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    // A null status is a spawn error (no git: ENOENT) or a kill by a signal; the message names which (N415, N416).
    expect(
      listed.status,
      `git ls-files: status ${String(listed.status)}, signal ${String(listed.signal)}, spawn error ${listed.error?.message ?? "none"}`,
    ).toBe(0);
    const named = listed.stdout
      .split("\n")
      .filter((file) => /^(apps|packages|tools)\/.*\.tsx?$/.test(file))
      .filter((file) => existsSync(path.join(repoRoot, file)))
      .filter((file) => readFileSync(path.join(repoRoot, file), "utf8").includes("hash-passwords"));
    expect(named.sort()).toEqual(
      [
        "apps/api/test/hash-passwords.test.ts",
        "apps/api/test/support/hash-passwords.ts",
        "apps/web/e2e/support/global-setup.ts",
        // It reads the hasher's refusal line through the seed command.
        "packages/db/test/e2e-database.test.ts",
        "packages/db/test/support/e2e-database.ts",
      ].sort(),
    );
  });
});
