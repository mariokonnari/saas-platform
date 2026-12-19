import { BlockList, isIP } from "node:net";
import { CLOUDFLARE_IPV4_RANGES, CLOUDFLARE_IPV6_RANGES } from "@saas/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";

// The client address that the rate limiter keys and the log pseudonym names (going-public stop 5b, note N447; ADR 0016, the amendment
// "2026-12-18: stop 5b"; diagram 0016-client-address-flowchart.mmd). It replaces `request.ip` everywhere in the API (a tools test pins it).
//
// WHAT THE LIVE SERVICE SHOWED (N447 (2)). Every request through the edge reaches the API with X-Forwarded-For
//   [what the client wrote, if anything ...] client, Cloudflare's hop, Render's proxy, Caddy's peer
// where Caddy's peer is Render's proxy on loopback (::1), and CF-Connecting-IP holds the client's address. The edge refuses a request
// that carries a CF-Connecting-IP of its own (403, before our origin). Before this, the key was Caddy's peer: one key for every visitor.
//
// THE RULE (the owner's choice A, made fail-safe, 2026-12-18). CF-Connecting-IP is the client address only when ALL of these hold:
//   1. the socket is loopback: the request came from Caddy in this container;
//   2. the LAST X-Forwarded-For entry, the one Caddy writes for its own peer, is loopback: the request came from Render's proxy;
//   3. the entry THIRD from the right, the hop that delivered it to Render's proxy, is in Cloudflare's pinned ranges;
//   4. CF-Connecting-IP holds exactly one address.
// Otherwise the address is `request.ip`, today's key (Caddy's peer, with TRUSTED_PROXY_HOPS=1). So a request that bypasses Render's proxy,
// a changed number of hops and a range Cloudflare added later all give the shared key, never an address the client wrote.
//
// THE LIMIT, accepted by the owner (2026-12-18). Cloudflare's ranges are shared by all its customers, and a Cloudflare Worker can set
// CF-Connecting-IP towards a destination that Cloudflare does not proxy. So an attacker with a Worker of their own AND a direct path to
// Render's load balancer (not shown to exist) could choose their key and escape the per-address limit; the per-account limit still holds
// and nothing is exposed. The full fix, an authenticated connection from Cloudflare to the origin, is Render's to configure.
//
// ONLY WITH A PROXY. Without TRUSTED_PROXY_HOPS (development, most tests) no header is believed at all, as before.

const cloudflare = new BlockList();
for (const range of CLOUDFLARE_IPV4_RANGES) {
  const [network, bits] = range.split("/");
  cloudflare.addSubnet(network!, Number(bits), "ipv4");
}
for (const range of CLOUDFLARE_IPV6_RANGES) {
  const [network, bits] = range.split("/");
  cloudflare.addSubnet(network!, Number(bits), "ipv6");
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/** One address as BlockList checks it: an IPv4-mapped IPv6 address is its IPv4. Anything that is not exactly one address is undefined. */
function parsed(
  entry: string | undefined,
): { address: string; family: "ipv4" | "ipv6" } | undefined {
  if (entry === undefined) return undefined;
  const text = entry.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  const address = mapped ? mapped[1]! : text;
  const family = isIP(address);
  if (family === 4) return { address, family: "ipv4" };
  if (family === 6) return { address, family: "ipv6" };
  return undefined;
}

const isIn = (list: BlockList, entry: string | undefined): boolean => {
  const address = parsed(entry);
  return address !== undefined && list.check(address.address, address.family);
};

export interface ClientAddressInput {
  /** The socket's remote address: Caddy's, in production. */
  socket: string | undefined;
  /** `request.ip`: what the key was before, and what it falls back to. */
  fallback: string;
  forwardedFor: string | string[] | undefined;
  cfConnectingIp: string | string[] | undefined;
}

/** The client address under the rule above; `fallback` whenever any condition fails. */
export function resolveClientAddress(input: ClientAddressInput): string {
  if (!isIn(loopback, input.socket)) return input.fallback;
  const header = Array.isArray(input.forwardedFor)
    ? input.forwardedFor.join(",")
    : input.forwardedFor;
  const entries = (header ?? "").split(",").map((entry) => entry.trim());
  if (entries.length < 3) return input.fallback;
  if (!isIn(loopback, entries.at(-1))) return input.fallback;
  if (!isIn(cloudflare, entries.at(-3))) return input.fallback;
  // A repeated header arrives as an array, or joined with commas: either way it is not exactly one address.
  if (typeof input.cfConnectingIp !== "string") return input.fallback;
  const client = input.cfConnectingIp.trim();
  return isIP(client) === 0 ? input.fallback : client;
}

declare module "fastify" {
  interface FastifyRequest {
    /** The client address that keys the rate limiter and names the client in the log (client-address.ts). Never use `ip`. */
    readonly clientAddress: string;
  }
}

/** `request.clientAddress`: the rule above when a proxy is declared (TRUSTED_PROXY_HOPS of 1 or more), else `request.ip`. */
/**
 * The client address of a request whose app may not have installed `clientAddress`. The logger's request serializer is shared with an
 * app that does not install it (the Stripe spike's), and a serializer that throws turns every request into a 500, which the spike's suite
 * caught in stop 5b (note N447 (3)). Installed, it is `clientAddress`; not installed, `request.ip`, today's key, never a header: the same
 * fallback as every other case in this file.
 */
export function clientAddressOf(request: FastifyRequest): string {
  const installed: unknown = request.clientAddress;
  return typeof installed === "string" ? installed : request.ip;
}

export function installClientAddress(app: FastifyInstance, behindProxy: boolean): void {
  app.decorateRequest("clientAddress", {
    getter(this: FastifyRequest): string {
      if (!behindProxy) return this.ip;
      return resolveClientAddress({
        socket: this.socket.remoteAddress,
        fallback: this.ip,
        forwardedFor: this.headers["x-forwarded-for"],
        cfConnectingIp: this.headers["cf-connecting-ip"],
      });
    },
  });
}
