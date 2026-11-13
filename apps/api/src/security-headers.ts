import type { FastifyInstance } from "fastify";

// Response headers the API sets itself (auth stop 3a; ADR 0013 "Headers").
//
//   X-Content-Type-Options: nosniff   on EVERY response, errors and the generic 404 included: a JSON body is never sniffed into
//                                     something a browser would run.
//   Cache-Control: no-store           on every response under /auth: a session, a token or a "who is signed in" answer must not
//                                     be kept by a browser cache or a shared proxy. It is forced, not defaulted: a handler cannot
//                                     loosen it by mistake.
//
// Referrer-Policy is NOT set here (note N205): the API returns JSON, and the header does its work on the HTML page that holds a
// link, which the host of the SPA serves. The decision and where it lands are in the brief's landing table.

/** The path of a URL, without its query string. */
function pathOf(url: string): string {
  const index = url.indexOf("?");
  return index === -1 ? url : url.slice(0, index);
}

/** True for `/auth` and anything below it. `/authors` is not under it. */
export function isAuthPath(url: string): boolean {
  const path = pathOf(url);
  return path === "/auth" || path.startsWith("/auth/");
}

export function installSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    void reply.header("x-content-type-options", "nosniff");
    if (isAuthPath(request.url)) void reply.header("cache-control", "no-store");
    return payload;
  });
}
