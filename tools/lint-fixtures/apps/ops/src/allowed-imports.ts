// Control: apps/ops may import @saas/db and @saas/shared (ADR 0007 amendment). No expectations.
import { dbThing } from "@saas/db";
import { sharedThing } from "@saas/shared";

export const both = [dbThing, sharedThing];
