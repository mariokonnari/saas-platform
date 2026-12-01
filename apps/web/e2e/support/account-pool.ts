import { randomBytes } from "node:crypto";
import { mkdirSync, openSync, readdirSync, writeSync, closeSync } from "node:fs";
import path from "node:path";
import { newAddress } from "./mail.js";

// The account pool of the browser suite (the housekeeping pull request of the projects step; the owner's decisions N396 to N398, N400).
//
// Why: every account of the suite used to sign up from one client address, and `sign-up-address` allows 10 an hour, so the eleventh
// sign-up of a run answered 429 inside an unrelated test (N395). Now the global setup SEEDS the accounts, through the e2e database CLI's
// `seed` command and the data layer's own sign-up and verify paths, with the database URLs it took out of the environment first (N252
// unchanged: no worker holds one). Only the auth journey uses the real sign-up form; the production limits stay as they are.
//
// What a worker gets: the addresses and passwords, and nothing else (no database URL, no user id), in E2E_ACCOUNT_POOL. Every password is
// generated at run time (rule 15). A test claims ONE account with an EXCLUSIVE file create in the run's folder (`wx`: the create fails when
// the file exists), so two tests can never get the same account, whichever worker and in whatever order. A test that finds every account
// claimed fails with the message of `PoolEmpty`, never with a 429.

/** How many accounts the global setup seeds. The suite claims 15 today (projects stop 6: 10 before it, N401, and five more: three in the projects journey, one per width in its accessibility walk); the rest is headroom, grown from 16 rather than any limit (N412), and each costs one hash at setup. */
export const ACCOUNT_POOL_SIZE = 20;
/** The display name of every pooled account (a worker does not need it from the setup: it is the same for all). */
export const POOL_ACCOUNT_NAME = "E2E Person";
export const POOL_VARIABLE = "E2E_ACCOUNT_POOL";
/** The folder of the run's claims, inside the run's evidence folder (E2E_RUN_DIR). */
export const CLAIMS_FOLDER = "account-claims";

export interface PoolAccount {
  email: string;
  password: string;
}

/** 24 base64url characters from 18 random bytes: within the policy (12 to 128), and in no list of common passwords. */
export const newPassword = (): string => randomBytes(18).toString("base64url");

/** The pool of one run: addresses with the run's tag (so the teardown deletes their emails), each with its own run-time password. */
export function newPool(runTag: string, size = ACCOUNT_POOL_SIZE): PoolAccount[] {
  return Array.from({ length: size }, () => ({
    email: newAddress(runTag),
    password: newPassword(),
  }));
}

/** What the seed command reads on standard input. */
export const seedInput = (pool: readonly PoolAccount[]): string =>
  JSON.stringify({ accounts: pool.map((account) => ({ name: POOL_ACCOUNT_NAME, ...account })) });

/** The value of E2E_ACCOUNT_POOL: only the addresses and the passwords. */
export const encodePool = (pool: readonly PoolAccount[]): string =>
  JSON.stringify(pool.map(({ email, password }) => [email, password]));

export function decodePool(value: string | undefined): PoolAccount[] {
  if (value === undefined || value === "") {
    throw new Error(
      `${POOL_VARIABLE} is not set: the global setup seeds the account pool (run the suite with \`pnpm e2e\`)`,
    );
  }
  const parsed = JSON.parse(value) as unknown;
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        entry.every((part: unknown) => typeof part === "string"),
    )
  ) {
    throw new Error(`${POOL_VARIABLE} is not a list of [address, password] pairs`);
  }
  return (parsed as [string, string][]).map(([email, password]) => ({ email, password }));
}

export class PoolEmpty extends Error {
  constructor(size: number, folder: string) {
    super(
      `the account pool is empty: all ${size} seeded accounts of this run are claimed (${folder}). Raise ACCOUNT_POOL_SIZE in ` +
        "e2e/support/account-pool.ts; do not sign up instead (sign-up-address allows 10 an hour from one address, N395).",
    );
    this.name = "PoolEmpty";
  }
}

/** Makes the run's claims folder (the global setup, before any worker starts). */
export const prepareClaims = (runFolder: string): string => {
  const folder = path.join(runFolder, CLAIMS_FOLDER);
  mkdirSync(folder, { recursive: true });
  return folder;
};

/**
 * Claims the first unclaimed account: `<folder>/<index>.claim`, created with `wx`, so exactly one claimer can create it. The file holds who
 * claimed it (a test's title), for the evidence of a failed run. Any error but "it exists" is thrown as it is.
 */
export function claimAccount(
  pool: readonly PoolAccount[],
  folder: string,
  claimant: string,
): PoolAccount {
  for (const [index, account] of pool.entries()) {
    let fd: number;
    try {
      fd = openSync(path.join(folder, `${index}.claim`), "wx");
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeSync(fd, `${claimant}\n`);
    } finally {
      closeSync(fd);
    }
    return account;
  }
  throw new PoolEmpty(pool.length, folder);
}

/** How many accounts of the run were claimed (the teardown prints it beside the budget). */
export const claimedCount = (folder: string): number =>
  readdirSync(folder).filter((name) => /^\d+\.claim$/.test(name)).length;
