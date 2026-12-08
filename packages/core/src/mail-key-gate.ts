import { EXIT_CONFIG, EXIT_UNAVAILABLE } from "./exit-codes.js";
import { describeError } from "./logging/errors.js";
import type { HttpMailKeyAccess } from "./mail/http.js";
import { MailerError } from "./mail/message.js";

// The decision the worker takes on its mail key check at start (going-public stop 7, notes N440 and N441; the landing row "A wrong SMTP
// login (535) is a permanent failure", restated for an HTTP API by N424 F5 and ADR 0016's amendment of 2026-12-04). It runs after the
// startup identity check and before the worker takes a job:
//
//   the key can only send                    -> undefined: go on and start;
//   the key can do more than send            -> 78, one line naming MAIL_API_KEY: a key that can read, change or delete the provider
//                                               account is refused like a superuser database URL (least privilege, my addition, N441);
//   the provider refuses the key, or cannot  -> 69, "worker failed to start" with the error's class, its code and the HTTP status:
//   be reached                                  a bad secret stops the deploy instead of dead-lettering every email (the record's 69,
//                                               N424 F5), and a provider that is down may be back when the supervisor restarts it.
//
// The key is never written: the check's errors carry a code and a status only (mail/http.ts).

export interface MailKeyGateOptions {
  /** The check: `() => checkHttpMailKey({ apiKey, baseUrl })`. */
  check: () => Promise<HttpMailKeyAccess>;
  log: { error(fields: object, message: string): void };
}

/** The variable every refusal names. The value is never written. */
export const MAIL_KEY_VARIABLE = "MAIL_API_KEY";

/** Runs the check and returns the exit code to stop with, or undefined when the worker may start. Never throws. */
export async function mailKeyExitCode({
  check,
  log,
}: MailKeyGateOptions): Promise<number | undefined> {
  let access: HttpMailKeyAccess;
  try {
    access = await check();
  } catch (error) {
    // The same fixed line as every other start failure of the worker: the one the signals check and a supervisor read.
    log.error(
      {
        ...describeError(error),
        ...(error instanceof MailerError && error.responseCode !== undefined
          ? { responseCode: error.responseCode }
          : {}),
        variable: MAIL_KEY_VARIABLE,
      },
      "worker failed to start",
    );
    return EXIT_UNAVAILABLE;
  }
  if (access === "sending") return undefined;
  log.error(
    { variable: MAIL_KEY_VARIABLE },
    "MAIL_API_KEY can do more than send email: refusing to start (create a key with sending access only)",
  );
  return EXIT_CONFIG;
}
