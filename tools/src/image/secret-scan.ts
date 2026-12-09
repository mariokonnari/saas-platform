import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import {
  closeSync,
  createReadStream,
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
//      configuration (the default rules and our URL rule) plus the image's own narrow entries. Redacted, no network, no report.
//
// A control runs first: a derived image with a planted key, a password inside a URL, a .env and an environment name, all deleted or set
// in layers above the real image, must fail all three checks by name. A scan that sees nothing would otherwise look clean.
//
// Gitleaks reads a layer only when it is a plain .tar file (a gzip blob without an extension is skipped as binary, found in stop 4), so
// the layers of `docker save` are unpacked first, by the small tar reader below (no dependency, the same on Linux and Windows).
// Binary files (the Node and Caddy executables, shared libraries) are skipped by Gitleaks; a secret of ours would be text.
// NEVER run Gitleaks here at debug or trace level: those levels print the text segments it decodes, unredacted (seen in stop 4).

/** The same Gitleaks as the CI job secret-scan (a test holds them equal). */
export const GITLEAKS_IMAGE =
  "ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f";

/**
 * The names the image may set in its environment: the Node base image's own three, and the Dockerfile's (where things listen,
 * production mode, Caddy's folders). None is a secret. A new name fails the check until it is added here, in a reviewed change.
 */
export const IMAGE_ENV_NAMES = [
  "PATH",
  "NODE_VERSION",
  "YARN_VERSION",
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
}

/** Every file whose name says it holds credentials, with its layer and the reason; never its content. */
export function forbiddenFileProblems(entries: readonly LayerEntry[]): string[] {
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

/** Below this many bytes of text, Gitleaks did not read inside the layers (the first try read 19.9 KB of a 28.6 MB image). */
export const MIN_SCANNED_BYTES = 10_000_000;

export interface GitleaksVerdict {
  findings: Array<{ rule: string; file: string }>;
  scannedBytes: number | undefined;
  problems: string[];
}

/**
 * Reads Gitleaks's verbose, redacted output. Clean means exit 0, "no leaks found", no finding, and at least MIN_SCANNED_BYTES read.
 * A finding is reported by its rule and file only (the output is redacted, and the problems never quote a match).
 */
export function judgeGitleaks(
  run: { code: number; out: string },
  minBytes = MIN_SCANNED_BYTES,
): GitleaksVerdict {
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
  return { findings, scannedBytes, problems };
}

// --- the tar reader -----------------------------------------------------------------------------------------------------------------

export interface TarEntry {
  name: string;
  type: string;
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
 * Reads headers only, and skips the data, so a layer of hundreds of megabytes costs a few reads.
 */
export function tarEntries(file: string): TarEntry[] {
  const entries: TarEntry[] = [];
  const fd = openSync(file, "r");
  const total = statSync(file).size;
  const header = Buffer.alloc(BLOCK);
  let offset = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  try {
    while (offset + BLOCK <= total) {
      readSync(fd, header, 0, BLOCK, offset);
      if (header.every((byte) => byte === 0)) break;
      const sizeField = text(header, 124, 136).trim();
      const size = sizeField === "" ? 0 : parseInt(sizeField, 8);
      if (!Number.isFinite(size) || size < 0)
        throw new Error(`a tar header with a bad size at ${offset}`);
      const type = text(header, 156, 157) || "0";
      const ustar = header.subarray(257, 262).toString("latin1") === "ustar";
      const prefix = ustar ? text(header, 345, 500) : "";
      const dataOffset = offset + BLOCK;
      if (type === "L" || type === "x") {
        const data = Buffer.alloc(size);
        readSync(fd, data, 0, size, dataOffset);
        if (type === "L") longName = data.toString("utf8").replace(/\0[\s\S]*$/, "");
        else {
          const record = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
          if (record) paxPath = record[1];
        }
      } else {
        const own = prefix === "" ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`;
        entries.push({ name: paxPath ?? longName ?? own, type, offset: dataOffset, size });
        paxPath = undefined;
        longName = undefined;
      }
      offset = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    }
  } finally {
    closeSync(fd);
  }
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
 * Unpacks a `docker save` tarball: its config (the environment and the build history, as JSON) and each layer as a plain .tar, into
 * `outDir`, and lists every file of every layer. A gzip layer is decompressed; an uncompressed one is copied.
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
  const config = outer.get(image!.Config);
  if (config === undefined) throw new Error("the saved image has no config blob");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "config.json"), readEntry(saved, config));
  const listed: LayerEntry[] = [];
  let index = 0;
  for (const layerName of image!.Layers) {
    index += 1;
    const layer = outer.get(layerName);
    if (layer === undefined) throw new Error(`the saved image has no blob for layer ${index}`);
    const target = path.join(outDir, `layer-${String(index).padStart(2, "0")}.tar`);
    const head = readEntry(saved, { ...layer, size: Math.min(2, layer.size) });
    const source = createReadStream(saved, {
      start: layer.offset,
      end: layer.offset + layer.size - 1,
    });
    if (head[0] === 0x1f && head[1] === 0x8b)
      await pipeline(source, createGunzip(), createWriteStream(target));
    else await pipeline(source, createWriteStream(target));
    for (const entry of tarEntries(target))
      listed.push({ layer: index, name: entry.name, size: entry.size });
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
  if (env.code !== 0)
    return {
      problems: [`docker image inspect exited ${env.code}`],
      findings: [],
      detail: "",
      output: env.out,
    };
  problems.push(...imageEnvProblems(JSON.parse(env.out.trim()) as string[]));

  const saved = path.join(scratch, "image.tar");
  const save = await run("docker", ["save", "-o", saved, image], root);
  if (save.code !== 0)
    return {
      problems: [`docker save exited ${save.code}`],
      findings: [],
      detail: "",
      output: save.out,
    };
  const layersDir = path.join(scratch, "layers");
  const entries = await unpackSavedImage(saved, layersDir);
  problems.push(...forbiddenFileProblems(entries));

  const scan = await run("docker", gitleaksArgs(layersDir, root), root);
  const verdict = judgeGitleaks(scan);
  problems.push(...verdict.problems);
  const layers = new Set(entries.map((entry) => entry.layer)).size;
  return {
    problems,
    findings: verdict.findings,
    detail: `${layers} layers, ${entries.length} files, ${verdict.scannedBytes ?? 0} bytes of text read by Gitleaks`,
    output: scan.out,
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

/**
 * What the control's scan must show: every one of the four plants caught by name, and no planted value in the output. Returns the
 * problems of the CONTROL (an empty list means the scanner works).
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
    !result.problems.some((problem) => problem.includes("tmp/planted/.env (an environment file)"))
  )
    problems.push("the planted .env was not found");
  if (!result.problems.some((problem) => problem.includes(`the image sets ${PLANTED_ENV_NAME}`)))
    problems.push("the planted environment name was not found");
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
  writeFileSync(
    path.join(folder, "Dockerfile"),
    [
      "ARG BASE",
      "FROM ${BASE}",
      `ENV ${PLANTED_ENV_NAME}=planted`,
      "COPY --chown=node planted/ /tmp/planted/",
      "RUN rm -r /tmp/planted",
      "",
    ].join("\n"),
  );
  return run("docker", ["build", "-q", "--build-arg", `BASE=${base}`, "-t", tag, folder], root);
}

export const SECRET_SCAN_CASES = [
  "secrets: the scan finds what is planted (a default rule, the URL rule, a .env, an environment name, in a deleted layer)",
  "secrets: the image holds none (every layer's files and contents, and its environment)",
] as const;

/**
 * The control, then the real image. Each case is reported through `record`, as the image check does. Returns true when both pass.
 */
export async function secretScanCases(
  image: string,
  root: string,
  scratch: string,
  record: (label: string, problems: readonly string[], detail: string, output?: string) => void,
): Promise<boolean> {
  const [controlLabel, realLabel] = SECRET_SCAN_CASES;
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
  return controlOk && real.problems.length === 0;
}
