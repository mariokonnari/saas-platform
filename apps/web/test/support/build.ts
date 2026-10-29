import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// Builds apps/web with the real vite.config.ts into a throwaway folder and returns what came out. Used by
// the tests that prove something is NOT in the production build (the spike page now, the /design page in
// step d3). Each proof has a control that builds with the entry added, and must find it.

export const webRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface BuildOutput {
  /** Paths relative to the output folder, with forward slashes. */
  files: string[];
  /** The text of every file in the output. */
  contents: Map<string, string>;
}

/**
 * `extraInputs` are HTML files (relative to apps/web) added to the build input. The default is the config's
 * own input: index.html only. The result never depends on the machine: only content and names are used.
 */
export async function buildWeb(extraInputs: readonly string[] = []): Promise<BuildOutput> {
  const outDir = mkdtempSync(path.join(tmpdir(), "saas-web-build-"));
  try {
    await build({
      root: webRoot,
      configFile: path.join(webRoot, "vite.config.ts"),
      logLevel: "silent",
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
    const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(outDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .sort();
    const contents = new Map(
      files.map((file) => [file, readFileSync(path.join(outDir, file), "utf8")] as const),
    );
    return { files, contents };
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
