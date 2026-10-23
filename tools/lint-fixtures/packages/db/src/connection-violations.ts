// Deliberate violations: a module of packages/db/src that is not in the exceptions register
// importing a connection primitive (decision note N71). Linted as
// "packages/db/src/connection-violations.ts". pg-boss is a different package and is not banned here.

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-imports boundary:connection named
import { Pool } from "pg";
// expect: no-restricted-imports boundary:connection namespace
import * as pgAll from "pg";
// expect: no-restricted-imports boundary:connection type-only
import type { PoolClient } from "pg";
// expect: no-restricted-imports boundary:connection inline-type
import { type Client } from "pg";
// expect: no-restricted-imports boundary:connection other-driver
import postgres from "postgres";
// expect: no-restricted-imports boundary:connection subpath
import native from "pg/lib/native/index.js";
// expect: no-restricted-imports boundary:connection node-modules
import nm from "../../node_modules/pg/lib/index.js";
// expect: no-restricted-imports boundary:connection reexport
export { Client as C2 } from "pg";
// expect: no-restricted-imports boundary:connection reexport-all
export * from "pg";
// expect: no-restricted-syntax boundary:connection dynamic
export const a = await import("pg");
// expect: no-restricted-syntax boundary:connection dynamic-template
export const b = await import(`pg`);
// expect: no-restricted-syntax boundary:connection require
export const c = require("pg");
// expect: no-restricted-imports boundary:connection import-equals
import d = require("pg");
// expect: no-restricted-syntax boundary:connection import-type
export type E = import("pg").Pool;
