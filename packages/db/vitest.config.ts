import { workspaceVitestConfig } from "../../vitest.base.js";
import { maxWorkersFromServer } from "./test/support/budget.js";

// How many test files run at once is computed from the server's own `max_connections`, not fixed:
// K = floor((max_connections - reserved - 10) / 20), see test/support/budget.ts. The database is read when
// the configuration loads, so a stopped database fails here with the message that names the fix.
// The global setup builds the run's template database and drops it again (ADR 0008 rules 6 to 9).
export default async function config() {
  return workspaceVitestConfig("db", {
    maxWorkers: await maxWorkersFromServer(),
    globalSetup: ["./test/support/global-setup.ts"],
  });
}
