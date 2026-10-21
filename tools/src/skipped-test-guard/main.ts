import path from "node:path";
import { runGuard } from "./run.js";

// Usage: node tools/dist/src/skipped-test-guard/main.js [--root <dir>] [--manifest <file>] [--reports <dir>]
// Run it after the tests (pnpm test), which writes one JSON report per workspace to reports/vitest/.

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const root = path.resolve(option("root") ?? process.cwd());

process.exitCode = runGuard({
  root,
  manifestPath: path.resolve(
    option("manifest") ?? path.join(root, "tools", "protected-suites.json"),
  ),
  reportsDir: path.resolve(option("reports") ?? path.join(root, "reports", "vitest")),
  log: (line) => console.log(line),
});
