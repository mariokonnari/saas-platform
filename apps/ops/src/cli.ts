import { runAuditPartitions } from "./commands/audit-partitions.js";
import { runBootstrap } from "./commands/bootstrap.js";
import { runErasure } from "./commands/erasure.js";
import { runMigrate } from "./commands/migrate.js";
import type { Source } from "./env.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliIo, type CommandHandler } from "./io.js";

export { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./io.js";
export type { CliIo, CommandHandler } from "./io.js";

// The maintenance commands of ADR 0007's amendments. Each command reads only its own credentials, through
// its own loader in env.ts, and only when it runs: this file never touches `process.env` (main.ts passes it
// in), so `help` and a wrong command line read nothing. `erasure` is built in audit foundation stop 7.
const COMMANDS = {
  bootstrap: {
    summary: "Create the three database roles and set who may enter the database (once per server)",
    credential: "ADMIN_DATABASE_URL (admin) and the three role URLs, whose passwords it sets",
    handler: runBootstrap as CommandHandler | undefined,
  },
  migrate: {
    summary: "Apply the reviewed SQL migrations and the pg-boss schema",
    credential: "MIGRATION_DATABASE_URL (migration role)",
    handler: runMigrate as CommandHandler | undefined,
  },
  "audit-partitions": {
    summary:
      "Create the audit tables' month partitions ahead, drop expired ones, report headroom and the DEFAULT alarm (ADR 0010); subcommands: run (default), status, repair-default",
    credential: "MIGRATION_DATABASE_URL (migration role)",
    handler: runAuditPartitions as CommandHandler | undefined,
  },
  erasure: {
    summary:
      "Erase one person's personal snapshots (audit_subjects rows) in every organization; audit_logs unchanged (ADR 0010); usage: erasure --user <uuid>, or erasure --email-stdin (an invitee with no account: the address on standard input, ADR 0014 D8)",
    credential: "ERASURE_DATABASE_URL (erasure role)",
    handler: runErasure as CommandHandler | undefined,
  },
};

type CommandName = keyof typeof COMMANDS;

function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

export function usage(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  const rows = Object.entries(COMMANDS).map(
    ([name, { summary, credential }]) =>
      `  ${name.padEnd(width)}  ${summary}\n  ${" ".repeat(width)}  needs ${credential}`,
  );
  return [
    "Usage: ops <command> [subcommand]",
    "",
    "Maintenance commands. Run by an operator or the deploy pipeline, never by the API or the worker.",
    "",
    "Commands:",
    ...rows,
    `  ${"help".padEnd(width)}  Show this message`,
    "",
    "Exit codes: 0 done, 1 failed or not implemented yet, 64 wrong command line, 78 bad environment.",
  ].join("\n");
}

export interface CliContext {
  /** The environment a command may read through its own loader. main.ts passes `process.env`. */
  env: Source;
  /** Standard input, read to its end. main.ts passes process.stdin's; only `erasure --email-stdin` reads it. */
  stdin?: () => Promise<string>;
  /** Replaces a command's implementation. Tests use it so that no command touches a database. */
  handlers?: Partial<Record<CommandName, CommandHandler>>;
}

/** Runs the command line and returns the exit code. */
export async function runCli(
  argv: readonly string[],
  io: CliIo,
  context: CliContext = { env: {} },
): Promise<number> {
  const [command] = argv;

  if (command === undefined) {
    io.err(usage());
    return EXIT_USAGE;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    io.out(usage());
    return EXIT_OK;
  }
  if (!isCommand(command)) {
    io.err(`ops: unknown command "${command}"\n\n${usage()}`);
    return EXIT_USAGE;
  }

  const handler = context.handlers?.[command] ?? COMMANDS[command].handler;
  if (handler === undefined) {
    io.err(`ops ${command}: not implemented yet. Nothing was changed.`);
    return EXIT_FAILURE;
  }
  return handler({
    io,
    env: context.env,
    args: argv.slice(1),
    ...(context.stdin === undefined ? {} : { stdin: context.stdin }),
  });
}
