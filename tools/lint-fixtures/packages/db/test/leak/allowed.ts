// A file of the cross-tenant leak suite that stays inside the rules: it uses the public API of the data layer
// and the helpers of test/support, and it imports drizzle-orm for something that is not the sql tag. No
// expectations. Linted as "packages/db/test/leak/allowed.ts".
import { eq } from "drizzle-orm";
import { withOrganization } from "../../src/index.js";
import { leakDb } from "../support/leak-db.js";

export const all = [eq, withOrganization, leakDb];
