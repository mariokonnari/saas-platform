import { sql } from "drizzle-orm";
import { fromDrizzle, type DrizzleTransactionLike, type PgBoss, type SendOptions } from "pg-boss";

/** Send options without `db`: the helper sets it, so a caller cannot enqueue on another connection. */
export type EnqueueOptions = Omit<SendOptions, "db">;

/**
 * Enqueues a job on the connection and in the transaction of `tx` (ADR 0005 rule 1): if the transaction
 * rolls back, or its commit fails, there is no job; if it commits, the job exists exactly once.
 *
 * This is the one place that hands a Drizzle transaction to pg-boss. It does not validate the payload yet:
 * ids-only payloads and their Zod schemas (ADR 0005 rule 3) arrive with the first real job.
 * Returns the job id, or null when pg-boss declines to create one (for example a singleton key in use).
 */
export function enqueue(
  boss: PgBoss,
  tx: DrizzleTransactionLike,
  name: string,
  data: object,
  options: EnqueueOptions = {},
): Promise<string | null> {
  return boss.send(name, data, { ...options, db: fromDrizzle(tx, sql) });
}
