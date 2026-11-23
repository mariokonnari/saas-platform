import type pg from "pg";

// Test support (orgs-and-invites stop 2): every foreign key of the product schemas whose columns no index LEADS with. Read
// from the catalog of a migrated database. A foreign key needs such an index on its referencing side for two reasons: a
// read by that column (the "list my organizations" read of memberships by user_id, register row 10) and the check the
// database runs on the referencing table when a referenced row is deleted or its key changes (RESTRICT scans for children).
//
// "Leads with" means the foreign key's columns, in any order, are the FIRST columns of the index. An index whose leading
// columns are only a subset does not count, and neither does a PARTIAL index (its predicate hides rows from the check).
// An expression column counts as no column. Partition children are skipped: their constraints are copies of the parent's
// (conparentid), and a partitioned table's index is the parent's.

export interface UnindexedForeignKey {
  /** `schema.table.column[,column]`, the foreign key's referencing columns in key order. */
  key: string;
  constraint: string;
}

export async function unindexedForeignKeys(
  client: pg.Client,
  schemas: readonly string[] = ["public", "audit"],
): Promise<UnindexedForeignKey[]> {
  const { rows } = await client.query<{ key: string; constraint: string }>(
    `SELECT n.nspname || '.' || t.relname || '.' ||
              (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                 FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS key,
            c.conname AS "constraint"
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.contype = 'f'
        AND c.conparentid = 0
        AND n.nspname = ANY($1::text[])
        AND NOT EXISTS (
              SELECT 1
                FROM pg_index i
               WHERE i.indrelid = c.conrelid
                 AND i.indpred IS NULL
                 AND i.indnkeyatts >= cardinality(c.conkey)
                 AND (SELECT array_agg(x ORDER BY x)
                        FROM unnest((i.indkey::int2[])[0:cardinality(c.conkey) - 1]) AS x)
                     = (SELECT array_agg(x ORDER BY x) FROM unnest(c.conkey) AS x))
      ORDER BY 1`,
    [schemas],
  );
  return rows;
}
