import { describe, expect, it } from "vitest";

// A STAND-IN protected suite (see tools/protected-suites.json, "standIn": true). The real always-run
// suites (the cross-tenant leak suite, the route-policy check and the table-classification test) do
// not exist yet. This file exists so the skipped-test guard has something real to run against in
// every `pnpm test`. It asserts nothing about the product. Replace it in the manifest, and delete
// it, when the first real protected suite lands.
describe("ADR 0008 rule 5: stand-in for the always-run suites", () => {
  it("is a placeholder that keeps the skipped-test guard exercised", () => {
    expect(true).toBe(true);
  });
});
