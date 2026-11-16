import type pg from "pg";

// Test support: what THIS database's sessions hold or wait for, read from pg_locks (audit foundation, the CI failure
// after stop 5, note N277).
//
// pg_locks and pg_stat_activity are SERVER-WIDE: they show the sessions of every database on the server. Every test
// file runs on its own clone of one template, and a clone's catalog is a copy of the template's, so the same table has
// the SAME oid in every clone. A lock that another file holds on its own clone's `audit.audit_logs` therefore joins to
// this clone's `pg_class` row for `audit.audit_logs` and looks like a lock on this test's table. Every read here is
// restricted to the current database:
//   - a relation lock carries its database's oid in `pg_locks.database`: compared with the current database's oid;
//   - a wait may be on a relation, a row (a `transactionid` lock, whose `database` is NULL) or anything else, so the
//     waiting session's own database is compared instead, through pg_stat_activity (its `datname` and `pid` are
//     visible to every role, unlike its query and wait columns).

const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";

export interface RelationLock {
  relation: string;
  mode: string;
  granted: boolean;
}

/** The relation locks of OTHER sessions of this database on the tables of one schema. */
export async function relationLocks(client: pg.Client, schema: string): Promise<RelationLock[]> {
  const { rows } = await client.query<RelationLock>(
    `SELECT c.relname AS relation, l.mode, l.granted
       FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.locktype = 'relation' AND l.database = ${THIS_DATABASE}
        AND c.relnamespace = $1::regnamespace AND l.pid <> pg_backend_pid()
      ORDER BY 1, 2, 3`,
    [schema],
  );
  return rows;
}

/** How many lock requests of this database's sessions are waiting (not granted), whatever they wait for. */
export async function waitingLocks(client: pg.Client): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`,
  );
  return rows[0]!.n;
}

/** Waits until a session of this database waits on a lock; fails after about 10 s. */
export async function untilSomeoneWaits(client: pg.Client): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if ((await waitingLocks(client)) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("nobody waited on a lock");
}
