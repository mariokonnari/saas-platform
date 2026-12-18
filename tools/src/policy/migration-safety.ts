// Which migrations may be deployed while an older version runs on the new schema (going-public stop 5, D6; ADR 0016, the amendment for
// stop 5; note N446). The pipeline migrates BEFORE it deploys, and a rollback puts the previous image back without touching the
// database, so for a while, or for good, the old version works on the new schema. The rule is "expand, then contract": a release adds,
// and only a later release, when no running version uses a thing, takes it away.
//
// The check is a list of what is allowed, so a statement nobody thought about is refused. A refused migration is either split, or it
// starts with a line that names the oldest commit that works on the schema it leaves:
//
//   -- contract-after: <40 hex characters>
//
// tools/src/deploy/plan.ts reads the same line before it touches the database and stops unless the live version holds that commit.
//
// What this does not see: how long a statement locks a table, and whether a data change is right. Both stay a matter for the review.

/** The migrations that were live before the rule (0000 to 0009) are not judged by it. */
export const FIRST_JUDGED = 10;

export const CONTRACT_AFTER = /^-- contract-after: [0-9a-f]{40}\n/;

const NAME = String.raw`((?:"[^"]+"|[a-z_]\w*)(?:\.(?:"[^"]+"|[a-z_]\w*))?)`;

const plainName = (name: string) => {
  const plain = name.replaceAll('"', "").toLowerCase();
  return plain.includes(".") ? plain : `public.${plain}`;
};

/** The statements, without comments, and with every string and function body replaced, so that a word inside one is not read as SQL. */
export function statementsOf(sql: string): string[] {
  return sql
    .replace(/\r\n/g, "\n")
    .replace(
      /\$(\w*)\$[\s\S]*?\$\1\$|'(?:[^']|'')*'|"[^"]*"|--[^\n]*|\/\*[\s\S]*?\*\//g,
      (token) => {
        if (token.startsWith('"')) return token;
        return token.startsWith("--") || token.startsWith("/*") ? " " : "'text'";
      },
    )
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement !== "");
}

/** The statements of one migration that an older version may not survive; empty when there are none or the header is there. */
export function unsafeStatements(sql: string): string[] {
  if (CONTRACT_AFTER.test(sql.replace(/\r\n/g, "\n"))) return [];
  const statements = statementsOf(sql);
  const made = new Set<string>();
  for (const statement of statements) {
    // IF NOT EXISTS is not counted: the object may be an old one.
    const name = new RegExp(`^CREATE (?:TABLE|FUNCTION) (?!IF )${NAME}`, "i").exec(statement)?.[1];
    if (name !== undefined) made.add(plainName(name));
  }
  const isNew = (pattern: string, statement: string) => {
    const name = new RegExp(pattern, "i").exec(statement)?.[1];
    return name !== undefined && made.has(plainName(name));
  };
  return statements.filter((statement) => {
    if (/^(CREATE (TABLE|SCHEMA|TYPE|SEQUENCE|FUNCTION|INDEX)|GRANT|COMMENT ON) /i.test(statement))
      return false;
    // On a table made in this migration no older version can trip over anything.
    if (isNew(`^ALTER TABLE ${NAME}`, statement)) return false;
    if (isNew(`^CREATE UNIQUE INDEX \\S+ ON ${NAME}`, statement)) return false;
    if (isNew(`^CREATE TRIGGER .*? ON ${NAME}`, statement)) return false;
    if (isNew(`^REVOKE .*? ON (?:TABLE |FUNCTION )?${NAME}`, statement)) return false;
    // On an older table: one new column that an INSERT may leave out, or a default.
    const alter = new RegExp(`^ALTER TABLE ${NAME} (.*)$`, "i").exec(statement)?.[2];
    if (alter !== undefined) {
      // A comma outside brackets starts a second action, which this does not read.
      const single = !alter.replace(/\([^()]*\)/g, "").includes(",");
      if (single && /^ALTER COLUMN \S+ SET DEFAULT /i.test(alter)) return false;
      if (
        single &&
        /^ADD COLUMN /i.test(alter) &&
        !/\b(UNIQUE|PRIMARY KEY|CHECK|REFERENCES|GENERATED)\b/i.test(alter) &&
        (!/\bNOT NULL\b/i.test(alter) || /\bDEFAULT\b/i.test(alter))
      )
        return false;
    }
    return true;
  });
}

/** The problems of a folder of migrations, by file name. */
export function migrationProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files].flatMap(([name, sql]) => {
    const number = /^(\d{4})_\w+\.sql$/.exec(name)?.[1];
    if (number === undefined) return [`${name}: not a migration's name`];
    if (Number(number) < FIRST_JUDGED) return [];
    return unsafeStatements(sql).map(
      (statement) => `${name}: an older version may not survive: ${statement.slice(0, 120)}`,
    );
  });
}
