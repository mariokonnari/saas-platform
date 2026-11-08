import { argon2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPasswordHasher, deriveWithNode } from "../src/password/hasher.js";
import { encodePhc, parsePhc } from "../src/password/phc.js";

// Published test vectors for the encoding and the parameter plumbing (auth step, stop 2; the owner's item 1; RFC 9106).
//
// Where the expected values come from (read on 2026-11-07, quoted from the sources, and each agrees with what Node's own argon2
// computes here, which a coincidence could not do):
//   * RFC 9106, section 5.3 "Argon2id Test Vectors": 32 KiB, 3 passes, 4 lanes, 32-byte tag, password 32 x 0x01, salt 16 x 0x02,
//     secret 8 x 0x03, associated data 12 x 0x04, tag 0d640df5 ... 6b01e659. It proves the PRIMITIVE (Node's crypto.argon2) is argon2id
//     version 19 as published, with our reading of "memory in KiB", "passes" and "parallelism".
//   * The reference implementation's own suite (phc-winner-argon2, src/test.c, the "Argon2id" block): password "password", salt
//     "somesalt", with the encoded strings below. It proves OUR encoding, parsing and verification end to end: the same salt and
//     tag, written as the same PHC string, and read back from it.

type Vector = [
  memory: number,
  passes: number,
  lanes: number,
  hexTag: string,
  encoded: string,
  password: string,
];
const REFERENCE_VECTORS: Vector[] = [
  // [memory KiB, passes, lanes, hex tag, encoded string, password]
  [
    65536,
    2,
    1,
    "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7",
    "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc",
    "password",
  ],
  [
    256,
    2,
    1,
    "9dfeb910e80bad0311fee20f9c0e2b12c17987b4cac90c2ef54d5b3021c68bfe",
    "$argon2id$v=19$m=256,t=2,p=1$c29tZXNhbHQ$nf65EOgLrQMR/uIPnA4rEsF5h7TKyQwu9U1bMCHGi/4",
    "password",
  ],
  [
    256,
    2,
    2,
    "6d093c501fd5999645e0ea3bf620d7b8be7fd2db59c20d9fff9539da2bf57037",
    "$argon2id$v=19$m=256,t=2,p=2$c29tZXNhbHQ$bQk8UB/VmZZF4Oo79iDXuL5/0ttZwg2f/5U52iv1cDc",
    "password",
  ],
  [
    65536,
    1,
    1,
    "f6a5adc1ba723dddef9b5ac1d464e180fcd9dffc9d1cbf76cca2fed795d9ca98",
    "$argon2id$v=19$m=65536,t=1,p=1$c29tZXNhbHQ$9qWtwbpyPd3vm1rB1GThgPzZ3/ydHL92zKL+15XZypg",
    "password",
  ],
  [
    65536,
    4,
    1,
    "9025d48e68ef7395cca9079da4c4ec3affb3c8911fe4f86d1a2520856f63172c",
    "$argon2id$v=19$m=65536,t=4,p=1$c29tZXNhbHQ$kCXUjmjvc5XMqQedpMTsOv+zyJEf5PhtGiUghW9jFyw",
    "password",
  ],
  [
    65536,
    2,
    1,
    "0b84d652cf6b0c4beaef0dfe278ba6a80df6696281d7e0d2891b817d8c458fde",
    "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$C4TWUs9rDEvq7w3+J4umqA32aWKB1+DSiRuBfYxFj94",
    "differentpassword",
  ],
  [
    65536,
    2,
    1,
    "bdf32b05ccc42eb15d58fd19b1f856b113da1e9a5874fdcc544308565aa8141c",
    "$argon2id$v=19$m=65536,t=2,p=1$ZGlmZnNhbHQ$vfMrBczELrFdWP0ZsfhWsRPaHppYdP3MVEMIVlqoFBw",
    "password",
  ],
];

describe("RFC 9106 section 5.3: the primitive", () => {
  it("Node's crypto.argon2 (id, v19) gives the published tag for the RFC's inputs", () => {
    const tag = argon2Sync("argon2id", {
      message: Buffer.alloc(32, 0x01),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      parallelism: 4,
      tagLength: 32,
      memory: 32,
      passes: 3,
    });
    expect(tag.toString("hex")).toBe(
      "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
    );
  });

  it("control: one byte of the password changed gives a different tag (the comparison above can fail)", () => {
    const tag = argon2Sync("argon2id", {
      message: Buffer.concat([Buffer.alloc(31, 0x01), Buffer.from([0x02])]),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      parallelism: 4,
      tagLength: 32,
      memory: 32,
      passes: 3,
    });
    expect(tag.toString("hex")).not.toBe(
      "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
    );
  });
});

describe("the reference implementation's Argon2id vectors: our encoding, parser and derivation plumbing end to end", () => {
  it.each(
    REFERENCE_VECTORS.map((v): [string, ...Vector] => [
      `m=${v[0]}, t=${v[1]}, p=${v[2]}, ${v[5]}`,
      ...v,
    ]),
  )(
    "%s: the string parses to the right parameters, salt and tag, and encoding them again gives the same string",
    (_name, memory, passes, lanes, hexTag, encoded) => {
      const parsed = parsePhc(encoded);
      expect(parsed).not.toBeNull();
      expect(parsed!.memoryKiB).toBe(memory);
      expect(parsed!.passes).toBe(passes);
      expect(parsed!.parallelism).toBe(lanes);
      expect(parsed!.tag.toString("hex")).toBe(hexTag);
      expect(encodePhc(parsed!, parsed!.salt, parsed!.tag)).toBe(encoded);
    },
  );

  it.each(
    REFERENCE_VECTORS.map((v): [string, ...Vector] => [
      `m=${v[0]}, t=${v[1]}, p=${v[2]}, ${v[5]}`,
      ...v,
    ]),
  )(
    "%s: our derivation, given the parsed salt and cost, reproduces the published tag",
    async (_name, _memory, _passes, _lanes, hexTag, encoded, password) => {
      const parsed = parsePhc(encoded)!;
      const tag = await deriveWithNode(Buffer.from(password), parsed.salt, {
        memoryKiB: parsed.memoryKiB,
        passes: parsed.passes,
        parallelism: parsed.parallelism,
        tagBytes: parsed.tag.length,
      });
      expect(tag.toString("hex")).toBe(hexTag);
    },
    60_000,
  );

  it("verify (the whole pipeline: parse, derive, constant-time compare) accepts the reference string with its password and refuses another", async () => {
    const hasher = createPasswordHasher();
    const encoded = REFERENCE_VECTORS[0]![4];
    expect(await hasher.verify("password", encoded)).toBe(true);
    expect(await hasher.verify("passwore", encoded)).toBe(false);
    expect(await hasher.verify("Password", encoded)).toBe(false);
  }, 60_000);

  it("a reference string whose memory is above the bound (m=262144) is REFUSED, not verified: it asks for more than a stored hash may", () => {
    // From the same suite (password/somesalt, m=2^18): a real, correct hash, and still outside what verify is willing to allocate.
    expect(
      parsePhc(
        "$argon2id$v=19$m=262144,t=2,p=1$c29tZXNhbHQ$eP4eyR+zqlZX1y5xCFTkw9m5GYx0L5YWwvCFvtlbLow",
      ),
    ).toBeNull();
  });
});
