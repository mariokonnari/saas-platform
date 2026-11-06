import { isPlainAddress } from "@saas/core";

// The checks of the dev-only demo command, apart from its wiring so that they can be tested directly. Nothing here reads
// `process.env` or touches the database.

/** Exit code for a wrong command line (sysexits.h EX_USAGE, the same as apps/ops). */
export const EXIT_USAGE = 64;

/**
 * Whether this process runs as production. Compared after trimming and lower-casing, so `Production` and ` production`
 * are refused too; any other value, or none, is a development run (the worker's own default).
 */
export function isProduction(nodeEnv: string | undefined): boolean {
  return nodeEnv?.trim().toLowerCase() === "production";
}

export const PRODUCTION_REFUSAL =
  "demo:email is a development command and refuses to run when NODE_ENV=production.";

export type AddressResult = { ok: true; address: string } | { ok: false; message: string };

/**
 * The one address on the command line. It is judged by the SAME guard as the mailer (`isPlainAddress`, ASCII, no display name,
 * no CR or LF), so the demo cannot create a user whose address the mailer would refuse to send to. The message never repeats
 * the argument.
 */
export function parseAddress(args: readonly string[]): AddressResult {
  if (args.length !== 1 || args[0] === undefined) {
    return { ok: false, message: "usage: pnpm --filter @saas/worker demo:email <address>" };
  }
  const address = args[0].trim();
  if (!isPlainAddress(address)) {
    return {
      ok: false,
      message: "the argument is not a plain address such as name@host (the mailer's own rule)",
    };
  }
  return { ok: true, address };
}

/** The name of the demo user. Obviously not a person. */
export const DEMO_USER_NAME = "Demo Recipient (demo:email)";
