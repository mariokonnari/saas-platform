import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import {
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
  plantedControlProblems,
  plantedValues,
  tarEntries,
  unpackSavedImage,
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

  it("the image check requires both cases, so a run that skips them fails", () => {
    for (const label of SECRET_SCAN_CASES) expect(EXPECTED_CASES).toContain(label);
  });
});

describe("the image's environment", () => {
  const real = [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "NODE_VERSION=24.22.0",
    "YARN_VERSION=1.22.22",
    "NODE_ENV=production",
    "PORT=10000",
    "API_HOST=127.0.0.1",
    "API_PORT=3100",
    "XDG_DATA_HOME=/tmp/caddy/data",
    "XDG_CONFIG_HOME=/tmp/caddy/config",
  ];

  it("CONTROL: accepts the image's environment as built in stop 3, every name on the allow-list", () => {
    expect(imageEnvProblems(real)).toEqual([]);
    expect([...IMAGE_ENV_NAMES].sort()).toEqual(real.map((entry) => entry.split("=")[0]).sort());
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
    });
  });

  it("lists each finding by rule and file, never by value", () => {
    const out = [
      "Finding:     kApiTaggedSize = REDACTED;",
      "Secret:      REDACTED",
      "RuleID:      generic-api-key",
      "Entropy:     3.546594",
      "File:        /scan/layer-03.tar!usr/local/include/node/v8-internal.h",
      "Line:        187",
      "",
      "10:54AM INF scanned ~28643627 bytes (28.64 MB) in 12.7s",
      "10:54AM WRN leaks found: 1",
    ].join("\n");
    const verdict = judgeGitleaks({ code: 1, out });
    expect(verdict.findings).toEqual([
      { rule: "generic-api-key", file: "/scan/layer-03.tar!usr/local/include/node/v8-internal.h" },
    ]);
    expect(verdict.problems).toEqual([
      "Gitleaks: generic-api-key in /scan/layer-03.tar!usr/local/include/node/v8-internal.h",
    ]);
  });

  it("negative control: a scan that did not read inside the layers fails (the first try read 19.9 KB)", () => {
    const problems = judgeGitleaks({
      code: 0,
      out: "INF scanned ~19916 bytes (19.92 KB) in 85.7ms\nINF no leaks found\n",
    }).problems;
    expect(problems.join()).toContain(`read only 19916 bytes, under ${MIN_SCANNED_BYTES}`);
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

// A minimal tar writer for the reader's tests: ustar headers, with a prefix, a GNU long name, or a pax path.
function header(name: string, size: number, type: string, prefix = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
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
  files: Array<{ name: string; data: Buffer; style?: "prefix" | "gnu" | "pax" }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const { name, data, style } of files) {
    if (style === "gnu") {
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

  it("unpacks a docker save tarball: the config, each layer as a plain .tar (gzip or not), and every file of every layer", async () => {
    const layer1 = tar([{ name: "app/one.js", data: Buffer.from("1") }]);
    const layer2 = tar([{ name: "tmp/planted/.env", data: Buffer.from("PLANTED=1\n") }]);
    const config = Buffer.from(JSON.stringify({ config: { Env: ["PORT=10000"] } }));
    const saved = path.join(scratch, "saved.tar");
    writeFileSync(
      saved,
      tar([
        { name: "blobs/sha256/aaa", data: gzipSync(layer1) },
        { name: "blobs/sha256/bbb", data: layer2 },
        { name: "blobs/sha256/ccc", data: config },
        {
          name: "manifest.json",
          data: Buffer.from(
            JSON.stringify([
              { Config: "blobs/sha256/ccc", Layers: ["blobs/sha256/aaa", "blobs/sha256/bbb"] },
            ]),
          ),
        },
      ]),
    );
    const out = path.join(scratch, "unpacked");
    const entries = await unpackSavedImage(saved, out);
    expect(entries).toEqual([
      { layer: 1, name: "app/one.js", size: 1 },
      { layer: 2, name: "tmp/planted/.env", size: 10 },
    ]);
    expect(readFileSync(path.join(out, "config.json"))).toEqual(config);
    expect(readFileSync(path.join(out, "layer-01.tar"))).toEqual(layer1);
    expect(existsSync(path.join(out, "layer-02.tar"))).toBe(true);
    expect(forbiddenFileProblems(entries)).toEqual([
      "layer 2 holds tmp/planted/.env (an environment file)",
    ]);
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
  const caughtAll = (): ScanResult => ({
    findings: [
      { rule: "aws-access-token", file: "/scan/layer-19.tar!tmp/planted/settings.txt" },
      { rule: "url-credentials", file: "/scan/layer-19.tar!tmp/planted/settings.txt" },
    ],
    problems: [
      `the image sets ${PLANTED_ENV_NAME}, which is not on the allow-list`,
      "layer 19 holds tmp/planted/.env (an environment file)",
      "Gitleaks: aws-access-token in /scan/layer-19.tar!tmp/planted/settings.txt",
      "Gitleaks: url-credentials in /scan/layer-19.tar!tmp/planted/settings.txt",
    ],
    detail: "20 layers",
    output: "Secret:      REDACTED\n",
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
    if (entries.length === 0) problems.push("no entry");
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

  it("extends the repository configuration and holds only narrow entries, each a file inside a layer and an anchored pattern", () => {
    expect(imageConfigProblems(config)).toEqual([]);
    expect(blocks).toHaveLength(1);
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
      (t: string) => t.replace("!usr/local/include/node/v8-internal\\.h$", "!.*$"),
      "does not name exactly one anchored file",
    ],
    [
      "an entry for a folder",
      (t: string) => t.replace("v8-internal\\.h$", "[^/]+$"),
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
    const changed = mutate(config);
    expect(changed).not.toBe(config);
    expect(imageConfigProblems(changed).join("\n")).toContain(expected);
  });
});
