// Control: what packages/core may import. Node's own modules, pino, packages/shared, its own files, and look-alike
// package names that are not the data layer or an app. No expectations.
import { hostname } from "node:os";
import pino from "pino";
import { logLevelSchema } from "@saas/shared";
import lookalikeDb from "@saas/dbx";
import lookalikeApi from "@saas/api-client";
import lookalikeWeb from "@saas/webhook";
import local from "./logging/logger.js";
import sibling from "../test/helper.js";

export const all = [hostname, pino, logLevelSchema, lookalikeDb, lookalikeApi, lookalikeWeb, local, sibling];
