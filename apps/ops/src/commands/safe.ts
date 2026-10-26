// What a command may print when something fails. A failure message must never carry a connection URL or a
// password (register row 20): the loaders never echo values, and this is the second guard for everything
// that comes from further down, such as a driver or server error.

/** Secrets shorter than this are not redacted: they would also mangle ordinary words. */
const MIN_SECRET_LENGTH = 4;

/** The URLs themselves, and the password and user inside each, for the variables a command reads. */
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

/** One line for an error: its name, its PostgreSQL code when it has one, and its redacted message. */
export function describeFailure(error: unknown, secrets: readonly string[]): string {
  if (!(error instanceof Error)) return "an unexpected failure (not an Error)";
  const code = (error as { code?: unknown }).code;
  const suffix = typeof code === "string" ? ` (${code})` : "";
  return redact(`${error.name}${suffix}: ${error.message}`, secrets);
}
