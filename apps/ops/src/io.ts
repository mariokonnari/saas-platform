import type { Source } from "./env.js";

/** The command finished. Also what `help` returns. */
export const EXIT_OK = 0;
/** The command failed, or is not implemented yet. A pipeline that calls it must stop. */
export const EXIT_FAILURE = 1;
/** Wrong command line: no command, or an unknown one (sysexits.h EX_USAGE). */
export const EXIT_USAGE = 64;
/** The environment is missing or invalid (sysexits.h EX_CONFIG, the code the API and the worker use too). */
export const EXIT_CONFIG = 78;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

/** What a command receives: where to write, and the environment it may read through its own loader. */
export interface CommandContext {
  io: CliIo;
  env: Source;
  /** The words after the command name (`ops audit-partitions status` gives ["status"]). */
  args?: readonly string[];
  /**
   * Reads standard input to its end (orgs-and-invites stop 4b: `ops erasure --email-stdin`, so an address is never on the command line or
   * in the shell history). main.ts wires it to process.stdin; a test passes its own.
   */
  stdin?: () => Promise<string>;
}

export type CommandHandler = (context: CommandContext) => Promise<number>;
