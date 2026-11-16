import { describe, expect, it } from "vitest";
import {
  EXIT_CONFIG,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  runCli,
  usage,
  type CommandHandler,
} from "../src/cli.js";

async function run(
  argv: string[],
  handlers: Record<string, CommandHandler> = {},
  env: Record<string, string> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(
    argv,
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    { env, handlers },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** The usage lines that belong to one command: its name line and the "needs" line under it. */
function usageOf(command: string): string {
  const lines = usage().split("\n");
  const at = lines.findIndex((line) => line.trim().startsWith(command + " "));
  return `${lines[at]}\n${lines[at + 1]}`;
}

describe("ADR 0007 (amendments): the ops command line", () => {
  it("prints the usage to standard output and exits 0 for help", async () => {
    for (const flag of ["help", "--help", "-h"]) {
      const result = await run([flag]);
      expect(result.code, flag).toBe(EXIT_OK);
      expect(result.out).toBe(usage());
      expect(result.err).toBe("");
    }
  });

  it("lists the four commands and the credentials each needs", () => {
    const text = usage();
    for (const name of ["bootstrap", "migrate", "audit-partitions", "erasure"]) {
      expect(text).toContain(name);
    }
    expect(usageOf("erasure")).toContain("ERASURE_DATABASE_URL (erasure role)");
    expect(usageOf("migrate")).toContain("MIGRATION_DATABASE_URL (migration role)");
    expect(usageOf("audit-partitions")).toContain("MIGRATION_DATABASE_URL (migration role)");
    expect(usageOf("bootstrap")).toContain("ADMIN_DATABASE_URL (admin)");
  });

  it("least privilege in the usage text: only bootstrap names the admin or the runtime URL", () => {
    for (const command of ["migrate", "audit-partitions", "erasure"]) {
      const text = usageOf(command);
      expect(text, command).not.toContain("ADMIN_DATABASE_URL");
      expect(text, command).not.toContain("RUNTIME_DATABASE_URL");
    }
  });

  it("prints the usage to standard error and exits 64 when there is no command", async () => {
    const result = await run([]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.out).toBe("");
    expect(result.err).toBe(usage());
  });

  it("names an unknown command and exits 64", async () => {
    const result = await run(["drop-everything"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain('unknown command "drop-everything"');
    expect(result.err).toContain("Usage: ops <command>");
  });

  it("does not mistake an inherited object property for a command", async () => {
    expect((await run(["constructor"])).code).toBe(EXIT_USAGE);
    expect((await run(["toString"])).code).toBe(EXIT_USAGE);
  });

  it("erasure is implemented (stop 7): without --user <uuid> it exits 64 and reads nothing", async () => {
    const result = await run(["erasure"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("ops erasure: expected --user <uuid>");
    expect(result.err).not.toContain("not implemented");
    expect(result.out).toBe("");
  });

  it("hands a command only the environment it was given, and returns its exit code", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const handler: CommandHandler = async ({ env }) => {
      seen.push({ ...env });
      return 7;
    };
    const result = await run(["migrate"], { migrate: handler }, { A: "1" });
    expect(result.code).toBe(7);
    expect(seen).toEqual([{ A: "1" }]);
  });

  it("hands a command the words after its name (audit foundation stop 3: `ops audit-partitions status`), and none when there are none", async () => {
    const seen: Array<readonly string[] | undefined> = [];
    const handler: CommandHandler = async ({ args }) => {
      seen.push(args);
      return 0;
    };
    await run(["audit-partitions", "status"], { "audit-partitions": handler });
    await run(["audit-partitions"], { "audit-partitions": handler });
    expect(seen).toEqual([["status"], []]);
    // The old placeholder name is gone: the decided name is audit-partitions (ADR 0010 amendment of 2026-11-13).
    expect((await run(["partitions"])).code).toBe(EXIT_USAGE);
  });

  it("help and a wrong command line read no environment: no handler runs", async () => {
    let called = false;
    const handler: CommandHandler = async () => {
      called = true;
      return 0;
    };
    await run(["help"], { migrate: handler, bootstrap: handler });
    await run(["nope"], { migrate: handler, bootstrap: handler });
    await run([], { migrate: handler, bootstrap: handler });
    expect(called).toBe(false);
  });

  it("EXIT_CONFIG is the code of a bad environment (78), distinct from a failure", () => {
    expect(EXIT_CONFIG).toBe(78);
    expect(new Set([EXIT_OK, EXIT_FAILURE, EXIT_USAGE, EXIT_CONFIG]).size).toBe(4);
  });
});
