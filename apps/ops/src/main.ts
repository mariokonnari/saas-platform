import { runCli } from "./cli.js";

// The process entry point: wiring only. The exit code is set, not forced, so output is flushed.
process.exitCode = runCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
