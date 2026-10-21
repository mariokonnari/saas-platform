/** One protected suite: test files that must run, with every test passing (ADR 0008 rule 5). */
export interface ProtectedSuite {
  name: string;
  /** The workspace directory from the repository root, for example `apps/api`. */
  workspace: string;
  /** Test files, relative to the workspace directory. */
  files: string[];
  /** The suite must run at least this many tests in total. */
  minTests: number;
  /** True while the suite is a placeholder for a suite that does not exist yet. */
  standIn: boolean;
}

export interface Manifest {
  suites: ProtectedSuite[];
}

export class ManifestError extends Error {
  override name = "ManifestError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates the manifest and lists every problem found, not only the first. */
export function parseManifest(raw: unknown): Manifest {
  const problems: string[] = [];
  const suites: ProtectedSuite[] = [];

  if (!isRecord(raw) || !Array.isArray(raw["suites"])) {
    throw new ManifestError('the manifest must be an object with a "suites" array');
  }
  if (raw["suites"].length === 0) {
    problems.push("the manifest lists no protected suites, so nothing would be protected");
  }

  const names = new Set<string>();
  raw["suites"].forEach((entry: unknown, index) => {
    const where = `suites[${index}]`;
    if (!isRecord(entry)) {
      problems.push(`${where} must be an object`);
      return;
    }
    const { name, workspace, files, minTests, standIn } = entry;
    if (typeof name !== "string" || name.trim() === "") {
      problems.push(`${where}.name must be a non-empty string`);
      return;
    }
    if (names.has(name)) problems.push(`${where}: duplicate suite name "${name}"`);
    names.add(name);
    if (
      typeof workspace !== "string" ||
      workspace === "" ||
      workspace.split(/[\\/]/).includes("..")
    ) {
      problems.push(`"${name}": workspace must be a directory path from the repository root`);
      return;
    }
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      !files.every((f) => typeof f === "string" && f !== "")
    ) {
      problems.push(`"${name}": files must be a non-empty array of file paths`);
      return;
    }
    const minimum = minTests === undefined ? 1 : minTests;
    if (typeof minimum !== "number" || !Number.isInteger(minimum) || minimum < 1) {
      problems.push(`"${name}": minTests must be an integer of at least 1`);
      return;
    }
    if (standIn !== undefined && typeof standIn !== "boolean") {
      problems.push(`"${name}": standIn must be true or false`);
      return;
    }
    suites.push({
      name,
      workspace,
      files: files as string[],
      minTests: minimum,
      standIn: standIn === true,
    });
  });

  if (problems.length > 0) {
    throw new ManifestError(`invalid manifest:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return { suites };
}
