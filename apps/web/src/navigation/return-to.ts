// Where the login page sends a person after a successful login (auth stop 7a). The gate puts the page a signed-out person asked for into
// `/login?returnTo=...`, and anything in a query string can be written by anyone who sends a link: `/login?returnTo=https://evil.example`
// is the classic open redirect, a login page that hands its freshly signed-in user to a page of the attacker's choosing.
//
// So the value is accepted only if it is a path on THIS site, and anything else falls back to the landing ("/"). The rule is an allowlist
// of one shape, not a list of bad ones: one leading `/`, then no second `/` or `\` (browsers read `\` as `/`, so `/\evil.example` is
// `//evil.example`, protocol-relative), no control character or space anywhere (the URL parser deletes a tab or a newline, so `/\t/evil` is
// `//evil`), and the same again after every layer of percent-decoding (`/%2F%2Fevil.example`, `/%5Cevil.example`, `/%252F...`). A scheme
// (`javascript:`, `https:`, `data:`) cannot start with `/`, so it never passes. Finally the URL parser must agree that the result stays on
// the origin. React Router 7 had two advisories of exactly this kind (`//host` and a backslash in `<Link>` and `navigate`, fixed in
// 7.14.1 and 7.18.0), which is why we do not rely on the router to refuse them.

/**
 * Orgs-and-invites stop 6a: the landing of ADR 0011 ("/": one organization, several, or none), no longer the account page. The landing
 * itself decides where to go from the person's own organizations (src/screens/landing.tsx).
 */
export const DEFAULT_AFTER_LOGIN = "/";

/** Pages a login must never return to: they would only redirect again. */
const NOT_A_DESTINATION = new Set(["/login", "/sign-up", "/check-email", "/verify"]);

const MAX_LENGTH = 2048;
/**
 * A C0 control, DEL or the backslash, and in the raw value also the space (the parser trims it). An encoded space (`%20`) is a normal
 * path character, so a DECODED layer may hold a space. By code, because lint refuses a control character in a regular expression.
 */
function isForbidden(code: number, decoded: boolean): boolean {
  return code < 0x20 || code === 0x7f || code === 0x5c || (code === 0x20 && !decoded);
}

function passesShape(value: string, decoded: boolean): boolean {
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (isForbidden(value.charCodeAt(i), decoded)) return false;
  }
  return true;
}

/** Decodes until the text stops changing (at most a few layers); `null` if a layer is malformed. */
function decodedLayers(value: string): string[] | null {
  const layers = [value];
  let current = value;
  for (let i = 0; i < 5; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return layers;
    layers.push(next);
    current = next;
  }
  // Still changing after five layers: nobody writes a real path like that.
  return null;
}

/** The path to go to after login: `raw` when it is a safe same-site path, otherwise the landing. */
export function safeReturnTo(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw === "" || raw.length > MAX_LENGTH) return DEFAULT_AFTER_LOGIN;
  const layers = decodedLayers(raw);
  if (layers === null || !layers.every((layer, index) => passesShape(layer, index > 0))) {
    return DEFAULT_AFTER_LOGIN;
  }

  // The parser has the last word: resolved against a placeholder origin, the result must stay on it.
  const base = "https://this-site.invalid";
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return DEFAULT_AFTER_LOGIN;
  }
  if (url.origin !== base) return DEFAULT_AFTER_LOGIN;
  if (NOT_A_DESTINATION.has(url.pathname)) return DEFAULT_AFTER_LOGIN;
  return `${url.pathname}${url.search}${url.hash}`;
}
