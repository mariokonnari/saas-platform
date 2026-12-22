import type { StorageSize } from "@saas/db";
import { DEMO_STORAGE_FUSE_BYTES, DEMO_STORAGE_READ_INTERVAL_SECONDS } from "@saas/shared";
import type { FastifyBaseLogger } from "fastify";

// THE STORAGE FUSE (going-public stop 6.2; the owner's instruction at 6.1's approval, brief notes N450 and N451). Think of the fuse box
// of a house: the global cap is the budget that should keep the bill low, and the fuse is what cuts one circuit (new demos) before the
// whole house goes dark (Neon refusing every write at 1 GB, logins included). It answers one question before POST /demo makes a demo:
// "is the database above half of Neon's limit?"
//
//   1. IT FAILS CLOSED. A read that throws, or an answer that is not a size, means "full": no new demo when the size cannot be read.
//   2. AT MOST ABOUT ONCE A MINUTE. One reading, a success or a failure, is kept for DEMO_STORAGE_READ_INTERVAL_SECONDS; requests in
//      that time use it, and requests that arrive while a read is running wait for that same read, so a burst costs one statement.
//   3. WHICH SIZE. The sum of `pg_database_size` over every database of the branch: the logical data size Neon's limit counts
//      (packages/db/src/storage-size.ts). Each reading is logged with the bytes and the number of databases summed, so the figure can be
//      compared with the Console's on the live branch (6.5).
//   4. ABOVE, NOT AT. Full when the size is strictly above m x L (DEMO_STORAGE_FUSE_BYTES); at or below, a demo may start.
//
// STATED LIMIT: within one interval the size can grow by what that minute's demos write (at most the global cap's few demos, each about
// 200 KB at worst), so the fuse can be passed by that much: far below the other half it keeps.

export interface StorageFuseOptions {
  /** The reading: the real one is `readDatabaseStorage(database)`. A test passes its own, an injected seam (ADR 0008 rule 17). */
  read: () => Promise<StorageSize>;
  /** Milliseconds now. A test passes a clock it moves. */
  now?: () => number;
  limitBytes?: number;
  intervalSeconds?: number;
}

export interface StorageFuse {
  /** True when no demo may start: the size is above the limit, or it could not be read. Never throws. */
  isFull(log: FastifyBaseLogger): Promise<boolean>;
}

export function createStorageFuse(options: StorageFuseOptions): StorageFuse {
  const now = options.now ?? Date.now;
  const limit = options.limitBytes ?? DEMO_STORAGE_FUSE_BYTES;
  const interval = (options.intervalSeconds ?? DEMO_STORAGE_READ_INTERVAL_SECONDS) * 1000;
  let kept: { at: number; full: boolean } | undefined;
  let running: Promise<boolean> | undefined;

  const readOnce = async (log: FastifyBaseLogger): Promise<boolean> => {
    try {
      const size = await options.read();
      const full = !(Number.isFinite(size.bytes) && size.bytes >= 0) || size.bytes > limit;
      log.info(
        { databaseBytes: size.bytes, databases: size.databases, limitBytes: limit, full },
        "the demo storage fuse read the database size",
      );
      return full;
    } catch (error) {
      log.error({ err: error }, "the demo storage fuse could not read the size, so it is full");
      return true;
    }
  };

  return {
    isFull(log) {
      if (kept !== undefined && now() - kept.at < interval) return Promise.resolve(kept.full);
      running ??= readOnce(log).then((full) => {
        kept = { at: now(), full };
        running = undefined;
        return full;
      });
      return running;
    },
  };
}
