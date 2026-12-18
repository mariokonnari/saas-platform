import { createHash, createHmac, randomBytes } from "node:crypto";
import type pg from "pg";
import { CLOUDFLARE_IPV4_RANGES } from "@saas/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  API_ORIGIN,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The rate limiter through the real API on a real database (auth stop 4; ADR 0013 D4). The child runs with TRUSTED_PROXY_HOPS=1, so each test
// chooses the client address with X-Forwarded-For, as a proxy would. Windows move by BACKDATING rows as the migration role: no sleeps and no clock.

const SLOW = { timeout: 120_000 };
/** A test of the limiter: a wall-clock window boundary cannot decide it. */
const limiterIt = (name: string, body: () => Promise<void>, timeout: number) =>
  it(name, () => withinOneWindow(owner, body), timeout);
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let api: ApiServer;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  api = await startApiServer(clones, clone, { trustedProxyHops: 1 });
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await owner?.end();
  await clones.finish();
}, 120_000);
beforeEach(async (context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
  await owner.query("DELETE FROM rate_limits");
});

const hex = () => randomBytes(4).toString("hex");
const anIp = () => `198.51.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
const anEmail = () => `person-${hex()}@example.test`;

function limited(
  path: string,
  options: { ip: string; email?: string; headers?: Record<string, string>; rawBody?: string },
): Promise<ApiResponse> {
  return api.request("POST", path, {
    headers: {
      origin: API_ORIGIN,
      "content-type": "application/json",
      "x-forwarded-for": options.ip,
      ...options.headers,
    },
    body:
      options.rawBody ??
      JSON.stringify(options.email === undefined ? {} : { email: options.email }),
  });
}
const login = (ip: string, email: string = anEmail()) =>
  limited("/test/limited/login", { ip, email });
const runs = async () =>
  JSON.parse((await api.request("GET", "/test/limited/runs")).body) as { runs: number };
const countOf = async (bucket: string): Promise<number> =>
  Number(
    (
      await owner.query<{ sum: string | null }>(
        "SELECT sum(count) AS sum FROM rate_limits WHERE bucket = $1",
        [bucket],
      )
    ).rows[0]!.sum ?? 0,
  );

/** Sends `count` requests one after another and returns the statuses. */
async function repeat(
  count: number,
  send: (index: number) => Promise<ApiResponse>,
): Promise<number[]> {
  const statuses: number[] = [];
  for (let index = 0; index < count; index += 1) statuses.push((await send(index)).status);
  return statuses;
}

describe("per address", () => {
  limiterIt(
    "allows the limit (30) and refuses the next",
    async () => {
      const ip = anIp();
      const statuses = await repeat(31, () => login(ip));
      expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
      expect(statuses[30]).toBe(429);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: another address is not affected",
    async () => {
      const ip = anIp();
      await repeat(31, () => login(ip));
      expect((await login(anIp())).status).toBe(200);
    },
    SLOW.timeout,
  );
});

describe("per account", () => {
  limiterIt(
    "allows the limit (10) and refuses the next, from a different address each time",
    async () => {
      const email = anEmail();
      const statuses = await repeat(11, () => login(anIp(), email));
      expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
      expect(statuses[10]).toBe(429);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: another account is not affected",
    async () => {
      const email = anEmail();
      await repeat(11, () => login(anIp(), email));
      expect((await login(anIp())).status).toBe(200);
    },
    SLOW.timeout,
  );

  limiterIt(
    "uses the normalization of the data layer: case and surrounding space are one account",
    async () => {
      const email = anEmail();
      await repeat(10, (i) => login(anIp(), i % 2 === 0 ? `  ${email.toUpperCase()} ` : email));
      expect((await login(anIp(), email)).status).toBe(429);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a body with no email still counts by address, and adds no account counter",
    async () => {
      const ip = anIp();
      expect((await limited("/test/limited/login", { ip })).status).toBe(200);
      expect(await countOf("login-address")).toBe(1);
      expect(await countOf("login-account")).toBe(0);
    },
    SLOW.timeout,
  );
});

describe("both", () => {
  limiterIt(
    "one request counts in both buckets",
    async () => {
      await login(anIp());
      expect(await countOf("login-address")).toBe(1);
      expect(await countOf("login-account")).toBe(1);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a request refused by the account limit still counts by address",
    async () => {
      const ip = anIp();
      const email = anEmail();
      await repeat(11, () => login(ip, email));
      expect(await countOf("login-address")).toBe(11);
      expect(await countOf("login-account")).toBe(11);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a request refused by the address limit still counts in the account bucket: every declared bucket counts",
    async () => {
      const ip = anIp();
      await repeat(31, () => login(ip));
      expect(await countOf("login-address")).toBe(31);
      expect(await countOf("login-account")).toBe(31);
    },
    SLOW.timeout,
  );

  limiterIt(
    "sign-up counts per address and per email (note N220)",
    async () => {
      await limited("/test/limited/sign-up", { ip: anIp(), email: anEmail() });
      expect(await countOf("sign-up-address")).toBe(1);
      expect(await countOf("sign-up-account")).toBe(1);
    },
    SLOW.timeout,
  );

  limiterIt(
    "many addresses cannot flood one inbox through sign-up: three per email per hour, then 429",
    async () => {
      const email = anEmail();
      const statuses = await repeat(4, () =>
        limited("/test/limited/sign-up", { ip: anIp(), email }),
      );
      expect(statuses).toEqual([200, 200, 200, 429]);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: after that, another email still gets through from another address",
    async () => {
      const email = anEmail();
      await repeat(4, () => limited("/test/limited/sign-up", { ip: anIp(), email }));
      const other = await limited("/test/limited/sign-up", { ip: anIp(), email: anEmail() });
      expect(other.status).toBe(200);
    },
    SLOW.timeout,
  );

  limiterIt(
    "the sign-up account key has the same derivation as the others: normalized and keyed",
    async () => {
      const email = `Person-${hex()}@Example.TEST`;
      await limited("/test/limited/sign-up", { ip: anIp(), email: `  ${email} ` });
      const { rows } = await owner.query<{ key_hash: Buffer }>(
        "SELECT key_hash FROM rate_limits WHERE bucket = 'sign-up-account'",
      );
      const expected = createHmac("sha256", api.rateLimitKey)
        .update(`account|${email.toLowerCase()}`)
        .digest();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.key_hash.equals(expected)).toBe(true);
    },
    SLOW.timeout,
  );
});

describe("the window, moved by backdating rows", () => {
  limiterIt(
    "a counter from an earlier window no longer counts",
    async () => {
      const ip = anIp();
      await repeat(31, () => login(ip));
      expect((await login(ip)).status).toBe(429);
      await owner.query("UPDATE rate_limits SET window_start = window_start - interval '1 hour'");
      expect((await login(ip)).status).toBe(200);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: within the window the refusal stands",
    async () => {
      const ip = anIp();
      await repeat(31, () => login(ip));
      expect((await login(ip)).status).toBe(429);
      expect((await login(ip)).status).toBe(429);
    },
    SLOW.timeout,
  );
});

describe("the fixed window's stated limit, and the helper that keeps it out of the other tests (note N220)", () => {
  it(
    "a burst across a boundary reaches twice the limit: the weakness D4 states, shown by backdating",
    async () => {
      await owner.query("DELETE FROM rate_limits");
      const email = anEmail();
      expect(await repeat(10, () => login(anIp(), email))).toEqual(Array(10).fill(200));
      await owner.query("UPDATE rate_limits SET window_start = window_start - interval '1 hour'");
      expect(await repeat(10, () => login(anIp(), email))).toEqual(Array(10).fill(200));
      expect((await login(anIp(), email)).status).toBe(429);
    },
    SLOW.timeout,
  );

  const crossWindows = () =>
    owner.query(
      "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-address', $1, now() - interval '1 hour', 1), ('login-address', $1, now(), 1)",
      [randomBytes(32)],
    );

  it(
    "control: a failure with no counters in two windows is the result, on the first run",
    async () => {
      let runs = 0;
      await expect(
        withinOneWindow(owner, async () => {
          runs += 1;
          throw new Error("a real failure");
        }),
      ).rejects.toThrow("a real failure");
      expect(runs).toBe(1);
    },
    SLOW.timeout,
  );

  it(
    "a failure with counters in two windows is repeated once",
    async () => {
      let runs = 0;
      await withinOneWindow(owner, async () => {
        runs += 1;
        if (runs === 1) {
          await crossWindows();
          throw new Error("crossed a boundary");
        }
      });
      expect(runs).toBe(2);
    },
    SLOW.timeout,
  );

  it(
    "a second failure is the result, even when the counters are in two windows",
    async () => {
      let runs = 0;
      await expect(
        withinOneWindow(owner, async () => {
          runs += 1;
          await crossWindows();
          throw new Error("still failing");
        }),
      ).rejects.toThrow("still failing");
      expect(runs).toBe(2);
    },
    SLOW.timeout,
  );
});

describe("the 429", () => {
  const trip = async (email: string) => {
    await repeat(10, () => login(anIp(), email));
    return login(anIp(), email);
  };

  limiterIt(
    "has Retry-After from the window: whole seconds, at least 1, at most the window",
    async () => {
      const response = await trip(anEmail());
      expect(response.status).toBe(429);
      const seconds = Number(response.headers["retry-after"]);
      expect(Number.isInteger(seconds)).toBe(true);
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(900);
    },
    SLOW.timeout,
  );

  limiterIt(
    "has the fixed body, and only a request id differs",
    async () => {
      const response = await trip(anEmail());
      expect(response.comparable()).toEqual({
        error: { code: "rate_limited", message: "Too many requests" },
      });
      expect((JSON.parse(response.body) as { requestId: string }).requestId).toMatch(
        /^[0-9a-f-]{36}$/,
      );
    },
    SLOW.timeout,
  );

  limiterIt(
    "is identical for a known and an unknown account, except the request id",
    async () => {
      const known = `known-${hex()}@example.test`;
      await owner.query("INSERT INTO users (email, name) VALUES ($1, 'A person')", [known]);
      const a = await trip(known);
      const b = await trip(`unknown-${hex()}@example.test`);
      expect(a.status).toBe(429);
      expect(b.status).toBe(429);
      expect(a.comparable()).toEqual(b.comparable());
      expect(a.headers["content-type"]).toBe(b.headers["content-type"]);
      expect(a.headers["set-cookie"]).toEqual(b.headers["set-cookie"]);
      expect(Object.keys(a.headers).sort()).toEqual(Object.keys(b.headers).sort());
    },
    SLOW.timeout,
  );

  limiterIt(
    "the handler does not run on a 429",
    async () => {
      const email = anEmail();
      await repeat(10, () => login(anIp(), email));
      const before = (await runs()).runs;
      expect((await login(anIp(), email)).status).toBe(429);
      expect((await runs()).runs).toBe(before);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: the handler does run below the limit",
    async () => {
      const before = (await runs()).runs;
      expect((await login(anIp())).status).toBe(200);
      expect((await runs()).runs).toBe(before + 1);
    },
    SLOW.timeout,
  );
});

describe("what counts", () => {
  const failing = (ip: string, email: string) => limited("/test/limited/fail", { ip, email });

  limiterIt(
    "a request whose handler fails is still counted (the limit, 3, is reached by failures alone)",
    async () => {
      const email = anEmail();
      const statuses = await repeat(4, () => failing(anIp(), email));
      expect(statuses).toEqual([500, 500, 500, 429]);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a failing handler does not undo the count, which committed before it ran",
    async () => {
      await failing(anIp(), anEmail());
      expect(await countOf("forgot-account")).toBe(1);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a request refused by CSRF is not counted",
    async () => {
      const response = await limited("/test/limited/login", {
        ip: anIp(),
        email: anEmail(),
        headers: { origin: "https://evil.example.test" },
      });
      expect(response.status).toBe(403);
      expect(await countOf("login-address")).toBe(0);
    },
    SLOW.timeout,
  );

  // The browser names the request's origin itself in Sec-Fetch-Site. The app's own Origin with "cross-site" is refused by that header
  // alone, so this is the guard's other branch (going-public stop 5, note N446).
  limiterIt(
    "a request refused by CSRF because of Sec-Fetch-Site: cross-site is not counted; control: the same request without it is",
    async () => {
      const ip = anIp();
      const email = anEmail();
      const refused = await limited("/test/limited/login", {
        ip,
        email,
        headers: { "sec-fetch-site": "cross-site" },
      });
      expect(refused.status).toBe(403);
      expect(await countOf("login-address")).toBe(0);
      expect(await countOf("login-account")).toBe(0);

      expect((await limited("/test/limited/login", { ip, email })).status).toBe(200);
      expect(await countOf("login-address")).toBe(1);
      expect(await countOf("login-account")).toBe(1);
    },
    SLOW.timeout,
  );

  limiterIt(
    "a body that cannot be parsed is not counted",
    async () => {
      const response = await limited("/test/limited/login", { ip: anIp(), rawBody: "{not json" });
      expect(response.status).toBe(400);
      expect(await countOf("login-address")).toBe(0);
    },
    SLOW.timeout,
  );
});

describe("concurrency", () => {
  limiterIt(
    "N simultaneous hits count exactly N, and exactly the limit get through",
    async () => {
      const ip = anIp();
      const responses = await Promise.all(Array.from({ length: 40 }, () => login(ip)));
      expect(await countOf("login-address")).toBe(40);
      expect(responses.filter((r) => r.status === 200)).toHaveLength(30);
      expect(responses.filter((r) => r.status === 429)).toHaveLength(10);
    },
    SLOW.timeout,
  );
});

describe("IPv6 grouping, through the real path", () => {
  limiterIt(
    "two addresses of one /64 share a counter",
    async () => {
      await repeat(30, (i) => login(`2001:db8:1:2::${(i + 1).toString(16)}`));
      expect((await login("2001:db8:1:2:ffff::b")).status).toBe(429);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: the next /64 has its own counter",
    async () => {
      await repeat(31, (i) => login(`2001:db8:1:2::${(i + 1).toString(16)}`));
      expect((await login("2001:db8:1:3::a")).status).toBe(200);
    },
    SLOW.timeout,
  );

  limiterIt(
    "an IPv4-mapped address counts as its IPv4",
    async () => {
      const ip = anIp();
      await repeat(30, () => login(`::ffff:${ip}`));
      expect((await login(ip)).status).toBe(429);
    },
    SLOW.timeout,
  );
});

describe("nothing raw is stored", () => {
  limiterIt(
    "the table holds HMACs of the normalized values, under the configured key",
    async () => {
      const ip = anIp();
      const email = `Person-${hex()}@Example.TEST`;
      await login(ip, email);
      const { rows } = await owner.query<{ bucket: string; key_hash: Buffer }>(
        "SELECT bucket, key_hash FROM rate_limits",
      );
      const of = (bucket: string) => rows.find((row) => row.bucket === bucket)!.key_hash;
      const hmac = (value: string) => createHmac("sha256", api.rateLimitKey).update(value).digest();
      expect(of("login-address").equals(hmac(`address|v4:${ip}`))).toBe(true);
      expect(of("login-account").equals(hmac(`account|${email.toLowerCase()}`))).toBe(true);
    },
    SLOW.timeout,
  );

  limiterIt(
    "no row holds the address or the email, and the key is not a plain SHA-256 of them (control)",
    async () => {
      const ip = anIp();
      const email = anEmail();
      await login(ip, email);
      const { rows } = await owner.query<{ row: string }>(
        "SELECT r::text AS row FROM rate_limits r",
      );
      const text = rows.map((row) => row.row).join("\n");
      expect(text).not.toContain(ip);
      expect(text).not.toContain(email);
      const plain = createHash("sha256").update(`address|v4:${ip}`).digest("hex");
      const bare = createHash("sha256").update(ip).digest("hex");
      expect(text).not.toContain(plain);
      expect(text).not.toContain(bare);
    },
    SLOW.timeout,
  );
});

describe("no address or email in any log line (the real logger at trace level)", () => {
  limiterIt(
    "the request line has the client's pseudonym, which cannot be matched to the stored rate-limit key",
    async () => {
      const ip = anIp();
      const before = api.logs().length;
      expect((await login(ip)).status).toBe(200);
      await api.flushLogs();
      const written = api.logs().slice(before);
      const hmac = (value: string) =>
        createHmac("sha256", api.rateLimitKey).update(value).digest("hex");
      const pseudonym = hmac(`log-client|v4:${ip}`).slice(0, 16);
      expect(written).toContain(`"clientKey":"${pseudonym}"`);
      expect(written).not.toContain(ip);
      const { rows } = await owner.query<{ key: string }>(
        "SELECT encode(key_hash, 'hex') AS key FROM rate_limits WHERE bucket = 'login-address'",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.key).toBe(hmac(`address|v4:${ip}`)); // the control: this is the stored key
      expect(rows[0]!.key.startsWith(pseudonym)).toBe(false);
    },
    SLOW.timeout,
  );

  limiterIt(
    "allowed and refused requests write neither",
    async () => {
      const ip = anIp();
      const email = anEmail();
      const before = api.logs().length;
      await repeat(11, () => login(ip, email));
      await api.flushLogs();
      const written = api.logs().slice(before);
      expect(written).toContain("a rate limit refused a request");
      expect(written).not.toContain(ip);
      expect(written).not.toContain(email);
    },
    SLOW.timeout,
  );
});

// Going-public stop 5b (note N447; ADR 0016, the amendment "2026-12-18: stop 5b"): behind Render and Cloudflare, the address bucket keys
// CF-Connecting-IP, and only when the chain is the one the edge delivers. The child runs with TRUSTED_PROXY_HOPS=1 and the test is its
// loopback socket, like Caddy. The Cloudflare hop comes from the pinned ranges at run time; clients are TEST-NET addresses.
describe("the client address behind Render and Cloudflare", () => {
  const cloudflareHop = () => {
    const [network] = CLOUDFLARE_IPV4_RANGES[0]!.split("/");
    return `${network!.split(".").slice(0, 3).join(".")}.${1 + (randomBytes(1)[0]! % 200)}`;
  };
  const viaEdge = (client: string, hop: string = cloudflareHop()) =>
    limited("/test/limited/login", {
      ip: `${client}, ${hop}, ${anIp()}, ::1`,
      email: anEmail(),
      headers: { "cf-connecting-ip": client },
    });
  const addressKeys = async () =>
    (
      await owner.query<{ key_hash: Buffer }>(
        "SELECT key_hash FROM rate_limits WHERE bucket = 'login-address'",
      )
    ).rows.map((row) => row.key_hash);
  const keyOf = (material: string) =>
    createHmac("sha256", api.rateLimitKey).update(`address|${material}`).digest();
  const testNet = () => `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`;

  limiterIt(
    "two visitors through the edge get two counters, each keyed on its own CF-Connecting-IP",
    async () => {
      const first = testNet();
      let second = testNet();
      while (second === first) second = testNet();
      expect((await viaEdge(first)).status).toBe(200);
      expect((await viaEdge(second)).status).toBe(200);
      const keys = await addressKeys();
      expect(keys).toHaveLength(2);
      for (const visitor of [first, second]) {
        expect(keys.some((key) => key.equals(keyOf(`v4:${visitor}`)))).toBe(true);
      }
    },
    SLOW.timeout,
  );

  limiterIt(
    "negative control: with a hop that is not Cloudflare's, every CF-Connecting-IP shares today's one counter, Caddy's peer",
    async () => {
      for (let index = 0; index < 3; index += 1) {
        expect((await viaEdge(testNet(), anIp())).status).toBe(200);
      }
      const keys = await addressKeys();
      expect(keys).toHaveLength(1);
      expect(keys[0]!.equals(keyOf("v6:0:0:0:0/64"))).toBe(true);
    },
    SLOW.timeout,
  );
});
