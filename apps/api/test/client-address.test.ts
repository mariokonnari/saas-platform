import { randomBytes } from "node:crypto";
import { CLOUDFLARE_IPV4_RANGES, CLOUDFLARE_IPV6_RANGES } from "@saas/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { clientPseudonym } from "../src/auth/rate-limit.js";
import { resolveClientAddress, type ClientAddressInput } from "../src/client-address.js";
import { createLoggerOptions } from "../src/logger.js";
import { createLogCapture } from "./log-capture.js";
import { buildTestApp } from "./support/test-app.js";

// The client address behind Render and Cloudflare (going-public stop 5b, note N447; ADR 0016, the amendment "2026-12-18: stop 5b").
// CF-Connecting-IP counts only from Caddy (a loopback socket), through Render's proxy (the last X-Forwarded-For entry is loopback), with
// a Cloudflare hop third from the right, and as one address; every other case keeps today's key. Cloudflare addresses are derived from the
// pinned ranges at run time; client addresses are TEST-NET documentation addresses (RFC 5737, RFC 3849), each test drawing its own.

const byte = () => (randomBytes(1)[0] ?? 0) % 250;
/** A client: TEST-NET-3, a fresh one each call. */
const client = () => `203.0.113.${1 + byte()}`;
/** An address that is not Cloudflare's: TEST-NET-2. */
const stranger = () => `198.51.100.${1 + byte()}`;
/** An address inside the first pinned IPv4 range, the way Cloudflare's hop appears. */
function cloudflareV4(): string {
  const [network, bits] = CLOUDFLARE_IPV4_RANGES[0]!.split("/");
  const base = network!.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
  const value = base + 1 + (byte() % 2 ** Math.min(8, 32 - Number(bits)));
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}
/** An address inside the first pinned IPv6 range. */
const cloudflareV6 = () => `${CLOUDFLARE_IPV6_RANGES[0]!.split("/")[0]}${byte().toString(16)}`;

/** What Render and Caddy deliver today: client, Cloudflare's hop, Render's proxy, Caddy's peer (Render's proxy on ::1). */
function live(overrides: Partial<ClientAddressInput> & { cf?: string } = {}): ClientAddressInput {
  const address = overrides.cf ?? client();
  return {
    socket: "127.0.0.1",
    fallback: "::1",
    forwardedFor: `${address}, ${cloudflareV4()}, ${stranger()}, ::1`,
    cfConnectingIp: address,
    ...overrides,
  };
}

describe("CF-Connecting-IP is the client address when every condition holds", () => {
  it("as the live service delivers it", () => {
    const address = client();
    expect(resolveClientAddress(live({ cf: address }))).toBe(address);
  });

  it.each([
    ["Caddy's peer on IPv4 loopback", { lastHop: "127.0.0.1" }],
    ["Caddy's peer as an IPv4-mapped loopback", { lastHop: "::ffff:127.0.0.1" }],
    ["a Cloudflare hop over IPv6", { cloudflareHop: "v6" }],
    ["the socket on IPv6 loopback", { socket: "::1" }],
  ])("%s", (_what, change: { lastHop?: string; cloudflareHop?: string; socket?: string }) => {
    const address = client();
    const hop = change.cloudflareHop === "v6" ? cloudflareV6() : cloudflareV4();
    const input = live({
      cf: address,
      forwardedFor: `${address}, ${hop}, ${stranger()}, ${change.lastHop ?? "::1"}`,
      ...(change.socket ? { socket: change.socket } : {}),
    });
    expect(resolveClientAddress(input)).toBe(address);
  });

  it("entries the client wrote itself, on the left, change nothing: the hop is counted from the right", () => {
    const address = client();
    const forwardedFor = `${cloudflareV4()}, ${client()}, ${address}, ${cloudflareV4()}, ${stranger()}, ::1`;
    expect(resolveClientAddress(live({ cf: address, forwardedFor }))).toBe(address);
  });

  it("an IPv6 client", () => {
    const address = `2001:db8::${byte().toString(16)}`;
    const forwardedFor = `${address}, ${cloudflareV4()}, ${stranger()}, ::1`;
    expect(resolveClientAddress(live({ cf: address, forwardedFor }))).toBe(address);
  });
});

describe("negative controls: any condition that fails keeps today's key, never the header", () => {
  const fallback = "::1";
  it.each<[string, (input: ClientAddressInput) => Partial<ClientAddressInput>]>([
    ["the socket is not loopback (the API reached without Caddy)", () => ({ socket: stranger() })],
    ["no socket address", () => ({ socket: undefined })],
    [
      "Caddy's peer is not loopback (a request that bypassed Render's proxy, or a health check)",
      (input) => ({ forwardedFor: String(input.forwardedFor).replace(/::1$/, stranger()) }),
    ],
    [
      "the hop third from the right is not Cloudflare's",
      (input) => ({ forwardedFor: `${input.cfConnectingIp}, ${stranger()}, ${stranger()}, ::1` }),
    ],
    [
      "a Cloudflare address one place too far right (one hop fewer)",
      (input) => ({ forwardedFor: `${input.cfConnectingIp}, ${cloudflareV4()}, ::1` }),
    ],
    [
      "a Cloudflare address one place too far left (one hop more)",
      (input) => ({
        forwardedFor: `${input.cfConnectingIp}, ${cloudflareV4()}, ${stranger()}, ${stranger()}, ::1`,
      }),
    ],
    ["only two entries", () => ({ forwardedFor: `${cloudflareV4()}, ::1` })],
    ["no X-Forwarded-For", () => ({ forwardedFor: undefined })],
    [
      "the hop third from the right is not an address",
      (input) => ({ forwardedFor: `${input.cfConnectingIp}, cloudflare, ${stranger()}, ::1` }),
    ],
    [
      "the hop third from the right carries a port",
      (input) => ({
        forwardedFor: `${input.cfConnectingIp}, ${cloudflareV4()}:443, ${stranger()}, ::1`,
      }),
    ],
    ["no CF-Connecting-IP", () => ({ cfConnectingIp: undefined })],
    ["an empty CF-Connecting-IP", () => ({ cfConnectingIp: "" })],
    ["a CF-Connecting-IP that is not an address", () => ({ cfConnectingIp: "not-an-address" })],
    [
      "two CF-Connecting-IP headers, joined",
      () => ({ cfConnectingIp: `${client()}, ${client()}` }),
    ],
    ["two CF-Connecting-IP headers, as an array", () => ({ cfConnectingIp: [client(), client()] })],
  ])("%s", (_what, change) => {
    const input = live();
    expect(resolveClientAddress({ ...input, ...change(input), fallback })).toBe(fallback);
  });
});

describe("through the real app", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function seen(hops: number | undefined, headers: Record<string, string>) {
    const capture = createLogCapture();
    const key = randomBytes(32).toString("base64url");
    const app = buildTestApp({
      logLevel: "info",
      logStream: capture.stream,
      rateLimitKey: key,
      trustProxyHops: hops,
      plugins: [
        async (scope) => {
          scope.get("/address", { config: { policy: "public" } }, async (request) => ({
            address: request.clientAddress,
          }));
        },
      ],
    });
    apps.push(app);
    const response = await app.inject({
      method: "GET",
      url: "/address",
      remoteAddress: "127.0.0.1",
      headers,
    });
    const line = capture.lines().find((l) => l["msg"] === "incoming request")!;
    return {
      address: (response.json() as { address: string }).address,
      clientKey: (line["req"] as { clientKey: string }).clientKey,
      key,
    };
  }

  it("with TRUSTED_PROXY_HOPS=1: the address is the header's, and the log pseudonym names the same client", async () => {
    const address = client();
    const result = await seen(1, {
      "x-forwarded-for": `${address}, ${cloudflareV4()}, ${stranger()}, ::1`,
      "cf-connecting-ip": address,
    });
    expect(result.address).toBe(address);
    expect(result.clientKey).toBe(clientPseudonym(address, result.key));
  });

  it("negative control, with TRUSTED_PROXY_HOPS=1: a forged chain keeps today's key, Caddy's peer", async () => {
    const result = await seen(1, {
      "x-forwarded-for": `${client()}, ${stranger()}, ${stranger()}, ::1`,
      "cf-connecting-ip": client(),
    });
    expect(result.address).toBe("::1");
    expect(result.clientKey).toBe(clientPseudonym("::1", result.key));
  });

  it("negative control, with no proxy declared (development): no header is believed, even a perfect chain", async () => {
    const address = client();
    const result = await seen(undefined, {
      "x-forwarded-for": `${address}, ${cloudflareV4()}, ${stranger()}, ::1`,
      "cf-connecting-ip": address,
    });
    expect(result.address).toBe("127.0.0.1");
  });

  it("an app with the API's logger but without the decorator (as the Stripe spike's): the request is answered, and the log names today's key", async () => {
    const capture = createLogCapture();
    const key = randomBytes(32).toString("base64url");
    const app = Fastify({
      logger: { ...createLoggerOptions("info", key), stream: capture.stream },
    });
    apps.push(app);
    app.get("/plain", async () => ({ ok: true }));
    const address = client();
    const response = await app.inject({
      method: "GET",
      url: "/plain",
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": `${address}, ${cloudflareV4()}, ${stranger()}, ::1`,
        "cf-connecting-ip": address,
      },
    });
    expect(response.statusCode).toBe(200);
    const line = capture.lines().find((l) => l["msg"] === "incoming request")!;
    expect((line["req"] as { clientKey: string }).clientKey).toBe(
      clientPseudonym("127.0.0.1", key),
    );
  });
});
