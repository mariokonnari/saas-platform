import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RATE_LIMIT_BUCKETS } from "@saas/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_POOL_SIZE,
  claimAccount,
  claimedCount,
  decodePool,
  encodePool,
  newPool,
  PoolEmpty,
  prepareClaims,
  seedInput,
} from "../e2e/support/account-pool.js";
import {
  ADDRESS_BUCKETS,
  BudgetExceeded,
  budgetProblems,
  budgetRows,
  formatBudget,
  prepareLedger,
  readLedger,
  spendIn,
} from "../e2e/support/rate-ledger.js";

// The account pool and the rate-limit ledger of the browser suite (the housekeeping pull request of the projects step; N396 to N398, N400),
// tested where `pnpm test` runs. The pool: run-time passwords, only addresses and passwords for the workers, a claim that two tests can
// never share, and an empty pool that says so. The ledger: the seven per-address buckets, a refusal before a limit that names the bucket,
// and the teardown's comparison with the run's rows.

const e2eRoot = fileURLToPath(new URL("../e2e/", import.meta.url));
const folders: string[] = [];
const scratch = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "e2e-pool-"));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("the account pool", () => {
  it("makes run-time passwords and addresses that carry the run's tag, all different", () => {
    const pool = newPool("0123abcd");
    expect(pool).toHaveLength(ACCOUNT_POOL_SIZE);
    for (const { email, password } of pool) {
      expect(email).toMatch(/^e2e-0123abcd-[0-9a-f]{8}@e2e\.example\.test$/);
      expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    }
    expect(new Set(pool.map((a) => a.email)).size).toBe(pool.length);
    expect(new Set(pool.map((a) => a.password)).size).toBe(pool.length);
    // Two runs share nothing.
    const other = newPool("0123abcd");
    expect(other.some((a) => pool.some((b) => b.password === a.password))).toBe(false);
  });

  it("hands the workers only the addresses and the passwords, and the seed a name besides", () => {
    const pool = newPool("0123abcd", 3);
    const encoded = encodePool(pool);
    expect(JSON.parse(encoded)).toEqual(pool.map((a) => [a.email, a.password]));
    expect(decodePool(encoded)).toEqual(pool);
    expect(JSON.parse(seedInput(pool))).toEqual({
      accounts: pool.map((a) => ({ name: "E2E Person", email: a.email, password: a.password })),
    });
    expect(() => decodePool(undefined)).toThrow("E2E_ACCOUNT_POOL is not set");
    expect(() => decodePool(JSON.stringify([{ email: "a", password: "b", id: "c" }]))).toThrow(
      "not a list of [address, password] pairs",
    );
  });

  it("gives every claim its own account: a claimed account is never handed out again", () => {
    const pool = newPool("0123abcd", 5);
    const folder = prepareClaims(scratch());
    const claimed = pool.map((_, index) => claimAccount(pool, folder, `test ${index}`).email);
    expect(claimed).toEqual(pool.map((a) => a.email));
    expect(new Set(claimed).size).toBe(pool.length);
    expect(claimedCount(folder)).toBe(5);
    // Each claim file names its claimant, for the evidence of a failed run.
    expect(readFileSync(path.join(folder, "3.claim"), "utf8")).toBe("test 3\n");
  });

  it("two claimers of one folder (two pool readers, as two workers would be) never get the same account", () => {
    const pool = newPool("0123abcd", 4);
    const folder = prepareClaims(scratch());
    const first = decodePool(encodePool(pool));
    const second = decodePool(encodePool(pool));
    const got = [
      claimAccount(first, folder, "a"),
      claimAccount(second, folder, "b"),
      claimAccount(first, folder, "c"),
      claimAccount(second, folder, "d"),
    ].map((a) => a.email);
    expect(new Set(got).size).toBe(4);
  });

  it("an empty pool fails with a message that says so, never with a 429", () => {
    const pool = newPool("0123abcd", 2);
    const folder = prepareClaims(scratch());
    claimAccount(pool, folder, "a");
    claimAccount(pool, folder, "b");
    const empty = (() => {
      try {
        claimAccount(pool, folder, "c");
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(empty).toBeInstanceOf(PoolEmpty);
    expect((empty as Error).message).toContain(
      "the account pool is empty: all 2 seeded accounts of this run are claimed",
    );
    expect((empty as Error).message).toContain("Raise ACCOUNT_POOL_SIZE");
    expect((empty as Error).message).not.toMatch(/429/);
  });
});

describe("the rate-limit ledger", () => {
  it("counts exactly the nine per-address buckets of the API's policy (the two of POST /demo since going-public stop 6.2)", () => {
    expect([...ADDRESS_BUCKETS].sort()).toEqual(
      [
        "demo-start-address",
        "demo-start-address-day",
        "forgot-address",
        "invitation-link-address",
        "login-address",
        "reset-address",
        "resend-address",
        "sign-up-address",
        "verify-address",
      ].sort(),
    );
    for (const bucket of ADDRESS_BUCKETS) expect(RATE_LIMIT_BUCKETS[bucket].key).toBe("address");
  });

  it("numbers each declared call, and refuses the call past the limit BEFORE it is made, naming the bucket", () => {
    const root = prepareLedger(scratch());
    const { max } = RATE_LIMIT_BUCKETS["sign-up-address"];
    for (let call = 1; call <= max; call += 1) {
      expect(spendIn(root, "sign-up-address", `call ${call}`)).toBe(call);
    }
    expect(() => spendIn(root, "sign-up-address", "one too many")).toThrow(BudgetExceeded);
    expect(() => spendIn(root, "sign-up-address", "one too many")).toThrow(
      `this call would be number ${max + 1} of "sign-up-address" in this run, whose limit is ${max} per 60 minutes`,
    );
    // The refused call took no slot, and another bucket is unaffected.
    expect(readLedger(root)["sign-up-address"]).toBe(max);
    expect(spendIn(root, "login-address", "a login")).toBe(1);
    expect(readLedger(root)["login-address"]).toBe(1);
    expect(readdirSync(path.join(root, "login-address"))).toEqual(["1.call"]);
  });

  it("the teardown's comparison: equal rows pass; a call the API counted and nobody declared is named by its bucket", () => {
    const root = prepareLedger(scratch());
    spendIn(root, "login-address", "x");
    spendIn(root, "login-address", "y");
    spendIn(root, "verify-address", "z");
    const ledger = readLedger(root);
    expect(budgetProblems(budgetRows(ledger, { "login-address": 2, "verify-address": 1 }))).toEqual(
      [],
    );
    // A row of another kind of bucket (per account) is not the ledger's business.
    expect(
      budgetProblems(
        budgetRows(ledger, { "login-address": 2, "verify-address": 1, "login-account": 7 }),
      ),
    ).toEqual([]);

    const undeclared = budgetProblems(
      budgetRows(ledger, { "login-address": 3, "verify-address": 1 }),
    );
    expect(undeclared).toHaveLength(1);
    expect(undeclared[0]).toContain(
      '"login-address": the API counted 3 calls, the ledger declares 2',
    );
    expect(undeclared[0]).toContain("not declared in the helper that makes it");

    const unmade = budgetProblems(budgetRows(ledger, { "login-address": 2 }));
    expect(unmade).toEqual([
      '"verify-address": the ledger declares 1 calls, the API counted 0: a declared call was not made (a test that failed before it, or a declaration without its call)',
    ]);
  });

  it("the printed budget has one line per bucket with its limit, window, ledger, measured count and headroom", () => {
    const root = prepareLedger(scratch());
    spendIn(root, "login-address", "x");
    const rows = budgetRows(readLedger(root), { "login-address": 1 });
    expect(rows.find((row) => row.bucket === "login-address")).toEqual({
      bucket: "login-address",
      max: 30,
      windowSeconds: 900,
      ledger: 1,
      measured: 1,
      headroom: 29,
    });
    const table = formatBudget(rows, 3, 16).split("\n");
    expect(table).toHaveLength(1 + 1 + ADDRESS_BUCKETS.length + 1);
    expect(table[1]).toMatch(/^bucket\s+limit\s+window\s+ledger\s+measured\s+headroom$/);
    expect(table.find((line) => line.startsWith("login-address"))).toMatch(
      /^login-address\s+30\s+15 min\s+1\s+1\s+29$/,
    );
    expect(table.find((line) => line.startsWith("sign-up-address"))).toMatch(
      /^sign-up-address\s+10\s+60 min\s+0\s+0\s+10$/,
    );
    expect(table.at(-1)).toBe("account pool: 3 of 16 claimed");
  });
});

// The calls that consume a per-address bucket are made by the helpers of support/fixtures.ts, which declare each one first. A spec that
// clicks one of those buttons itself, or posts to one of those routes, would make an undeclared call: the teardown's equality would catch it
// after a full run; this scan names the file at once.
const LIMITED_BUTTONS = [
  "Log in",
  "Create account",
  "Set password",
  "Send reset link",
  "Set new password",
  "Create account and join",
];
/** A request made to a limited route (a `post` or `fetch` call); a `waitForResponse` that only READS the login's answer is not one. */
const LIMITED_ROUTES =
  /\.(?:post|fetch)\(\s*[^)]*\/api\/(?:auth\/(?:login|sign-up|verify|forgot-password|reset-password|resend-verification)|invitations\/(?:preview|accept|register))\b/;

function undeclaredCalls(file: string, source: string): string[] {
  const found: string[] = [];
  for (const button of LIMITED_BUTTONS) {
    const click = new RegExp(
      String.raw`getByRole\(\s*"button",\s*\{\s*name:\s*"${button}"\s*[,}][^\n]*\n?[^\n]*\.click\(`,
    );
    if (click.test(source)) found.push(`${file}: clicks "${button}" itself`);
  }
  if (LIMITED_ROUTES.test(source)) found.push(`${file}: calls a limited route itself`);
  return found;
}

describe("no spec makes an undeclared call of a per-address bucket", () => {
  const files = readdirSync(e2eRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) =>
      path.relative(e2eRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    );

  it("reads the real folder (every spec and support file but the helpers' own)", () => {
    expect(files).toContain("journey.spec.ts");
    expect(files).toContain("support/fixtures.ts");
    expect(files.length).toBeGreaterThan(10);
  });

  it("only support/fixtures.ts clicks a limited button or calls a limited route", () => {
    const found = files
      .filter((file) => file !== "support/fixtures.ts")
      .flatMap((file) => undeclaredCalls(file, readFileSync(path.join(e2eRoot, file), "utf8")));
    expect(found).toEqual([]);
  });

  it("the control: a raw click on Log in (on one line or two), and a direct POST to the login route, are each found", () => {
    expect(
      undeclaredCalls("a.spec.ts", 'await page.getByRole("button", { name: "Log in" }).click();'),
    ).toEqual(['a.spec.ts: clicks "Log in" itself']);
    expect(
      undeclaredCalls(
        "b.spec.ts",
        'await guest\n  .getByRole("button", { name: "Create account and join" })\n  .click();',
      ),
    ).toEqual(['b.spec.ts: clicks "Create account and join" itself']);
    expect(
      undeclaredCalls(
        "c.spec.ts",
        'await page.getByRole("button", {\n  name: "Set password",\n}).click();',
      ),
    ).toEqual(['c.spec.ts: clicks "Set password" itself']);
    expect(
      undeclaredCalls("d.spec.ts", "await request.post(`${origin}/api/auth/login`, { data });"),
    ).toEqual(["d.spec.ts: calls a limited route itself"]);
    // A click on a button that consumes no bucket is not flagged.
    expect(
      undeclaredCalls("e.spec.ts", 'await page.getByRole("button", { name: "Log out" }).click();'),
    ).toEqual([]);
  });
});
