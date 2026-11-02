// Deliberate violations: a new file in the same folder as the registered schema file. An exception
// covers one exact file, not its folder, so a second schema file gets none of it and must be
// registered on its own. Linted as "packages/db/src/schema/sibling-of-tables.ts".

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";

export const all = [sql];
