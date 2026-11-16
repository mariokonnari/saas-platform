import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { packageRoot } from "./kit.js";

// The grants manifest (step c2, sub-step 3; decision D2 of note N81). It is a committed text file that lists
// every schema, table, sequence and function outside the system schemas of the migrated database, with its
// owner and every privilege that anyone other than the owner holds on it. A test (grants-manifest.test.ts)
// reads the same facts from the catalog of a clone and compares them with the file in BOTH directions:
//   in the database but not in the file   -> a new object whose access nobody reviewed (a table with no grant);
//   in the file but not in the database   -> a manifest that has drifted from the migrations;
//   in both but different                 -> a privilege that was added or taken away.
// The owner's own privileges are not listed: an owner holds all of them on its objects by default.

export const MANIFEST_PATH = path.join(packageRoot, "grants-manifest.txt");

/** Schemas that belong to PostgreSQL and are not ours to list. */
const SYSTEM_SCHEMAS =
  "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'";

/** `grantee=PRIVILEGE,PRIVILEGE` for the privileges in the ACL, without the owner. */
const ACL = (owner: string, entries: Array<{ grantee: string; privilege: string }>): string => {
  const byGrantee = new Map<string, string[]>();
  for (const { grantee, privilege } of entries) {
    if (grantee === owner) continue;
    byGrantee.set(grantee, [...(byGrantee.get(grantee) ?? []), privilege]);
  }
  const parts = [...byGrantee.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([grantee, privileges]) => `${grantee}=${[...new Set(privileges)].sort().join(",")}`);
  return parts.length === 0 ? "none" : parts.join(" ");
};

const RELATION_KIND: Record<string, string> = {
  r: "table",
  p: "partitioned-table",
  v: "view",
  m: "materialized-view",
  f: "foreign-table",
  S: "sequence",
};

interface AclRow {
  owner: string;
  acl: Array<{ grantee: string; privilege: string }>;
}

const aclJson = (aclColumn: string, defaultType: string, ownerColumn: string) =>
  `COALESCE((SELECT json_agg(json_build_object(
       'grantee', CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
       'privilege', x.privilege_type))
     FROM aclexplode(COALESCE(${aclColumn}, acldefault(${defaultType}, ${ownerColumn}))) x), '[]'::json)`;

/** A dated partition's name with its date written as a pattern: pg-boss's days, the audit schema's months. */
export function normalizePartition(schema: string, name: string): string {
  const daily = name.replace(/_\d{8}$/, "_YYYYMMDD");
  return schema === "audit" ? daily.replace(/_\d{6}$/, "_YYYYMM") : daily;
}

/**
 * One line per schema, relation and function, sorted, read from the catalog of the database `client` is
 * connected to. Reading the catalog needs no privilege, so any role can run it; the tests use the admin.
 */
export async function snapshotGrants(client: pg.Client): Promise<string[]> {
  const lines: string[] = [];

  const schemas = await client.query<AclRow & { name: string }>(
    `SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner,
            ${aclJson("n.nspacl", "'n'", "n.nspowner")} AS acl
       FROM pg_namespace n WHERE ${SYSTEM_SCHEMAS}`,
  );
  for (const row of schemas.rows) {
    lines.push(`schema ${row.name} owner=${row.owner} grants: ${ACL(row.owner, row.acl)}`);
  }

  const relations = await client.query<AclRow & { schema: string; name: string; relkind: string }>(
    `SELECT n.nspname AS schema, c.relname AS name, c.relkind, pg_get_userbyid(c.relowner) AS owner,
            ${aclJson("c.relacl", "CASE WHEN c.relkind = 'S' THEN 'S'::\"char\" ELSE 'r'::\"char\" END", "c.relowner")} AS acl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
  );
  for (const row of relations.rows) {
    const kind = RELATION_KIND[row.relkind] ?? row.relkind;
    // pg-boss makes one partition of queue_stats per day (queue_stats_20261026), at install and again every
    // day, and `ops audit-partitions` one partition of each audit table per month (audit_logs_202611). The
    // manifest must not change with the date, so the date is written as YYYYMMDD or YYYYMM and identical
    // lines are listed once; a partition with different grants would still show as a line of its own.
    const name = normalizePartition(row.schema, row.name);
    lines.push(
      `${kind} ${row.schema}.${name} owner=${row.owner} grants: ${ACL(row.owner, row.acl)}`,
    );
  }

  // Column-level privileges (data foundation sub-step 3): a column that carries its own ACL, as `projects.name`
  // does for UPDATE. Without these lines the manifest could not see the guard that keeps organization_id and
  // created_by_user_id immutable for the runtime role, so widening it would pass the comparison.
  const columns = await client.query<AclRow & { schema: string; table: string; name: string }>(
    `SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name, pg_get_userbyid(c.relowner) AS owner,
            ${aclJson("a.attacl", "'c'::\"char\"", "c.relowner")} AS acl
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMAS} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attacl IS NOT NULL`,
  );
  for (const row of columns.rows) {
    const table = normalizePartition(row.schema, row.table);
    lines.push(
      `column ${row.schema}.${table}.${row.name} owner=${row.owner} grants: ${ACL(row.owner, row.acl)}`,
    );
  }

  const functions = await client.query<AclRow & { schema: string; name: string; args: string }>(
    `SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_userbyid(p.proowner) AS owner,
            ${aclJson("p.proacl", "'f'::\"char\"", "p.proowner")} AS acl
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${SYSTEM_SCHEMAS}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
  );
  for (const row of functions.rows) {
    lines.push(
      `function ${row.schema}.${row.name}(${row.args}) owner=${row.owner} grants: ${ACL(row.owner, row.acl)}`,
    );
  }

  return [...new Set(lines)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const HEADER = `# The grants manifest of packages/db (step c2, note N81 decision D2): every schema, table, sequence and
# function outside the system schemas of the migrated database, with its owner and the privileges that
# anyone but the owner holds, and every column that carries a privilege of its own (a \`column\` line: the
# immutable-column guard of projects, data foundation note N128). The owner's own privileges are not listed.
# It is compared with the catalog of a freshly migrated clone by test/grants-manifest.test.ts, in both
# directions. A migration that adds or changes an object changes this file in the same commit: review the
# lines, they ARE the access review. Regenerate with GRANTS_MANIFEST_WRITE=1 (the test then fails once, on
# purpose, so a rewrite can never pass by itself), and read the diff.
# Known limit (note N83): PostgreSQL gives every role EXECUTE on a new function, so each pg-boss function
# below is granted to PUBLIC. A role still needs USAGE on schema pgboss to call one, and only the runtime
# and migration roles have it. The trigger functions of schema audit have EXECUTE revoked from PUBLIC
# (migration 0005). A dated partition is written with its date as a pattern (queue_stats_YYYYMMDD,
# audit_logs_YYYYMM), so the file does not change with the calendar.
`;

export function renderManifest(lines: string[]): string {
  return `${HEADER}${lines.join("\n")}\n`;
}

export function readManifest(file = MANIFEST_PATH): string {
  return readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

export function writeManifest(lines: string[], file = MANIFEST_PATH): void {
  writeFileSync(file, renderManifest(lines), "utf8");
}

/** The object each manifest line is about: everything before ` owner=`. */
const keyOf = (line: string): string => line.slice(0, line.indexOf(" owner="));

export interface GrantsDiff {
  /** In the database, not in the manifest: an object whose access nobody reviewed. */
  notInManifest: string[];
  /** In the manifest, not in the database. */
  notInDatabase: string[];
  /** In both with different owners or privileges: the manifest line and the line of the database. */
  differs: Array<{ manifest: string; database: string }>;
}

const NEWLINE = String.fromCharCode(10);

export function compareGrants(manifestText: string, actual: string[]): GrantsDiff {
  const group = (lines: string[]) => {
    const byKey = new Map<string, string[]>();
    for (const line of lines)
      byKey.set(keyOf(line), [...(byKey.get(keyOf(line)) ?? []), line].sort());
    return byKey;
  };
  const expectedByKey = group(
    manifestText.split(NEWLINE).filter((line) => line.trim() !== "" && !line.startsWith("#")),
  );
  const actualByKey = group(actual);
  const diff: GrantsDiff = { notInManifest: [], notInDatabase: [], differs: [] };
  for (const [key, lines] of actualByKey) {
    const was = expectedByKey.get(key);
    if (was === undefined) {
      diff.notInManifest.push(...lines);
    } else if (was.join(NEWLINE) !== lines.join(NEWLINE)) {
      for (let i = 0; i < Math.max(was.length, lines.length); i++) {
        diff.differs.push({
          manifest: was[i] ?? "(no such line)",
          database: lines[i] ?? "(no such line)",
        });
      }
    }
  }
  for (const [key, lines] of expectedByKey) {
    if (!actualByKey.has(key)) diff.notInDatabase.push(...lines);
  }
  return diff;
}

export const isClean = (diff: GrantsDiff): boolean =>
  diff.notInManifest.length === 0 && diff.notInDatabase.length === 0 && diff.differs.length === 0;

/** A readable report of a difference, for the failure message. */
export function describeDiff(diff: GrantsDiff): string {
  const parts: string[] = [];
  for (const line of diff.notInManifest)
    parts.push(`in the database, not in the manifest: ${line}`);
  for (const line of diff.notInDatabase)
    parts.push(`in the manifest, not in the database: ${line}`);
  for (const pair of diff.differs)
    parts.push(`differs:\n    manifest: ${pair.manifest}\n    database: ${pair.database}`);
  return parts.join("\n");
}
