import { workspaceVitestConfig } from "../../vitest.base.js";

// Four test files at a time, not one per CPU: each file opens up to about 20 connections to the one
// server (max_connections is 100, 3 are reserved, 10 are kept free). floor((100 - 3 - 10) / 20) = 4.
// This is a fixed stopgap: sub-step 2 of step c2 computes the number from `SHOW max_connections`.
export default workspaceVitestConfig("db", { maxWorkers: 4 });
