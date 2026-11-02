// Control: legitimate imports for apps/api. pg-boss is NOT among them since the jobs-and-email step (boundary:pgboss, see
// pgboss-violations.ts); a look-alike package name must not match any boundary.
import { dbThing } from "@saas/db";
import { sharedThing } from "@saas/shared";
import lookalike from "drizzle-orm-foo";
import lookalikeBoss from "pg-boss-tools";
import local from "./local.js";
import parent from "../parent.js";

export const all = [dbThing, sharedThing, lookalike, lookalikeBoss, local, parent];
