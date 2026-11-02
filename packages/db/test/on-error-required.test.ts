import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/index.js";
import { databaseFromPool } from "../src/database.js";

// Jobs-and-email step, sub-step 2 (landing row "createDatabase's onError is optional"): `onError` is REQUIRED, so no
// caller can forget it and an unreachable or restarted server is never swallowed by a default. The compile-time half is
// a @ts-expect-error: if onError became optional again the directive would be unused and `tsc -b` would fail. The
// run-time half is that the pool's idle-connection errors reach the callback the caller gave.

describe("createDatabase and databaseFromPool: onError is required and is the destination of idle-connection errors", () => {
  it("does not compile without onError (the directive below fails the build if it becomes optional)", () => {
    const options = { connectionString: "postgres://nobody@127.0.0.1:1/none" };
    // @ts-expect-error onError is required
    const withoutCreate = () => createDatabase(options);
    // @ts-expect-error onError is required
    const withoutPool = () => databaseFromPool({} as pg.Pool);
    expect(typeof withoutCreate).toBe("function");
    expect(typeof withoutPool).toBe("function");
  });

  it("an error the pool emits for an idle connection reaches the callback, with the error itself", async () => {
    const pool = Object.assign(new EventEmitter(), {
      end: () => Promise.resolve(),
    }) as unknown as pg.Pool;
    const seen: Error[] = [];
    const database = databaseFromPool(pool, (error) => seen.push(error));
    const failure = new Error("the server was restarted");
    (pool as unknown as EventEmitter).emit("error", failure);
    expect(seen).toEqual([failure]);
    await database.close();
  });

  it("control: a pool whose callback was never attached would throw on the emitted error (the process would die)", () => {
    const pool = new EventEmitter();
    expect(() => pool.emit("error", new Error("nobody is listening"))).toThrow(
      "nobody is listening",
    );
  });
});
