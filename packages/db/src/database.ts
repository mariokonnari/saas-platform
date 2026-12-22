import { JOB_QUEUES, type JobQueues, type QueueRegistry } from "@saas/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { assertIssued, type VerifiedContext } from "./context.js";
import { attachReader, type Database, type Tx } from "./handle.js";
import { assertJobContext, issueJobContext, type JobContext } from "./jobs/job-context.js";
import { createJobLayer, type JobLayer } from "./jobs/layer.js";
import { createSender, type JobSender } from "./jobs/sender.js";
import type { AuditRequest } from "./repositories/audit.js";
import {
  createDemoOrganizationIn,
  type DemoSessionInput,
  type DemoStart,
} from "./repositories/demo.js";
import {
  previewInvitationIn,
  registerByInvitationIn,
  RegistrationRefusal,
  type InvitationPreview,
  type InvitationRegister,
  type InvitationRegisterInput,
} from "./repositories/invitations.js";
import { assertUserId } from "./repositories/my-organizations.js";
import {
  jobScope,
  organizationScope,
  unscopedScope,
  userScope,
  type JobScope,
  type OrganizationScope,
  type UnscopedScope,
  type UserScope,
} from "./repositories/scope.js";
import { readRuntimeIdentity, runtimeIdentityProblems } from "./runtime-identity.js";
import { readStorageSize, type StorageSize } from "./storage-size.js";

// The database module (register row 22): the one pool, and the one way a transaction runs. Everything an
// application does with tenant data goes through `withOrganization`, and everything it does without an
// organization goes through `withUnscoped`; the named user-scoped functions go through `withUser` (orgs-and-invites stop 3);
// the handler of a tenant job goes through `withJob` with a JobContext the job layer issued (register row 24, stop 4a).
// All four run on `runInTransaction` and nothing else does.

/** Waiting longer than this for a free connection is an error, not a request that hangs for ever. */
const CONNECTION_TIMEOUT_MS = 10_000;

const pools = new WeakMap<Database, pg.Pool>();
/** The sender of each Database made by `createDatabase` (a Database from `databaseFromPool` has none). */
const senders = new WeakMap<Database, JobSender>();

/**
 * Opens the pool. The connection string is the RUNTIME role's, handed in by the caller: this module reads no
 * environment variable. `onError` is REQUIRED (jobs-and-email step, sub-step 2): it receives the errors of idle
 * connections (a restarted server, say), which the pool discards by itself, and with no listener an idle error would
 * take the process down. A default that swallowed them would hide an unreachable server, so the caller decides;
 * every app wires it to its logger (sub-step 4).
 */
export function createDatabase(options: {
  connectionString: string;
  max?: number;
  onError: (error: Error) => void;
}): Database {
  return databaseFromPool(
    new pg.Pool({
      connectionString: options.connectionString,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      ...(options.max === undefined ? {} : { max: options.max }),
    }),
    options.onError,
    // The sender is started by the first enqueue, not here: a process that never enqueues never opens its connection.
    createSender({ connectionString: options.connectionString, onError: options.onError }),
  );
}

/**
 * Wraps a pool that already exists. NOT exported from the package entry: `createDatabase` is the public way. It
 * is a seam for tests that need a pool whose clients can be made to fail (the failing-BEGIN test of note N64).
 */
export function databaseFromPool(
  pool: pg.Pool,
  onError: (error: Error) => void,
  sender?: JobSender,
): Database {
  pool.on("error", onError);
  // The sender is stopped first, so that no enqueue is in flight on a pool that is being ended; both are always closed.
  // Closing twice is harmless: pg's Pool.end() throws the second time, so the first close is remembered.
  let closing: Promise<void> | undefined;
  const database: Database = Object.freeze({
    close: () =>
      (closing ??= (async () => {
        try {
          await sender?.close();
        } finally {
          await pool.end();
        }
      })()),
  });
  pools.set(database, pool);
  if (sender !== undefined) senders.set(database, sender);
  const reader = drizzle({ client: pool });
  attachReader(database, (use) => use(reader));
  return database;
}

function poolOf(database: Database): pg.Pool {
  const pool = pools.get(database);
  if (pool === undefined) throw new Error("this is not a Database made by createDatabase");
  return pool;
}

/**
 * THE ONE PLACE A TRANSACTION RUNS (a scan test fails on any other `.transaction(` in this package).
 *
 * Why not `drizzle(pool).transaction(...)`: Drizzle runs BEGIN before its try/finally, so when BEGIN fails the
 * client it took from the pool is never given back, and a few such failures empty the pool (issue #6241,
 * reproduced on 0.45.4, note N64). Here the client is checked out by us and released in `finally`, whatever
 * happens, so nothing leaks.
 *
 * A client whose transaction failed is destroyed instead of returned (`release(true)`): after a failure the
 * safe assumption is that nothing is known about the connection, and the next request gets a fresh one. A
 * constraint violation is rare, so the cost is one reconnect.
 */
async function runInTransaction<T>(pool: pg.Pool, run: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let failed = false;
  // While a client is checked out the pool listens for nothing on it, and pg emits `error` on a client whose server ends the session
  // between two statements (going-public stop 2: the runtime role's idle_in_transaction_session_timeout ends a transaction left idle
  // for 30 s). With no listener that event would end the process. The listener only marks the client failed: the next statement, or
  // the COMMIT, fails with the connection's error, which reaches the caller, and the client is destroyed below instead of reused.
  const onClientError = () => {
    failed = true;
  };
  client.on("error", onClientError);
  try {
    return await drizzle({ client }).transaction(run);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    client.removeListener("error", onClientError);
    client.release(failed);
  }
}

/**
 * The startup identity check (going-public stop 2; register row 34): reads, on one connection of the pool, who this process is connected
 * as and the two timeouts of its session, and returns why it may not start (fixed sentences; empty when it may). A connection that cannot
 * be made THROWS: the caller tells "unavailable" (69) from "misconfigured" (78). The API and the worker call it before they listen or
 * take a job.
 */
export async function checkRuntimeIdentity(database: Database): Promise<string[]> {
  const client = await poolOf(database).connect();
  let failed = false;
  try {
    return runtimeIdentityProblems(await readRuntimeIdentity(client));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    client.release(failed);
  }
}

/**
 * The storage fuse's reading (going-public stop 6.2; register row 40): the branch's logical data size, the sum of `pg_database_size` over
 * every database, as Neon's documentation reads the figure its limit counts (storage-size.ts). One read-only catalog statement on one
 * connection of the pool, no transaction, no table. It THROWS on any failure, a refused privilege included: the demo route treats that
 * as full (it fails closed). For the demo route only (a scan holds its callers).
 */
export async function readDatabaseStorage(database: Database): Promise<StorageSize> {
  const client = await poolOf(database).connect();
  let failed = false;
  try {
    return await readStorageSize(client);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    client.release(failed);
  }
}

function senderOf(database: Database): () => JobSender {
  return () => {
    const sender = senders.get(database);
    if (sender === undefined) {
      throw new Error("this Database has no job sender: it was not made by createDatabase");
    }
    return sender;
  };
}

/**
 * The two entry points of the scoped layer for ONE job registry. The package entry exports the ones bound to the real
 * registry (`withOrganization`, `withUnscoped` below); the tests of the tenant path call this with the registry that
 * exists only in tests, which is why this function is NOT exported from the entry (like `databaseFromPool`).
 */
export function scopedLayerFor<R extends QueueRegistry>(registry: R) {
  const layer: JobLayer<R> = createJobLayer(registry);
  return {
    /**
     * Runs `use` in one transaction, scoped to the organization of `context` and to nothing else. The context must be
     * one that `verifyMembership` issued: a type error otherwise, and, because a type is erased, a refusal here at run
     * time for a forged, cast, copied or missing one. The check runs before a connection is taken.
     */
    async withOrganization<T>(
      database: Database,
      context: VerifiedContext,
      use: (scope: OrganizationScope<R>) => Promise<T>,
    ): Promise<T> {
      assertIssued(context);
      return runInTransaction(poolOf(database), (tx) =>
        use(organizationScope(tx, context, layer, senderOf(database))),
      );
    },
    /** Runs `use` in one transaction with the scope for calls that have no organization: global tables only. */
    async withUnscoped<T>(
      database: Database,
      use: (scope: UnscopedScope<R>) => Promise<T>,
    ): Promise<T> {
      return runInTransaction(poolOf(database), (tx) =>
        use(unscopedScope(tx, layer, senderOf(database))),
      );
    },
    /**
     * The job layer's one way to get a JobContext (register row 24): reads the organization in its own short transaction and issues
     * a context bound to it, or null when it is gone. NOT exported from the package entry; its one caller is the worker of the job
     * layer (jobs/worker.ts), which a scan in tools holds.
     */
    issueJobContext(database: Database, organizationId: string): Promise<JobContext | null> {
      return runInTransaction(poolOf(database), (tx) => issueJobContext(tx, organizationId));
    },
    /**
     * Runs `use` in one transaction with the job scope of `context`'s organization. The context must be one the job layer issued:
     * a forged, cast, copied or missing one, or a VerifiedContext, is refused here at run time, before a connection is taken.
     */
    async withJob<T>(
      database: Database,
      context: JobContext,
      use: (scope: JobScope) => Promise<T>,
    ): Promise<T> {
      assertJobContext(context);
      return runInTransaction(poolOf(database), (tx) => use(jobScope(tx, context)));
    },
  };
}

/**
 * Runs `use` in one transaction with the named user-scoped functions, bound to `userId` (exceptions-register rows 10 and 11).
 * For API routes only, with the id of the authenticated session's user; no job is given this (a scan holds its callers). The id
 * is checked before a connection is taken.
 */
export async function withUser<T>(
  database: Database,
  userId: string,
  use: (scope: UserScope) => Promise<T>,
): Promise<T> {
  assertUserId(userId);
  return runInTransaction(poolOf(database), (tx) => use(userScope(tx, userId)));
}

/**
 * Register from an invitation link (exceptions-register row 12, the second named function; orgs-and-invites stop 4b; ADR 0014 D2): no
 * session and no user yet, so it is bound to nothing but the token's hash. ONE transaction in the lock order (the users row, its tokens
 * and credential, then the organization); a refusal rolls back everything it did, an inserted or adopted users row included. For API
 * routes only, like withUser (a scan holds its callers); the caller hashes the password OUTSIDE (no hash runs inside a transaction).
 */
export async function registerByInvitation(
  database: Database,
  input: InvitationRegisterInput,
  audit: AuditRequest,
): Promise<InvitationRegister> {
  try {
    return await runInTransaction(poolOf(database), (tx) =>
      registerByInvitationIn(tx, input, audit),
    );
  } catch (error) {
    if (error instanceof RegistrationRefusal) return error.result;
    throw error;
  }
}

/**
 * A new demo organization for a visitor (exceptions-register row 35; going-public stop 6, C1 B): no session, no user and no organization
 * yet, so it is bound to nothing; it takes the visitor's new session (made by the caller, only its digest stored) and the request's
 * correlation id, and nothing that names an organization or a person. ONE transaction: the organization, its demo row, the fictional
 * people, their memberships, the projects, the invitations, every event by the system actor `demo-seed`, and the session, clamped to
 * the demo's end. A failure leaves nothing. For the demo route only (an API route; a scan holds its callers).
 */
export function createDemoOrganization(
  database: Database,
  session: DemoSessionInput,
  audit: AuditRequest,
): Promise<DemoStart> {
  return runInTransaction(poolOf(database), (tx) => createDemoOrganizationIn(tx, session, audit));
}

/**
 * The public preview of an invitation link (exceptions-register row 12, its third named function; orgs-and-invites stop 5; ADR 0014): the
 * organization's name and the role, or null for every bad token. One read in its own short transaction, nothing written, no lock. For API
 * routes only (the scan of register row 12 holds its callers).
 */
export function previewInvitation(
  database: Database,
  tokenHash: Uint8Array,
): Promise<InvitationPreview | null> {
  return runInTransaction(poolOf(database), (tx) => previewInvitationIn(tx, tokenHash));
}

const real = scopedLayerFor<JobQueues>(JOB_QUEUES);

export const withOrganization = real.withOrganization;
export const withUnscoped = real.withUnscoped;
