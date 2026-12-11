import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  createWriteStream,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

// The image holds no secret (going-public stop 4; ADR 0016's amendment of 2026-12-07, "Stop 4's image test proves the image holds no
// secret"; the owner's Q1 = A, note N444). Three checks, on the image exactly as it would be pushed:
//
//   1. Its environment: every variable the image sets is on a fixed allow-list of names. Every secret comes from the host at run time.
//   2. Its file names, in EVERY layer: no file whose name says it holds credentials (.env, a private key, .npmrc, .git, ...). A file
//      deleted in a later layer is still in the image's layers, and still published, so the layers are read, not the final file system.
//   3. Its contents, in every layer, through the same pinned Gitleaks as CI (ADR 0017), with deploy/gitleaks-image.toml: the repository's
//      configuration (the default rules and our URL rule), with no entry of its own since option A (N445 (10)). Redacted, no network, no
//      report.
//
// A control runs first: a derived image with a planted key, a password inside a URL, a .env and an environment name, all deleted or set
// in layers above the real image, must fail all three checks by name. A scan that sees nothing would otherwise look clean.
//
// Gitleaks reads a layer only when it is a plain .tar file (a gzip blob without an extension is skipped as binary, found in stop 4), so
// the layers of `docker save` are unpacked first, by the small tar reader below (no dependency, the same on Linux and Windows).
// Binary files (the Node and Caddy executables, shared libraries) are skipped by Gitleaks; a secret of ours would be text.
// NEVER run Gitleaks here at debug or trace level: those levels print the text segments it decodes, unredacted (seen in stop 4).
//
// FAIL CLOSED (the owner's option A, stop 4, note N445). Gitleaks logs `ERR` for a file it cannot read, skips it, and still exits 0
// with "no leaks found" (probed in stop 4), so its exit code is not enough:
//   - every ERR, WRN, FTL (and DBG or TRC, which must never appear) line fails the scan; the only ERR excused is one on an entry with
//     no data, decided from the entry's tar header type (a symlink; a hardlink only when its target is a regular file of the same
//     layer), or on a regular file that was also copied as text (below), never from a list of paths;
//   - every regular file whose NAME says compressed but whose first bytes are not that format (Debian's dpkg keeps a text file named
//     builtins.7.gz) is copied to as-text/layer-NN/<name>.txt with every dot of the name turned into _, which Gitleaks reads as text
//     (it picks a decompressor when a path merely CONTAINS .gz, seen in stop 4, so the copy's name must hold none). A copy made when
//     not needed only scans a file twice; a copy missed leaves Gitleaks's ERR on that file unexcused, and the scan fails;
//   - the tar reader fails when an entry runs past the end of its file or the archive has no end block, and every blob of the saved
//     image is checked against its sha256 digest before it is read.

/** The same Gitleaks as the CI job secret-scan (a test holds them equal). */
export const GITLEAKS_IMAGE =
  "ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f";

/**
 * The names the image may set in its environment: Debian's PATH, and the Dockerfile's (where things listen, production mode, Caddy's
 * folders). None is a secret. A new name fails the check until it is added here, in a reviewed change. Since stop 4's option A the
 * image is Debian slim with the node binary only, so the Node image's NODE_VERSION and YARN_VERSION are gone.
 */
export const IMAGE_ENV_NAMES = [
  "PATH",
  "NODE_ENV",
  "PORT",
  "API_HOST",
  "API_PORT",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
] as const;

/** The image's environment entries (`NAME=value`) that are not on the allow-list, by NAME only: a value is never printed. */
export function imageEnvProblems(entries: readonly string[]): string[] {
  const allowed = new Set<string>(IMAGE_ENV_NAMES);
  const problems: string[] = [];
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals <= 0) {
      problems.push("an environment entry without a name");
      continue;
    }
    const name = entry.slice(0, equals);
    if (!allowed.has(name)) problems.push(`the image sets ${name}, which is not on the allow-list`);
  }
  return problems;
}

/** File names that hold credentials by convention. Each is matched on the path inside a layer, without a leading slash. */
export const FORBIDDEN_FILE_RULES: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  { reason: "an environment file", pattern: /(^|\/)\.env($|\.[^/]+$)/ },
  { reason: "a private key or certificate store", pattern: /\.(pem|key|p12|pfx|jks|kdbx)$/i },
  { reason: "an SSH key", pattern: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/ },
  { reason: "an SSH folder", pattern: /(^|\/)\.ssh(\/|$)/ },
  {
    reason: "a package manager or network credential file",
    pattern: /(^|\/)(\.npmrc|\.yarnrc|\.yarnrc\.yml|\.netrc|\.pgpass|\.git-credentials)$/,
  },
  { reason: "a git folder", pattern: /(^|\/)\.git(\/|$)/ },
  {
    reason: "a cloud or registry credential file",
    pattern: /(^|\/)(\.aws\/credentials|\.docker\/config\.json)$/,
  },
  { reason: "the operator's secrets folder", pattern: /(^|\/)\.saas-secrets(\/|$)/ },
  { reason: "a shell or REPL history", pattern: /(^|\/)\.(bash|psql|node_repl|python)_history$/ },
];

/**
 * The one exemption, each by its exact path AND an empty size: npm, bundled in the Node base image, ships an EMPTY `.npmrc` (read in
 * stop 4: 0 bytes). The day it holds anything, the check fails again.
 */
export const FORBIDDEN_FILE_EXEMPTIONS: ReadonlyArray<{ path: string; size: 0; reason: string }> = [
  {
    path: "usr/local/lib/node_modules/npm/.npmrc",
    size: 0,
    reason: "npm's own empty .npmrc, from the Node base image",
  },
];

export interface LayerEntry {
  layer: number;
  name: string;
  size: number;
  /** The tar header's type: "0" a regular file, "1" a hardlink, "2" a symlink, "5" a folder, ... */
  type: string;
  /** A link's target, from the header ("" for anything else). */
  linkname: string;
  /** True when the file was also copied to as-text/ (its name says compressed, its bytes do not). */
  asText: boolean;
}

/** Every file whose name says it holds credentials, with its layer and the reason; never its content. */
export function forbiddenFileProblems(
  entries: ReadonlyArray<Pick<LayerEntry, "layer" | "name" | "size">>,
): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    const name = entry.name.replace(/^\.?\//, "");
    const rule = FORBIDDEN_FILE_RULES.find(({ pattern }) => pattern.test(name));
    if (rule === undefined) continue;
    const exempt = FORBIDDEN_FILE_EXEMPTIONS.some(
      (exemption) => exemption.path === name && exemption.size === entry.size,
    );
    if (!exempt) problems.push(`layer ${entry.layer} holds ${name} (${rule.reason})`);
  }
  return problems;
}

/**
 * Package managers, which nothing in production runs (going-public stop 4, the owner's option A, note N445): the Node image ships npm
 * (with its own dependencies, minimatch 10.2.5 among them), npx, corepack and yarn. The image that runs is Debian slim with the node
 * binary only, so none of them may appear in ANY layer, deleted or not: a file deleted in a later layer is still published.
 */
export const PACKAGE_MANAGER_RULES: ReadonlyArray<{ tool: string; pattern: RegExp }> = [
  { tool: "npm", pattern: /(^|\/)node_modules\/npm(\/|$)/ },
  { tool: "npm", pattern: /(^|\/)bin\/(npm|npx)$/ },
  { tool: "corepack", pattern: /(^|\/)node_modules\/corepack(\/|$)/ },
  { tool: "corepack", pattern: /(^|\/)bin\/corepack$/ },
  {
    tool: "yarn",
    pattern: /(^|\/)node_modules\/yarn(\/|$)|(^|\/)bin\/(yarn|yarnpkg)$|(^|\/)opt\/yarn-/,
  },
  { tool: "pnpm", pattern: /(^|\/)node_modules\/pnpm(\/|$)|(^|\/)bin\/(pnpm|pnpx)$/ },
];

/** Each package manager found, once per tool and layer, with the first path that shows it. An empty listing fails: nothing was read. */
export function packageManagerProblems(
  entries: ReadonlyArray<Pick<LayerEntry, "layer" | "name">>,
): string[] {
  if (entries.length === 0) return ["no layer listing: the image's layers were not read"];
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const name = entry.name.replace(/^\.?\//, "");
    for (const { tool, pattern } of PACKAGE_MANAGER_RULES) {
      const key = `${entry.layer}:${tool}`;
      if (pattern.test(name) && !seen.has(key))
        seen.set(key, `layer ${entry.layer} holds ${tool} (${name})`);
    }
  }
  return [...seen.values()];
}

/** Below this many bytes of text, Gitleaks did not read inside the layers (the first try read 19.9 KB of a 28.6 MB image). */
export const MIN_SCANNED_BYTES = 10_000_000;

export type Excuse = "symlink" | "hardlink" | "copied as text";

export interface GitleaksVerdict {
  findings: Array<{ rule: string; file: string }>;
  scannedBytes: number | undefined;
  problems: string[];
  /** The ERR lines excused, each with the reason its entry's header gave. */
  excused: Array<{ file: string; why: Excuse }>;
}

const REGULAR_TYPES = new Set(["0", "7"]);

/**
 * Why an ERR on this file may be excused, from the entries the tar reader listed, or undefined: a symlink has no data; a hardlink has
 * none either, and its target is scanned when it is a regular file of the same layer; a regular file copied as text is scanned there.
 * The file is Gitleaks's path, `/scan/layer-NN.tar!<entry>`; anything else (the config, a copy, a file inside a nested archive) has
 * no excuse.
 */
export function excuseFor(file: string, entries: readonly LayerEntry[]): Excuse | undefined {
  const match = /^\/scan\/layer-(\d{2})\.tar!(.+)$/.exec(file);
  if (!match) return undefined;
  const clean = (name: string) => name.replace(/^\.?\//, "");
  const layer = Number(match[1]);
  const name = clean(match[2]!);
  const entry = entries.find((one) => one.layer === layer && clean(one.name) === name);
  if (entry === undefined) return undefined;
  if (entry.type === "2") return "symlink";
  if (entry.type === "1") {
    const target = clean(entry.linkname);
    const scanned = entries.some(
      (one) => one.layer === layer && REGULAR_TYPES.has(one.type) && clean(one.name) === target,
    );
    return scanned ? "hardlink" : undefined;
  }
  if (REGULAR_TYPES.has(entry.type) && entry.asText) return "copied as text";
  return undefined;
}

/**
 * Reads Gitleaks's verbose, redacted output. Clean means exit 0, "no leaks found", no finding, at least MIN_SCANNED_BYTES read, and
 * no log line above INF except an ERR that `excuseFor` excuses. A finding is reported by its rule and file only (the output is
 * redacted, and the problems never quote a match); a log line is reported by its level and path, never its text.
 */
export function judgeGitleaks(
  run: { code: number; out: string },
  entries: readonly LayerEntry[] = [],
  minBytes = MIN_SCANNED_BYTES,
): GitleaksVerdict {
  const excused: Array<{ file: string; why: Excuse }> = [];
  const logProblems: string[] = [];
  let leaksFound: number | undefined;
  for (const line of run.out.split("\n")) {
    // Any level token anywhere on the line counts, whatever the line's shape: a format we do not know fails, it does not pass.
    const level = /(?:^|\s)(ERR|WRN|FTL|PNC|DBG|TRC)(?:\s|$)/.exec(line)?.[1];
    if (level === undefined) continue;
    const leaks = /(?:^|\s)WRN\s+leaks found: (\d+)\s*$/.exec(line);
    if (leaks) {
      leaksFound = Number(leaks[1]);
      continue;
    }
    const pathMatch = /(?:^|\s)path=(?:"((?:[^"\\]|\\.)*)"|(\S+))/.exec(line);
    const file = pathMatch ? (pathMatch[1] ?? pathMatch[2])! : undefined;
    if (level === "ERR" && file !== undefined) {
      const why = excuseFor(file, entries);
      if (why !== undefined) {
        excused.push({ file, why });
        continue;
      }
    }
    logProblems.push(
      file === undefined
        ? `Gitleaks logged ${level} (no path): it did not read everything it was given`
        : `Gitleaks logged ${level} for ${file}: it could not read it, and nothing else scans it`,
    );
  }
  const findings: Array<{ rule: string; file: string }> = [];
  let rule: string | undefined;
  for (const line of run.out.split("\n")) {
    const ruleMatch = /^RuleID:\s+(\S+)/.exec(line);
    if (ruleMatch) rule = ruleMatch[1];
    const fileMatch = /^File:\s+(.+)$/.exec(line);
    if (fileMatch && rule !== undefined) {
      findings.push({ rule, file: fileMatch[1]!.trim() });
      rule = undefined;
    }
  }
  const scanned = /scanned ~(\d+) bytes/.exec(run.out);
  const scannedBytes = scanned ? Number(scanned[1]) : undefined;
  const problems: string[] = [];
  if (scannedBytes === undefined) problems.push("Gitleaks reported no scanned size");
  else if (scannedBytes < minBytes) {
    problems.push(
      `Gitleaks read only ${scannedBytes} bytes, under ${minBytes}: it did not read inside the layers`,
    );
  }
  for (const finding of findings) problems.push(`Gitleaks: ${finding.rule} in ${finding.file}`);
  if (run.code === 0 && !run.out.includes("no leaks found"))
    problems.push("Gitleaks exited 0 without saying no leaks were found");
  if (run.code === 1 && findings.length === 0)
    problems.push("Gitleaks exited 1 and listed no finding");
  if (run.code !== 0 && run.code !== 1) problems.push(`Gitleaks exited ${run.code}`);
  if (leaksFound !== undefined && leaksFound !== findings.length)
    problems.push(`Gitleaks counted ${leaksFound} leaks but listed ${findings.length}`);
  problems.push(...logProblems);
  return { findings, scannedBytes, problems, excused };
}

// --- the tar reader -----------------------------------------------------------------------------------------------------------------

export interface TarEntry {
  name: string;
  type: string;
  /** A link's target ("" for anything else). */
  linkname: string;
  /** Where the entry's data starts in the file. */
  offset: number;
  size: number;
}

const BLOCK = 512;
const text = (block: Buffer, from: number, to: number) =>
  block
    .subarray(from, to)
    .toString("utf8")
    .replace(/\0[\s\S]*$/, "");

/**
 * Every entry of an uncompressed tar file: ustar names with their prefix, GNU long names (type L) and pax `path` records (type x).
 * Reads headers only, and skips the data, so a layer of hundreds of megabytes costs a few reads. Fails closed: a bad size, an entry
 * whose data runs past the end of the file, or no end block (a tar cut short, or not a tar at all) throws.
 */
export function tarEntries(file: string): TarEntry[] {
  const entries: TarEntry[] = [];
  const fd = openSync(file, "r");
  const total = statSync(file).size;
  const header = Buffer.alloc(BLOCK);
  let offset = 0;
  let ended = false;
  let longName: string | undefined;
  let paxPath: string | undefined;
  let paxLinkpath: string | undefined;
  try {
    while (offset + BLOCK <= total) {
      readSync(fd, header, 0, BLOCK, offset);
      if (header.every((byte) => byte === 0)) {
        ended = true;
        break;
      }
      const sizeField = text(header, 124, 136).trim();
      const size = sizeField === "" ? 0 : parseInt(sizeField, 8);
      if (!Number.isFinite(size) || size < 0)
        throw new Error(`a tar header with a bad size at ${offset}`);
      const type = text(header, 156, 157) || "0";
      const ustar = header.subarray(257, 262).toString("latin1") === "ustar";
      const prefix = ustar ? text(header, 345, 500) : "";
      const dataOffset = offset + BLOCK;
      if (dataOffset + size > total)
        throw new Error(`an entry at ${offset} runs past the end of the file (${total} bytes)`);
      if (type === "L" || type === "K" || type === "x") {
        const data = Buffer.alloc(size);
        readSync(fd, data, 0, size, dataOffset);
        if (type === "L") longName = data.toString("utf8").replace(/\0[\s\S]*$/, "");
        else if (type === "K") paxLinkpath = data.toString("utf8").replace(/\0[\s\S]*$/, "");
        else {
          const records = data.toString("utf8");
          const record = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(records);
          if (record) paxPath = record[1];
          const link = /(?:^|\n)\d+ linkpath=([^\n]*)\n/.exec(records);
          if (link) paxLinkpath = link[1];
        }
      } else {
        const own = prefix === "" ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`;
        entries.push({
          name: paxPath ?? longName ?? own,
          type,
          linkname: paxLinkpath ?? text(header, 157, 257),
          offset: dataOffset,
          size,
        });
        paxPath = undefined;
        paxLinkpath = undefined;
        longName = undefined;
      }
      offset = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    }
  } finally {
    closeSync(fd);
  }
  if (!ended) throw new Error(`no end block in ${total} bytes: the tar is cut short, or not a tar`);
  return entries;
}

function readEntry(file: string, entry: TarEntry): Buffer {
  const fd = openSync(file, "r");
  try {
    const data = Buffer.alloc(entry.size);
    readSync(fd, data, 0, entry.size, entry.offset);
    return data;
  } finally {
    closeSync(fd);
  }
}

/**
 * File names Gitleaks opens as compressed or archived, each with the first bytes that format starts with. A file with such a name and
 * other bytes is copied as text (see the top of this file). A format with no magic number (brotli) is always copied: a copy made when
 * not needed only scans a file twice. A name this list misses still fails closed: Gitleaks's ERR on it has no excuse.
 */
export const COMPRESSED_NAMES: ReadonlyArray<{
  format: string;
  pattern: RegExp;
  matches: (head: Buffer) => boolean;
}> = [
  { format: "gzip", pattern: /\.(gz|tgz)$/i, matches: (h) => h[0] === 0x1f && h[1] === 0x8b },
  {
    format: "bzip2",
    pattern: /\.(bz2|tbz2?)$/i,
    matches: (h) => h.subarray(0, 3).toString("latin1") === "BZh",
  },
  {
    format: "xz",
    pattern: /\.(xz|txz)$/i,
    matches: (h) => h.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])),
  },
  {
    format: "zstd",
    pattern: /\.(zst|tzst)$/i,
    matches: (h) => h.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])),
  },
  {
    format: "lz4",
    pattern: /\.(lz4|tlz4)$/i,
    matches: (h) => h.subarray(0, 4).equals(Buffer.from([0x04, 0x22, 0x4d, 0x18])),
  },
  {
    format: "lzip",
    pattern: /\.lz$/i,
    matches: (h) => h.subarray(0, 4).toString("latin1") === "LZIP",
  },
  {
    format: "snappy",
    pattern: /\.(sz|tsz)$/i,
    matches: (h) =>
      h
        .subarray(0, 10)
        .equals(Buffer.from([0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59])),
  },
  {
    format: "zlib",
    pattern: /\.zz$/i,
    matches: (h) => h.length >= 2 && (h[0]! & 0x0f) === 8 && (h[0]! * 256 + h[1]!) % 31 === 0,
  },
  { format: "brotli", pattern: /\.(br|tbr)$/i, matches: () => false },
  {
    format: "zip",
    pattern: /\.zip$/i,
    matches: (h) => h[0] === 0x50 && h[1] === 0x4b && [0x03, 0x05, 0x07].includes(h[2]!),
  },
  {
    format: "7z",
    pattern: /\.7z$/i,
    matches: (h) => h.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])),
  },
  {
    format: "rar",
    pattern: /\.rar$/i,
    matches: (h) => h.subarray(0, 6).toString("latin1") === "Rar!\x1a\x07",
  },
  {
    format: "tar",
    pattern: /\.tar$/i,
    matches: (h) => h.subarray(257, 262).toString("latin1") === "ustar",
  },
];

/** True when the name says compressed or archived and the first bytes say otherwise. */
export function misnamedCompressed(name: string, head: Buffer): boolean {
  const format = COMPRESSED_NAMES.find(({ pattern }) => pattern.test(name));
  return format !== undefined && !format.matches(head);
}

/**
 * Where a layer entry's copy as text goes, relative to the unpacked folder: `as-text/layer-NN/<name>.txt`, every dot of the name
 * turned into `_` (Gitleaks opens any path that CONTAINS `.gz` and the like as compressed, seen in stop 4). An unsafe name (absolute,
 * `..`, a backslash) throws, so a copy cannot leave the folder.
 */
export function asTextPath(layer: number, name: string): string {
  const relative = name.replace(/^\.\//, "");
  const parts = relative.split("/");
  if (relative.startsWith("/") || parts.some((part) => part === ".." || part.includes("\\")))
    throw new Error(`a layer entry with an unsafe name: ${JSON.stringify(name)}`);
  return `as-text/layer-${String(layer).padStart(2, "0")}/${relative.replace(/\./g, "_")}.txt`;
}

/** The sha256 of a range of a file, streamed. */
async function sha256Of(file: string, offset: number, size: number): Promise<string> {
  const hash = createHash("sha256");
  if (size > 0)
    await pipeline(createReadStream(file, { start: offset, end: offset + size - 1 }), hash);
  else hash.end();
  return hash.digest("hex");
}

/** A blob of the saved image, refused unless its name is `blobs/sha256/<digest>` and its bytes hash to that digest. */
async function verifiedBlob(
  saved: string,
  outer: Map<string, TarEntry>,
  name: string,
  what: string,
): Promise<TarEntry> {
  const digest = /^blobs\/sha256\/([0-9a-f]{64})$/.exec(name)?.[1];
  if (digest === undefined)
    throw new Error(`${what} is not named by a sha256 digest: ${JSON.stringify(name)}`);
  const blob = outer.get(name);
  if (blob === undefined) throw new Error(`the saved image has no blob for ${what}`);
  if ((await sha256Of(saved, blob.offset, blob.size)) !== digest)
    throw new Error(`${what} does not match its sha256 digest`);
  return blob;
}

/**
 * Unpacks a `docker save` tarball: its config (the environment and the build history, as JSON) and each layer as a plain .tar, into
 * `outDir`, and lists every file of every layer. Every blob is checked against its digest first. A gzip layer is decompressed; an
 * uncompressed one is copied. A regular file whose name says compressed and whose bytes do not is also copied to
 * `as-text/layer-NN/<name>.txt`.
 */
export async function unpackSavedImage(saved: string, outDir: string): Promise<LayerEntry[]> {
  const outer = new Map(tarEntries(saved).map((entry) => [entry.name, entry]));
  const manifestEntry = outer.get("manifest.json");
  if (manifestEntry === undefined) throw new Error("the saved image has no manifest.json");
  const manifest = JSON.parse(readEntry(saved, manifestEntry).toString("utf8")) as Array<{
    Config: string;
    Layers: string[];
  }>;
  if (manifest.length !== 1)
    throw new Error(`the saved image holds ${manifest.length} images, expected 1`);
  const [image] = manifest;
  const config = await verifiedBlob(saved, outer, image!.Config, "the config");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "config.json"), readEntry(saved, config));
  const listed: LayerEntry[] = [];
  let index = 0;
  for (const layerName of image!.Layers) {
    index += 1;
    const number = String(index).padStart(2, "0");
    const layer = await verifiedBlob(saved, outer, layerName, `layer ${index}`);
    const target = path.join(outDir, `layer-${number}.tar`);
    const head = readEntry(saved, { ...layer, size: Math.min(2, layer.size) });
    const source = createReadStream(saved, {
      start: layer.offset,
      end: layer.offset + layer.size - 1,
    });
    if (head[0] === 0x1f && head[1] === 0x8b)
      await pipeline(source, createGunzip(), createWriteStream(target));
    else await pipeline(source, createWriteStream(target));
    for (const entry of tarEntries(target)) {
      let asText = false;
      if (
        REGULAR_TYPES.has(entry.type) &&
        COMPRESSED_NAMES.some(({ pattern }) => pattern.test(entry.name))
      ) {
        const first = readEntry(target, { ...entry, size: Math.min(512, entry.size) });
        if (misnamedCompressed(entry.name, first)) {
          const copy = path.join(outDir, ...asTextPath(index, entry.name).split("/"));
          // Two names that map to one copy would leave one of them unscanned yet excused: refuse instead.
          if (existsSync(copy))
            throw new Error(`two entries of layer ${index} map to one copy as text: ${entry.name}`);
          mkdirSync(path.dirname(copy), { recursive: true });
          writeFileSync(copy, readEntry(target, entry));
          asText = true;
        }
      }
      listed.push({
        layer: index,
        name: entry.name,
        size: entry.size,
        type: entry.type,
        linkname: entry.linkname,
        asText,
      });
    }
  }
  return listed;
}

// --- the runner ---------------------------------------------------------------------------------------------------------------------

interface Result {
  code: number;
  out: string;
}

function run(file: string, args: readonly string[], cwd: string): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.once("error", (error) => resolve({ code: -1, out: `${out}${String(error)}` }));
    child.once("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

export interface ScanResult {
  problems: string[];
  findings: Array<{ rule: string; file: string }>;
  detail: string;
  /** Gitleaks's redacted output, for a failure. Never holds a matched value. */
  output: string;
  /** The ERR lines excused by their entry's header (see excuseFor). */
  excused: Array<{ file: string; why: Excuse }>;
  /** Every entry of every layer, as the tar reader listed them (empty when the image could not be read). */
  entries: LayerEntry[];
}

/**
 * The `docker run` arguments of the scan: no network, no capability, no new privilege, the layers and both configurations read-only;
 * every layer read (`--max-archive-depth 2`: the layer's tar, and an archive inside it), the output redacted in full and verbose (each
 * finding's rule and file, never its value), at info level: debug and trace print decoded text unredacted.
 */
export function gitleaksArgs(layersDir: string, root: string): string[] {
  return [
    "run",
    "--rm",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "-v",
    `${layersDir}:/scan:ro`,
    "-v",
    `${path.join(root, ".gitleaks.toml")}:/config/gitleaks.toml:ro`,
    "-v",
    `${path.join(root, "deploy", "gitleaks-image.toml")}:/config/image.toml:ro`,
    GITLEAKS_IMAGE,
    "dir",
    "/scan",
    "--max-archive-depth",
    "2",
    "--config",
    "/config/image.toml",
    "--redact",
    "--verbose",
    "--no-banner",
    "--no-color",
    "--log-level",
    "info",
  ];
}

/** The three checks on one image, in a scratch folder of its own (removed by the caller). */
export async function scanImage(image: string, root: string, scratch: string): Promise<ScanResult> {
  mkdirSync(scratch, { recursive: true });
  const problems: string[] = [];
  const env = await run("docker", ["image", "inspect", "-f", "{{json .Config.Env}}", image], root);
  const failed = (problem: string, output: string): ScanResult => ({
    problems: [problem],
    findings: [],
    detail: "",
    output,
    excused: [],
    entries: [],
  });
  if (env.code !== 0) return failed(`docker image inspect exited ${env.code}`, env.out);
  problems.push(...imageEnvProblems(JSON.parse(env.out.trim()) as string[]));

  const saved = path.join(scratch, "image.tar");
  const save = await run("docker", ["save", "-o", saved, image], root);
  if (save.code !== 0) return failed(`docker save exited ${save.code}`, save.out);
  const layersDir = path.join(scratch, "layers");
  let entries: LayerEntry[];
  try {
    entries = await unpackSavedImage(saved, layersDir);
  } catch (error) {
    // Our own messages (a digest, a tar structure, a name), never file contents: the scan fails and says why.
    return failed(`the saved image could not be read: ${(error as Error).message}`, "");
  }
  problems.push(...forbiddenFileProblems(entries));

  const scan = await run("docker", gitleaksArgs(layersDir, root), root);
  const verdict = judgeGitleaks(scan, entries);
  problems.push(...verdict.problems);
  const layers = new Set(entries.map((entry) => entry.layer)).size;
  const count = (why: Excuse) => verdict.excused.filter((one) => one.why === why).length;
  const copies = entries.filter((entry) => entry.asText).length;
  return {
    problems,
    findings: verdict.findings,
    detail:
      `${layers} layers, ${entries.length} files, ${verdict.scannedBytes ?? 0} bytes of text read by Gitleaks; ` +
      `${copies} file(s) copied as text; ERR excused: ${count("symlink")} symlink(s), ${count("hardlink")} hardlink(s), ` +
      `${count("copied as text")} copied as text`,
    output: scan.out,
    excused: verdict.excused,
    entries,
  };
}

/** Planted values for the control, made now (CLAUDE.md rule 15): a key only a default rule catches, a password only our URL rule does. */
export interface Planted {
  awsKey: string;
  password: string;
  url: string;
}

export function plantedValues(): Planted {
  const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const awsKey = `AKIA${Array.from({ length: 16 }, () => base32[randomInt(base32.length)]).join("")}`;
  const password = randomBytes(32).toString("base64url");
  const url = `postgres://planted_${randomBytes(4).toString("hex")}:${password}@db-${randomBytes(4).toString("hex")}.planted.invalid:5432/app`;
  return { awsKey, password, url };
}

/** The environment name the control's image sets, which the allow-list does not hold. */
export const PLANTED_ENV_NAME = "SAAS_PLANTED_SETTING";

/** Where the copy of the planted text-named-.gz file is scanned. */
const PLANTED_COPY = /^\/scan\/as-text\/layer-\d{2}\/tmp\/planted\/notes_gz\.txt$/;

/**
 * What the control's scan must show: every plant caught by name (the key, the URL password, the key inside a text file named .gz,
 * found through its copy; the .env; the environment name), the planted .gz symlink's and text file's ERR excused by their headers,
 * no other problem, and no planted value in the output. Returns the problems of the CONTROL (an empty list means the scanner works).
 */
export function plantedControlProblems(result: ScanResult, planted: Planted): string[] {
  const problems: string[] = [];
  const caught = (rule: string) =>
    result.findings.some(
      (finding) => finding.rule === rule && finding.file.endsWith("!tmp/planted/settings.txt"),
    );
  if (!caught("aws-access-token")) problems.push("the planted key (a default rule) was not found");
  if (!caught("url-credentials"))
    problems.push("the planted password inside a URL (our rule) was not found");
  if (
    !result.findings.some(
      (finding) => finding.rule === "aws-access-token" && PLANTED_COPY.test(finding.file),
    )
  )
    problems.push(
      "the planted key in a text file named .gz was not found (through its copy as text)",
    );
  if (
    !result.problems.some((problem) => problem.includes("tmp/planted/.env (an environment file)"))
  )
    problems.push("the planted .env was not found");
  if (!result.problems.some((problem) => problem.includes(`the image sets ${PLANTED_ENV_NAME}`)))
    problems.push("the planted environment name was not found");
  const excused = (why: Excuse, name: string) =>
    result.excused.some((one) => one.why === why && one.file.endsWith(`!tmp/planted/${name}`));
  if (!excused("symlink", "link.gz"))
    problems.push("the planted .gz symlink's ERR was not excused as a symlink");
  if (!excused("copied as text", "notes.gz"))
    problems.push("the planted text file named .gz was not excused as copied as text");
  const explained = (problem: string) =>
    problem.startsWith(`the image sets ${PLANTED_ENV_NAME},`) ||
    problem.endsWith("holds tmp/planted/.env (an environment file)") ||
    /^Gitleaks: (aws-access-token|url-credentials) in \/scan\/layer-\d{2}\.tar!tmp\/planted\/settings\.txt$/.test(
      problem,
    ) ||
    PLANTED_COPY.test(/^Gitleaks: aws-access-token in (.+)$/.exec(problem)?.[1] ?? "");
  for (const problem of result.problems.filter((one) => !explained(one)))
    problems.push(`a problem the plants do not explain: ${problem}`);
  const everything = `${result.output}\n${result.problems.join("\n")}\n${result.detail}`;
  if (everything.includes(planted.awsKey) || everything.includes(planted.password))
    problems.push("a planted value appears in the output: the scan is not redacted");
  return problems;
}

/**
 * The control's image: the real image, plus a layer with the planted files that the next layer deletes, plus a planted environment
 * name. Built from a folder of its own; the planted values exist only in that folder and in the throwaway image.
 */
export async function buildPlantedImage(
  base: string,
  tag: string,
  folder: string,
  planted: Planted,
  root: string,
): Promise<Result> {
  mkdirSync(path.join(folder, "planted"), { recursive: true });
  writeFileSync(
    path.join(folder, "planted", "settings.txt"),
    `aws_access_key_id = ${planted.awsKey}\nDATABASE=${planted.url}\n`,
  );
  writeFileSync(path.join(folder, "planted", ".env"), "PLANTED=1\n");
  // Plain text under a compressed name: Gitleaks cannot open it as gzip, so only its copy as text can find the key.
  writeFileSync(
    path.join(folder, "planted", "notes.gz"),
    `aws_access_key_id = ${planted.awsKey}\n`,
  );
  writeFileSync(
    path.join(folder, "Dockerfile"),
    [
      "ARG BASE",
      "FROM ${BASE}",
      `ENV ${PLANTED_ENV_NAME}=planted`,
      "COPY --chown=node planted/ /tmp/planted/",
      // A symlink under a compressed name: no data, so Gitleaks's ERR on it is excused by its header type, as for Debian's own.
      "RUN ln -s settings.txt /tmp/planted/link.gz",
      "RUN rm -r /tmp/planted",
      "",
    ].join("\n"),
  );
  return run("docker", ["build", "-q", "--build-arg", `BASE=${base}`, "-t", tag, folder], root);
}

export const SECRET_SCAN_CASES = [
  "secrets: the scan finds what is planted (a default rule, the URL rule, a .env, an environment name, in a deleted layer)",
  "secrets: the image holds none (every layer's files and contents, and its environment)",
  "image: no package manager in any layer (npm, npx, corepack, yarn, pnpm)",
] as const;

/**
 * The control, then the real image, then the real image's layer listing against the package managers. Each case is reported through
 * `record`, as the image check does. Returns true when all three pass.
 */
export async function secretScanCases(
  image: string,
  root: string,
  scratch: string,
  record: (label: string, problems: readonly string[], detail: string, output?: string) => void,
): Promise<boolean> {
  const [controlLabel, realLabel, toolsLabel] = SECRET_SCAN_CASES;
  const planted = plantedValues();
  const plantedTag = `saas-platform:planted-${randomBytes(4).toString("hex")}`;
  let controlOk = false;
  try {
    const build = await buildPlantedImage(
      image,
      plantedTag,
      path.join(scratch, "planted-build"),
      planted,
      root,
    );
    if (build.code !== 0) {
      record(controlLabel, [`the planted image did not build (exit ${build.code})`], "", build.out);
    } else {
      const control = await scanImage(plantedTag, root, path.join(scratch, "planted-scan"));
      const problems = plantedControlProblems(control, planted);
      controlOk = problems.length === 0;
      record(
        controlLabel,
        problems,
        `caught: ${control.findings.map((finding) => finding.rule).join(", ")}; and ${control.problems.filter((problem) => !problem.startsWith("Gitleaks:")).length} name or environment problems (${control.detail})`,
        // The output is redacted; on a failure it shows what was and was not found.
        controlOk ? "" : control.output,
      );
    }
  } finally {
    await run("docker", ["image", "rm", "-f", plantedTag], root);
  }
  const real = await scanImage(image, root, path.join(scratch, "image-scan"));
  record(realLabel, real.problems, real.detail, real.problems.length === 0 ? "" : real.output);
  const tools = packageManagerProblems(real.entries);
  record(
    toolsLabel,
    tools,
    `${real.entries.length} entries in ${new Set(real.entries.map((entry) => entry.layer)).size} layers, none of npm, npx, corepack, yarn or pnpm`,
  );
  return controlOk && real.problems.length === 0 && tools.length === 0;
}
