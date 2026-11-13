import pg from "pg";

// Test helper: a pool that can be told to fail the BEGIN of the next transactions, to reproduce Drizzle
// issue #6241 (a pooled client is never released when BEGIN fails). The failure is injected at the driver:
// the client refuses a statement that starts with BEGIN, exactly where a dead connection or a server error
// would surface. Nothing else about the pool is changed, and it is still a real pg.Pool, so Drizzle treats it
// as one.

export interface FaultyPool extends pg.Pool {
  /** While true, every client handed out refuses BEGIN. */
  failBegin: boolean;
  /** While true, every statement except BEGIN, COMMIT and ROLLBACK fails with this SQLSTATE, as the server's own error would. */
  failQueries: string | false;
  /** Every client this pool has handed out, so a test can release a leaked one by hand. */
  readonly handedOut: pg.PoolClient[];
  /** Clients that were handed out and are not idle in the pool: a client the code forgot to release. */
  readonly checkedOut: number;
  /** Gives back every client a failed transaction kept, so the pool can end. */
  releaseLeaked(): void;
}

type Query = (...args: unknown[]) => unknown;

export function createFaultyPool(config: pg.PoolConfig): FaultyPool {
  const pool = new pg.Pool(config) as FaultyPool;
  pool.failBegin = false;
  pool.failQueries = false;
  const handedOut: pg.PoolClient[] = [];
  const originals = new WeakMap<pg.PoolClient, Query>();
  Object.defineProperty(pool, "handedOut", { value: handedOut });
  Object.defineProperty(pool, "checkedOut", { get: () => pool.totalCount - pool.idleCount });

  /** The driver's two calling styles: `pool.query` passes a callback as the last argument, a client's promise style does not. */
  const refuse = (args: unknown[], code: string): unknown => {
    const error = Object.assign(new Error("injected query failure"), { code });
    const last = args.at(-1);
    if (typeof last !== "function") return Promise.reject(error);
    (last as (failure: Error) => void)(error);
    return undefined;
  };
  const connect = pg.Pool.prototype.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const acquire = async (): Promise<pg.PoolClient> => {
    const client = await connect();
    handedOut.push(client);
    // The same client object comes back from the pool many times, so its query function is set on every
    // hand-out: faulty while failBegin is on, the original again when it is off.
    if (!originals.has(client)) originals.set(client, client.query.bind(client) as Query);
    const original = originals.get(client)!;
    const failedQuery = pool.failQueries;
    (client as unknown as { query: Query }).query = pool.failBegin
      ? (...args) => {
          const first = args[0] as string | { text?: string } | undefined;
          const text = typeof first === "string" ? first : first?.text;
          return /^\s*begin/i.test(text ?? "")
            ? Promise.reject(new Error("injected BEGIN failure"))
            : original(...args);
        }
      : failedQuery !== false
        ? (...args) => {
            const first = args[0] as string | { text?: string } | undefined;
            const text = typeof first === "string" ? first : first?.text;
            return /^\s*(begin|commit|rollback)/i.test(text ?? "")
              ? original(...args)
              : refuse(args, failedQuery);
          }
        : original;
    return client;
  };
  // `pool.query` (the read path of `verifyMembership`) calls connect with a callback, the transaction path with none.
  (pool as unknown as { connect: (callback?: unknown) => unknown }).connect = (callback) => {
    if (typeof callback !== "function") return acquire();
    const done = callback as (error: unknown, client?: pg.PoolClient, release?: () => void) => void;
    acquire().then(
      (client) => done(undefined, client, () => client.release()),
      (error: unknown) => done(error),
    );
    return undefined;
  };

  pool.releaseLeaked = () => {
    for (const client of handedOut) {
      try {
        client.release(true);
      } catch {
        // Already released: nothing to do.
      }
    }
  };
  return pool;
}
