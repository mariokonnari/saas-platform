import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gate,
  gitRepository,
  imageRevision,
  isMigrateInput,
  MIGRATE_SOURCES,
  MIGRATIONS_FOLDER,
  planDeploy,
  type GateInput,
  type PlanInput,
  type Repository,
} from "../src/deploy/plan.js";

// What a deploy run decides before it touches anything (going-public stop 5, note N446). The comparison runs against a real git
// repository made here, so the diff the workflow relies on is git's and not a stand-in.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const SHA = "a".repeat(40);
const DIGEST = `sha256:${"d".repeat(64)}`;

describe("the gate", () => {
  const green: GateInput = {
    event: "workflow_run",
    ref: "refs/heads/main",
    repository: "owner/repo",
    tip: SHA,
    ci: {
      conclusion: "success",
      event: "push",
      branch: "main",
      repository: "owner/repo",
      sha: SHA,
    },
  };

  it("lets a green CI run of a push to main through, with its commit", () => {
    expect(gate(green)).toMatchObject({ go: true, mode: "release", sha: SHA });
  });

  it.each([
    ["CI failed", { conclusion: "failure" }],
    ["CI was cancelled", { conclusion: "cancelled" }],
    ["no conclusion", { conclusion: "" }],
    ["a pull request", { event: "pull_request" }],
    ["a fork whose branch is called main", { event: "pull_request", repository: "stranger/repo" }],
    ["a push in another repository", { repository: "stranger/repo" }],
    ["another branch", { branch: "feat/x" }],
    ["an old green run started again: main has moved on", { sha: "b".repeat(40) }],
    ["no commit", { sha: "" }],
  ])("negative control: %s deploys nothing", (_what, change) => {
    expect(gate({ ...green, ci: { ...green.ci!, ...change } }).go).toBe(false);
  });

  it("negative control: another ref, another event, and an unknown tip of main deploy nothing", () => {
    expect(gate({ ...green, ref: "refs/heads/feat/x" }).go).toBe(false);
    expect(gate({ ...green, event: "push" }).go).toBe(false);
    expect(gate({ ...green, tip: "" }).go).toBe(false);
    expect(gate({ ...green, tip: "", ci: { ...green.ci!, sha: "" } }).go).toBe(false);
  });

  it("by hand: a whole digest only, from main only, and forward_only only when it is exactly true", () => {
    const manual = {
      event: "workflow_dispatch",
      ref: "refs/heads/main",
      repository: "o/r",
      tip: "",
    };
    expect(gate({ ...manual, digest: DIGEST, forwardOnly: "false" })).toMatchObject({
      go: true,
      mode: "manual",
      digest: DIGEST,
      forwardOnly: false,
    });
    expect(gate({ ...manual, digest: DIGEST, forwardOnly: "true" }).forwardOnly).toBe(true);
    for (const digest of ["", "latest", "sha256:abc", `x@${DIGEST}`, `${DIGEST}\nx=1`]) {
      expect(() => gate({ ...manual, digest }), digest).toThrow("digest");
    }
    expect(gate({ ...manual, digest: DIGEST, ref: "refs/heads/feat/x" }).go).toBe(false);
  });
});

describe('what "adds a migration" means', () => {
  it("is exactly the migrations folder and the files ops migrate is made of", () => {
    // The import closure of migrate.ts, followed through relative imports; names from @saas/shared are found in its index.
    const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
    const index = read("packages/shared/src/index.ts");
    const seen = new Set<string>();
    const follow = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, names, from] of read(file).matchAll(
        /^(?:import|export)\s+([^;]*?)\s+from\s+"([^"]+)";/gm,
      )) {
        if (from!.startsWith(".")) {
          follow(path.posix.join(path.posix.dirname(file), from!.replace(/\.js$/, ".ts")));
        } else if (from === "@saas/shared") {
          const values = names!
            .replace(/[{}]/g, "")
            .split(",")
            .map((name) => name.trim())
            .filter((name) => name !== "" && !name.startsWith("type "));
          for (const name of values) {
            const block = [...index.matchAll(/export \{([^}]*)\} from "\.\/([\w-]+)\.js";/g)].find(
              ([, exported]) => new RegExp(`(^|[\\s,])${name}([\\s,]|$)`).test(exported!),
            );
            expect(block, `${name} in the index of @saas/shared`).toBeDefined();
            follow(`packages/shared/src/${block![2]}.ts`);
          }
        } else {
          // Another workspace package would be a source this walk does not follow.
          expect(from).not.toMatch(/^@saas\//);
        }
      }
    };
    follow("packages/db/src/migrate.ts");
    expect([...seen].sort()).toEqual([...MIGRATE_SOURCES]);
  });

  it("negative control: code next to it, the tests and the docs do not count", () => {
    for (const file of [
      "packages/db/src/schema/projects.ts",
      "packages/db/test/migrate.test.ts",
      "packages/db/drizzle.config.ts",
      "apps/api/src/main.ts",
      "docs/packages/db/drizzle/0001.md",
    ]) {
      expect(isMigrateInput(file), file).toBe(false);
    }
    expect(isMigrateInput(`${MIGRATIONS_FOLDER}0010_new.sql`)).toBe(true);
    expect(isMigrateInput(`${MIGRATIONS_FOLDER}meta/_journal.json`)).toBe(true);
  });
});

describe("the comparison, on a real git repository", () => {
  let folder: string;
  let repo: Repository;
  let base: string;
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.test",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  /** One commit on top of `from` with these files. */
  const commit = (from: string, files: Record<string, string>): string => {
    git("checkout", "-q", "--detach", from);
    for (const [file, text] of Object.entries(files)) {
      const full = path.join(folder, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "x");
    return git("rev-parse", "HEAD");
  };
  const manifest = (boss: string) => JSON.stringify({ dependencies: { "pg-boss": boss } });
  const plan = (
    live: string | undefined,
    target: string | undefined,
    more: Partial<PlanInput> = {},
  ) => planDeploy(repo, { mode: "release", forwardOnly: false, live, target, ...more });
  const DROP = 'ALTER TABLE "a" DROP COLUMN "b";\n';
  const MIGRATION = { [`${MIGRATIONS_FOLDER}0010_new.sql`]: "CREATE TABLE n (id int);\n" };

  beforeAll(() => {
    folder = mkdtempSync(path.join(tmpdir(), "deploy-plan-"));
    execFileSync("git", ["init", "-q", folder]);
    writeFileSync(path.join(folder, "README.md"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "root");
    base = commit(git("rev-parse", "HEAD"), {
      "packages/db/package.json": manifest("12.38.0"),
      [`${MIGRATIONS_FOLDER}0009_last.sql`]: "GRANT SELECT ON a TO b;\n",
      "apps/api/src/main.ts": "1",
    });
    repo = gitRepository(folder);
  }, 60_000);
  afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

  it("a new migration: deploy, and migrate first", () => {
    expect(plan(base, commit(base, MIGRATION))).toMatchObject({
      deploy: true,
      migrate: true,
      backwards: false,
    });
  });

  it.each([...MIGRATE_SOURCES])("a change of %s counts as one", (file) => {
    expect(plan(base, commit(base, { [file]: "changed" })).migrate).toBe(true);
  });

  it("negative control: a release without one deploys and does not migrate, so it waits for nobody", () => {
    const target = commit(base, { "apps/api/src/main.ts": "2", "packages/db/src/other.ts": "2" });
    const result = plan(base, target);
    expect(result).toMatchObject({ deploy: true, migrate: false });
    expect(result.stop).toBeUndefined();
  });

  it("a migration of an earlier commit that never went live still counts: the base is the live image, not the last push", () => {
    const first = commit(base, MIGRATION);
    const second = commit(first, { "apps/api/src/main.ts": "3" });
    expect(plan(base, second).migrate).toBe(true);
    expect(plan(first, second).migrate).toBe(false); // control: with the migration live, it does not
  });

  it("a live commit that is not an ancestor (its branch was squashed) is compared by content", () => {
    const branch = commit(base, { "apps/api/src/main.ts": "4" });
    const squashed = commit(base, { "apps/api/src/main.ts": "4", "notes.md": "n" });
    expect(repo.isAncestor(branch, squashed)).toBe(false);
    expect(plan(branch, squashed)).toMatchObject({ deploy: false, migrate: false });
  });

  it("only Markdown and diagrams, or the same commit: no deploy; control: one other file and it deploys", () => {
    const docs = { "docs/a.md": "1", "docs/diagrams/b.mmd": "1" };
    expect(plan(base, commit(base, docs)).deploy).toBe(false);
    expect(plan(base, base).deploy).toBe(false);
    expect(plan(base, commit(base, { ...docs, "docs/c.json": "1" })).deploy).toBe(true);
  });

  it("the live commit unknown: deploy, and migrate with the reviewer, never a silent guess", () => {
    const target = commit(base, { "docs/a.md": "2" });
    for (const live of [undefined, "f".repeat(40)]) {
      expect(plan(live, target)).toMatchObject({ deploy: true, migrate: true });
    }
    expect(plan(base, undefined).stop).toContain("not in the clone");
  });

  it("another pg-boss version stops the release before anything is touched", () => {
    const target = commit(base, { "packages/db/package.json": manifest("12.39.0") });
    expect(plan(base, target)).toMatchObject({ deploy: false, migrate: false });
    expect(plan(base, target).stop).toContain("pg-boss");
    // ...and by hand, in both directions, unless the owner says forward only.
    const manual = { mode: "manual" } as const;
    expect(plan(base, target, manual).stop).toContain("pg-boss");
    expect(plan(target, base, manual).stop).toContain("pg-boss");
    expect(plan(base, target, { ...manual, forwardOnly: true })).toMatchObject({
      deploy: true,
      migrate: false,
    });
  });

  it("a contraction is released only over a live version that already holds the commit it names", () => {
    const stoppedUsing = commit(base, { "apps/api/src/main.ts": "5" });
    const contraction = commit(stoppedUsing, {
      [`${MIGRATIONS_FOLDER}0010_drop.sql`]: `-- contract-after: ${stoppedUsing}\n${DROP}`,
    });
    expect(plan(base, contraction).stop).toContain("0010_drop.sql");
    expect(plan(stoppedUsing, contraction)).toMatchObject({ deploy: true, migrate: true });
    // A rollback by hand behind it is refused, and one that stays after it is not.
    const later = commit(contraction, { "apps/api/src/main.ts": "6" });
    const manual = { mode: "manual" } as const;
    expect(plan(later, base, manual).stop).toContain("0010_drop.sql");
    expect(plan(later, stoppedUsing, manual)).toMatchObject({ deploy: true, backwards: true });
    // A commit nobody has is never satisfied.
    const unknown = commit(stoppedUsing, {
      [`${MIGRATIONS_FOLDER}0010_drop.sql`]: `-- contract-after: ${"e".repeat(40)}\n${DROP}`,
    });
    expect(plan(stoppedUsing, unknown).stop).toContain("0010_drop.sql");
  });

  it("by hand: back over an expanding migration is allowed; an image that needs a migration, or an unknown commit, is not", () => {
    const manual = { mode: "manual" } as const;
    const newer = commit(base, MIGRATION);
    expect(plan(newer, base, manual)).toMatchObject({
      deploy: true,
      migrate: false,
      backwards: true,
    });
    expect(plan(base, newer, manual).stop).toContain("needs a migration");
    expect(plan(undefined, base, manual).stop).toContain("not known");
    expect(plan(base, undefined, manual).stop).toContain("not known");
    const sibling = commit(base, { "deploy/x": "1" });
    expect(plan(base, sibling, manual)).toMatchObject({ deploy: true, backwards: false });
  });

  // The landing row "forward_only must not deploy a digest that this repository's registry does not hold" (N446 (20), fixed in N447):
  // undefined is a digest the registry does not hold or whose image has no commit label (imageRevision); a SHA the clone lacks is a
  // label of a commit this repository does not know.
  it.each([
    ["not in the registry, or no commit label", undefined],
    ["a commit label the clone does not hold", "f".repeat(40)],
  ])(
    "by hand: a digest whose commit is %s stops, with and without forward_only",
    (_what, target) => {
      for (const forwardOnly of [false, true]) {
        const result = plan(base, target, { mode: "manual", forwardOnly });
        expect(result, `forward_only ${forwardOnly}`).toMatchObject({
          deploy: false,
          migrate: false,
        });
        expect(result.stop).toContain("registry");
      }
    },
  );

  it("negative control: forward_only with a known digest still deploys, with no schema check, even if the live commit is unknown", () => {
    const target = commit(base, { "packages/db/package.json": manifest("12.40.0") });
    for (const live of [base, undefined, "f".repeat(40)]) {
      const result = plan(live, target, { mode: "manual", forwardOnly: true });
      expect(result, String(live)).toMatchObject({ deploy: true, migrate: false });
      expect(result.stop).toBeUndefined();
    }
    // ...and without forward_only an unknown live commit still stops: the schema cannot be compared.
    expect(plan(undefined, target, { mode: "manual" }).stop).toContain("live image is not known");
  });
});

describe("the commit of an image, from the registry", () => {
  const digestOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const registry = (
    revision: string | undefined,
    options: { index?: boolean; tamper?: boolean } = {},
  ) => {
    const labels = revision === undefined ? {} : { "org.opencontainers.image.revision": revision };
    const config = JSON.stringify({ config: { Labels: labels } });
    const manifest = JSON.stringify({ config: { digest: digestOf(config) } });
    const index = JSON.stringify({
      manifests: [
        { digest: digestOf("arm"), platform: { os: "linux", architecture: "arm64" } },
        { digest: digestOf(manifest), platform: { os: "linux", architecture: "amd64" } },
      ],
    });
    const blobs = new Map([config, manifest, index].map((text) => [digestOf(text), text]));
    const asked: string[] = [];
    const fetchFn = ((url: string) => {
      asked.push(url);
      if (url.startsWith("https://ghcr.io/token?"))
        return Promise.resolve(Response.json({ token: randomBytes(8).toString("hex") }));
      const text = blobs.get(url.split("/").at(-1)!);
      if (text === undefined) return Promise.resolve(new Response("", { status: 404 }));
      return Promise.resolve(new Response(options.tamper ? `${text} ` : text));
    }) as unknown as typeof fetch;
    return { fetchFn, asked, digest: digestOf(options.index ? index : manifest) };
  };

  it.each([false, true])("reads the revision label (an index: %s)", async (index) => {
    const { fetchFn, digest, asked } = registry(SHA, { index });
    expect(await imageRevision(digest, "Owner/Repo", fetchFn)).toBe(SHA);
    expect(asked[0]).toContain("repository:owner/repo:pull");
  });

  it("negative control: no label, a label that is no commit, an unknown digest and changed content are all 'not known'", async () => {
    for (const { fetchFn, digest } of [
      registry(undefined),
      registry("main"),
      { ...registry(SHA), digest: DIGEST },
      registry(SHA, { tamper: true }),
    ]) {
      expect(await imageRevision(digest, "owner/repo", fetchFn)).toBeUndefined();
    }
  });
});

describe("the scripts that run before any install", () => {
  it.each(["plan.ts", "render.ts"])(
    "%s imports Node's own modules only, and Node runs it as it is",
    (file) => {
      const full = path.join(repoRoot, "tools/src/deploy", file);
      const imports = [
        ...readFileSync(full, "utf8").matchAll(
          /\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"|^import\s+"([^"]+)"/gm,
        ),
      ];
      expect(imports.length).toBeGreaterThan(0);
      for (const [, a, b, c] of imports) expect(a ?? b ?? c).toMatch(/^node:/);
      // No argument: the usage line and exit 2, so the file was parsed with its types only stripped.
      let status: number | undefined;
      try {
        execFileSync(process.execPath, [full], { stdio: "ignore" });
      } catch (error) {
        status = (error as { status?: number }).status;
      }
      expect(status).toBe(2);
    },
  );
});
