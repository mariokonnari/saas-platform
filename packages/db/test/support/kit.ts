import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Test helper: runs the real drizzle-kit command line, the same program a developer runs, and reports
// what it printed. Nothing here is mocked.

/** packages/db: the first folder above this file that holds a package.json (works from src and dist). */
function findPackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return dir;
}
export const packageRoot = findPackageRoot();
const kitBin = path.join(packageRoot, "node_modules", "drizzle-kit", "bin.cjs");

/** The migrations folder and schema the spike commits. */
export const spikeSchema = path.join(packageRoot, "spike", "schema.ts");
export const spikeMigrations = path.join(packageRoot, "spike", "drizzle");

/** The real schema entry and the real migrations folder (data foundation sub-step 3), which `ops migrate` runs. */
export const realSchema = path.join(packageRoot, "src", "schema", "index.ts");
export const realSchemaTables = path.join(packageRoot, "src", "schema", "tables.ts");
export const realMigrations = path.join(packageRoot, "drizzle");
/** How many migrations the committed journal lists: what `drizzle.__drizzle_migrations` holds once `ops migrate` has run. */
export function realJournalLength(): number {
  const journal = JSON.parse(
    readFileSync(path.join(realMigrations, "meta", "_journal.json"), "utf8"),
  ) as { entries: unknown[] };
  return journal.entries.length;
}
/** The committed dump of the catalog the real migrations build (drift prong 2). */
export const expectedCatalogFile = path.join(packageRoot, "expected-catalog.txt");

export interface KitResult {
  code: number | null;
  output: string;
}

export function runKit(args: string[], timeoutMs = 90_000): Promise<KitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [kitBin, ...args], {
      cwd: packageRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(`drizzle-kit ${args.join(" ")} did not finish in ${timeoutMs} ms:\n${output}`),
      );
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** A scratch folder inside packages/db (git-ignored), so a copied schema still resolves drizzle-orm. */
export function makeScratchFolder(): { dir: string; remove(): void } {
  const parent = path.join(packageRoot, ".tmp");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, "run-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Every file below a folder, as sorted paths relative to it. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
}

export interface ConfigOptions {
  schema: string;
  out: string;
  tablesFilter?: string[];
  databaseUrl?: string;
}

/** Writes a drizzle-kit configuration file (a plain object, no imports) and returns its path. */
export function writeConfig(dir: string, options: ConfigOptions): string {
  const config = {
    dialect: "postgresql",
    // drizzle-kit globs the paths, and a glob needs forward slashes even on Windows.
    schema: options.schema.replaceAll("\\", "/"),
    // `out` is resolved against the working directory (packages/db), so it is written relative to it.
    out: path.relative(packageRoot, options.out).replaceAll("\\", "/"),
    ...(options.tablesFilter ? { tablesFilter: options.tablesFilter } : {}),
    ...(options.databaseUrl ? { dbCredentials: { url: options.databaseUrl } } : {}),
  };
  const file = path.join(dir, "drizzle.config.ts");
  writeFileSync(file, `export default ${JSON.stringify(config, null, 2)};\n`);
  return file;
}

export interface PendingCheck {
  /** Files `generate` wrote. Empty means the schema and the migrations agree. */
  pending: string[];
  code: number | null;
  output: string;
}

/**
 * The drift check (S6): would `drizzle-kit generate` create a migration for this schema file against this
 * migrations folder? It runs on a COPY of the folder, so a failing check never leaves a file behind.
 */
export async function pendingMigrations(
  schema: string = spikeSchema,
  migrations: string = spikeMigrations,
): Promise<PendingCheck> {
  const scratch = makeScratchFolder();
  try {
    const out = path.join(scratch.dir, "drizzle");
    cpSync(migrations, out, { recursive: true });
    const before = listFiles(out);
    const config = writeConfig(scratch.dir, { schema, out });
    const result = await runKit(["generate", "--config", config]);
    const pending = listFiles(out).filter((file) => !before.includes(file));
    return { pending, code: result.code, output: result.output };
  } finally {
    scratch.remove();
  }
}
