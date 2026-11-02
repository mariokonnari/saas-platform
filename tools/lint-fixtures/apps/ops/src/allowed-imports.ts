// Control: apps/ops may import @saas/db, @saas/db/ops and @saas/shared (ADR 0007 amendment). No expectations.
import { dbThing } from "@saas/db";
import { opsThing } from "@saas/db/ops";
import { sharedThing } from "@saas/shared";

export const both = [dbThing, opsThing, sharedThing];
