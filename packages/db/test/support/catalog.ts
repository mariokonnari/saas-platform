import type pg from "pg";

// Test helper: a stable, human-readable text dump of the tables in the `public` and `audit` schemas, read from the
// PostgreSQL catalog. It is the database half of the drift check (S6): `drizzle-kit generate` compares the
// TypeScript schema with the migration snapshots and never connects, so only a dump of the real database
// can notice a migration whose SQL was edited by hand and no longer matches what the schema says. The audit
// schema is hand-written SQL that generate never sees at all (ADR 0007 amendment A1), so for it this dump is the
// only drift check: its tables, partitions, triggers and the source of its trigger functions are all listed.
// A table of `public` is written by its bare name, one of `audit` with its schema.

/** The schemas the dump reads (audit foundation stop 2 added `audit`; stop 1's test marked the gap). */
export const DUMPED_SCHEMAS = ["public", "audit"] as const;

interface TableRow {
  oid: number;
  nspname: string;
  relname: string;
  relkind: string;
  relispartition: boolean;
  partkey: string | null;
  bound: string | null;
  parent: string | null;
}

/**
 * Tables, columns, constraints, indexes and triggers of `public` and `audit`, partitions included, and the functions
 * of `audit`, in a fixed order: `public` first, as it always was, then `audit`.
 */
export async function dumpCatalog(client: pg.Client): Promise<string> {
  const tables = await client.query<TableRow>(
    `
    SELECT c.oid::int AS oid, n.nspname::text AS nspname, c.relname, c.relkind::text AS relkind, c.relispartition,
           CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey,
           CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS bound,
           (SELECT CASE WHEN pn.nspname = 'public' THEN p.relname ELSE pn.nspname || '.' || p.relname END
              FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = p.relnamespace
             WHERE i.inhrelid = c.oid) AS parent
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY ($1::text[]) AND c.relkind IN ('r', 'p')
     ORDER BY n.nspname <> 'public', n.nspname COLLATE "C", c.relname COLLATE "C"`,
    [DUMPED_SCHEMAS],
  );

  // Hand-written migrations install extensions (drizzle-kit cannot), so the dump lists them. No version: it differs by PostgreSQL major.
  const extensions = await client.query<{ extname: string }>(
    "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname COLLATE \"C\"",
  );
  const lines: string[] = extensions.rows.map((row) => `extension ${row.extname}`);
  for (const table of tables.rows) {
    const kind = table.relkind === "p" ? "partitioned table" : "table";
    const name = table.nspname === "public" ? table.relname : `${table.nspname}.${table.relname}`;
    lines.push(`${kind} ${name}`);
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

    // Triggers, on a partition too: a statement-level TRUNCATE trigger is not cloned (assumption 34), so each
    // partition's own is the guard, and a cloned row trigger shows that the clone exists.
    const triggers = await client.query<{ def: string }>(
      `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal
        ORDER BY tgname COLLATE "C"`,
      [table.oid],
    );
    for (const trigger of triggers.rows) lines.push(`  trigger ${trigger.def}`);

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

  // The functions of the non-public schemas (the audit trigger functions), with their whole definition, so a body
  // edited by hand (an erasure exception widened, say) is a difference too.
  const functions = await client.query<{ name: string; def: string }>(
    `SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY ($1::text[]) AND n.nspname <> 'public'
      ORDER BY p.oid::regprocedure::text COLLATE "C"`,
    [DUMPED_SCHEMAS],
  );
  for (const fn of functions.rows) {
    lines.push(`function ${fn.name}`);
    for (const line of fn.def.replace(/\r\n/g, "\n").trimEnd().split("\n"))
      lines.push(`  | ${line}`);
  }
  return `${lines.join("\n")}\n`;
}
