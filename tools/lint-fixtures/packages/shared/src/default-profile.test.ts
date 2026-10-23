// Deliberate violations: the test-file variant of the default profile carries the boundaries and the
// skipped-test rule together. Linted as "packages/shared/src/default-profile.test.ts".
import { it } from "vitest";

// expect: no-restricted-imports boundary:driver static
import pg from "pg";

// expect: no-restricted-syntax tests:no-skip skip
it.skip("a skipped test", () => pg);
