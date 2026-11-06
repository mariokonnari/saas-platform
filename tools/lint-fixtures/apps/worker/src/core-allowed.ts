// Control: apps/worker may import @saas/core, in every form, and a look-alike name is not it. No expectations.
import { createLogger, createShutdown } from "@saas/core";
import type { Logger } from "@saas/core";
import { type ShutdownLog } from "@saas/core";
import lookalike from "@saas/core-tools";
import lookalikeTwo from "@saas/corevette";
export { createLogger as logger } from "@saas/core";
export type { Logger as Log } from "@saas/core";
export const lazy = await import("@saas/core");

export const all = [createLogger, createShutdown, lookalike, lookalikeTwo];
export type Types = [Logger, ShutdownLog];
