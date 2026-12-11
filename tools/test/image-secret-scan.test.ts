import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import {
  COMPRESSED_NAMES,
  asTextPath,
  FORBIDDEN_FILE_EXEMPTIONS,
  GITLEAKS_IMAGE,
  IMAGE_ENV_NAMES,
  MIN_SCANNED_BYTES,
  PLANTED_ENV_NAME,
  SECRET_SCAN_CASES,
  forbiddenFileProblems,
  gitleaksArgs,
  imageEnvProblems,
  judgeGitleaks,
  misnamedCompressed,
  packageManagerProblems,
  plantedControlProblems,
  plantedValues,
  tarEntries,
  unpackSavedImage,
  type LayerEntry,
  type ScanResult,
} from "../src/image/secret-scan.js";
import { EXPECTED_CASES } from "../src/image/check.js";

// The image's secret scan (going-public stop 4, the owner's Q1 = A, note N444): the judges, the tar reader, the planted control's
// verdict and the image's Gitleaks configuration, each with negative controls. The scan itself runs against a real image in
// `pnpm image` (CI's image job) and `pnpm image:scan` (the publish workflow). Every sentinel is made at run time (CLAUDE.md rule 15).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) =>
  readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");
const scratch = mkdtempSync(path.join(os.tmpdir(), "saas-scan-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the scanner is the CI scanner, run safely", () => {
  it("uses the same pinned Gitleaks as the CI job secret-scan", () => {
    const pins =
      read(".github/workflows/ci.yml").match(
        /ghcr\.io\/gitleaks\/gitleaks:v[\d.]+@sha256:[0-9a-f]{64}/g,
      ) ?? [];
    expect(pins).toEqual([GITLEAKS_IMAGE]);
  });

  it("runs with no network, no capability and read-only mounts, reads inside every layer, redacted, verbose, at info level", () => {
    const args = gitleaksArgs("/tmp/layers", "/repo");
    const joined = args.join(" ");
    expect(joined).toContain("--network none --cap-drop ALL --security-opt no-new-privileges");
    expect(
      args
        .filter((arg) => arg.startsWith("-") === false && arg.includes(":/"))
        .every((mount) => mount.endsWith(":ro")),
    ).toBe(true);
    expect(args).toContain(GITLEAKS_IMAGE);
    expect(joined).toContain("dir /scan --max-archive-depth 2 --config /config/image.toml");
    expect(args).toContain("--redact");
    expect(args.some((arg) => /^--redact=/.test(arg))).toBe(false);
    expect(args).toContain("--verbose");
    expect(joined).toContain("--log-level info");
    expect(joined).not.toMatch(/debug|trace|--report|-r /);
  });

  it("the image check requires every case of the scan, so a run that skips one fails", () => {
    for (const label of SECRET_SCAN_CASES) expect(EXPECTED_CASES).toContain(label);
  });
});

describe("the image's environment", () => {
  const real = [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "NODE_ENV=production",
    "PORT=10000",
    "API_HOST=127.0.0.1",
    "API_PORT=3100",
    "XDG_DATA_HOME=/tmp/caddy/data",
    "XDG_CONFIG_HOME=/tmp/caddy/config",
  ];

  it("CONTROL: accepts the image's environment as built since stop 4's option A (Debian's PATH and the Dockerfile's), every name on the allow-list", () => {
    expect(imageEnvProblems(real)).toEqual([]);
    expect([...IMAGE_ENV_NAMES].sort()).toEqual(real.map((entry) => entry.split("=")[0]).sort());
  });

  it("negative control: the Node image's NODE_VERSION and YARN_VERSION are off the list now (option A: the node binary only)", () => {
    expect(imageEnvProblems([...real, "NODE_VERSION=24.22.0", "YARN_VERSION=1.22.22"])).toEqual([
      "the image sets NODE_VERSION, which is not on the allow-list",
      "the image sets YARN_VERSION, which is not on the allow-list",
    ]);
  });

  it("negative control: a name off the list fails, naming the name and never the value", () => {
    const value = randomBytes(24).toString("base64url");
    const problems = imageEnvProblems([...real, `RATE_LIMIT_KEY_SECRET=${value}`, "=x"]);
    expect(problems).toEqual([
      "the image sets RATE_LIMIT_KEY_SECRET, which is not on the allow-list",
      "an environment entry without a name",
    ]);
    expect(problems.join("\n")).not.toContain(value);
  });
});

describe("no package manager in any layer (stop 4, option A)", () => {
  const entry = (name: string, layer = 1) => ({ layer, name });
  // The paths the Node image's layers held before option A (read from the scan's listing in stop 4).
  const nodeImage = [
    entry("usr/local/lib/node_modules/npm/package.json"),
    entry("usr/local/lib/node_modules/npm/node_modules/minimatch/package.json"),
    entry("usr/local/bin/npm"),
    entry("usr/local/bin/npx"),
    entry("usr/local/lib/node_modules/corepack/dist/corepack.js"),
    entry("usr/local/bin/corepack"),
    entry("opt/yarn-v1.22.22/lib/cli.js"),
    entry("usr/local/bin/yarn"),
    entry("usr/local/bin/yarnpkg"),
  ];

  it("CONTROL: the app's own files, node, Caddy and tini pass", () => {
    expect(
      packageManagerProblems([
        entry("usr/local/bin/node", 4),
        entry("usr/local/bin/caddy", 5),
        entry("usr/bin/tini", 2),
        entry("app/node_modules/.pnpm/pg@8.16.3/node_modules/pg/package.json", 6),
        entry("app/apps/api/dist/src/main.js", 9),
        entry("usr/share/doc/npm-notes.txt", 1),
      ]),
    ).toEqual([]);
  });

  it("negative control: the Node image's npm, npx, corepack and yarn each fail, once per tool and layer, naming the path", () => {
    expect(packageManagerProblems(nodeImage)).toEqual([
      "layer 1 holds npm (usr/local/lib/node_modules/npm/package.json)",
      "layer 1 holds corepack (usr/local/lib/node_modules/corepack/dist/corepack.js)",
      "layer 1 holds yarn (opt/yarn-v1.22.22/lib/cli.js)",
    ]);
    for (const one of nodeImage)
      expect([one.name, packageManagerProblems([one]).length]).toEqual([one.name, 1]);
  });

  it("negative control: pnpm, and a tool in a later layer only, fail too", () => {
    expect(packageManagerProblems([entry("usr/local/bin/pnpm", 7)])).toEqual([
      "layer 7 holds pnpm (usr/local/bin/pnpm)",
    ]);
    expect(
      packageManagerProblems([entry("usr/local/bin/node"), entry("usr/local/bin/npx", 12)]),
    ).toEqual(["layer 12 holds npm (usr/local/bin/npx)"]);
  });

  it("negative control: an empty listing fails (the layers were not read), it does not pass", () => {
    expect(packageManagerProblems([])).toEqual([
      "no layer listing: the image's layers were not read",
    ]);
  });
});

describe("the file names of every layer", () => {
  const entry = (name: string, size = 10, layer = 3) => ({ layer, name, size });

  it("CONTROL: ordinary files pass, our own credentials repository included", () => {
    expect(
      forbiddenFileProblems([
        entry("app/packages/db/dist/src/repositories/credentials.js"),
        entry("app/apps/api/dist/src/main.js"),
        entry("etc/caddy/Caddyfile"),
        entry("usr/local/include/node/v8-internal.h"),
        entry("home/node/.bashrc"),
        entry("app/node_modules/.pnpm/pino@10.4.0/node_modules/pino/package.json"),
        entry("tmp/.wh.planted"),
      ]),
    ).toEqual([]);
  });

  it.each([
    ["app/.env", "an environment file"],
    ["app/apps/api/.env.production", "an environment file"],
    ["etc/ssl/private/server.key", "a private key or certificate store"],
    ["app/certs/neon.pem", "a private key or certificate store"],
    ["home/node/.ssh/id_ed25519", "an SSH"],
    ["root/id_rsa", "an SSH key"],
    ["app/.npmrc", "a package manager or network credential file"],
    ["home/node/.netrc", "a package manager or network credential file"],
    ["home/node/.pgpass", "a package manager or network credential file"],
    ["app/.git/config", "a git folder"],
    ["home/node/.docker/config.json", "a cloud or registry credential file"],
    ["home/node/.saas-secrets/neon-runtime-url", "the operator's secrets folder"],
    ["root/.bash_history", "a shell or REPL history"],
  ])("negative control: %s fails (%s)", (name, reason) => {
    const problems = forbiddenFileProblems([entry(name, 10, 7)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`layer 7 holds ${name}`);
    expect(problems[0]).toContain(reason);
  });

  it("the one exemption is npm's EMPTY .npmrc at its exact path: with content, or anywhere else, it fails", () => {
    expect(FORBIDDEN_FILE_EXEMPTIONS.map((e) => [e.path, e.size])).toEqual([
      ["usr/local/lib/node_modules/npm/.npmrc", 0],
    ]);
    expect(forbiddenFileProblems([entry("usr/local/lib/node_modules/npm/.npmrc", 0)])).toEqual([]);
    expect(
      forbiddenFileProblems([entry("usr/local/lib/node_modules/npm/.npmrc", 42)]),
    ).toHaveLength(1);
    expect(forbiddenFileProblems([entry("app/node_modules/npm/.npmrc", 0)])).toHaveLength(1);
  });
});

describe("reading Gitleaks's redacted output", () => {
  const clean =
    "10:54AM INF scanned ~28643627 bytes (28.64 MB) in 12.5s\n10:54AM INF no leaks found\n";

  it("CONTROL: exit 0, no leaks found, and the layers read is clean", () => {
    expect(judgeGitleaks({ code: 0, out: clean })).toEqual({
      findings: [],
      scannedBytes: 28643627,
      problems: [],
      excused: [],
    });
  });

  it("lists each finding by rule and file, never by value", () => {
    const out = [
      "Finding:     kSample = REDACTED;",
      "Secret:      REDACTED",
      "RuleID:      generic-api-key",
      "Entropy:     3.546594",
      "File:        /scan/layer-03.tar!usr/share/sample/file.h",
      "Line:        187",
      "",
      "10:54AM INF scanned ~28643627 bytes (28.64 MB) in 12.7s",
      "10:54AM WRN leaks found: 1",
    ].join("\n");
    const verdict = judgeGitleaks({ code: 1, out });
    expect(verdict.findings).toEqual([
      { rule: "generic-api-key", file: "/scan/layer-03.tar!usr/share/sample/file.h" },
    ]);
    expect(verdict.problems).toEqual([
      "Gitleaks: generic-api-key in /scan/layer-03.tar!usr/share/sample/file.h",
    ]);
  });

  it("negative control: a scan that did not read inside the layers fails (the first try read 19.9 KB)", () => {
    const problems = judgeGitleaks({
      code: 0,
      out: "INF scanned ~19916 bytes (19.92 KB) in 85.7ms\nINF no leaks found\n",
    }).problems;
    expect(problems.join()).toContain(`read only 19916 bytes, under ${MIN_SCANNED_BYTES}`);
  });

  it("negative control: a finding count that differs from the findings listed fails", () => {
    const out = [
      "RuleID:      generic-api-key",
      "File:        /scan/layer-03.tar!app/x.js",
      "10:54AM INF scanned ~28643627 bytes (28.64 MB) in 12.7s",
      "10:54AM WRN leaks found: 2",
    ].join("\n");
    expect(judgeGitleaks({ code: 1, out }).problems).toContain(
      "Gitleaks counted 2 leaks but listed 1",
    );
  });

  it("negative control: no size, an exit 1 with no finding, another exit code, or exit 0 without the verdict, each fails", () => {
    expect(judgeGitleaks({ code: 0, out: "INF no leaks found" }).problems).toEqual([
      "Gitleaks reported no scanned size",
    ]);
    expect(
      judgeGitleaks({ code: 1, out: clean.replace("no leaks found", "leaks found: 1") }).problems,
    ).toEqual(["Gitleaks exited 1 and listed no finding"]);
    expect(judgeGitleaks({ code: 126, out: clean }).problems).toEqual(["Gitleaks exited 126"]);
    expect(judgeGitleaks({ code: 0, out: clean.replace("no leaks found", "") }).problems).toEqual([
      "Gitleaks exited 0 without saying no leaks were found",
    ]);
  });
});

describe("Gitleaks's log lines: a file it could not read fails the scan, unless its header says it has no data (fail closed)", () => {
  // Gitleaks logs ERR for a file it cannot read, skips it, and still exits 0 with "no leaks found" (probed in stop 4).
  const clean =
    "11:45AM INF scanned ~28646748 bytes (28.65 MB) in 17.5s\n11:45AM INF no leaks found\n";
  const err = (file: string) => `11:45AM ERR could read compressed file path=${file}\n`;
  const entry = (name: string, type: string, extra: Partial<LayerEntry> = {}): LayerEntry => ({
    layer: 1,
    name,
    size: 0,
    type,
    linkname: "",
    asText: false,
    ...extra,
  });
  const entries: LayerEntry[] = [
    entry("etc/alternatives/awk.1.gz", "2", { linkname: "/usr/share/man/man1/mawk.1.gz" }),
    entry("var/lib/dpkg/alternatives/builtins.7.gz", "0", { size: 83, asText: true }),
    entry("usr/share/doc/a.gz", "0", { size: 40 }),
    entry("usr/bin/real", "0", { size: 9 }),
    entry("usr/bin/hard", "1", { linkname: "usr/bin/real" }),
    entry("usr/bin/orphan", "1", { linkname: "usr/bin/missing" }),
    entry("usr/bin/dirlink", "1", { linkname: "usr/share" }),
    entry("usr/share", "5"),
  ];
  const judge = (out: string) => judgeGitleaks({ code: 0, out: out + clean }, entries);

  it("CONTROL: an ERR on a symlink is excused by its header (no data), and counted", () => {
    const verdict = judge(err("/scan/layer-01.tar!etc/alternatives/awk.1.gz"));
    expect(verdict.problems).toEqual([]);
    expect(verdict.excused).toEqual([
      { file: "/scan/layer-01.tar!etc/alternatives/awk.1.gz", why: "symlink" },
    ]);
  });

  it("CONTROL: an ERR on a regular file that was also copied as text is excused (its copy is scanned)", () => {
    const verdict = judge(err("/scan/layer-01.tar!var/lib/dpkg/alternatives/builtins.7.gz"));
    expect(verdict.problems).toEqual([]);
    expect(verdict.excused.map((one) => one.why)).toEqual(["copied as text"]);
  });

  it("CONTROL: an ERR on a hardlink whose target is a regular file of the same layer is excused", () => {
    expect(judge(err("/scan/layer-01.tar!usr/bin/hard")).problems).toEqual([]);
    // A quoted path, and a leading ./ in the name, are read the same way.
    expect(
      judge('11:45AM ERR could read compressed file path="/scan/layer-01.tar!./usr/bin/hard"\n')
        .problems,
    ).toEqual([]);
  });

  it.each([
    ["a regular file not copied", "/scan/layer-01.tar!usr/share/doc/a.gz"],
    ["a hardlink whose target is not in the layer", "/scan/layer-01.tar!usr/bin/orphan"],
    [
      "a hardlink whose target is a folder, not a scanned file",
      "/scan/layer-01.tar!usr/bin/dirlink",
    ],
    ["a symlink's name in another layer", "/scan/layer-02.tar!etc/alternatives/awk.1.gz"],
    ["a file the tar reader never listed", "/scan/layer-01.tar!etc/unknown.gz"],
    ["a file inside a nested archive", "/scan/layer-01.tar!usr/share/doc/a.gz!inner.txt"],
    ["a copy in as-text", "/scan/as-text/layer-01/var/lib/dpkg/alternatives/builtins.7.gz.txt"],
    ["the config", "/scan/config.json"],
  ])("negative control: an ERR on %s fails", (_what, file) => {
    expect(judge(err(file)).problems).toEqual([
      `Gitleaks logged ERR for ${file}: it could not read it, and nothing else scans it`,
    ]);
  });

  it("negative control: the probe's truncated member (an ERR with an error field) fails", () => {
    const out = `11:45AM ERR error="could not read file: could not read until safe boundary: unexpected EOF" path=/scan/layer-01.tar!usr/share/doc/a.gz\n`;
    expect(judge(out).problems.join()).toContain(
      "Gitleaks logged ERR for /scan/layer-01.tar!usr/share/doc/a.gz",
    );
  });

  it.each([
    [
      "WRN",
      "11:45AM WRN something was skipped path=/scan/layer-01.tar!etc/alternatives/awk.1.gz\n",
    ],
    ["FTL", '11:45AM FTL Failed to load config error="bad"\n'],
    ["ERR with no path", '11:45AM ERR error="failed to read directory"\n'],
    ["DBG (never at info level)", "11:45AM DBG decoded a segment\n"],
    [
      "a level in a shape we do not know",
      "2026-12-09T11:45:00Z ERR path=/scan/layer-01.tar!usr/share/doc/a.gz\n",
    ],
  ])("negative control: %s fails, whatever the file", (_what, out) => {
    expect(judge(out).problems.length).toBeGreaterThan(0);
  });

  it("negative control: an excused symlink does not hide an unexcused file on the next line", () => {
    const verdict = judge(
      err("/scan/layer-01.tar!etc/alternatives/awk.1.gz") +
        err("/scan/layer-01.tar!usr/share/doc/a.gz"),
    );
    expect(verdict.excused).toHaveLength(1);
    expect(verdict.problems).toHaveLength(1);
  });
});

// A minimal tar writer for the reader's tests: ustar headers, with a prefix, a GNU long name, or a pax path.
function header(name: string, size: number, type: string, prefix = "", linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(linkname, 157, 100, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write(type, 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  block.write(prefix, 345, 155, "utf8");
  block.write("        ", 148);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}
const pad = (data: Buffer) =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
function tar(
  files: Array<{
    name: string;
    data: Buffer;
    style?: "prefix" | "gnu" | "pax";
    type?: string;
    linkname?: string;
  }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const { name, data, style, type, linkname } of files) {
    if (type !== undefined) {
      parts.push(header(name, data.length, type, "", linkname ?? ""));
    } else if (style === "gnu") {
      const long = Buffer.from(`${name}\0`);
      parts.push(
        header("././@LongLink", long.length, "L"),
        pad(long),
        header(name.slice(0, 99), data.length, "0"),
      );
    } else if (style === "pax") {
      const body = `path=${name}\n`;
      let record = `${body.length + 3} ${body}`;
      record = `${body.length + String(record.length).length + 1} ${body}`;
      const pax = Buffer.from(record);
      parts.push(
        header("PaxHeader", pax.length, "x"),
        pad(pax),
        header("short-name", data.length, "0"),
      );
    } else if (style === "prefix") {
      const cut = name.lastIndexOf("/");
      parts.push(header(name.slice(cut + 1), data.length, "0", name.slice(0, cut)));
    } else {
      parts.push(header(name, data.length, "0"));
    }
    parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

describe("the tar reader and the saved image's unpacking", () => {
  const longPath = `app/node_modules/.pnpm/${"x".repeat(120)}/node_modules/pkg/index.js`;

  it("reads plain names, ustar prefixes, GNU long names and pax paths, with each file's size", () => {
    const file = path.join(scratch, "names.tar");
    writeFileSync(
      file,
      tar([
        { name: "etc/caddy/Caddyfile", data: Buffer.from("x".repeat(700)) },
        { name: `usr/${"p".repeat(110)}/a.txt`, data: Buffer.from("ab"), style: "prefix" },
        { name: longPath, data: Buffer.alloc(0), style: "gnu" },
        { name: `${longPath}.pax`, data: Buffer.from("abc"), style: "pax" },
      ]),
    );
    expect(tarEntries(file).map((entry) => [entry.name, entry.size])).toEqual([
      ["etc/caddy/Caddyfile", 700],
      [`usr/${"p".repeat(110)}/a.txt`, 2],
      [longPath, 0],
      [`${longPath}.pax`, 3],
    ]);
  });

  it("reads a symlink's and a hardlink's target, from the header, a GNU long link (K) or a pax linkpath", () => {
    const file = path.join(scratch, "links.tar");
    const longTarget = `usr/share/man/${"m".repeat(120)}/page.1.gz`;
    const longLink = Buffer.from(`${longTarget}\0`);
    const paxBody = `linkpath=${longTarget}\n`;
    const paxRecord = Buffer.from(`${paxBody.length + 4} ${paxBody}`);
    writeFileSync(
      file,
      Buffer.concat([
        header("etc/alternatives/awk.1.gz", 0, "2", "", "/usr/share/man/man1/mawk.1.gz"),
        header("usr/bin/hard", 0, "1", "", "usr/bin/real"),
        header("././@LongLink", longLink.length, "K"),
        pad(longLink),
        header("etc/alternatives/long.gz", 0, "2"),
        header("PaxHeader", paxRecord.length, "x"),
        pad(paxRecord),
        header("etc/alternatives/pax.gz", 0, "2"),
        Buffer.alloc(1024),
      ]),
    );
    expect(tarEntries(file).map((entry) => [entry.name, entry.type, entry.linkname])).toEqual([
      ["etc/alternatives/awk.1.gz", "2", "/usr/share/man/man1/mawk.1.gz"],
      ["usr/bin/hard", "1", "usr/bin/real"],
      ["etc/alternatives/long.gz", "2", longTarget],
      ["etc/alternatives/pax.gz", "2", longTarget],
    ]);
  });

  it("negative control: a truncated tar (an entry runs past the end of the file) is refused", () => {
    const whole = tar([
      { name: "app/big.txt", data: Buffer.from("plain text line\n".repeat(5000)) },
    ]);
    const file = path.join(scratch, "truncated.tar");
    writeFileSync(file, whole.subarray(0, 30000));
    expect(() => tarEntries(file)).toThrow("runs past the end of the file");
  });

  it("negative control: a tar cut at a block edge (no end block) is refused", () => {
    const whole = tar([
      { name: "app/a.txt", data: Buffer.from("a".repeat(512)) },
      { name: "app/b.txt", data: Buffer.from("b".repeat(512)) },
    ]);
    const file = path.join(scratch, "cut.tar");
    writeFileSync(file, whole.subarray(0, 1024)); // the first entry whole, nothing after it
    expect(() => tarEntries(file)).toThrow("no end block");
  });

  it("negative control: a garbage file named .tar is refused, not read as empty", () => {
    const file = path.join(scratch, "garbage.tar");
    // Fixed bytes, so the run is the same every time: no zero block, sizes that are not octal.
    writeFileSync(
      file,
      Buffer.from(Array.from({ length: 20000 }, (_, i) => (i * 37 + 11) % 251 || 1)),
    );
    expect(() => tarEntries(file)).toThrow();
  });

  // The saved image, as Docker 29 writes it: each blob named by the sha256 of its bytes.
  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const blob = (data: Buffer) => ({ name: `blobs/sha256/${sha(data)}`, data });
  function savedImage(
    file: string,
    layers: Buffer[],
    change: (
      blobs: Array<{ name: string; data: Buffer }>,
      manifest: Array<{ Config: string; Layers: string[] }>,
    ) => void = () => {},
  ): string {
    const config = blob(Buffer.from(JSON.stringify({ config: { Env: ["PORT=10000"] } })));
    const layerBlobs = layers.map(blob);
    const blobs = [...layerBlobs, config];
    const manifest = [{ Config: config.name, Layers: layerBlobs.map((one) => one.name) }];
    change(blobs, manifest);
    writeFileSync(
      file,
      tar([...blobs, { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) }]),
    );
    return file;
  }

  it("unpacks a docker save tarball: the config, each layer as a plain .tar (gzip or not), and every file of every layer", async () => {
    const layer1 = tar([{ name: "app/one.js", data: Buffer.from("1") }]);
    const layer2 = tar([{ name: "tmp/planted/.env", data: Buffer.from("PLANTED=1\n") }]);
    const saved = savedImage(path.join(scratch, "saved.tar"), [gzipSync(layer1), layer2]);
    const out = path.join(scratch, "unpacked");
    const entries = await unpackSavedImage(saved, out);
    const plain = { type: "0", linkname: "", asText: false };
    expect(entries).toEqual([
      { layer: 1, name: "app/one.js", size: 1, ...plain },
      { layer: 2, name: "tmp/planted/.env", size: 10, ...plain },
    ]);
    expect(JSON.parse(readFileSync(path.join(out, "config.json"), "utf8"))).toEqual({
      config: { Env: ["PORT=10000"] },
    });
    expect(readFileSync(path.join(out, "layer-01.tar"))).toEqual(layer1);
    expect(existsSync(path.join(out, "layer-02.tar"))).toBe(true);
    expect(forbiddenFileProblems(entries)).toEqual([
      "layer 2 holds tmp/planted/.env (an environment file)",
    ]);
  });

  it("copies a text file named .gz (a planted key in it) to as-text/, and leaves a real gzip and a .gz symlink alone", async () => {
    const planted = plantedValues();
    const text = Buffer.from(`aws_access_key_id = ${planted.awsKey}\n`);
    const layer = tar([
      { name: "tmp/planted/notes.gz", data: text },
      { name: "usr/share/man/man1/real.1.gz", data: gzipSync(Buffer.from("a manual page")) },
      {
        name: "etc/alternatives/awk.1.gz",
        data: Buffer.alloc(0),
        type: "2",
        linkname: "/usr/share/man/man1/real.1.gz",
      },
      { name: "var/lib/dpkg/empty.gz", data: Buffer.alloc(0) },
    ]);
    const out = path.join(scratch, "as-text-case");
    const entries = await unpackSavedImage(
      savedImage(path.join(scratch, "as-text.tar"), [layer]),
      out,
    );
    expect(entries.map((entry) => [entry.name, entry.type, entry.asText])).toEqual([
      ["tmp/planted/notes.gz", "0", true],
      ["usr/share/man/man1/real.1.gz", "0", false],
      ["etc/alternatives/awk.1.gz", "2", false],
      ["var/lib/dpkg/empty.gz", "0", true],
    ]);
    expect(
      readFileSync(path.join(out, "as-text", "layer-01", "tmp", "planted", "notes_gz.txt")),
    ).toEqual(text);
    expect(
      existsSync(
        path.join(out, "as-text", "layer-01", "usr", "share", "man", "man1", "real_1_gz.txt"),
      ),
    ).toBe(false);
  });

  it("knows each compressed name by its first bytes: a real file is not copied, a text file under its name is", () => {
    const real: Array<[string, Buffer]> = [
      ["a.gz", gzipSync(Buffer.from("x"))],
      ["a.bz2", Buffer.from("BZh91AY")],
      ["a.xz", Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00])],
      ["a.zst", Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])],
      ["a.zip", Buffer.from("PK\x03\x04", "latin1")],
      ["a.zz", Buffer.from([0x78, 0x9c, 0x00])],
      ["a.tar", tar([{ name: "x", data: Buffer.from("x") }])],
    ];
    for (const [name, head] of real)
      expect([name, misnamedCompressed(name, head)]).toEqual([name, false]);
    for (const [name] of real)
      expect([name, misnamedCompressed(name, Buffer.from("plain text\n"))]).toEqual([name, true]);
    expect(misnamedCompressed("a.br", Buffer.from("anything"))).toBe(true); // no magic number: always copied
    expect(misnamedCompressed("a.txt", Buffer.from("plain text\n"))).toBe(false);
    expect(COMPRESSED_NAMES.map((one) => one.format)).toContain("gzip");
  });

  it("names each copy with no dot left in it (Gitleaks opens any path that contains .gz as gzip), and refuses two entries that map to one copy", async () => {
    expect(asTextPath(1, "var/lib/dpkg/alternatives/builtins.7.gz")).toBe(
      "as-text/layer-01/var/lib/dpkg/alternatives/builtins_7_gz.txt",
    );
    expect(asTextPath(12, "./a.b/c.tar.gz")).toBe("as-text/layer-12/a_b/c_tar_gz.txt");
    for (const name of ["/etc/x.gz", "a/../../x.gz", "a\\b.gz"])
      expect(() => asTextPath(1, name)).toThrow("unsafe name");
    const layer = tar([
      { name: "a.b.gz", data: Buffer.from("one\n") },
      { name: "a_b.gz", data: Buffer.from("two\n") },
    ]);
    const saved = savedImage(path.join(scratch, "collide.tar"), [layer]);
    await expect(unpackSavedImage(saved, path.join(scratch, "collide"))).rejects.toThrow(
      "map to one copy as text",
    );
  });

  it("negative control: a layer whose bytes do not match its sha256 digest is refused before it is read", async () => {
    const layer = tar([{ name: "app/one.js", data: Buffer.from("1") }]);
    const saved = savedImage(path.join(scratch, "wrong-digest.tar"), [layer], (blobs) => {
      blobs[0] = { ...blobs[0]!, data: tar([{ name: "app/one.js", data: Buffer.from("2") }]) };
    });
    await expect(unpackSavedImage(saved, path.join(scratch, "wrong-digest"))).rejects.toThrow(
      "layer 1 does not match its sha256 digest",
    );
  });

  it("negative control: a blob not named by a sha256 digest, or a layer entry that would escape the copy folder, is refused", async () => {
    const layer = tar([{ name: "app/one.js", data: Buffer.from("1") }]);
    const unnamed = savedImage(path.join(scratch, "unnamed.tar"), [layer], (blobs, manifest) => {
      blobs[0] = { ...blobs[0]!, name: "blobs/sha256/aaa" };
      manifest[0]!.Layers[0] = "blobs/sha256/aaa";
    });
    await expect(unpackSavedImage(unnamed, path.join(scratch, "unnamed"))).rejects.toThrow(
      "is not named by a sha256 digest",
    );
    const escaping = tar([{ name: "../../../outside.gz", data: Buffer.from("plain text\n") }]);
    const saved = savedImage(path.join(scratch, "escaping.tar"), [escaping]);
    await expect(unpackSavedImage(saved, path.join(scratch, "escaping"))).rejects.toThrow(
      "unsafe name",
    );
    expect(existsSync(path.join(scratch, "outside.gz.txt"))).toBe(false);
  });

  it("negative control: a tarball without a manifest is refused", async () => {
    const saved = path.join(scratch, "no-manifest.tar");
    writeFileSync(saved, tar([{ name: "index.json", data: Buffer.from("{}") }]));
    await expect(unpackSavedImage(saved, path.join(scratch, "x"))).rejects.toThrow(
      "no manifest.json",
    );
  });
});

describe("the planted control's verdict", () => {
  const planted = plantedValues();
  const copy = "/scan/as-text/layer-19/tmp/planted/notes_gz.txt";
  const caughtAll = (): ScanResult => ({
    findings: [
      { rule: "aws-access-token", file: "/scan/layer-19.tar!tmp/planted/settings.txt" },
      { rule: "url-credentials", file: "/scan/layer-19.tar!tmp/planted/settings.txt" },
      { rule: "aws-access-token", file: copy },
    ],
    problems: [
      `the image sets ${PLANTED_ENV_NAME}, which is not on the allow-list`,
      "layer 19 holds tmp/planted/.env (an environment file)",
      "Gitleaks: aws-access-token in /scan/layer-19.tar!tmp/planted/settings.txt",
      "Gitleaks: url-credentials in /scan/layer-19.tar!tmp/planted/settings.txt",
      `Gitleaks: aws-access-token in ${copy}`,
    ],
    detail: "21 layers",
    output: "Secret:      REDACTED\n",
    entries: [],
    excused: [
      { file: "/scan/layer-01.tar!etc/alternatives/awk.1.gz", why: "symlink" },
      { file: "/scan/layer-20.tar!tmp/planted/link.gz", why: "symlink" },
      { file: "/scan/layer-19.tar!tmp/planted/notes.gz", why: "copied as text" },
    ],
  });

  it("the planted values are fresh, and match the shapes the two rules look for", () => {
    const again = plantedValues();
    expect(again.awsKey).not.toBe(planted.awsKey);
    expect(planted.awsKey).toMatch(/^AKIA[A-Z2-7]{16}$/);
    expect(planted.url).toContain(`:${planted.password}@`);
  });

  it("CONTROL: all four caught, nothing planted in the output: the scanner works", () => {
    expect(plantedControlProblems(caughtAll(), planted)).toEqual([]);
  });

  it.each([
    [
      "the default rule's key missed",
      (r: ScanResult) => ({
        ...r,
        findings: r.findings.filter((f) => f.rule !== "aws-access-token"),
      }),
      "planted key",
    ],
    [
      "our URL rule missed",
      (r: ScanResult) => ({
        ...r,
        findings: r.findings.filter((f) => f.rule !== "url-credentials"),
      }),
      "inside a URL",
    ],
    [
      "the .env missed",
      (r: ScanResult) => ({ ...r, problems: r.problems.filter((p) => !p.includes(".env")) }),
      "planted .env",
    ],
    [
      "the environment name missed",
      (r: ScanResult) => ({
        ...r,
        problems: r.problems.filter((p) => !p.includes(PLANTED_ENV_NAME)),
      }),
      "environment name",
    ],
    [
      "a finding in another file (not the planted one)",
      (r: ScanResult) => ({
        ...r,
        findings: r.findings.map((f) => ({ ...f, file: "/scan/layer-03.tar!app/x.js" })),
      }),
      "planted key",
    ],
    [
      "the key in the text file named .gz missed (no copy as text)",
      (r: ScanResult) => ({ ...r, findings: r.findings.filter((f) => f.file !== copy) }),
      "text file named .gz was not found",
    ],
    [
      "the planted .gz symlink not excused as a symlink",
      (r: ScanResult) => ({ ...r, excused: r.excused.filter((e) => !e.file.endsWith("link.gz")) }),
      "symlink's ERR was not excused",
    ],
    [
      "the planted text file named .gz not excused as copied",
      (r: ScanResult) => ({ ...r, excused: r.excused.filter((e) => e.why !== "copied as text") }),
      "not excused as copied as text",
    ],
    [
      "an unexcused ERR in the control's scan",
      (r: ScanResult) => ({
        ...r,
        problems: [
          ...r.problems,
          "Gitleaks logged ERR for /scan/layer-20.tar!tmp/planted/link.gz: it could not read it, and nothing else scans it",
        ],
      }),
      "a problem the plants do not explain",
    ],
    [
      "a finding outside the planted files",
      (r: ScanResult) => ({
        ...r,
        problems: [
          ...r.problems,
          "Gitleaks: generic-api-key in /scan/layer-03.tar!usr/share/sample/file.h",
        ],
      }),
      "a problem the plants do not explain",
    ],
    [
      "the password printed",
      (r: ScanResult) => ({ ...r, output: `${r.output}${planted.password}` }),
      "not redacted",
    ],
    [
      "the key printed",
      (r: ScanResult) => ({ ...r, output: `${r.output}${planted.awsKey}` }),
      "not redacted",
    ],
  ])("negative control: %s fails", (_what, change, expected) => {
    expect(plantedControlProblems(change(caughtAll()), planted).join("\n")).toContain(expected);
  });
});

describe("deploy/gitleaks-image.toml", () => {
  const config = read("deploy/gitleaks-image.toml");
  const blocks = config
    .split("[[rules.allowlists]]")
    .slice(1)
    .map((block) => block.trim().split("\n"));
  // The image has no entry of its own since option A (N445 (10)); the rules below are what a future entry must keep, checked on this
  // sample, which names no real file of the image.
  const withEntry = `${config}${String.raw`
[[rules]]
id = "generic-api-key"

[[rules.allowlists]]
description = "A sample for the rules' tests: one file inside a layer and one anchored pattern"
condition = "AND"
regexTarget = "match"
paths = ['''^/scan/layer-\d{2}\.tar!usr/share/sample/file\.h$''']
regexes = ['''^kSample = kOther;$''']
`}`;

  /** Why the image configuration breaks its rules; empty when it keeps them. */
  function imageConfigProblems(text: string): string[] {
    const problems: string[] = [];
    if (!/^\[extend\]\npath = "\/config\/gitleaks\.toml"$/m.test(text))
      problems.push("it does not extend the repository configuration");
    if (/useDefault|disabledRules|stopwords/.test(text.replace(/^#.*$/gm, "")))
      problems.push("it changes the rules instead of adding entries");
    if (/^\[\[allowlists\]\]|^\[allowlist\]|^\s*\[rules\.allowlist\]/m.test(text))
      problems.push("a global or old-style allow-list");
    if (/^\s*regex\s*=/m.test(text)) problems.push("it defines a rule's pattern");
    const entries = text
      .split("[[rules.allowlists]]")
      .slice(1)
      .map((block) => block.trim().split("\n"));
    entries.forEach((block, index) => {
      const name = `entry ${index + 1}`;
      if (!block.some((line) => /^description = ".+"$/.test(line)))
        problems.push(`${name} has no description`);
      if (!block.includes('condition = "AND"')) problems.push(`${name} is not narrowed with AND`);
      if (!block.includes('regexTarget = "match"'))
        problems.push(`${name}'s pattern is not on the match`);
      const paths = block.filter((line) => line.startsWith("paths = "));
      // The file inside the layer is a LITERAL path (letters, digits, _ - / and escaped dots): no wildcard can widen it to a folder.
      if (
        paths.length !== 1 ||
        !/^paths = \['''\^\/scan\/layer-\\d\{2\}\\\.tar!(?:[A-Za-z0-9_/-]|\\\.)+\$'''\]$/.test(
          paths[0]!,
        )
      ) {
        problems.push(`${name} does not name exactly one anchored file inside a layer`);
      }
      const regexes = block.filter((line) => line.startsWith("regexes = "));
      if (regexes.length !== 1 || !/^regexes = \['''\^[^']+\$'''\]$/.test(regexes[0]!)) {
        problems.push(`${name} does not have exactly one anchored pattern`);
      }
    });
    return problems;
  }

  it("extends the repository configuration and holds no entry of its own (the one for Node's headers left with them, N445 (10))", () => {
    expect(imageConfigProblems(config)).toEqual([]);
    expect(blocks).toHaveLength(0);
    expect(config.replace(/^#.*$/gm, "")).not.toMatch(/\[\[rules|v8-internal|kApiTaggedSize/);
  });

  it("CONTROL: a narrow entry (one file inside a layer, one anchored pattern, AND on the match) keeps the rules", () => {
    expect(imageConfigProblems(withEntry)).toEqual([]);
  });

  it.each([
    [
      "the defaults instead of the repository configuration",
      (t: string) => t.replace('path = "/config/gitleaks.toml"', "useDefault = true"),
      "does not extend",
    ],
    [
      "a rule disabled",
      (t: string) => t.replace("[[rules]]", 'disabledRules = ["generic-api-key"]\n\n[[rules]]'),
      "changes the rules",
    ],
    ["a global allow-list", (t: string) => `${t}\n[[allowlists]]\npaths = ['''.*''']\n`, "global"],
    [
      "an entry for a whole layer",
      (t: string) => t.replace("!usr/share/sample/file\\.h$", "!.*$"),
      "does not name exactly one anchored file",
    ],
    [
      "an entry for a folder",
      (t: string) => t.replace("file\\.h$", "[^/]+$"),
      "does not name exactly one anchored file",
    ],
    [
      "an entry with no pattern",
      (t: string) => t.replace(/^regexes = .*$/m, ""),
      "exactly one anchored pattern",
    ],
    [
      "an entry not narrowed",
      (t: string) => t.replace('condition = "AND"', 'condition = "OR"'),
      "not narrowed",
    ],
  ])("negative control: %s fails", (_what, mutate, expected) => {
    const changed = mutate(withEntry);
    expect(changed).not.toBe(withEntry);
    expect(imageConfigProblems(changed).join("\n")).toContain(expected);
  });
});
