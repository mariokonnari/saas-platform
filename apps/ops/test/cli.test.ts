import { describe, expect, it } from "vitest";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli, usage } from "../src/cli.js";

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("ADR 0007 (amendment): the ops command line", () => {
  it("prints the usage to standard output and exits 0 for help", () => {
    for (const flag of ["help", "--help", "-h"]) {
      const result = run(flag);
      expect(result.code, flag).toBe(EXIT_OK);
      expect(result.out).toBe(usage());
      expect(result.err).toBe("");
    }
  });

  it("lists the three commands and the one credential each will need", () => {
    const text = usage();
    for (const name of ["migrate", "partitions", "erasure"]) expect(text).toContain(name);
    expect(text).toContain("ERASURE_DATABASE_URL (erasure role)");
    expect(text).toContain("MIGRATION_DATABASE_URL (migration role)");
    expect(text).not.toContain("RUNTIME_DATABASE_URL");
  });

  it("prints the usage to standard error and exits 64 when there is no command", () => {
    const result = run();
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.out).toBe("");
    expect(result.err).toBe(usage());
  });

  it("names an unknown command and exits 64", () => {
    const result = run("drop-everything");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain('unknown command "drop-everything"');
    expect(result.err).toContain("Usage: ops <command>");
  });

  it("does not mistake an inherited object property for a command", () => {
    expect(run("constructor").code).toBe(EXIT_USAGE);
    expect(run("toString").code).toBe(EXIT_USAGE);
  });

  it.each(["migrate", "partitions", "erasure"])(
    "%s is not implemented yet: it exits 1 so a pipeline that calls it stops, and changes nothing",
    (command) => {
      const result = run(command);
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).toContain(`ops ${command}: not implemented yet`);
      expect(result.out).toBe("");
    },
  );
});
