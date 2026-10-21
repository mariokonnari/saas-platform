// Deliberate violations: skipped, todo, conditional and focused tests (ADR 0008 rule 5).
// Linted by tools/test/lint-boundaries.test.ts as "apps/api/src/skip-violations.test.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-syntax tests:no-skip only
it.only("a", () => {});
// expect: no-restricted-syntax tests:no-skip skip
it.skip("b", () => {});
// expect: no-restricted-syntax tests:no-skip todo
it.todo("c");
// expect: no-restricted-syntax tests:no-skip skip
describe.skip("d", () => {});
// expect: no-restricted-syntax tests:no-skip only
describe.only("e", () => {});
// expect: no-restricted-syntax tests:no-skip todo
describe.todo("f");
// expect: no-restricted-syntax tests:no-skip skip
test.skip("g", () => {});
// expect: no-restricted-syntax tests:no-skip skipIf
test.skipIf(true)("h", () => {});
// expect: no-restricted-syntax tests:no-skip runIf
test.runIf(false)("i", () => {});
// expect: no-restricted-syntax tests:no-skip nested
it.concurrent.skip("j", () => {});
// expect: no-restricted-syntax tests:no-skip each
it.each([1]).skip("k", () => {});
// expect: no-restricted-syntax tests:no-skip computed
it["skip"]("l", () => {});
// expect: no-restricted-syntax tests:no-skip ctx-skip
it("m", (ctx) => { ctx.skip(); });
// expect: no-restricted-syntax tests:no-skip xit
xit("n", () => {});
// expect: no-restricted-syntax tests:no-skip xtest
xtest("o", () => {});
// expect: no-restricted-syntax tests:no-skip xdescribe
xdescribe("p", () => {});
// expect: no-restricted-syntax tests:no-skip fit
fit("q", () => {});
// expect: no-restricted-syntax tests:no-skip fdescribe
fdescribe("r", () => {});
