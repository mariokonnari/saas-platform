import { describe, expect, it } from "vitest";
import { DEFAULT_AFTER_LOGIN, safeReturnTo } from "../../src/navigation/return-to.js";

// The open-redirect rule of the login page (auth stop 7a): `returnTo` is followed only if it is a same-site path. Each refused case is a
// real way a browser or a router has been tricked into leaving the site; each accepted case is the control that the rule is not simply
// "always the account page".

describe("accepted: a path on this site", () => {
  it.each([
    ["/account", "/account"],
    ["/organizations/5/projects", "/organizations/5/projects"],
    ["/account?tab=profile", "/account?tab=profile"],
    ["/account#security", "/account#security"],
    ["/a%20b", "/a%20b"],
    ["/projects/caf%C3%A9", "/projects/caf%C3%A9"],
    ["/javascript:alert(1)", "/javascript:alert(1)"],
  ])("%s goes to %s", (raw, expected) => {
    expect(safeReturnTo(raw)).toBe(expected);
  });
});

describe("refused: everything else goes to the account page", () => {
  it.each([
    // absolute URLs, any scheme
    ["absolute https", "https://evil.example/account"],
    ["absolute http", "http://evil.example"],
    ["upper-case scheme", "HTTPS://evil.example"],
    ["javascript:", "javascript:alert(document.cookie)"],
    ["javascript: with spaces and case", " JaVaScRiPt:alert(1)"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["vbscript:", "vbscript:msgbox(1)"],
    // protocol-relative
    ["protocol-relative //host", "//evil.example"],
    ["protocol-relative with a path", "//evil.example/account"],
    ["triple slash", "///evil.example"],
    // backslashes: browsers read \ as / in a URL with a special scheme
    ["backslash host", "/\\evil.example"],
    ["two backslashes", "\\\\evil.example"],
    ["backslash first", "\\/evil.example"],
    ["backslash later in the path", "/account\\..\\..\\evil"],
    // control characters and spaces the URL parser deletes or trims
    ["tab between the slashes", "/\t/evil.example"],
    ["newline between the slashes", "/\n/evil.example"],
    ["carriage return", "/\r/evil.example"],
    ["leading space", " /account"],
    ["NUL", "/acc\u0000ount"],
    ["DEL", "/acc\u007fount"],
    // percent-encoded variants of all of the above
    ["encoded //", "/%2F%2Fevil.example"],
    ["encoded / after the first", "/%2fevil.example"],
    ["encoded backslash", "/%5Cevil.example"],
    ["encoded backslash, lower case", "/%5cevil.example"],
    ["encoded tab", "/%09/evil.example"],
    ["double-encoded //", "/%252F%252Fevil.example"],
    ["triple-encoded backslash", "/%25255Cevil.example"],
    ["encoded scheme", "%68ttps://evil.example"],
    ["fully encoded absolute URL", "https%3A%2F%2Fevil.example"],
    ["malformed encoding", "/%E0%A4%A"],
    // not paths
    ["relative without a slash", "account"],
    ["dot segment", "../evil"],
    ["only a query", "?next=//evil.example"],
    ["only a fragment", "#//evil.example"],
    ["empty", ""],
    // pages that would only redirect again
    ["the login page itself", "/login?returnTo=/login"],
    ["the sign-up page", "/sign-up"],
  ])("%s", (_case, raw) => {
    expect(safeReturnTo(raw)).toBe(DEFAULT_AFTER_LOGIN);
  });

  it("null, undefined and a very long value", () => {
    expect([
      safeReturnTo(null),
      safeReturnTo(undefined),
      safeReturnTo(`/${"a".repeat(3000)}`),
    ]).toEqual([DEFAULT_AFTER_LOGIN, DEFAULT_AFTER_LOGIN, DEFAULT_AFTER_LOGIN]);
  });

  it("a value encoded more than five layers deep is refused rather than decoded forever", () => {
    let raw = "/account/x";
    for (let i = 0; i < 7; i += 1) raw = raw.replace(/%/g, "%25").replace("/x", "/%78");
    expect(safeReturnTo(raw)).toBe(DEFAULT_AFTER_LOGIN);
  });

  it("whatever is accepted resolves to this origin", () => {
    const samples = ["/account", "/a/b?c=d#e", "/%2e%2e/account", "/x/../account"];
    for (const raw of samples) {
      const out = safeReturnTo(raw);
      expect(new URL(out, "https://app.example").origin).toBe("https://app.example");
    }
  });
});
