/** The command finished. Also what `help` returns. */
export const EXIT_OK = 0;
/** The command failed, or is not implemented yet. A pipeline that calls it must stop. */
export const EXIT_FAILURE = 1;
/** Wrong command line: no command, or an unknown one (sysexits.h EX_USAGE). */
export const EXIT_USAGE = 64;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

// The three maintenance commands of ADR 0007's amendment. Each will need only its own credential
// (ADR 0007 and the brief's database roles), so each will call only its own loader from env.ts. None
// is implemented in the scaffold, and so none reads the environment: this file never touches it.
const COMMANDS = {
  migrate: {
    summary: "Apply the reviewed SQL migrations and the pg-boss schema",
    credential: "MIGRATION_DATABASE_URL (migration role)",
  },
  partitions: {
    summary: "Create and drop audit-log partitions (ADR 0010)",
    credential: "MIGRATION_DATABASE_URL (migration role)",
  },
  erasure: {
    summary: "Erase one person's audit_subjects rows (ADR 0010)",
    credential: "ERASURE_DATABASE_URL (erasure role)",
  },
} as const;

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
    "Usage: ops <command>",
    "",
    "Maintenance commands. Run by an operator or the deploy pipeline, never by the API or the worker.",
    "",
    "Commands:",
    ...rows,
    `  ${"help".padEnd(width)}  Show this message`,
    "",
    "Exit codes: 0 done, 1 failed or not implemented yet, 64 wrong command line.",
  ].join("\n");
}

/** Runs the command line and returns the exit code. It does not read the environment. */
export function runCli(argv: readonly string[], io: CliIo): number {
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

  io.err(`ops ${command}: not implemented yet (scaffold). Nothing was changed.`);
  return EXIT_FAILURE;
}
