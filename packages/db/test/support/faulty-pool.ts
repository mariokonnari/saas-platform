import pg from "pg";

// Test helper: a pool that can be told to fail the BEGIN of the next transactions, to reproduce Drizzle
// issue #6241 (a pooled client is never released when BEGIN fails). The failure is injected at the driver:
// the client refuses a statement that starts with BEGIN, exactly where a dead connection or a server error
// would surface. Nothing else about the pool is changed, and it is still a real pg.Pool, so Drizzle treats it
// as one.

export interface FaultyPool extends pg.Pool {
  /** While true, every client handed out refuses BEGIN. */
  failBegin: boolean;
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
  const handedOut: pg.PoolClient[] = [];
  const originals = new WeakMap<pg.PoolClient, Query>();
  Object.defineProperty(pool, "handedOut", { value: handedOut });
  Object.defineProperty(pool, "checkedOut", { get: () => pool.totalCount - pool.idleCount });

  const connect = pg.Pool.prototype.connect.bind(pool) as () => Promise<pg.PoolClient>;
  (pool as unknown as { connect: () => Promise<pg.PoolClient> }).connect = async () => {
    const client = await connect();
    handedOut.push(client);
    // The same client object comes back from the pool many times, so its query function is set on every
    // hand-out: faulty while failBegin is on, the original again when it is off.
    if (!originals.has(client)) originals.set(client, client.query.bind(client) as Query);
    const original = originals.get(client)!;
    (client as unknown as { query: Query }).query = pool.failBegin
      ? (...args) => {
          const first = args[0] as string | { text?: string } | undefined;
          const text = typeof first === "string" ? first : first?.text;
          return /^\s*begin/i.test(text ?? "")
            ? Promise.reject(new Error("injected BEGIN failure"))
            : original(...args);
        }
      : original;
    return client;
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
