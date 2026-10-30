import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, preview } from "vite";
import { buildInto, webRoot, type BuildOptions } from "./build.js";

// Real servers of apps/web, for the tests that ask "what does this URL answer?". Both listen on a free port
// of 127.0.0.1 (the config's fixed port is overridden, so a running dev server does not collide).

export interface Served {
  /** For example http://127.0.0.1:41234 */
  origin: string;
  close(): Promise<void>;
}

const listening = { port: 0, strictPort: false, host: "127.0.0.1" };
const origin = (server: {
  httpServer: { address(): string | AddressInfo | null } | null;
}): string => {
  const address = server.httpServer?.address();
  if (address === null || address === undefined || typeof address === "string")
    throw new Error("the server is not listening on a port");
  return `http://127.0.0.1:${address.port}`;
};

/** The dev server (`vite`), with the real config and its plugins. */
export async function serveDev(): Promise<Served> {
  const server = await createServer({
    root: webRoot,
    configFile: path.join(webRoot, "vite.config.ts"),
    logLevel: "silent",
    clearScreen: false,
    server: { ...listening, hmr: false },
    // No dependency scan at start-up: the tests ask for HTML, not for bundled dependencies.
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  await server.listen();
  return { origin: origin(server), close: () => server.close() };
}

/**
 * A dev server with NO plugin and none of the app's configuration: only Vite itself. It shows what Vite does
 * by default with a request for /design.
 */
export async function serveBare(): Promise<Served> {
  const server = await createServer({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    clearScreen: false,
    plugins: [],
    server: { ...listening, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  await server.listen();
  return { origin: origin(server), close: () => server.close() };
}

/** `vite build` into a throwaway folder, then `vite preview` of it: what production would serve. */
export async function servePreview(options: BuildOptions = {}): Promise<Served> {
  const outDir = mkdtempSync(path.join(tmpdir(), "saas-web-preview-"));
  try {
    await buildInto(outDir, options);
    const server = await preview({
      root: webRoot,
      configFile: path.join(webRoot, "vite.config.ts"),
      logLevel: "silent",
      build: { outDir },
      preview: listening,
    });
    return {
      origin: origin(server),
      close: async () => {
        await server.close();
        rmSync(outDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
  }
}
