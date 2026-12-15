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

/** The minimum release age the repository enforces: 14 days, in minutes (decision note N204). */
export const MINIMUM_RELEASE_AGE_MINUTES = 20160;

const AGE_KEY = "minimumReleaseAge";
const STRICT_KEY = "minimumReleaseAgeStrict";
const EXCLUDE_KEY = "minimumReleaseAgeExclude";

/**
 * Why pnpm-workspace.yaml does not hold the minimum release age (note N204). It must set
 * `minimumReleaseAge` to exactly 20160 minutes and `minimumReleaseAgeStrict` to exactly `true`
 * (written out, so the strictness is visible and cannot change with a default). Any other
 * `minimumReleaseAge*` key has not been reviewed. Every entry of `minimumReleaseAgeExclude` needs a
 * comment block directly above it with three labelled parts: `reason:`, `added: YYYY-MM-DD` and
 * `remove when:`. The check reads text only: it never compares a date with the clock.
 */
export function releaseAgeViolations(workspaceYaml: string): string[] {
  const problems: string[] = [];
  const lines = codeLines(workspaceYaml);

  const age = topLevelValue(lines, AGE_KEY);
  if (age === undefined) problems.push(`${AGE_KEY} is missing`);
  else if (age !== String(MINIMUM_RELEASE_AGE_MINUTES)) {
    problems.push(`${AGE_KEY} is "${age}", it must be ${MINIMUM_RELEASE_AGE_MINUTES}`);
  }

  const strict = topLevelValue(lines, STRICT_KEY);
  if (strict === undefined) problems.push(`${STRICT_KEY} is missing, it must be written as true`);
  else if (strict !== "true") problems.push(`${STRICT_KEY} is "${strict}", it must be true`);

  for (const line of lines) {
    const key = /^(minimumReleaseAge\w*):/.exec(line)?.[1];
    if (key !== undefined && ![AGE_KEY, STRICT_KEY, EXCLUDE_KEY].includes(key)) {
      problems.push(`${key} is present and has not been reviewed by this policy`);
    }
  }

  const raw = workspaceYaml.replace(/\r\n/g, "\n").split("\n");
  const start = raw.findIndex((line) => new RegExp(`^${EXCLUDE_KEY}:`).test(line));
  if (start === -1) return problems;
  const header = raw[start]!.slice(EXCLUDE_KEY.length + 1).trim();
  if (header === "[]") return problems;
  if (header !== "") {
    problems.push(`${EXCLUDE_KEY} is not written as a block list: "${header}"`);
    return problems;
  }
  let comment: string[] = [];
  for (const line of raw.slice(start + 1)) {
    if (line.trim() === "") {
      comment = [];
      continue;
    }
    if (!/^\s/.test(line) && !line.startsWith("#")) break; // the next top-level key
    if (line.trim().startsWith("#")) {
      comment.push(line.trim().replace(/^#\s*/, ""));
      continue;
    }
    const entry = /^\s+-\s+(\S.*?)\s*$/.exec(line);
    if (entry === null) {
      problems.push(`${EXCLUDE_KEY} has a line this policy cannot read: "${line.trim()}"`);
      comment = [];
      continue;
    }
    const text = comment.join("\n");
    const missing = [
      ["reason:", /^reason:\s*\S/im],
      ["added: YYYY-MM-DD", /^added:\s*\d{4}-\d{2}-\d{2}\b/im],
      ["remove when:", /^remove when:\s*\S/im],
    ]
      .filter(([, pattern]) => !(pattern as RegExp).test(text))
      .map(([label]) => label);
    if (missing.length > 0) {
      problems.push(
        `${EXCLUDE_KEY} entry ${entry[1]} has no adjacent comment with: ${missing.join(", ")}`,
      );
    }
    comment = [];
  }
  return problems;
}

const AUDIT_CONFIG_KEY = "auditConfig";
const IGNORE_GHSAS_KEY = "ignoreGhsas";
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const EXCEPTION_MARKER = "audit exception ";

/** Whether a note row holds `Audit exception <id>` followed, before the next marker, by `revisit when` (case ignored). */
function namesException(note: string, id: string): boolean {
  const text = note.toLowerCase();
  const at = text.indexOf(EXCEPTION_MARKER + id.toLowerCase());
  if (at === -1) return false;
  const rest = text.slice(at + EXCEPTION_MARKER.length);
  const next = rest.indexOf(EXCEPTION_MARKER);
  return (next === -1 ? rest : rest.slice(0, next)).includes("revisit when");
}

/**
 * Why pnpm-workspace.yaml weakens the CI gate `pnpm audit --prod` (going-public stop 2, note N435). The gate fails on any advisory;
 * the one way past an advisory is an entry of `auditConfig.ignoreGhsas`, and each entry must be named, with its revisit condition, by a
 * decision note of the brief: a row `| N<number> | ... |` that holds the marker `Audit exception <id>` and, after it and before the next
 * such marker, the words `revisit when`. A marker, and not the id anywhere in a row, because a note is long: a row may name an advisory
 * for another reason (the advisories fixed by an upgrade, in N435) and say "revisit" about something else. Every other `audit*`
 * key, and every other key under `auditConfig`, has not been reviewed: `auditLevel: critical`, for one, lets the gate pass on a high
 * advisory (shown on a fixture, note N435). The check fails closed on any line under `auditConfig` it cannot read.
 */
export function auditExceptionViolations(workspaceYaml: string, brief: string): string[] {
  const problems: string[] = [];
  const raw = workspaceYaml.replace(/\r\n/g, "\n").split("\n");
  for (const line of codeLines(workspaceYaml)) {
    const key = /^(audit\w*)\s*:/i.exec(line)?.[1];
    if (key !== undefined && key !== AUDIT_CONFIG_KEY) {
      problems.push(`${key} is present and has not been reviewed by this policy`);
    }
  }
  const start = raw.findIndex((line) => new RegExp(`^${AUDIT_CONFIG_KEY}\\s*:`).test(line));
  if (start === -1) return problems;
  const header = raw[start]!.replace(/^auditConfig\s*:/, "").trim();
  if (header !== "") {
    problems.push(`${AUDIT_CONFIG_KEY} is not written as a block: "${header}"`);
    return problems;
  }
  const notes = brief
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => /^\| N\d+ \|/.test(line));
  let inList = false;
  for (const line of raw.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) break; // the next top-level key
    const subKey = /^ {2}(\w+)\s*:\s*(.*)$/.exec(line);
    if (subKey !== null) {
      inList = false;
      if (subKey[1] !== IGNORE_GHSAS_KEY) {
        problems.push(`${AUDIT_CONFIG_KEY}.${subKey[1]} has not been reviewed by this policy`);
      } else if (subKey[2]!.trim() === "[]") {
        continue;
      } else if (subKey[2]!.trim() !== "") {
        problems.push(
          `${AUDIT_CONFIG_KEY}.${IGNORE_GHSAS_KEY} is not written as a block list: "${subKey[2]!.trim()}"`,
        );
      } else inList = true;
      continue;
    }
    const entry = /^\s+-\s+(\S+)\s*$/.exec(line);
    if (!inList || entry === null) {
      problems.push(`${AUDIT_CONFIG_KEY} has a line this policy cannot read: "${line.trim()}"`);
      continue;
    }
    const id = entry[1]!.replace(/^["']|["']$/g, "");
    if (!GHSA.test(id)) {
      problems.push(`${AUDIT_CONFIG_KEY}.${IGNORE_GHSAS_KEY} entry "${id}" is not a GHSA id`);
      continue;
    }
    if (!notes.some((note) => namesException(note, id))) {
      problems.push(
        `${AUDIT_CONFIG_KEY}.${IGNORE_GHSAS_KEY} entry ${id} is named by no decision note of the brief with its revisit condition`,
      );
    }
  }
  return problems;
}
