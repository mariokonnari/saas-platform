import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { trustProxyFor } from "../src/app.js";
import { buildTestApp } from "./support/test-app.js";

// Auth stop 3a, item 8 (ADR 0013 D4): the client address is the socket's unless TRUSTED_PROXY_HOPS says how many proxies stand in
// front of the API, and `trustProxy` is never `true`. The mechanism is shown with app.inject, which lets a test choose the socket
// address and the X-Forwarded-For header. Note N206 records the finding about Fastify's numeric option.

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function clientIp(options: {
  hops?: number | undefined;
  forwardedFor?: string;
  socket?: string;
}): Promise<string> {
  const app = buildTestApp({
    logLevel: "silent",
    trustProxyHops: options.hops,
    plugins: [
      async (scope) => {
        scope.get("/ip", { config: { policy: "public" } }, async (request) => ({ ip: request.ip }));
      },
    ],
  });
  apps.push(app);
  const response = await app.inject({
    method: "GET",
    url: "/ip",
    remoteAddress: options.socket ?? "10.0.0.1",
    headers: options.forwardedFor === undefined ? {} : { "x-forwarded-for": options.forwardedFor },
  });
  return (response.json() as { ip: string }).ip;
}

describe("no proxy is trusted unless TRUSTED_PROXY_HOPS is a positive integer", () => {
  it.each([
    ["absent", undefined],
    ["0", 0],
  ])("%s: X-Forwarded-For is ignored and the address is the socket's", async (_name, hops) => {
    expect(await clientIp({ hops, forwardedFor: "203.0.113.9" })).toBe("10.0.0.1");
    expect(await clientIp({ hops, forwardedFor: "203.0.113.9, 198.51.100.7" })).toBe("10.0.0.1");
  });

  it("trustProxyFor gives false for absent and 0, and a function for a positive count", () => {
    expect(trustProxyFor(undefined)).toBe(false);
    expect(trustProxyFor(0)).toBe(false);
    expect(typeof trustProxyFor(1)).toBe("function");
  });
});

describe("one trusted hop: the client is the address the nearest proxy saw", () => {
  it("reads the single forwarded address", async () => {
    expect(await clientIp({ hops: 1, forwardedFor: "203.0.113.9" })).toBe("203.0.113.9");
  });

  it("a client that PREPENDS an address of its own cannot choose its address: the proxy's entry is the last", async () => {
    // The client sent "X-Forwarded-For: 1.2.3.4"; the proxy appended the client's real address.
    expect(await clientIp({ hops: 1, forwardedFor: "1.2.3.4, 203.0.113.9" })).toBe("203.0.113.9");
  });

  it("without the header the address is the socket's", async () => {
    expect(await clientIp({ hops: 1 })).toBe("10.0.0.1");
  });
});

describe("two trusted hops", () => {
  it("skips the second proxy and takes the address behind it", async () => {
    expect(await clientIp({ hops: 2, forwardedFor: "203.0.113.9, 192.0.2.5" })).toBe("203.0.113.9");
  });

  it("a client prepended address still comes after the real one", async () => {
    expect(await clientIp({ hops: 2, forwardedFor: "1.2.3.4, 203.0.113.9, 192.0.2.5" })).toBe(
      "203.0.113.9",
    );
  });
});

describe("what Fastify does with the number itself (the reason for the function)", () => {
  it("control: trustProxy set to a number is NOT honoured by Fastify 5.12.7 (it trusts nothing), so TRUSTED_PROXY_HOPS cannot be passed through", async () => {
    const app = Fastify({ trustProxy: 1 as never });
    apps.push(app);
    app.get("/ip", async (request) => ({ ip: request.ip }));
    const response = await app.inject({
      method: "GET",
      url: "/ip",
      remoteAddress: "10.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    // If a later Fastify makes the number work, this fails and the function above can be reconsidered.
    expect((response.json() as { ip: string }).ip).toBe("10.0.0.1");
  });

  it("control: trustProxy true would believe the header's first entry, which the client chooses", async () => {
    const app = Fastify({ trustProxy: true });
    apps.push(app);
    app.get("/ip", async (request) => ({ ip: request.ip }));
    const response = await app.inject({
      method: "GET",
      url: "/ip",
      remoteAddress: "10.0.0.1",
      headers: { "x-forwarded-for": "6.6.6.6" },
    });
    expect((response.json() as { ip: string }).ip).toBe("6.6.6.6");
  });
});
