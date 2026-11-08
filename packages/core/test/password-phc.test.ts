import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ARGON2_MEMORY_KIB,
  ARGON2_PARALLELISM,
  ARGON2_PASSES,
  ARGON2_SALT_BYTES,
  ARGON2_TAG_BYTES,
  MAX_STORED_HASH_LENGTH,
  MAX_STORED_MEMORY_KIB,
} from "../src/password/constants.js";
import { encodePhc, parsePhc } from "../src/password/phc.js";

// The strict PHC parser (auth step, stop 2). A stored hash is read from a table and is NOT trusted: a row an attacker wrote, or a
// bug did, could name 4 TiB of memory or another algorithm. The parser returns null for anything but exactly an argon2id v19
// string inside the bounds, before any memory is asked for, and never throws. Salt and tag below are random bytes made at run
// time (CLAUDE.md rule 15).

const salt = () => randomBytes(ARGON2_SALT_BYTES);
const tag = () => randomBytes(ARGON2_TAG_BYTES);
const b64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

/** A valid string with one part replaced, so each refusal below changes exactly one thing. */
function valid(
  parts: Partial<{ head: string; version: string; params: string; salt: string; tag: string }> = {},
): string {
  const s = parts.salt ?? b64(salt());
  const t = parts.tag ?? b64(tag());
  return `${parts.head ?? "$argon2id"}$${parts.version ?? "v=19"}$${parts.params ?? "m=19456,t=2,p=1"}$${s}$${t}`;
}

describe("what the parser accepts (the controls for every refusal below)", () => {
  it("accepts a string it wrote itself and gives back the same parts", () => {
    const s = salt();
    const t = tag();
    const text = encodePhc(
      { memoryKiB: ARGON2_MEMORY_KIB, passes: ARGON2_PASSES, parallelism: ARGON2_PARALLELISM },
      s,
      t,
    );
    expect(text).toBe(`$argon2id$v=19$m=19456,t=2,p=1$${b64(s)}$${b64(t)}`);
    const parsed = parsePhc(text)!;
    expect(parsed).toMatchObject({ memoryKiB: 19456, passes: 2, parallelism: 1 });
    expect(parsed.salt.equals(s)).toBe(true);
    expect(parsed.tag.equals(t)).toBe(true);
  });

  it("accepts every value at its bound: the largest memory, passes and lanes, the shortest and longest salt and tag", () => {
    const edge = (params: string, saltBytes: number, tagBytes: number) =>
      parsePhc(
        valid({ params, salt: b64(randomBytes(saltBytes)), tag: b64(randomBytes(tagBytes)) }),
      );
    expect(edge(`m=${MAX_STORED_MEMORY_KIB},t=6,p=4`, 64, 64)).not.toBeNull();
    expect(edge("m=8,t=1,p=1", 8, 16)).not.toBeNull();
    expect(edge("m=32,t=1,p=4", 8, 16)).not.toBeNull(); // 8 x lanes is the smallest memory Node accepts
  });
});

describe("what the parser refuses: not a hash (null, no throw)", () => {
  it.each([
    ["another algorithm: argon2i", valid({ head: "$argon2i" })],
    ["another algorithm: argon2d", valid({ head: "$argon2d" })],
    ["another algorithm: bcrypt", `$2b$12$${b64(randomBytes(22))}`],
    ["upper-case algorithm name", valid({ head: "$ARGON2ID" })],
    ["no version", `$argon2id$m=19456,t=2,p=1$${b64(salt())}$${b64(tag())}`],
    ["version 16 (0x10)", valid({ version: "v=16" })],
    ["version 20", valid({ version: "v=20" })],
    ["version spelled v=019", valid({ version: "v=019" })],
    ["parameters out of order", valid({ params: "t=2,m=19456,p=1" })],
    ["a parameter missing", valid({ params: "m=19456,t=2" })],
    ["an extra parameter", valid({ params: "m=19456,t=2,p=1,x=1" })],
    ["an extra field after the tag", `${valid()}$extra`],
    ["a leading zero", valid({ params: "m=019456,t=2,p=1" })],
    ["a plus sign", valid({ params: "m=+19456,t=2,p=1" })],
    ["a space in the parameters", valid({ params: "m=19456, t=2,p=1" })],
    ["a decimal point", valid({ params: "m=19456.0,t=2,p=1" })],
    ["a hexadecimal number", valid({ params: "m=0x4c00,t=2,p=1" })],
    ["an exponent", valid({ params: "m=1e4,t=2,p=1" })],
    ["a trailing newline", `${valid()}\n`],
    ["a leading space", ` ${valid()}`],
    ["padding in the tag", `${valid()}=`],
    [
      "a character outside base64",
      valid({ tag: `${b64(tag()).slice(0, 40)}!${b64(tag()).slice(0, 2)}` }),
    ],
    [
      "URL-safe base64 in the salt",
      valid({ salt: b64(salt()).replace(/\+/g, "-").replace(/\//g, "_") + "-" }),
    ],
    ["an empty salt", valid({ salt: "" })],
    ["an empty tag", valid({ tag: "" })],
    ["an empty string", ""],
    ["only the prefix", "$argon2id$"],
  ])("%s", (_name, text) => {
    expect(parsePhc(text)).toBeNull();
  });

  it("non-canonical base64 (trailing bits set): it would decode to bytes that do not encode back to the same text", () => {
    const real = b64(tag()); // 32 bytes: 43 characters, whose last character carries only 4 bits
    const last = real[real.length - 1]!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    // A different last character with the same 4 high bits decodes to the SAME bytes but is not canonical.
    const sibling =
      alphabet[(alphabet.indexOf(last) & 0b111100) | ((alphabet.indexOf(last) + 1) & 0b11)]!;
    expect(sibling).not.toBe(last);
    expect(parsePhc(valid({ tag: real }))).not.toBeNull(); // the control
    expect(parsePhc(valid({ tag: real.slice(0, -1) + sibling }))).toBeNull();
  });

  it.each([
    ["memory above the bound (65537)", `m=${MAX_STORED_MEMORY_KIB + 1},t=2,p=1`],
    ["memory of 4 TiB (4294967295 KiB)", "m=4294967295,t=2,p=1"],
    ["memory of 1 GiB (1048576 KiB)", "m=1048576,t=2,p=1"],
    ["a 10-digit memory above 2^32", "m=9999999999,t=2,p=1"],
    ["an 11-digit number", "m=19456,t=2,p=10000000000"],
    ["passes above the bound (7)", "m=19456,t=7,p=1"],
    ["passes 4294967295", "m=19456,t=4294967295,p=1"],
    ["zero passes", "m=19456,t=0,p=1"],
    ["lanes above the bound (5)", "m=19456,t=2,p=5"],
    ["zero lanes", "m=19456,t=2,p=0"],
    ["memory below 8 x lanes (m=7)", "m=7,t=2,p=1"],
    ["memory below 8 x lanes (m=24, p=4)", "m=24,t=2,p=4"],
    ["memory that is not a multiple of 4 x lanes (19457)", "m=19457,t=2,p=1"],
    ["memory that is not a multiple of 4 x lanes (m=36, p=4)", "m=36,t=2,p=4"],
  ])("hostile or invalid cost: %s", (_name, params) => {
    expect(parsePhc(valid({ params }))).toBeNull();
  });

  it.each([
    ["a salt of 7 bytes", valid({ salt: b64(randomBytes(7)) })],
    ["a salt of 65 bytes", valid({ salt: b64(randomBytes(65)) })],
    ["a tag of 15 bytes", valid({ tag: b64(randomBytes(15)) })],
    ["a tag of 65 bytes", valid({ tag: b64(randomBytes(65)) })],
  ])("sizes: %s", (_name, text) => {
    expect(parsePhc(text)).toBeNull();
  });

  it("a string longer than the database column (255) is refused before any parsing, even if it looks like a hash", () => {
    const long = valid({ salt: b64(randomBytes(64)), tag: b64(randomBytes(64)) });
    expect(long.length).toBeLessThanOrEqual(MAX_STORED_HASH_LENGTH); // the control: the longest legal one still parses
    expect(parsePhc(long)).not.toBeNull();
    expect(parsePhc(`${long}${"A".repeat(MAX_STORED_HASH_LENGTH)}`)).toBeNull();
    expect(parsePhc("$".repeat(1_000_000))).toBeNull(); // a megabyte of junk costs one length comparison
  });

  it("the length cap is enforced BEFORE the pattern runs: a string over 255 characters never reaches the regular expression", () => {
    // The pattern's own bounds already keep any valid string under about 205 characters, so the cap changes no ANSWER; what it
    // changes is the work: a megabyte of junk is refused by one comparison and the pattern is not run on it. The mechanism is
    // what is asserted, by counting calls of RegExp.prototype.exec.
    const exec = vi.spyOn(RegExp.prototype, "exec");
    try {
      expect(parsePhc("$argon2id$v=19$".padEnd(MAX_STORED_HASH_LENGTH + 1, "A"))).toBeNull();
      expect(parsePhc("$".repeat(1_000_000))).toBeNull();
      expect(exec).not.toHaveBeenCalled();
      expect(parsePhc(valid())).not.toBeNull(); // the control: a string within the cap does run it
      expect(exec).toHaveBeenCalled();
    } finally {
      exec.mockRestore();
    }
  });

  it.each([
    null,
    undefined,
    0,
    12,
    true,
    {},
    [],
    Buffer.from("$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA"),
  ])("a value that is not a string is not a hash: %j", (value) => {
    expect(parsePhc(value)).toBeNull();
  });
});
