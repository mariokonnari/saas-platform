// Control: ordinary tests are not flagged by the skipped-test rule. No expectations.
it("runs", () => {});
describe("group", () => {
  it("also runs", () => {});
  it.each([1, 2])("each %s", () => {});
  it.concurrent("concurrently", () => {});
});
