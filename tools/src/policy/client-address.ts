import { stripComments } from "./db-scoped-layer.js";

// The client address has one source in the API (going-public stop 5b, note N447): `request.clientAddress`, from
// apps/api/src/client-address.ts. Reading `.ip` or `.ips` anywhere else would key a limiter, or name a client in the log, by Caddy's peer
// again (one key for every visitor), or by whatever Fastify's trustProxy believes. So `.ip` and `.ips` may appear only in client-address.ts,
// and the two consumers must read it from there: the limiter's address key `request.clientAddress`, the log's pseudonym
// `clientAddressOf(request)` (the serializer also runs in apps without the decorator, where that is `request.ip`).
//
// What a text scan cannot see: a destructured `const { ip } = request` (also refused below, as `{ ip`), or an address read from a header
// by hand under another name.

export const CLIENT_ADDRESS_SOURCE = "apps/api/src/client-address.ts";
export const CLIENT_ADDRESS_CONSUMERS: Record<string, RegExp> = {
  "apps/api/src/auth/rate-limit.ts": /key === "address"\) value = request\.clientAddress\b/,
  "apps/api/src/logger.ts": /clientKey: clientPseudonym\(clientAddressOf\(request\),/,
};

/** Problems with the client address's single source, given the API's source files (path relative to the repository, and text). */
export function clientAddressProblems(files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [file, text] of files) {
    if (file === CLIENT_ADDRESS_SOURCE) continue;
    const code = stripComments(text);
    if (
      /\.\s*ips?\b(?!\s*\()/.test(code) ||
      /(?<!\$)\{\s*(?:[\w\s,]*,\s*)?ips?\s*[,}:]/.test(code)
    ) {
      problems.push(
        `${file} reads the request's ip: use request.clientAddress (${CLIENT_ADDRESS_SOURCE})`,
      );
    }
  }
  for (const [file, pattern] of Object.entries(CLIENT_ADDRESS_CONSUMERS)) {
    const text = files.get(file);
    if (text === undefined) problems.push(`${file} is missing`);
    else if (!pattern.test(stripComments(text)))
      problems.push(`${file} does not read the client address from ${CLIENT_ADDRESS_SOURCE}`);
  }
  if (!files.has(CLIENT_ADDRESS_SOURCE)) problems.push(`${CLIENT_ADDRESS_SOURCE} is missing`);
  return problems;
}
