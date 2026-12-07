import { z } from "zod";

// Zod without its eval fast path (going-public stop 3, note N438). On the first object parse Zod 4 probes whether it may compile
// parsers with `Function("")`; under the production Content-Security-Policy (deploy/Caddyfile: script-src 'self', no 'unsafe-eval')
// the probe throws, Zod falls back to its interpreter, and the browser reports a `script-src eval` violation on every page load.
// `jitless` makes Zod skip the probe and use the interpreter from the start, so the policy stays strict and the page reports nothing.
// This module is the FIRST import of main.tsx, so it runs before any module that defines or parses a schema
// (test/zod-config.test.ts holds both).
z.config({ jitless: true });
