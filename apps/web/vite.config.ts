import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { apiProxyTarget, loadDevServerEnv, SPA_HEADERS, stripApiPrefix } from "./vite.env.js";

// The repository root, where the shared .env lives. Vite reads .env from the app folder by default.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig(({ mode }) => {
  // Only three variables are read (see vite.env.ts). Nothing is passed to the browser bundle: Vite
  // exposes only VITE_-prefixed variables to client code, and none is defined.
  const env = loadDevServerEnv(loadEnv(mode, repoRoot, ""));

  // ADR 0003: the browser must see one origin, so cookies stay same-site and no CORS is needed.
  // /api goes to the API with the prefix removed. `changeOrigin` stays off so the API sees the
  // browser's own Host and Origin, which the CSRF defence will compare (decided in the auth phase).
  const apiProxy = {
    "/api": { target: apiProxyTarget(env), changeOrigin: false, rewrite: stripApiPrefix },
  };

  // 127.0.0.1, not localhost: on Windows localhost can resolve to ::1 while the server listens on IPv4.
  // strictPort: if the port is taken, fail instead of silently moving to another one.
  // headers: Referrer-Policy no-referrer on everything the server sends (ADR 0013 D1 rule 2).
  const server = {
    host: "127.0.0.1",
    port: env.WEB_PORT,
    strictPort: true,
    headers: { ...SPA_HEADERS },
  };

  return {
    plugins: [react(), tailwindcss()],
    server: { ...server, proxy: apiProxy },
    preview: { ...server, proxy: apiProxy },
  };
});
