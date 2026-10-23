// Deliberate violations: the test-file variant of the `packages-db` profile (tests and spike) keeps the
// skipped-test rule and the dependency boundaries. Linted as "packages/db/test/skip-in-db-tests.test.ts".
import { it } from "vitest";

// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

// expect: no-restricted-syntax tests:no-skip skip
it.skip("a skipped test", () => ops);
