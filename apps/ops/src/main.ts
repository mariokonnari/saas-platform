import { runCli } from "./cli.js";

// The process entry point: wiring only. The exit code is set, not forced, so output is flushed. The
// environment is passed in here and read by each command through its own loader (never all of it).
process.exitCode = await runCli(
  process.argv.slice(2),
  {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
  {
    env: process.env,
    // Read only when a command asks (erasure --email-stdin); a command that does not never waits for input.
    stdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
  },
);
