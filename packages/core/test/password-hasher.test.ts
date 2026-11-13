import { randomBytes } from "node:crypto";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  ARGON2_MEMORY_KIB,
  ARGON2_PARALLELISM,
  ARGON2_PASSES,
  ARGON2_SALT_BYTES,
  ARGON2_TAG_BYTES,
  MAX_STORED_MEMORY_KIB,
  PASSWORD_MAX_INPUT_UNITS,
} from "../src/password/constants.js";
import { PasswordHashError, PasswordPolicyError } from "../src/password/errors.js";
import {
  createPasswordHasher,
  deriveWithNode,
  type Argon2Derive,
  type PasswordHasherOptions,
} from "../src/password/hasher.js";
import { encodePhc, parsePhc } from "../src/password/phc.js";

// The hasher (auth step, stop 2; ADR 0013 D7), through its public factory. Passwords here are made from random bytes at run time
// (CLAUDE.md rule 15). Most tests use a CHEAP cost through the `cost` seam so the file is fast; the tests that name the real
// parameters use the real ones. No test asserts elapsed time anywhere in this file: the equal-cost claim for unknown accounts is
// shown by COUNTING derivations and looking at the parameters each one was given.

const CHEAP = { memoryKiB: 64, passes: 1, parallelism: 1 } as const;
const password = () => `Pw-${randomBytes(12).toString("hex")}`; // 27 characters, not in any denylist

interface Call {
  message: Buffer;
  nonce: Buffer;
  memoryKiB: number;
  passes: number;
  parallelism: number;
  tagBytes: number;
}

/** A hasher whose derivations are recorded (and really performed). */
function counting(options: PasswordHasherOptions = {}) {
  const calls: Call[] = [];
  const derive: Argon2Derive = async (message, nonce, cost) => {
    calls.push({ message, nonce, ...cost });
    return deriveWithNode(message, nonce, cost);
  };
  const comparisons: Array<[Buffer, Buffer]> = [];
  const hasher = createPasswordHasher({
    cost: CHEAP,
    derive,
    timingSafeEqual: (a, b) => {
      comparisons.push([a, b]);
      return crypto.timingSafeEqual(a, b);
    },
    ...options,
  });
  return { hasher, calls, comparisons };
}

describe("hash and verify", () => {
  it("a hash verifies with its password and not with a wrong one, a near one or an empty one (the control and the refusals)", async () => {
    const { hasher } = counting();
    const pw = password();
    const stored = await hasher.hash(pw);
    expect(await hasher.verify(pw, stored)).toBe(true);
    expect(await hasher.verify(`${pw}x`, stored)).toBe(false);
    expect(await hasher.verify(pw.slice(0, -1), stored)).toBe(false);
    expect(await hasher.verify(pw.toUpperCase(), stored)).toBe(false);
    expect(await hasher.verify("", stored)).toBe(false);
  });

  it("two hashes of one password differ (a random salt each time) and both verify", async () => {
    const { hasher } = counting();
    const pw = password();
    const a = await hasher.hash(pw);
    const b = await hasher.hash(pw);
    expect(a).not.toBe(b);
    expect(parsePhc(a)!.salt.equals(parsePhc(b)!.salt)).toBe(false);
    expect(await hasher.verify(pw, a)).toBe(true);
    expect(await hasher.verify(pw, b)).toBe(true);
  });

  it("THE REAL PARAMETERS: the default hasher writes argon2id v19 with 19456 KiB, 2 passes, 1 lane, a 16-byte salt and a 32-byte tag", async () => {
    // The numbers are written out, not read from the constants: the OWASP minimum is the claim, so a weakened constant must fail here.
    const stored = await createPasswordHasher().hash(password());
    expect(stored).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    const parsed = parsePhc(stored)!;
    expect([
      parsed.memoryKiB,
      parsed.passes,
      parsed.parallelism,
      parsed.salt.length,
      parsed.tag.length,
    ]).toEqual([19456, 2, 1, 16, 32]);
    expect([
      ARGON2_MEMORY_KIB,
      ARGON2_PASSES,
      ARGON2_PARALLELISM,
      ARGON2_SALT_BYTES,
      ARGON2_TAG_BYTES,
    ]).toEqual([19456, 2, 1, 16, 32]);
    expect(stored.length).toBeLessThanOrEqual(255); // fits the database CHECK
  }, 30_000);

  it("a tampered hash fails: one character of the tag, of the salt, or a swapped parameter", async () => {
    const { hasher } = counting();
    const pw = password();
    const stored = await hasher.hash(pw);
    const [, , , params, salt, tag] = stored.split("$");
    const flip = (text: string) => (text[0] === "A" ? "B" : "A") + text.slice(1);
    expect(await hasher.verify(pw, `$argon2id$v=19$${params}$${salt}$${flip(tag!)}`)).toBe(false); // tag
    expect(await hasher.verify(pw, `$argon2id$v=19$${params}$${flip(salt!)}$${tag}`)).toBe(false); // salt
    expect(await hasher.verify(pw, `$argon2id$v=19$m=64,t=2,p=1$${salt}$${tag}`)).toBe(false); // passes changed
    expect(await hasher.verify(pw, stored)).toBe(true); // the control: untouched
  });

  it("a truncated or an oversized hash is not a hash: it fails, and never throws", async () => {
    const { hasher } = counting();
    const pw = password();
    const stored = await hasher.hash(pw);
    for (const bad of [
      stored.slice(0, 20),
      stored.slice(0, -1),
      stored.slice(0, -10),
      `${stored}${"A".repeat(300)}`,
      `${stored}A`,
      "",
      "$",
      "garbage",
    ]) {
      expect(await hasher.verify(pw, bad), bad.slice(0, 30)).toBe(false);
    }
  });

  it("verify and check never throw for a wrong password: a wrong password is a result, not an error", async () => {
    const { hasher } = counting();
    const stored = await hasher.hash(password());
    await expect(hasher.check(password(), stored)).resolves.toEqual({
      ok: false,
      needsRehash: false,
    });
  });
});

describe("NFKC and the size check", () => {
  it("the same password typed with a full-width, a compatibility or a composed spelling is ONE password (NFKC before hashing)", async () => {
    const { hasher } = counting();
    const ascii = "Secure-Passphrase-2026";
    const stored = await hasher.hash(ascii);
    const fullWidth = "Ｓｅｃｕｒｅ-Ｐａｓｓｐｈｒａｓｅ-２０２６";
    expect(fullWidth).not.toBe(ascii);
    expect(await hasher.verify(fullWidth, stored)).toBe(true);
    // The composed and the decomposed spelling of one accented password are one too.
    const decomposed = "Café-Passphrase-2026"; // e + combining acute
    const composed = "Café-Passphrase-2026";
    const storedAccent = await hasher.hash(composed);
    expect(await hasher.verify(decomposed, storedAccent)).toBe(true);
    // The control: a different password is still different.
    expect(await hasher.verify("Secure-Passphrase-2027", stored)).toBe(false);
  });

  it("the bytes that are hashed are the NFKC form: the derivation receives the normalized UTF-8, not the raw input", async () => {
    const { hasher, calls } = counting();
    await hasher.hash("Ｓｅｃｕｒｅ-Ｐａｓｓｐｈｒａｓｅ-２０２６");
    const hashed = calls[calls.length - 1]!;
    expect(hashed.message.toString("utf8")).toBe("Secure-Passphrase-2026");
  });

  it("an input over the size cap is refused BEFORE any derivation and before normalizing: check says no, and nothing is hashed", async () => {
    const { hasher, calls } = counting();
    const stored = await hasher.hash(password());
    const before = calls.length;
    const normalize = vi.spyOn(String.prototype, "normalize");
    try {
      const huge = "a".repeat(PASSWORD_MAX_INPUT_UNITS + 1);
      expect(await hasher.check(huge, stored)).toEqual({ ok: false, needsRehash: false });
      expect(await hasher.check(huge, null)).toEqual({ ok: false, needsRehash: false });
      expect(await hasher.verify("x".repeat(10_000_000), stored)).toBe(false);
      expect(calls.length).toBe(before); // not one derivation for any of them
      expect(normalize).not.toHaveBeenCalled(); // and the cost of normalizing a megabyte was not paid
      await expect(hasher.hash(huge)).rejects.toBeInstanceOf(PasswordPolicyError);
      expect(normalize).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
    }
    // The control: an input exactly at the cap is looked at.
    expect(await hasher.check("a".repeat(PASSWORD_MAX_INPUT_UNITS), stored)).toEqual({
      ok: false,
      needsRehash: false,
    });
    expect(calls.length).toBe(before + 1);
  });

  it("a value that is not a string is refused before any derivation too", async () => {
    const { hasher, calls } = counting();
    const stored = await hasher.hash(password());
    const before = calls.length;
    for (const bad of [null, undefined, 12, {}, [], Buffer.from("abc")]) {
      expect(await hasher.check(bad, stored)).toEqual({ ok: false, needsRehash: false });
    }
    expect(calls.length).toBe(before);
  });

  it("hash refuses a password that fails the policy with reason codes, and the error holds no part of the password", async () => {
    const { hasher } = counting();
    const short = `Sh-${randomBytes(3).toString("hex")}`; // 9 characters
    const error = await hasher.hash(short).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordPolicyError);
    expect((error as PasswordPolicyError).reasons).toEqual(["too_short"]);
    expect(String((error as Error).message) + JSON.stringify(error)).not.toContain(short);
    await expect(hasher.hash("password1234")).rejects.toMatchObject({ reasons: ["common"] });
    await expect(
      hasher.hash("long-enough-name@x.org", { email: "long-enough-name@x.org" }),
    ).rejects.toMatchObject({ reasons: ["same_as_email"] });
  });
});

describe("ONE derivation on every path: the unknown-account path costs the same work (shown by counting, never by timing)", () => {
  it("making a hasher derives NOTHING (auth stop 3a: importing @saas/core costs the worker nothing)", async () => {
    const { calls } = counting();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toHaveLength(0);
  });

  it("warmUp makes the dummy hash, with the CURRENT parameters, and a second warmUp derives nothing more", async () => {
    const { hasher, calls } = counting();
    await hasher.warmUp();
    expect(calls).toHaveLength(1); // the dummy derivation
    expect(calls[0]).toMatchObject({ ...CHEAP, tagBytes: ARGON2_TAG_BYTES });
    expect(calls[0]!.nonce).toHaveLength(ARGON2_SALT_BYTES);
    await hasher.warmUp();
    expect(calls).toHaveLength(1);
  });

  it("after warmUp the FIRST unknown-account login costs one derivation, like every other; without it the first costs two (why the API warms up)", async () => {
    const warm = counting();
    await warm.hasher.warmUp();
    const warmBefore = warm.calls.length;
    await warm.hasher.check(password(), null);
    expect(warm.calls.length - warmBefore).toBe(1);

    const cold = counting();
    await cold.hasher.check(password(), null);
    expect(cold.calls).toHaveLength(2); // the lazy dummy, then the request
    const coldBefore = cold.calls.length;
    await cold.hasher.check(password(), null);
    expect(cold.calls.length - coldBefore).toBe(1);
  });

  it("an existing account: exactly ONE derivation, right password or wrong, with the STORED parameters", async () => {
    const { hasher, calls } = counting();
    const pw = password();
    const stored = await hasher.hash(pw);
    const before = calls.length;
    expect((await hasher.check(pw, stored)).ok).toBe(true);
    expect((await hasher.check(`${pw}!`, stored)).ok).toBe(false);
    expect(calls.length - before).toBe(2); // one each
    const used = calls.slice(before);
    for (const call of used) expect(call).toMatchObject({ ...CHEAP, tagBytes: ARGON2_TAG_BYTES });
  });

  it.each([
    ["no account (null)", null],
    ["no account (undefined)", undefined],
    ["an account with no password yet (empty string)", ""],
    ["a malformed hash", "$argon2id$v=19$garbage"],
    ["another algorithm: argon2i", "$argon2i$v=19$m=64,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA"],
    ["a bcrypt hash", `$2b$12$${randomBytes(22).toString("base64").replace(/=+$/, "")}`],
    ["a plaintext password stored by a bug", "hunter2hunter2hunter2"],
    [
      "a hostile hash: 4 TiB of memory",
      "$argon2id$v=19$m=4294967295,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
    ],
    [
      "a hostile hash: 1 GiB of memory",
      "$argon2id$v=19$m=1048576,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
    ],
    [
      "a hostile hash: a million passes",
      "$argon2id$v=19$m=64,t=1000000,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
    ],
    ["a hostile hash: a megabyte of text", `$argon2id$v=19$m=64,t=1,p=1$${"A".repeat(1_000_000)}`],
  ])(
    "%s: exactly ONE derivation, and it is the DUMMY one with the current parameters",
    async (_name, stored) => {
      const { hasher, calls, comparisons } = counting();
      await hasher.warmUp(); // the dummy exists before the login, as it does in the API
      const before = calls.length;
      const result = await hasher.check(password(), stored);
      expect(result).toEqual({ ok: false, needsRehash: false });
      expect(calls.length - before).toBe(1);
      // It is the dummy derivation: the current cost (never the hostile one) and the dummy's own salt.
      const used = calls[calls.length - 1]!;
      expect(used).toMatchObject({ ...CHEAP, tagBytes: ARGON2_TAG_BYTES });
      expect(used.nonce.equals(calls[0]!.nonce)).toBe(true);
      // And the comparison ran too, so the path does the same steps as a real one.
      expect(comparisons).toHaveLength(1);
    },
  );

  it("every path makes exactly one comparison, with the constant-time function, on two buffers of equal length", async () => {
    const { hasher, comparisons } = counting();
    const pw = password();
    const stored = await hasher.hash(pw);
    await hasher.check(pw, stored);
    await hasher.check("wrong-password-xx", stored);
    await hasher.check(pw, null);
    expect(comparisons).toHaveLength(3);
    for (const [a, b] of comparisons) expect(a.length).toBe(b.length);
  });

  it("the DEFAULT comparison is crypto.timingSafeEqual, on every path (spied through the built-in module)", async () => {
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    syncBuiltinESMExports(); // the named import of the hasher reads the spy
    try {
      const hasher = createPasswordHasher({ cost: CHEAP }); // the default comparison, read now
      const pw = password();
      const stored = await hasher.hash(pw);
      expect(spy).not.toHaveBeenCalled(); // hashing compares nothing
      await hasher.check(pw, stored);
      await hasher.check("wrong-password-xx", stored);
      await hasher.check(pw, null);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("a hostile stored hash is never given to the derivation: the largest memory any derivation sees is the current one", async () => {
    const { hasher, calls } = counting();
    for (const memory of [MAX_STORED_MEMORY_KIB + 4, 4_294_967_292, 99_999_996]) {
      await hasher.check(
        password(),
        `$argon2id$v=19$m=${memory},t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA`,
      );
    }
    expect(Math.max(...calls.map((c) => c.memoryKiB))).toBe(CHEAP.memoryKiB);
  });

  it("the default hasher's check works end to end with the real parameters, for a known and an unknown account", async () => {
    const hasher = createPasswordHasher();
    const pw = password();
    const stored = await hasher.hash(pw);
    expect(await hasher.check(pw, stored)).toEqual({ ok: true, needsRehash: false });
    expect(await hasher.check(pw, null)).toEqual({ ok: false, needsRehash: false });
  }, 30_000);
});

describe("rehash on login: the stored cost is weaker than the constants, or the hash is not usable", () => {
  const OLD = { memoryKiB: 64, passes: 1, parallelism: 1 };
  const NEW = { memoryKiB: 128, passes: 2, parallelism: 1 };

  it("the constants are changed through the seam: an old hash still verifies, is reported as weaker, and after the upgrade it is not", async () => {
    const oldHasher = createPasswordHasher({ cost: OLD });
    const newHasher = createPasswordHasher({ cost: NEW });
    const pw = password();
    const stored = await oldHasher.hash(pw);

    expect(oldHasher.needsRehash(stored)).toBe(false); // current for the old constants
    expect(newHasher.needsRehash(stored)).toBe(true); // weaker than the new ones
    // The login with the NEW constants: correct password, and the hash is flagged for an upgrade.
    expect(await newHasher.check(pw, stored)).toEqual({ ok: true, needsRehash: true });
    // A wrong password is not flagged: there is nothing to upgrade after a failure.
    expect(await newHasher.check(`${pw}!`, stored)).toEqual({ ok: false, needsRehash: false });
    // The upgrade: hash again with the new constants; the new hash carries the new cost and is not flagged.
    const upgraded = await newHasher.hash(pw);
    expect(parsePhc(upgraded)).toMatchObject(NEW);
    expect(newHasher.needsRehash(upgraded)).toBe(false);
    expect(await newHasher.check(pw, upgraded)).toEqual({ ok: true, needsRehash: false });
  });

  it.each([
    ["weaker memory", { memoryKiB: 64, passes: 2, parallelism: 1 }, true],
    ["weaker passes", { memoryKiB: 128, passes: 1, parallelism: 1 }, true],
    ["equal", { memoryKiB: 128, passes: 2, parallelism: 1 }, false],
    ["stronger memory", { memoryKiB: 256, passes: 2, parallelism: 1 }, false],
    ["stronger passes", { memoryKiB: 128, passes: 3, parallelism: 1 }, false],
  ])("the stored cost is %s than the current one: needsRehash is %s", (_name, stored, expected) => {
    const salt = randomBytes(16);
    const tag = randomBytes(32);
    const text = encodePhc(stored, salt, tag);
    expect(createPasswordHasher({ cost: NEW }).needsRehash(text)).toBe(expected);
  });

  it("a shorter salt or a shorter tag than the constants is weaker too", () => {
    const hasher = createPasswordHasher({ cost: NEW });
    expect(hasher.needsRehash(encodePhc(NEW, randomBytes(8), randomBytes(32)))).toBe(true);
    expect(hasher.needsRehash(encodePhc(NEW, randomBytes(16), randomBytes(16)))).toBe(true);
    expect(hasher.needsRehash(encodePhc(NEW, randomBytes(16), randomBytes(32)))).toBe(false);
  });

  it.each([
    null,
    undefined,
    "",
    "garbage",
    "$argon2i$v=19$m=64,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
    "$argon2id$v=19$m=4294967295,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
  ])("a hash that is not usable needs a rehash: %j", (stored) => {
    expect(createPasswordHasher({ cost: NEW }).needsRehash(stored)).toBe(true);
  });
});

describe("a failure inside the platform's argon2 leaves as a fixed error, with nothing of the input", () => {
  it("a derivation that throws or rejects (with the password in ITS message) becomes a PasswordHashError with no cause", async () => {
    const pw = password();
    const leaky: Argon2Derive = async (message) => {
      throw new Error(`could not hash ${message.toString("utf8")}`);
    };
    const hasher = createPasswordHasher({
      cost: CHEAP,
      derive: async (m, n, c) => (m.length === 32 ? deriveWithNode(m, n, c) : leaky(m, n, c)),
    });
    const error = await hasher.hash(pw).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordHashError);
    expect((error as PasswordHashError).message).toBe("password hashing failed");
    expect((error as PasswordHashError).cause).toBeUndefined();
    expect(String(error) + JSON.stringify(error) + String((error as Error).stack)).not.toContain(
      pw,
    );
  });
});

describe("a derivation that returns a tag of the wrong length (a broken seam) is a mismatch, never an exception from the comparison", () => {
  it("check says no instead of throwing, for an existing account", async () => {
    const real = createPasswordHasher({ cost: CHEAP });
    const stored = await real.hash(password());
    const broken = createPasswordHasher({
      cost: CHEAP,
      derive: async () => Buffer.alloc(7, 1), // not the 32 bytes that were asked for
    });
    await expect(broken.check(password(), stored)).resolves.toEqual({
      ok: false,
      needsRehash: false,
    });
  });
});
