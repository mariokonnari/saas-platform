import type pg from "pg";

// Test helper: a stable, human-readable text dump of the tables in the `public` schema, read from the
// PostgreSQL catalog. It is the database half of the drift check (S6): `drizzle-kit generate` compares the
// TypeScript schema with the migration snapshots and never connects, so only a dump of the real database
// can notice a migration whose SQL was edited by hand and no longer matches what the schema says.

interface TableRow {
  oid: number;
  relname: string;
  relkind: string;
  relispartition: boolean;
  partkey: string | null;
  bound: string | null;
  parent: string | null;
}

/** Tables, columns, constraints and indexes of `public`, partitions included, in a fixed order. */
export async function dumpCatalog(client: pg.Client): Promise<string> {
  const tables = await client.query<TableRow>(`
    SELECT c.oid::int AS oid, c.relname, c.relkind::text AS relkind, c.relispartition,
           CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey,
           CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS bound,
           (SELECT p.relname FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent
             WHERE i.inhrelid = c.oid) AS parent
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
     ORDER BY c.relname COLLATE "C"`);

  // Hand-written migrations install extensions (drizzle-kit cannot), so the dump lists them. No version: it differs by PostgreSQL major.
  const extensions = await client.query<{ extname: string }>(
    "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname COLLATE \"C\"",
  );
  const lines: string[] = extensions.rows.map((row) => `extension ${row.extname}`);
  for (const table of tables.rows) {
    const kind = table.relkind === "p" ? "partitioned table" : "table";
    lines.push(`${kind} ${table.relname}`);
    if (table.partkey) lines.push(`  partition by ${table.partkey}`);
    if (table.parent) lines.push(`  partition of ${table.parent} ${table.bound ?? ""}`);

    const columns = await client.query<{
      name: string;
      type: string;
      notnull: boolean;
      dflt: string | null;
    }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
              pg_get_expr(d.adbin, d.adrelid) AS dflt
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [table.oid],
    );
    for (const column of columns.rows) {
      const parts = [column.type, column.notnull ? "NOT NULL" : "NULL"];
      if (column.dflt) parts.push(`DEFAULT ${column.dflt}`);
      lines.push(`  column ${column.name} ${parts.join(" ")}`);
    }

    // A partition's constraints and indexes are copies of its parent's, so only the parent lists them.
    if (table.relispartition) continue;
    const constraints = await client.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = $1 AND contype <> 'n' ORDER BY conname COLLATE "C"`,
      [table.oid],
    );
    for (const constraint of constraints.rows) {
      lines.push(`  constraint ${constraint.name} ${constraint.def}`);
    }
    const indexes = await client.query<{ def: string }>(
      `SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indrelid = $1
        ORDER BY pg_get_indexdef(indexrelid) COLLATE "C"`,
      [table.oid],
    );
    for (const index of indexes.rows) lines.push(`  index ${index.def}`);
  }
  return `${lines.join("\n")}\n`;
}
