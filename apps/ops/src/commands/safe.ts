// What a command may print when something fails. A failure message must never carry a connection URL or a
// password (register row 20): the loaders never echo values, and this is the second guard for everything
// that comes from further down, such as a driver or server error.
//
// Since going-public stop 5 (note N446) it must not carry the server's host name or address either: the migrate command runs in
// GitHub Actions, whose logs are public here, and the hosted database's endpoint is not published (N428). pg and Node put both in
// their messages ("getaddrinfo ENOTFOUND <host>", "connect ETIMEDOUT <address>:5432"). A loopback address says nothing and stays.

/** Secrets shorter than this are not redacted: they would also mangle ordinary words. */
const MIN_SECRET_LENGTH = 4;

const LOCAL = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/;

/** The URLs themselves, and the password and the remote host inside each, for the variables a command reads. */
export function secretsOf(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): string[] {
  const found = new Set<string>();
  for (const name of names) {
    const value = env[name];
    if (value === undefined || value === "") continue;
    found.add(value);
    try {
      const url = new URL(value);
      for (const part of [url.password, decodeURIComponent(url.password)]) {
        if (part !== "") found.add(part);
      }
      if (url.hostname !== "" && !LOCAL.test(url.hostname)) {
        found.add(url.hostname);
        // Neon reports an unknown endpoint by its id, the first label of the host name.
        found.add(url.hostname.split(".")[0]!.replace(/-pooler$/, ""));
      }
    } catch {
      // Not a URL: the whole value is already in the set.
    }
  }
  return [...found].filter((secret) => secret.length >= MIN_SECRET_LENGTH);
}

/** The text with every secret replaced, longest first so a URL goes before the password inside it. */
export function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g;
// A run of hex groups and colons, at least two colons, so a time of day (12:30:45) matches too: losing one is harmless.
const IPV6 =
  /(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{1,4})?(?![\w:])/gi;

/** The text with every IP address replaced, except this machine's own. */
export function withoutAddresses(text: string): string {
  const hide = (address: string) => (LOCAL.test(address) ? address : "[address]");
  return text.replace(IPV6, hide).replace(IPV4, hide);
}

/** One line for an error: its name, its PostgreSQL code when it has one, and its redacted message. */
export function describeFailure(error: unknown, secrets: readonly string[]): string {
  if (!(error instanceof Error)) return "an unexpected failure (not an Error)";
  const code = (error as { code?: unknown }).code;
  const suffix = typeof code === "string" ? ` (${code})` : "";
  return withoutAddresses(redact(`${error.name}${suffix}: ${error.message}`, secrets));
}
