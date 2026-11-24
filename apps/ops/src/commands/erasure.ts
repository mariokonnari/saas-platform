import {
  AuditErasureError,
  eraseAuditSubjects,
  eraseInviteeSnapshots,
  ROLE_NAMES,
  type AuditErasureReport,
} from "@saas/db/ops";
import { EnvError, loadErasureEnv } from "../env.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CommandContext } from "../io.js";
import { describeFailure, secretsOf } from "./safe.js";

export interface ErasureDeps {
  eraseAuditSubjects: typeof eraseAuditSubjects;
  eraseInviteeSnapshots: typeof eraseInviteeSnapshots;
}

const DEFAULT_DEPS: ErasureDeps = { eraseAuditSubjects, eraseInviteeSnapshots };
/** More than any address: standard input beyond this is refused, not read into a message. */
const MAX_STDIN_BYTES = 1024;
const NAME = "ops erasure";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `ops erasure --user <uuid>` (ADR 0010 "Erasure path" and its amendment of stop 7; register rows 1 and 30), under the
 * erasure role. It reads only `ERASURE_DATABASE_URL`. It deletes the person's `audit.audit_subjects` rows (their email
 * and display name as snapshotted with past events), one organization at a time, and nothing else: every audit_logs
 * row stays, so does the person's account. It prints counts only, never an id, an email, a name or a driver message.
 * A second run reports zero. Exit 0 done, 1 failed (the organizations already done stay erased; run it again), 64
 * wrong command line, 78 bad environment.
 *
 * `ops erasure --email-stdin` (ADR 0014 D8, orgs-and-invites stop 4b): an invitee who never had an account has snapshots with no user
 * id. The address is read from STANDARD INPUT (its first line, trimmed), never from the command line, so it is in no shell history and
 * no process list; an address given as an argument is refused before anything is read. The output is counts only, as above.
 */
export async function runErasure(
  context: CommandContext,
  deps: ErasureDeps = DEFAULT_DEPS,
): Promise<number> {
  const { io, env, args = [] } = context;
  const [flag, userId, ...extra] = args;
  const byAddress = flag === "--email-stdin" && userId === undefined;
  if (
    !byAddress &&
    (flag !== "--user" || userId === undefined || !UUID.test(userId) || extra.length > 0)
  ) {
    io.err(
      `${NAME}: expected --user <uuid> (the person's user id), or --email-stdin with the address on standard input (never on the command line). Nothing was changed.`,
    );
    return EXIT_USAGE;
  }

  let config;
  try {
    config = loadErasureEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      io.err(`${NAME}: ${error.message}`);
      return EXIT_CONFIG;
    }
    throw error;
  }
  const secrets = secretsOf(config, ["ERASURE_DATABASE_URL"]);
  const user = decodeURIComponent(new URL(config.ERASURE_DATABASE_URL).username);
  if (user !== ROLE_NAMES.erasure) {
    io.err(
      `${NAME}: ERASURE_DATABASE_URL must use the user ${ROLE_NAMES.erasure} (the only role that may delete a subject). Nothing was changed.`,
    );
    return EXIT_CONFIG;
  }

  let email: string | undefined;
  if (byAddress) {
    const input = context.stdin === undefined ? "" : await context.stdin();
    email = input.length > MAX_STDIN_BYTES ? "" : (input.split(/\r?\n/)[0] ?? "").trim();
    if (email === "") {
      io.err(`${NAME}: --email-stdin needs one address on standard input. Nothing was changed.`);
      return EXIT_USAGE;
    }
  }

  try {
    const report: AuditErasureReport =
      email === undefined
        ? await deps.eraseAuditSubjects({
            connectionString: config.ERASURE_DATABASE_URL,
            userId: (userId as string).toLowerCase(),
          })
        : await deps.eraseInviteeSnapshots({
            connectionString: config.ERASURE_DATABASE_URL,
            email,
          });
    io.out(
      `${NAME}: deleted ${report.deletedRows} audit_subjects row(s) of this ${email === undefined ? "person" : "invitee (no user id)"} in ${report.organizations} organization(s)` +
        (report.organizations > 0 ? ` (${report.deletedPerOrganization.join(", ")}).` : "."),
    );
    io.out(
      `${NAME}: audit_logs is unchanged; the person's account, sessions and memberships are not touched (account deletion is out of scope), and a later event records a new snapshot.`,
    );
    return EXIT_OK;
  } catch (error) {
    if (error instanceof AuditErasureError) {
      const done = error.partial
        ? ` Already erased: ${error.partial.deletedRows} row(s) in ${error.partial.deletedPerOrganization.length} of ${error.partial.organizations} organization(s).`
        : "";
      io.err(`${NAME}: ${error.message}${error.code ? ` (${error.code})` : ""}.${done}`);
      return EXIT_FAILURE;
    }
    // A connection failure before any statement: its class and code, redacted of the URL; it carries no row.
    io.err(`${NAME}: failed. ${describeFailure(error, secrets)} Nothing was changed.`);
    return EXIT_FAILURE;
  }
}
