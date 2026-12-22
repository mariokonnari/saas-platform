import { randomBytes } from "node:crypto";
import { RATE_LIMIT_BUCKETS, type RateLimitBucket } from "@saas/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { hmacSha256 } from "@saas/core";
import {
  accountMaterial,
  addressMaterial,
  clientPseudonym,
  keyMaterial,
} from "../src/auth/rate-limit.js";
import { installRoutePolicy, routeTable } from "../src/route-policy.js";
import { createLogCapture } from "./log-capture.js";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";

// The limiter's pure parts and its failure mode, with no database (auth stop 4). The real counting is in
// packages/db/test/api-rate-limit*.test.ts. The database here refuses any use, so a call that reaches it fails, which is the limiter-down case.

const apps: FastifyInstance[] = [];
const track = <T extends FastifyInstance>(app: T): T => {
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
});

describe("addressMaterial", () => {
  it.each([
    ["an IPv4 address is whole", "203.0.113.9", "v4:203.0.113.9"],
    ["an IPv6 address keeps only its /64", "2001:db8:1:2:3:4:5:6", "v6:2001:db8:1:2/64"],
    ["compressed and expanded are the same", "2001:db8:0:1::", "v6:2001:db8:0:1/64"],
    ["upper case is the same", "2001:DB8:0:1::A", "v6:2001:db8:0:1/64"],
    ["leading zeros are the same", "2001:0db8:0000:0001::1", "v6:2001:db8:0:1/64"],
    ["a zone id is dropped", "fe80:0:0:1::1%eth0", "v6:fe80:0:0:1/64"],
    ["an IPv4-mapped address is its IPv4", "::ffff:198.51.100.7", "v4:198.51.100.7"],
    ["an IPv4-mapped address in hex is its IPv4", "::ffff:c633:6407", "v4:198.51.100.7"],
    ["the unspecified address", "::", "v6:0:0:0:0/64"],
  ])("%s", (_name, ip, expected) => {
    expect(addressMaterial(ip)).toBe(expected);
  });

  it("two addresses of one /64 are one client, and the next /64 is another (control)", () => {
    expect(addressMaterial("2001:db8:1:2::a")).toBe(addressMaterial("2001:db8:1:2:ffff::b"));
    expect(addressMaterial("2001:db8:1:3::a")).not.toBe(addressMaterial("2001:db8:1:2::a"));
  });

  it("an IPv6 address that only resembles a mapped one stays IPv6 (control)", () => {
    expect(addressMaterial("::fffe:198.51.100.7")).toMatch(/^v6:/);
  });

  it("something that is not an address cannot collide with one", () => {
    expect(addressMaterial("not-an-ip")).toBe("other:not-an-ip");
  });
});

describe("accountMaterial: the normalization of the data layer", () => {
  it("trims and lower-cases, so one person is one counter", () => {
    expect(accountMaterial("  Person@Example.TEST ")).toBe("person@example.test");
  });
});

describe("a route's declaration", () => {
  const bare = () => {
    const app = track(Fastify());
    installRoutePolicy(app);
    return app;
  };
  const route = (app: FastifyInstance, rateLimit: unknown) =>
    app.post(
      "/x",
      { config: { policy: "public", rateLimit: rateLimit as never } },
      async () => "x",
    );

  it.each([
    ["an unknown bucket", ["no-such-bucket"], "names a rate-limit bucket that does not exist"],
    ["an empty list", [], "declares a rateLimit that is not a non-empty list"],
    ["not a list", "login-address", "declares a rateLimit that is not a non-empty list"],
    [
      "the same bucket twice",
      ["login-address", "login-address"],
      "names a rate-limit bucket twice",
    ],
    // Going-public stop 6.2 (N451): only POST /demo's handler counts the global cap, after the address buckets and the storage fuse.
    [
      "the global bucket",
      ["demo-start-address", "demo-start-global"],
      "declares the global bucket, which only POST /demo's handler counts",
    ],
  ])("refuses %s", (_name, value, message) => {
    expect(() => route(bare(), value)).toThrow(message);
  });

  it("never puts a declared name in the message", () => {
    const sentinel = `leak-${randomBytes(12).toString("hex")}`;
    let message = "";
    try {
      route(bare(), [sentinel]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Route POST /x");
    expect(message).not.toContain(sentinel);
  });

  it("control: every real bucket but the global one is accepted", () => {
    const declarable = Object.entries(RATE_LIMIT_BUCKETS)
      .filter(([, bucket]) => bucket.key !== "global")
      .map(([name]) => name);
    expect(declarable).toHaveLength(Object.keys(RATE_LIMIT_BUCKETS).length - 1);
    expect(() => route(bare(), declarable)).not.toThrow();
  });

  it("the real app lists every route with its buckets", async () => {
    const declared: RateLimitBucket[] = ["login-address", "login-account"];
    const app = track(
      buildTestApp({
        logLevel: "silent",
        // The demo on, as production runs it from 6.5 (going-public stop 6.2).
        demo: true,
        plugins: [
          async (scope) => {
            scope.post(
              "/limited",
              { config: { policy: "public", rateLimit: declared } },
              async () => "x",
            );
          },
        ],
      }),
    );
    await app.ready();
    const listed = routeTable(app)
      .map((entry) => `${entry.method} ${entry.url} [${entry.rateLimit.join(",")}]`)
      .sort();
    expect(listed).toEqual([
      "DELETE /organizations/:organizationId/invitations/:invitationId [demo-write]",
      "DELETE /organizations/:organizationId/members/:userId [demo-write]",
      "DELETE /organizations/:organizationId/membership [demo-write]",
      "DELETE /organizations/:organizationId/projects/:projectId [project-write-user,demo-write]",
      "GET /auth/me []",
      "GET /auth/options []",
      "GET /health []",
      "GET /organizations []",
      "GET /organizations/:organizationId/audit-events []",
      "GET /organizations/:organizationId/invitations []",
      "GET /organizations/:organizationId/members []",
      "GET /organizations/:organizationId/membership []",
      "GET /organizations/:organizationId/projects []",
      "GET /organizations/:organizationId/projects/:projectId []",
      "GET /organizations/:organizationId/settings []",
      "HEAD /auth/me []",
      "HEAD /auth/options []",
      "HEAD /health []",
      "HEAD /organizations []",
      "HEAD /organizations/:organizationId/audit-events []",
      "HEAD /organizations/:organizationId/invitations []",
      "HEAD /organizations/:organizationId/members []",
      "HEAD /organizations/:organizationId/membership []",
      "HEAD /organizations/:organizationId/projects []",
      "HEAD /organizations/:organizationId/projects/:projectId []",
      "HEAD /organizations/:organizationId/settings []",
      "PATCH /organizations/:organizationId/members/:userId [demo-write]",
      "PATCH /organizations/:organizationId/projects/:projectId [project-write-user,demo-write]",
      "PATCH /organizations/:organizationId/settings [demo-write]",
      "POST /auth/change-password [change-password-account]",
      "POST /auth/forgot-password [forgot-address,forgot-account]",
      "POST /auth/login [login-address,login-account]",
      "POST /auth/logout []",
      "POST /auth/logout-all []",
      "POST /auth/resend-verification [resend-address,resend-account]",
      "POST /auth/reset-password [reset-address]",
      "POST /auth/sign-up [sign-up-address,sign-up-account]",
      "POST /auth/verify [verify-address]",
      "POST /demo [demo-start-address,demo-start-address-day]",
      "POST /demo/switch [demo-write]",
      "POST /invitations/accept [invitation-link-address]",
      "POST /invitations/preview [invitation-link-address]",
      "POST /invitations/register [invitation-link-address]",
      "POST /limited [login-address,login-account]",
      "POST /organizations [organization-create-user]",
      "POST /organizations/:organizationId/invitations [invitation-create-organization,invitation-create-actor,demo-write,demo-invitation]",
      "POST /organizations/:organizationId/projects [project-write-user,demo-write]",
    ]);
  });
});

describe("when the limiter's own database call fails", () => {
  // The test app's database is a stand-in, so the limiter's call throws ("this is not a Database made by createDatabase"):
  // that is the limiter-down case. Every app here logs into a capture, never to the run's output, and the tests assert
  // what it logged (the test-reliability branch: a passing run prints no unexplained error).
  const build = () => {
    let runs = 0;
    const capture = createLogCapture();
    const app = track(
      buildTestApp({
        logLevel: "info",
        logStream: capture.stream,
        plugins: [
          async (scope) => {
            scope.post(
              "/limited",
              { config: { policy: "public", rateLimit: ["login-address"] } },
              async () => {
                runs += 1;
                return { ran: true };
              },
            );
            scope.post("/free", { config: { policy: "public" } }, async () => ({ ran: true }));
          },
        ],
      }),
    );
    return { app, runs: () => runs, capture };
  };
  const errorsOf = (capture: ReturnType<typeof createLogCapture>) =>
    capture
      .lines()
      .filter((line) => (line["level"] as number) >= 50)
      .map((line) => ({
        msg: line["msg"],
        err: (line["err"] as { message?: unknown } | undefined)?.message,
      }));

  it("fails closed: 503 with Retry-After, the handler does not run", async () => {
    const { app, runs, capture } = build();
    const response = await app.inject({ method: "POST", url: "/limited", headers: SAME_ORIGIN });
    expect(response.statusCode).toBe(503);
    expect(response.headers["retry-after"]).toBe("30");
    expect(response.json()).toMatchObject({ error: { code: "temporarily_unavailable" } });
    expect(runs()).toBe(0);
    // The one error it logs is the limiter's, caused by the stand-in database: expected, and kept out of the run's output.
    expect(errorsOf(capture)).toEqual([
      {
        msg: "the rate limiter failed, refusing the request",
        err: "this is not a Database made by createDatabase",
      },
    ]);
  });

  it("control: a route with no buckets never reaches the limiter, so it answers with the same broken database", async () => {
    const { app, capture } = build();
    expect(
      (await app.inject({ method: "POST", url: "/free", headers: SAME_ORIGIN })).statusCode,
    ).toBe(200);
    expect(errorsOf(capture)).toEqual([]); // nothing failed, so nothing was logged as an error
  });

  it("logs the failure with a fixed message", async () => {
    const { app, capture } = build();
    await app.inject({ method: "POST", url: "/limited", headers: SAME_ORIGIN });
    expect(capture.raw()).toContain("the rate limiter failed, refusing the request");
  });
});

describe("the request id (the owner's condition, note N218)", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const idOf = async (app: FastifyInstance, headers: Record<string, string> = {}) =>
    (
      (await app.inject({ method: "GET", url: "/no-such-route", headers })).json() as {
        requestId: string;
      }
    ).requestId;

  it("is random: a UUID, and not a counter", async () => {
    const app = track(buildTestApp({ logLevel: "silent" }));
    const first = await idOf(app);
    const second = await idOf(app);
    expect(first).toMatch(UUID);
    expect(second).toMatch(UUID);
    expect(second).not.toBe(first);
  });

  it("does not depend on the input: a client cannot choose it", async () => {
    const app = track(buildTestApp({ logLevel: "silent" }));
    const chosen = `client-chosen-${randomBytes(8).toString("hex")}`;
    expect(await idOf(app, { "request-id": chosen, "x-request-id": chosen })).toMatch(UUID);
  });
});

describe("the access log holds no client address (item 7)", () => {
  it("the request line has neither the address nor the port", async () => {
    const capture = createLogCapture();
    const address = `198.51.100.${(randomBytes(1)[0] ?? 0) % 200}`;
    const app = track(buildTestApp({ logLevel: "info", logStream: capture.stream }));
    await app.inject({ method: "GET", url: "/health", remoteAddress: address });
    expect(capture.raw()).toContain("incoming request");
    expect(capture.raw()).not.toContain(address);
    expect(capture.raw()).not.toContain("remoteAddress");
    expect(capture.raw()).not.toContain("remotePort");
  });
});

describe("the client's pseudonym in the log (note N220)", () => {
  const secret = () => randomBytes(32).toString("base64url");
  const address = () => `198.51.100.${(randomBytes(1)[0] ?? 0) % 200}`;

  it("the request line has it, and never the address (a run-time sentinel through the real logger)", async () => {
    const capture = createLogCapture();
    const key = secret();
    const ip = address();
    const app = track(
      buildTestApp({ logLevel: "info", logStream: capture.stream, rateLimitKey: key }),
    );
    await app.inject({ method: "GET", url: "/health", remoteAddress: ip });
    const line = capture.lines().find((l) => l["msg"] === "incoming request")!;
    expect((line["req"] as { clientKey: string }).clientKey).toBe(clientPseudonym(ip, key));
    expect(capture.raw()).not.toContain(ip);
  });

  it("is 16 hex characters: truncated to 64 bits", () => {
    expect(clientPseudonym(address(), secret())).toMatch(/^[0-9a-f]{16}$/);
  });

  it("has its own label: it is not the start of the rate-limit key of the same address", () => {
    const key = secret();
    const ip = address();
    const material = addressMaterial(ip);
    expect(clientPseudonym(ip, key)).toBe(
      hmacSha256(key, `log-client|${material}`).toString("hex").slice(0, 16),
    );
    expect(clientPseudonym(ip, key)).not.toBe(
      hmacSha256(key, `address|${material}`).toString("hex").slice(0, 16),
    );
  });

  it("the same client is the same pseudonym, and another key or client is another (controls)", () => {
    const key = secret();
    expect(clientPseudonym("198.51.100.7", key)).toBe(clientPseudonym("::ffff:198.51.100.7", key));
    expect(clientPseudonym("2001:db8:1:2::a", key)).toBe(clientPseudonym("2001:db8:1:2::b", key));
    expect(clientPseudonym("198.51.100.7", key)).not.toBe(clientPseudonym("198.51.100.8", key));
    expect(clientPseudonym("198.51.100.7", key)).not.toBe(
      clientPseudonym("198.51.100.7", secret()),
    );
  });
});

describe("keyMaterial: every key kind under its own label (the owner's decision (6), note N226)", () => {
  // `organization` joined in orgs-and-invites stop 5 (the invitation buckets of ADR 0014).
  const KINDS = ["address", "account", "user", "organization", "demo", "global"] as const;
  // One value that is plausible as each kind at once, and values built to look like another kind's material.
  const values = () => [
    "11111111-1111-4111-8111-111111111111",
    "198.51.100.7",
    `u${randomBytes(4).toString("hex")}@example.test`,
    "address|v4:198.51.100.7",
    "account|a@example.test",
    "user|11111111-1111-4111-8111-111111111111",
    "organization|11111111-1111-4111-8111-111111111111",
    "demo|11111111-1111-4111-8111-111111111111",
    "global|demo-start",
  ];

  it("the organization key is the organization id under the label `organization|`", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(keyMaterial("organization", id)).toBe(`organization|${id}`);
  });

  it("the demo key is the demo organization's id under `demo|`, and the global key its fixed name under `global|` (going-public stop 6.2)", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(keyMaterial("demo", id)).toBe(`demo|${id}`);
    expect(keyMaterial("global", "demo-start")).toBe("global|demo-start");
  });

  it("the user key is the user id under the label `user|`", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(keyMaterial("user", id)).toBe(`user|${id}`);
  });

  it("no material of one kind equals any material of another, for any of these values (so no two keys can be equal)", () => {
    const seen = new Map<string, string>();
    for (const kind of KINDS) {
      for (const value of values()) {
        const material = keyMaterial(kind, value);
        const earlier = seen.get(material);
        if (earlier !== undefined) expect(earlier).toBe(kind);
        seen.set(material, kind);
      }
    }
    // The log pseudonym's label is a fourth one.
    for (const material of seen.keys()) expect(material.startsWith("log-client|")).toBe(false);
  });

  it("each label is a prefix ending at the first `|`, and no two labels are equal: the property that makes the materials disjoint", () => {
    const labels = KINDS.map((kind) => keyMaterial(kind, "198.51.100.7").split("|")[0]);
    expect(labels).toEqual(["address", "account", "user", "organization", "demo", "global"]);
    expect(new Set([...labels, "log-client"]).size).toBe(7);
  });

  it("so the keyed hashes differ too, for one value under every kind (control)", () => {
    const key = randomBytes(32).toString("base64url");
    const value = "11111111-1111-4111-8111-111111111111";
    const hashes = KINDS.map((kind) => hmacSha256(key, keyMaterial(kind, value)).toString("hex"));
    expect(new Set(hashes).size).toBe(6);
  });

  it("the real buckets use the six kinds; the user buckets are change password, invitation create per actor, organization create (stop 5) and project writes (projects stop 3), the organization bucket is invitation create, the demo buckets are its writes and invitations, and the one global bucket is the demo's daily cap (stop 6.2)", () => {
    const byKind = (kind: string) =>
      Object.entries(RATE_LIMIT_BUCKETS)
        .filter(([, bucket]) => bucket.key === kind)
        .map(([name]) => name);
    expect(byKind("user")).toEqual([
      "change-password-account",
      "invitation-create-actor",
      "organization-create-user",
      "project-write-user",
    ]);
    expect(byKind("organization")).toEqual(["invitation-create-organization"]);
    expect(byKind("demo")).toEqual(["demo-write", "demo-invitation"]);
    expect(byKind("global")).toEqual(["demo-start-global"]);
    expect(new Set(Object.values(RATE_LIMIT_BUCKETS).map((bucket) => bucket.key))).toEqual(
      new Set(KINDS),
    );
  });
});
