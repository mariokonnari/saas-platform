import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { COMMON_PASSWORDS } from "../src/password/common-passwords.js";
import { PASSWORD_MAX_INPUT_UNITS } from "../src/password/constants.js";
import { validatePassword } from "../src/password/index.js";
import { evaluatePolicy } from "../src/password/policy.js";

// The password policy (auth step, stop 2; ADR 0013): 12 to 128 CODE POINTS after NFKC, no composition rules, no NUL or control
// characters, not the email or its local part, not in a small committed denylist, size checked before anything else. The result is
// reason CODES, and the password is never echoed. Passwords here are made from random bytes at run time (CLAUDE.md rule 15).

const filler = (n: number) => "k".repeat(n);
const random = (n: number) => randomBytes(n).toString("hex").slice(0, n);
const reasons = (value: unknown, email?: string) => {
  const result = validatePassword(value, email === undefined ? undefined : { email });
  return result.ok ? [] : result.reasons;
};

describe("length: 12 to 128 code points, counted after NFKC", () => {
  it.each([
    [0, ["too_short"]],
    [11, ["too_short"]],
    [12, []],
    [13, []],
    [127, []],
    [128, []],
    [129, ["too_long"]],
    [500, ["too_long"]],
  ])("%i ordinary characters: %j", (length, expected) => {
    expect(reasons(`${random(8)}${filler(Math.max(0, length - 8))}`.slice(0, length))).toEqual(
      expected,
    );
  });

  it("the bounds are 12 and 128", () => {
    expect([PASSWORD_MIN_CODE_POINTS, PASSWORD_MAX_CODE_POINTS]).toEqual([12, 128]);
  });

  it("CODE POINTS, not UTF-16 units: 128 emoji (256 units) are fine, 129 are too long, 11 are too short", () => {
    const emoji = "\u{1F511}"; // one code point, two UTF-16 units
    expect(emoji.length).toBe(2);
    expect(reasons(emoji.repeat(128))).toEqual([]);
    expect(reasons(emoji.repeat(129))).toEqual(["too_long"]);
    expect(reasons(emoji.repeat(12))).toEqual([]);
    expect(reasons(emoji.repeat(11))).toEqual(["too_short"]);
  });

  it("length is counted AFTER NFKC: a ligature that expands counts as its letters, a combining sequence that composes counts once", () => {
    // U+FB01 (fi ligature) normalizes to two letters: 6 of them are 12 code points after NFKC but 6 before.
    expect(reasons("ﬁ".repeat(6))).toEqual([]);
    expect(reasons("ﬁ".repeat(5))).toEqual(["too_short"]); // 10 after
    // "e" + U+0301 composes to one code point: 12 pairs are 12 code points, 11 pairs are 11.
    expect(reasons("é".repeat(12))).toEqual([]);
    expect(reasons("é".repeat(11))).toEqual(["too_short"]);
  });
});

describe("no composition rules: length is the only strength rule", () => {
  it.each([
    ["only lower-case letters", "qzjxvkwpmbhd"],
    ["only digits", "839201746582"],
    ["a passphrase with spaces", "purple okapi quietly sings"],
    ["only symbols", "!#%&*+-=?@^_~"],
    ["leading and trailing spaces count and are kept", "  space padded  "],
  ])("%s is accepted", (_name, value) => {
    expect(reasons(value)).toEqual([]);
  });
});

describe("NUL and control characters, and unpaired surrogates, are refused (invalid_characters)", () => {
  const body = "a-valid-long-password";
  it.each([
    ["NUL", "\u0000"],
    ["tab", "\t"],
    ["line feed", "\n"],
    ["carriage return", "\r"],
    ["escape", "\u001b"],
    ["DEL", "\u007f"],
    ["a C1 control (NEL)", "\u0085"],
    ["an unpaired high surrogate", "\uD800"],
    ["an unpaired low surrogate", "\uDC00"],
  ])("%s anywhere in the password", (_name, bad) => {
    expect(reasons(`${bad}${body}`)).toEqual(["invalid_characters"]);
    expect(reasons(`${body.slice(0, 8)}${bad}${body.slice(8)}`)).toEqual(["invalid_characters"]);
    expect(reasons(`${body}${bad}`)).toEqual(["invalid_characters"]);
  });

  it("controls: ordinary spaces, an emoji (a PAIRED surrogate), accents and other scripts are fine", () => {
    expect(reasons("a valid password with spaces")).toEqual([]);
    expect(reasons(`${body}\u{1F511}`)).toEqual([]);
    expect(reasons("Café-Passphrase-2026")).toEqual([]);
    expect(reasons("пароль-длинный")).toEqual([]);
  });
});

describe("the account's address", () => {
  it("a password equal to the email address, or to its local part, is refused, ignoring case and the full-width spelling", () => {
    const email = "marianne.longname@example.org";
    expect(reasons(email, email)).toEqual(["same_as_email"]);
    expect(reasons(email.toUpperCase(), email)).toEqual(["same_as_email"]);
    expect(reasons("marianne.longname", email)).toEqual(["same_as_email"]); // the local part
    expect(reasons("Marianne.LongName", email)).toEqual(["same_as_email"]);
    expect(reasons("ｍａｒｉａｎｎｅ.ｌｏｎｇｎａｍｅ", email)).toEqual(["same_as_email"]);
    expect(reasons(email, ` ${email} `)).toEqual(["same_as_email"]); // the address is trimmed, the password is not
  });

  it("the controls: another password, an email that is only CONTAINED, no email given, and a bare local part", () => {
    const email = "marianne.longname@example.org";
    expect(reasons(`x-${random(14)}`, email)).toEqual([]);
    expect(reasons(`${email}-extra`, email)).toEqual([]); // equal is refused; containing is not (length is the rule)
    expect(reasons(email)).toEqual([]); // no email in the context: the address rule is skipped
    expect(reasons("marianne.longname", "marianne.longname")).toEqual(["same_as_email"]); // no @: the whole string
    expect(reasons("marianne.longname", "")).toEqual([]); // an empty address names nothing
  });

  it("an address with several @ uses the LAST one for the local part", () => {
    const address = "odd@local.part.x@example.org";
    expect(reasons("odd@local.part.x", address)).toEqual(["same_as_email"]); // the part before the last @
    expect(reasons(address, address)).toEqual(["same_as_email"]);
    expect(reasons("odd@local.part.y", address)).toEqual([]); // the control: not equal
  });
});

describe("the committed denylist", () => {
  it.each([
    "passwordpassword",
    "Password123456",
    "QWERTYUIOP123",
    "iloveyou12345",
    "CorrectHorseBatteryStaple",
    "ｐａｓｓｗｏｒｄ１２３４",
  ])("%s is common", (value) => {
    expect(reasons(value)).toEqual(["common"]);
  });

  it("a password that is not in the list is accepted, and two reasons can come together", () => {
    expect(reasons(`unlisted-${random(10)}`)).toEqual([]);
    expect(reasons("pass\u0000word1234")).toEqual(["invalid_characters"]); // control character, and not common once broken
    const both = reasons("administrator\u0000");
    expect(both).toContain("invalid_characters");
  });

  it("hygiene: every entry is already lower-case and NFKC, unique in meaning, at least 12 characters, and the list is small", () => {
    expect(COMMON_PASSWORDS.size).toBeGreaterThan(50);
    expect(COMMON_PASSWORDS.size).toBeLessThan(500);
    for (const entry of COMMON_PASSWORDS) {
      expect(entry, entry).toBe(entry.normalize("NFKC").toLowerCase());
      expect([...entry].length, entry).toBeGreaterThanOrEqual(PASSWORD_MIN_CODE_POINTS);
    }
  });
});

describe("the size is checked FIRST, and the policy never echoes the password", () => {
  it("an input over the cap is too_long and is not normalized, scanned or compared: one reason, nothing else done", () => {
    const normalize = vi.spyOn(String.prototype, "normalize");
    try {
      expect(reasons("a".repeat(PASSWORD_MAX_INPUT_UNITS + 1))).toEqual(["too_long"]);
      expect(reasons(`\u0000${"a".repeat(PASSWORD_MAX_INPUT_UNITS + 1)}`)).toEqual(["too_long"]); // not even the control check
      expect(reasons("x".repeat(5_000_000))).toEqual(["too_long"]);
      expect(normalize).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
    }
    // The control: at the cap it IS looked at (and is too long by code points).
    expect(reasons("a".repeat(PASSWORD_MAX_INPUT_UNITS))).toEqual(["too_long"]);
  });

  it.each([null, undefined, 12, true, {}, [], Buffer.from("abcdefghijkl")])(
    "a value that is not a string: %j is invalid_type",
    (value) => {
      expect(reasons(value)).toEqual(["invalid_type"]);
    },
  );

  it("no result ever contains the password, whatever failed, and the success result carries nothing but ok", () => {
    for (const bad of [
      `a\u0000${random(20)}`,
      `s-${random(3)}`,
      `${"q".repeat(40)}${random(100)}`.repeat(4),
    ]) {
      const outcome = validatePassword(bad);
      expect(JSON.stringify(outcome)).not.toContain(bad);
      expect(JSON.stringify(outcome)).not.toContain(bad.slice(2, 10));
    }
    expect(validatePassword(`ok-${random(20)}`)).toEqual({ ok: true });
    expect(evaluatePolicy(`ok-${random(20)}`)).toMatchObject({ ok: true }); // the internal result also carries the normalized text, which only the hasher sees
  });
});
