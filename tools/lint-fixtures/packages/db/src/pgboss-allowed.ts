// Control: packages/db/src may import pg-boss (the facade lives there). pg-boss is not the driver `pg`, and the
// look-alike check must not confuse them. No expectations.
import { PgBoss } from "pg-boss";
import type { Job } from "pg-boss";
export const a = await import("pg-boss");
export type Types = [PgBoss, Job];
