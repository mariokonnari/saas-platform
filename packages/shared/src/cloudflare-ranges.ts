// Cloudflare's published IP ranges, PINNED (going-public stop 5b, note N447; ADR 0016, the amendment "2026-12-18: stop 5b").
//
// Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6, read on 2026-12-18 at 13:29 UTC (15 and 7 ranges).
// Cloudflare's page https://www.cloudflare.com/ips/ said "Last updated: Sep 28, 2023".
//
// What they are for: the API takes the client address from CF-Connecting-IP only when the hop that delivered the request to Render's
// proxy is in one of these ranges (apps/api/src/client-address.ts). They are copied, not fetched: a range Cloudflare adds later is not
// trusted until it is copied here, so its traffic falls back to the shared key, never to an address the client chose. Comparing this list
// with Cloudflare's is a landing row. Cloudflare's own warning: its ranges are shared by all its customers, so an address in them does
// not prove that a request passed through Render's zone (the residual case of the amendment).

export const CLOUDFLARE_IPV4_RANGES: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

export const CLOUDFLARE_IPV6_RANGES: readonly string[] = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];
