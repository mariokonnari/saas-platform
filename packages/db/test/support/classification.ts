import type pg from "pg";
import type { SchemaDeclaration, TableDeclaration } from "../../src/schema/classification.js";

// Test helper for the table-classification test (ADR 0001 rule 6, data foundation sub-step 4). It has two halves:
// `readClassificationCatalog` reads what the rules need from the catalog of a database, and
// `classificationProblems` applies the rules to that and to the declarations. The second half touches no database,
// so a control can hand it a scratch catalog or a changed declaration and see the exact message.

/** The tenant root: the table every tenant-owned table points at, scoped by its own id. */
export const TENANT_ROOT = "public.organizations";
const TENANT_COLUMN = "organization_id";

export interface CatalogForeignKey {
  name: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
}

/** What kind of relation a catalog entry is: `r` and `p` are tables, `v` a view, `m` a materialized view, `f` a foreign table. */
const RELATION_KINDS: Readonly<Record<string, string>> = {
  v: "a view",
  m: "a materialized view",
  f: "a foreign table",
};

export interface CatalogTable {
  /** `schema.table`, the key of TABLE_DECLARATIONS. */
  key: string;
  schema: string;
  name: string;
  /** The `pg_class.relkind` letter. */
  relkind: string;
  /** Column name to whether the column is NOT NULL. */
  columns: Map<string, boolean>;
  foreignKeys: CatalogForeignKey[];
}

export interface ClassificationCatalog {
  /**
   * The tables, views, materialized views and foreign tables of every schema but PostgreSQL's own (a partition is not
   * listed: its parent stands for it), sorted by key. Those of `public` and of a `tenant-tables` schema need a
   * declaration each: a view over tenant rows is a way to read them that no scoped layer sees. Those of an
   * `infrastructure` schema are read too, so a tenant column there can be caught.
   */
  tables: CatalogTable[];
  /** Every schema except `public` and PostgreSQL's own (`pg_*`, `information_schema`). */
  schemas: string[];
}

/** Every schema but PostgreSQL's own (`pg_catalog`, `pg_toast`, the temporary ones, `information_schema`). */
const OUR_SCHEMAS = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";

export async function readClassificationCatalog(client: pg.Client): Promise<ClassificationCatalog> {
  const tables = await client.query<{ oid: number; schema: string; name: string; relkind: string }>(
    `SELECT c.oid::int AS oid, n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${OUR_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
      ORDER BY (n.nspname || '.' || c.relname) COLLATE "C"`,
  );
  const result: CatalogTable[] = [];
  for (const table of tables.rows) {
    const columns = await client.query<{ name: string; notnull: boolean }>(
      `SELECT attname::text AS name, attnotnull AS notnull FROM pg_attribute
        WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
      [table.oid],
    );
    // The columns of a key in the order the key lists them, so the child and the parent column of a pair line up.
    const keys = await client.query<{
      name: string;
      columns: string[];
      referenced_schema: string;
      referenced_table: string;
      referenced_columns: string[];
    }>(
      `SELECT k.conname::text AS name,
              ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS u(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum
                     ORDER BY u.ord) AS columns,
              rn.nspname::text AS referenced_schema, rc.relname::text AS referenced_table,
              ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS u(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum
                     ORDER BY u.ord) AS referenced_columns
         FROM pg_constraint k
         JOIN pg_class rc ON rc.oid = k.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE k.contype = 'f' AND k.conrelid = $1
        ORDER BY k.conname COLLATE "C"`,
      [table.oid],
    );
    result.push({
      key: `${table.schema}.${table.name}`,
      schema: table.schema,
      name: table.name,
      relkind: table.relkind,
      columns: new Map(columns.rows.map((column) => [column.name, column.notnull])),
      foreignKeys: keys.rows.map((key) => ({
        name: key.name,
        columns: key.columns,
        referencedSchema: key.referenced_schema,
        referencedTable: key.referenced_table,
        referencedColumns: key.referenced_columns,
      })),
    });
  }
  const schemas = await client.query<{ name: string }>(
    `SELECT n.nspname::text AS name FROM pg_namespace n
      WHERE ${OUR_SCHEMAS} AND n.nspname <> 'public' ORDER BY n.nspname COLLATE "C"`,
  );
  return { tables: result, schemas: schemas.rows.map((schema) => schema.name) };
}

/** True when some position of the key pairs organization_id in the child with organization_id in the parent. */
function pairsOrganization(key: CatalogForeignKey): boolean {
  return key.columns.some(
    (column, at) => column === TENANT_COLUMN && key.referencedColumns[at] === TENANT_COLUMN,
  );
}

/**
 * Every way the database and the declarations disagree, one line each, starting with the name of the rule.
 * Empty means the classification holds.
 */
export function classificationProblems(
  catalog: ClassificationCatalog,
  tables: Readonly<Record<string, TableDeclaration>>,
  schemas: Readonly<Record<string, SchemaDeclaration>>,
): string[] {
  const problems: string[] = [];

  // The declarations themselves: a reason on one line, and one root, which is `organizations`.
  const needsReason = (what: string, name: string, reason: string) => {
    if (reason.trim() === "" || /[\r\n]/.test(reason)) {
      problems.push(`reason: ${what} ${name} needs a one-line reason`);
    }
  };
  for (const [name, declaration] of Object.entries(tables))
    needsReason("table", name, declaration.reason);
  for (const [name, declaration] of Object.entries(schemas))
    needsReason("schema", name, declaration.reason);
  const roots = Object.entries(tables)
    .filter(
      ([, declaration]) => declaration.kind === "tenant-owned" && declaration.scopedBy === "id",
    )
    .map(([name]) => name);
  if (roots.length !== 1 || roots[0] !== TENANT_ROOT) {
    problems.push(
      `root: exactly one table may be scoped by its own id, and it is ${TENANT_ROOT}; found [${roots.join(", ")}]`,
    );
  }

  // Which schemas hold declared tables: `public`, and each schema declared `tenant-tables`. An `infrastructure`
  // schema is covered as a whole, and an undeclared schema is reported below.
  const needsTableLines = (schema: string) =>
    schema === "public" || schemas[schema]?.kind === "tenant-tables";

  // Tables of those schemas: all declared, and nothing declared that is not there or that sits elsewhere.
  const present = new Set(catalog.tables.map((table) => table.key));
  for (const table of catalog.tables) {
    if (needsTableLines(table.schema) && !(table.key in tables)) {
      const kind = RELATION_KINDS[table.relkind];
      problems.push(
        `undeclared-table: ${table.key}${kind ? ` (${kind})` : ""} is not declared in classification.ts`,
      );
    }
  }
  for (const key of Object.keys(tables)) {
    const dot = key.indexOf(".");
    const schema = key.slice(0, dot);
    if (dot < 1) {
      problems.push(`table-key: ${key} must be written schema.table`);
    } else if (!needsTableLines(schema)) {
      const kind = schemas[schema]?.kind ?? "not declared";
      problems.push(
        `table-schema: ${key} is declared, and schema ${schema} is ${kind}: only public and a tenant-tables schema hold declared tables`,
      );
    } else if (!present.has(key)) {
      problems.push(`stale-table: ${key} is declared and has no table`);
    }
  }

  // Every other schema: all declared, and nothing declared that is not there.
  for (const schema of catalog.schemas) {
    if (!(schema in schemas)) {
      problems.push(`undeclared-schema: schema ${schema} is not declared in classification.ts`);
    }
  }
  for (const name of Object.keys(schemas)) {
    if (!catalog.schemas.includes(name)) {
      problems.push(`stale-schema: schema ${name} is declared and does not exist`);
    }
  }

  // An infrastructure schema covers its tables without a line each, so it must not hold tenant data: a table there
  // with an organization_id column, or with a foreign key to the tenant root, is reported (note N131 (c)).
  for (const table of catalog.tables) {
    if (schemas[table.schema]?.kind !== "infrastructure") continue;
    const toRoot = table.foreignKeys.some(
      (key) => `${key.referencedSchema}.${key.referencedTable}` === TENANT_ROOT,
    );
    if (toRoot || table.columns.has(TENANT_COLUMN)) {
      const what = toRoot ? `a foreign key to ${TENANT_ROOT}` : `an ${TENANT_COLUMN} column`;
      problems.push(
        `infrastructure-tenant: ${table.key} is in infrastructure schema ${table.schema} and has ${what}: tenant data needs its own declaration`,
      );
    }
  }

  const tenantOwned = new Set(
    catalog.tables
      .filter((table) => tables[table.key]?.kind === "tenant-owned")
      .map((table) => table.key),
  );
  for (const table of catalog.tables) {
    const declaration = tables[table.key];
    if (declaration?.kind !== "tenant-owned") continue;

    // A tenant-owned table other than the root: organization_id NOT NULL, with a foreign key to organizations.
    if (declaration.scopedBy === "organization_id") {
      const notNull = table.columns.get(TENANT_COLUMN);
      if (notNull === undefined) {
        problems.push(
          `tenant-column: ${table.key} is tenant-owned and has no ${TENANT_COLUMN} column`,
        );
      } else if (!notNull) {
        problems.push(
          `tenant-column: ${table.key}.${TENANT_COLUMN} is nullable and must be NOT NULL`,
        );
      }
      const linked = table.foreignKeys.some(
        (key) =>
          key.columns.length === 1 &&
          key.columns[0] === TENANT_COLUMN &&
          `${key.referencedSchema}.${key.referencedTable}` === TENANT_ROOT &&
          key.referencedColumns.length === 1 &&
          key.referencedColumns[0] === "id",
      );
      if (!linked) {
        problems.push(
          `tenant-fk: ${table.key}.${TENANT_COLUMN} has no foreign key to ${TENANT_ROOT}(id)`,
        );
      }
    }

    // A foreign key between two tenant-owned tables, in any schema, must carry organization_id on both sides, so the
    // database itself refuses a child that points at a parent of another organization (ADR 0001 rule 5). A key to the
    // tenant root is the link above, not a reference between two organizations' rows.
    for (const key of table.foreignKeys) {
      const referenced = `${key.referencedSchema}.${key.referencedTable}`;
      if (referenced !== TENANT_ROOT && tenantOwned.has(referenced) && !pairsOrganization(key)) {
        problems.push(
          `composite-fk: ${table.key}.${key.name} references tenant-owned ${referenced}(${key.referencedColumns.join(", ")}) without pairing ${TENANT_COLUMN} with ${TENANT_COLUMN}`,
        );
      }
    }
  }
  return problems;
}
