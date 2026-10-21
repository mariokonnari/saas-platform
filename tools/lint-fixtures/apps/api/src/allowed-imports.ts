// Control: legitimate imports for apps/api. pg-boss is deliberately NOT restricted (the ADRs do not
// say where it may be imported; the runnable spike decides). A look-alike name must not match.
import { dbThing } from "@saas/db";
import { sharedThing } from "@saas/shared";
import boss from "pg-boss";
import lookalike from "drizzle-orm-foo";
import local from "./local.js";
import parent from "../parent.js";

export const all = [dbThing, sharedThing, boss, lookalike, local, parent];
