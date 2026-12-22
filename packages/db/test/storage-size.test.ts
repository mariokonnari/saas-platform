import { describe, expect, it } from "vitest";
import { readStorageSize, STORAGE_SIZE_STATEMENT } from "../src/storage-size.js";

// The storage fuse's reading without a database (going-public stop 6.2; register row 40): the one statement is the sum over EVERY
// database (Neon's logical data size, N451), and any answer that is not a positive whole size is an error, never a size. The reading
// against a real clone is in demo-routes.test.ts.

const client = (rows: unknown[]) => ({ query: () => Promise.resolve({ rows }) });

describe("the statement", () => {
  it("sums pg_database_size over pg_database, the whole branch, not only the current database", () => {
    expect(STORAGE_SIZE_STATEMENT).toMatch(/sum\(pg_database_size\(d\.datname\)\)/);
    expect(STORAGE_SIZE_STATEMENT).toMatch(/FROM pg_database d$/);
    expect(STORAGE_SIZE_STATEMENT).not.toMatch(/current_database|WHERE/i);
  });
});

describe("the answer", () => {
  it("control: a sum as text and a count is read exactly", async () => {
    expect(await readStorageSize(client([{ bytes: "36826000", databases: 4 }]))).toEqual({
      bytes: 36_826_000,
      databases: 4,
    });
  });

  it.each([
    ["no row", []],
    [
      "two rows",
      [
        { bytes: "1", databases: 1 },
        { bytes: "1", databases: 1 },
      ],
    ],
    ["a null sum", [{ bytes: null, databases: 1 }]],
    ["a sum that is not a number", [{ bytes: "many", databases: 1 }]],
    ["a zero sum", [{ bytes: "0", databases: 1 }]],
    ["a fractional sum", [{ bytes: "1.5", databases: 1 }]],
    ["a sum beyond a safe integer", [{ bytes: "9007199254740993", databases: 1 }]],
    ["no databases", [{ bytes: "100", databases: 0 }]],
    ["a count that is text", [{ bytes: "100", databases: "1" }]],
  ])("%s is an error, never a size", async (_name, rows) => {
    await expect(readStorageSize(client(rows))).rejects.toThrow(
      "the storage size read got an unexpected answer from the database",
    );
  });

  it("a failing query is passed on as the error it is", async () => {
    const refused = { query: () => Promise.reject(new Error("permission denied for database")) };
    await expect(readStorageSize(refused)).rejects.toThrow("permission denied for database");
  });
});
