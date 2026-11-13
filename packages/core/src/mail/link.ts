import { hasControlCharacter } from "./message.js";

// The one place a link in an email is built (sub-step 6). A link in a mail is a place a user clicks: it comes from the
// configured base (`APP_BASE_URL`) and a path, never from a value that arrived in a payload.

export class LinkError extends Error {
  override name = "LinkError";
}

export interface LinkSettings {
  /** In production the base must be https. Anywhere else http is allowed (Mailpit and the dev server run on http). */
  production: boolean;
  /**
   * Encoded into the URL FRAGMENT (`#token=...`), which a browser sends to no server, so it reaches no access log, proxy log or
   * `Referer` (ADR 0013 D1 rule 1). A secret goes here and never in `query`.
   */
  fragment?: Readonly<Record<string, string>>;
}

/** A backslash or any whitespace; control characters are checked by `hasControlCharacter`. */
const BAD_PATH_CHARACTER = /[\\\s]/;

/**
 * `baseUrl` is an absolute http(s) URL with no credentials, no query and no fragment (a path prefix is allowed). `path` starts with a
 * single "/" and holds no backslash, space or control character, so it cannot become another host ("//evil.test") or
 * another scheme. `query` values are encoded. The messages never repeat a value.
 */
export function buildLink(
  baseUrl: string,
  path: string,
  query: Readonly<Record<string, string>> = {},
  { production, fragment }: LinkSettings = { production: true },
): string {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new LinkError("the base URL is not an absolute URL");
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new LinkError("the base URL must use https (or http outside production)");
  }
  if (production && base.protocol !== "https:") {
    throw new LinkError("the base URL must use https in production");
  }
  if (base.username !== "" || base.password !== "") {
    throw new LinkError("the base URL must not hold credentials");
  }
  if (base.search !== "" || base.hash !== "") {
    throw new LinkError("the base URL must not hold a query or a fragment");
  }
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    BAD_PATH_CHARACTER.test(path) ||
    hasControlCharacter(path)
  ) {
    throw new LinkError(
      "the path must start with a single / and hold no space, backslash or control character",
    );
  }
  const url = new URL(base.origin + base.pathname.replace(/\/+$/, "") + path);
  if (url.origin !== base.origin) throw new LinkError("the path leaves the base URL");
  for (const [key, value] of Object.entries(query)) url.searchParams.append(key, value);
  if (fragment !== undefined) url.hash = new URLSearchParams(fragment).toString();
  return url.toString();
}
