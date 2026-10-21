// Control: apps/web may import @saas/shared and its own files.
import { sharedThing } from "@saas/shared";
import local from "../lib/local.js";

export const all = [sharedThing, local];
