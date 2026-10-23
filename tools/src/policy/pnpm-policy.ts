// Policy checks on pnpm's own files, read as text (a YAML parser would be a new dependency, note N44).
// They fail closed: anything they cannot read with certainty is reported as a violation.

/** Top-level keys of pnpm-workspace.yaml that decide whether a dependency may run a build script. */
const BUILD_KEYS = {
  map: "allowBuilds",
  allowAll: "dangerouslyAllowAllBuilds",
  strict: "strictDepBuilds",
  // Older and newer ways of allowing builds. None is used; if one appears it has not been reviewed.
  legacyList: ["onlyBuiltDependencies", "onlyBuiltDependenciesFile", "permissions"],
} as const;

/** The lines pnpm reads: not blank, not comments. Line endings are normalised first. */
function codeLines(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
}

/** The value of a top-level `key: value` line, with quotes removed, or undefined if absent. */
function topLevelValue(lines: string[], key: string): string | undefined {
  const line = lines.find((candidate) => new RegExp(`^${key}:`).test(candidate));
  if (line === undefined) return undefined;
  return line
    .slice(key.length + 1)
    .trim()
    .replace(/^["']|["']$/g, "");
}

/**
 * Why pnpm-workspace.yaml allows some dependency to run a build script (an install-time script).
 * An empty list means no dependency may. Every value in the `allowBuilds` map must be exactly
 * `false`; a missing map is fine, because pnpm then runs no script and fails the install until each
 * package with a script has been decided (`strictDepBuilds`, on by default).
 */
export function buildScriptViolations(workspaceYaml: string): string[] {
  const lines = codeLines(workspaceYaml);
  const problems: string[] = [];

  const allowAll = topLevelValue(lines, BUILD_KEYS.allowAll);
  if (allowAll !== undefined && allowAll !== "false") {
    problems.push(`${BUILD_KEYS.allowAll} is "${allowAll}", it must be absent or false`);
  }

  const strict = topLevelValue(lines, BUILD_KEYS.strict);
  if (strict !== undefined && strict !== "true") {
    problems.push(`${BUILD_KEYS.strict} is "${strict}": ignored build scripts would pass silently`);
  }

  for (const key of BUILD_KEYS.legacyList) {
    if (lines.some((line) => new RegExp(`^${key}:`).test(line))) {
      problems.push(`${key} is present and has not been reviewed by this policy`);
    }
  }

  const start = lines.findIndex((line) => /^allowBuilds:/.test(line));
  if (start !== -1) {
    const header = lines[start]!;
    if (header.trim() !== "allowBuilds:") {
      problems.push(`allowBuilds is not written as a block map: "${header.trim()}"`);
    }
    for (const line of lines.slice(start + 1)) {
      if (!/^\s/.test(line)) break; // the next top-level key
      const entry = /^\s+(.+?):\s*(.*?)\s*$/.exec(line);
      if (entry === null) {
        problems.push(`allowBuilds has a line this policy cannot read: "${line.trim()}"`);
        continue;
      }
      const [, name, value] = entry;
      if (value !== "false") {
        problems.push(`allowBuilds lets ${name} run build scripts (value "${value}")`);
      }
    }
  }
  return problems;
}

/**
 * The versions of the package `name` that pnpm-lock.yaml installs. Only the `packages:` sections are
 * read (the lockfile holds two YAML documents: pnpm's own, then the project's), and a key such as
 * `pg-boss@12.38.0` is not mistaken for `pg`.
 */
export function lockfileVersions(lockfile: string, name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const key = new RegExp(`^ {2}${escaped}@(\\d[^\\s:(]*):\\s*$`);
  const versions = new Set<string>();
  let section = "";
  for (const line of lockfile.replace(/\r\n/g, "\n").split("\n")) {
    const top = /^([a-zA-Z]+):/.exec(line);
    if (top) section = top[1]!;
    else if (line === "---") section = "";
    if (section !== "packages") continue;
    const match = key.exec(line);
    if (match) versions.add(match[1]!);
  }
  return [...versions].sort();
}

/** Why the lockfile does not contain exactly one version of `name`. Empty when it does. */
export function singleVersionViolations(lockfile: string, name: string): string[] {
  const versions = lockfileVersions(lockfile, name);
  if (versions.length === 0) return [`${name} is not in the lockfile`];
  if (versions.length > 1) {
    return [`${name} is installed in ${versions.length} versions: ${versions.join(", ")}`];
  }
  return [];
}
