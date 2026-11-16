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
 * of `audit`, in a fixed order: `public` first, as it always was, then `audit`. What the calendar adds is normalised
 * (audit foundation stop 3, see `normalizeCalendar`), so the dump of a database does not depend on the month it was
 * migrated in. The bounds are read in UTC; the session's time zone is put back afterwards.
 */
export async function dumpCatalog(client: pg.Client): Promise<string> {
  const zone = (await client.query<{ zone: string }>("SELECT current_setting('TimeZone') AS zone"))
    .rows[0]!.zone;
  await client.query("SET TimeZone = 'UTC'");
  try {
    return normalizeCalendar(await dumpLines(client));
  } finally {
    await client.query("SELECT set_config('TimeZone', $1, false)", [zone]);
  }
}

const MONTH_PARTITION =
  /^(?:partitioned )?table audit\.(audit_logs|audit_subjects)_(\d{4})(\d{2})$/;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * What the calendar adds to the audit schema, written so that it does not change with the month:
 *   - a month partition `audit.audit_logs_202611` is written `audit.audit_logs_YYYYMM`, in its triggers too, and its
 *     bound, when it is exactly that UTC month, `FOR VALUES FROM ('YYYY-MM-01 ...') TO ('next month ...')` (any other
 *     bound is left as it is, so a wrong one is a difference);
 *   - the copies of the composite key that PostgreSQL keeps on audit_subjects, one per logs partition
 *     (`audit_subjects_event_fk_1`, `_2`, ... numbered in creation order), are written `audit_subjects_event_fk_<n>`,
 *     with a month partition as `audit.audit_logs_YYYYMM`;
 *   - identical lines of one table, and identical blocks of month partitions, are written once with `(xN)`.
 * The CHECKs that PostgreSQL copies to each partition are not in the dump at all: only a parent lists its constraints.
 */
export function normalizeCalendar(lines: readonly string[]): string {
  const blocks: string[][] = [];
  for (const line of lines) {
    if (!line.startsWith("  ") || blocks.length === 0) blocks.push([line]);
    else blocks.at(-1)!.push(line);
  }
  const normalized = blocks.map((block) => {
    const month = MONTH_PARTITION.exec(block[0]!);
    let out = block;
    if (month) {
      const [, table, y, m] = month;
      const actual = `${table}_${y}${m}`;
      const next = Number(m) === 12 ? `${Number(y) + 1}-01` : `${y}-${pad(Number(m) + 1)}`;
      const exactBound = `FOR VALUES FROM ('${y}-${m}-01 00:00:00+00') TO ('${next}-01 00:00:00+00')`;
      out = block.map((line) =>
        line
          .replace(
            exactBound,
            "FOR VALUES FROM ('YYYY-MM-01 00:00:00+00') TO ('<the next month>-01 00:00:00+00')",
          )
          .split(actual)
          .join(`${table}_YYYYMM`),
      );
    }
    out = out.map((line) =>
      line
        .replace(
          /^ {2}constraint audit_subjects_event_fk_\d+ /,
          "  constraint audit_subjects_event_fk_<n> ",
        )
        .replace(/REFERENCES audit\.audit_logs_\d{6}\(/, "REFERENCES audit.audit_logs_YYYYMM("),
    );
    // Identical lines of one block, written once with their count.
    const counted = new Map<string, number>();
    for (const line of out.slice(1)) counted.set(line, (counted.get(line) ?? 0) + 1);
    return [out[0]!, ...[...counted].map(([line, n]) => (n > 1 ? `${line} (x${n})` : line))];
  });
  // Identical blocks (the month partitions of one table), written once with their count.
  const seen = new Map<string, { block: string[]; n: number }>();
  for (const block of normalized) {
    const key = block.join("\n");
    const entry = seen.get(key);
    if (entry) entry.n += 1;
    else seen.set(key, { block, n: 1 });
  }
  const result = [...seen.values()].flatMap(({ block, n }) =>
    n > 1 ? [`${block[0]} (x${n})`, ...block.slice(1)] : block,
  );
  return `${result.join("\n")}\n`;
}

async function dumpLines(client: pg.Client): Promise<string[]> {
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
  return lines;
}
