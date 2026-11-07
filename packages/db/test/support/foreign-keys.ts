import type pg from "pg";

// Test helper: the foreign-key ACTIONS of every foreign key in schema `public`, read from the catalog, as lines
// like `sessions.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION`. The data foundation made every key
// RESTRICT (note N126) and the auth step made three of them CASCADE on purpose (note N191); the test that uses this
// pins the whole list, so a change in either direction (a new key, a RESTRICT turned CASCADE, a CASCADE turned
// NO ACTION) is a visible decision and not a side effect of a migration.

const ACTION: Readonly<Record<string, string>> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

export async function foreignKeyActions(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{
    child: string;
    child_columns: string;
    parent: string;
    parent_columns: string;
    del: string;
    upd: string;
  }>(`
    SELECT c.relname AS child,
           (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
              FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS child_columns,
           p.relname AS parent,
           (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
              FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS parent_columns,
           con.confdeltype::text AS del, con.confupdtype::text AS upd
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_class p ON p.oid = con.confrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'f' AND n.nspname = 'public'
     ORDER BY 1, 2`);
  return rows.map(
    (row) =>
      `${row.child}.${row.child_columns} -> ${row.parent}.${row.parent_columns} ON DELETE ${ACTION[row.del] ?? row.del} ON UPDATE ${ACTION[row.upd] ?? row.upd}`,
  );
}

/** What differs between the pinned list and the database, in both directions. Empty when they agree. */
export function compareForeignKeys(
  expected: readonly string[],
  actual: readonly string[],
): { missing: string[]; unexpected: string[] } {
  return {
    missing: expected.filter((line) => !actual.includes(line)),
    unexpected: actual.filter((line) => !expected.includes(line)),
  };
}
