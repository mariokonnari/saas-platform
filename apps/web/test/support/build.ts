import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// Builds apps/web with the real vite.config.ts into a throwaway folder and returns what came out. Used by
// the tests that prove something is NOT in the production build (the spike page, the /design page, any font
// that is not on the allowlist). Each proof has a control that adds the thing to the build and must find it.

export const webRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface BuildOutput {
  /** Paths relative to the output folder, with forward slashes. */
  files: string[];
  /** The text of every file in the output. Binary files are decoded too, so only use it for text. */
  contents: Map<string, string>;
  /** The sha256 (hex) of the bytes of every file in the output. */
  sha256: Map<string, string>;
  /** The first four bytes of every file in the output, as latin1 text: the "magic number" of its format. */
  magic: Map<string, string>;
}

export interface BuildOptions {
  /** HTML files (relative to apps/web) added to the build input. The default is index.html only. */
  extraInputs?: readonly string[];
  /** A folder copied into the output as is, the way Vite copies `public/`. A control puts a stray file there. */
  publicDir?: string;
}

/** Builds apps/web with the real vite.config.ts into `outDir`. */
export async function buildInto(
  outDir: string,
  { extraInputs = [], publicDir }: BuildOptions = {},
): Promise<void> {
  await build({
    root: webRoot,
    configFile: path.join(webRoot, "vite.config.ts"),
    logLevel: "silent",
    ...(publicDir === undefined ? {} : { publicDir }),
    build: {
      outDir,
      emptyOutDir: true,
      ...(extraInputs.length === 0
        ? {}
        : {
            rollupOptions: {
              input: Object.fromEntries(
                ["index.html", ...extraInputs].map((file) => [
                  path.basename(file, ".html"),
                  path.join(webRoot, file),
                ]),
              ),
            },
          }),
    },
  });
}

/** The result never depends on the machine: only content and names are used. */
export async function buildWeb(options: BuildOptions = {}): Promise<BuildOutput> {
  const outDir = mkdtempSync(path.join(tmpdir(), "saas-web-build-"));
  try {
    await buildInto(outDir, options);
    const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(outDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .sort();
    const bytes = new Map(
      files.map((file) => [file, readFileSync(path.join(outDir, file))] as const),
    );
    const contents = new Map(
      [...bytes].map(([file, data]) => [file, data.toString("utf8")] as const),
    );
    const sha256 = new Map(
      [...bytes].map(
        ([file, data]) => [file, createHash("sha256").update(data).digest("hex")] as const,
      ),
    );
    const magic = new Map(
      [...bytes].map(([file, data]) => [file, data.subarray(0, 4).toString("latin1")] as const),
    );
    return { files, contents, sha256, magic };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** The files whose name or text contains `needle`. */
export function filesContaining(output: BuildOutput, needle: string): string[] {
  return output.files.filter(
    (file) => file.includes(needle) || (output.contents.get(file) ?? "").includes(needle),
  );
}
