import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

// What a deploy run does, decided before anything is built or touched (going-public stop 5, note N446; ADR 0016, the amendment for stop 5).
//
//   node tools/src/deploy/plan.ts gate      may this event deploy at all? No secret, nothing checked out but main.
//   node tools/src/deploy/plan.ts compare   the live image's commit against the target's: deploy or not, migrate or not, or stop.
//
// The workflow runs this file with plain `node` (Node strips the types), BEFORE any install: the jobs that hold a secret run no
// third-party code. So this file imports Node's own modules only, and no file of the repository (tools/test/deploy-plan.test.ts).
//
// Nothing here prints a secret, because nothing here is given one: the Render key is render.ts's.

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * What `ops migrate` applies: a release that changes one of these needs the migrate job (and its reviewer), any other does not. SQL
 * migrations are not the whole of it: the command also makes the job queues and schedules of the registry, the runtime role's grants on
 * the pg-boss tables and the audit partitions, and a worker whose queue is missing refuses to start. The files are the import closure of
 * packages/db/src/migrate.ts and the registry it reads; a test computes that closure and fails when this list differs from it.
 */
export const MIGRATIONS_FOLDER = "packages/db/drizzle/";
export const MIGRATE_SOURCES: readonly string[] = [
  "packages/db/src/audit-maintenance.ts",
  "packages/db/src/jobs/install.ts",
  "packages/db/src/jobs/queues.ts",
  "packages/db/src/migrate.ts",
  "packages/db/src/roles/names.ts",
  "packages/shared/src/jobs.ts",
];

export const isMigrateInput = (file: string) =>
  file.startsWith(MIGRATIONS_FOLDER) || MIGRATE_SOURCES.includes(file);

/** Markdown and diagrams never reach the image: a push that changed nothing else since the live image deploys nothing (D4). */
export const isDocs = (file: string) => /\.(md|mmd)$/.test(file);

// --- the gate -------------------------------------------------------------------------------------------------------------------------

export interface GateInput {
  event: string;
  ref: string;
  repository: string;
  /** The tip of main now, asked of GitHub when the job runs, not when the event was made. */
  tip: string;
  /** workflow_run only: the CI run that completed. */
  ci?: {
    conclusion: string;
    event: string;
    branch: string;
    repository: string;
    sha: string;
  };
  /** workflow_dispatch only. */
  digest?: string;
  forwardOnly?: string;
}

export interface GateResult {
  go: boolean;
  mode?: "release" | "manual";
  sha?: string;
  digest?: string;
  forwardOnly?: boolean;
  reason: string;
}

/** Whether this event may deploy. Anything not recognised is a no, or throws when a person asked for it by hand. */
export function gate(input: GateInput): GateResult {
  const no = (reason: string): GateResult => ({ go: false, reason });
  if (input.ref !== "refs/heads/main") return no("not main");
  if (input.event === "workflow_dispatch") {
    const digest = (input.digest ?? "").trim();
    if (!DIGEST.test(digest)) throw new Error("the digest must be sha256: and 64 hex characters");
    const forwardOnly = input.forwardOnly === "true";
    return {
      go: true,
      mode: "manual",
      digest,
      forwardOnly,
      reason: forwardOnly
        ? "started by hand, forward only: no automatic rollback"
        : "started by hand",
    };
  }
  if (input.event !== "workflow_run" || input.ci === undefined) return no("not a deploy event");
  const { ci } = input;
  // A pull request from a fork can come from a branch that is also called main: the event and the repository tell them apart.
  if (ci.event !== "push") return no("the CI run was not for a push");
  if (ci.branch !== "main") return no("the CI run was not on main");
  if (ci.repository !== input.repository) return no("the CI run was of another repository");
  if (ci.conclusion !== "success") return no("CI did not pass");
  if (!SHA.test(ci.sha)) return no("the CI run names no commit");
  // Covers a re-run of an old green CI run, which would otherwise put old code back.
  if (ci.sha !== input.tip) return no("main has moved on: the newer commit's own run deploys it");
  return { go: true, mode: "release", sha: ci.sha, reason: "CI passed on the tip of main" };
}

// --- the commit an image was built from ------------------------------------------------------------------------------------------------

const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

interface Manifest {
  config?: { digest?: string };
  manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string } }>;
}

/**
 * The commit in the image's `org.opencontainers.image.revision` label, read from GHCR with no credential (the package is public), or
 * undefined when it cannot be read. Every document is checked against the digest it was asked by.
 */
export async function imageRevision(
  digest: string,
  repository: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | undefined> {
  const name = repository.toLowerCase();
  const signal = () => AbortSignal.timeout(20_000);
  try {
    const answer = await fetchFn(`https://ghcr.io/token?scope=repository:${name}:pull`, {
      signal: signal(),
    });
    const { token } = (await answer.json()) as { token?: string };
    const read = async (kind: "manifests" | "blobs", wanted: string): Promise<unknown> => {
      if (!DIGEST.test(wanted)) throw new Error("not a digest");
      const response = await fetchFn(`https://ghcr.io/v2/${name}/${kind}/${wanted}`, {
        headers: { authorization: `Bearer ${token ?? ""}`, accept: MANIFEST_TYPES },
        signal: signal(),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== wanted) {
        throw new Error("the content does not match its digest");
      }
      return JSON.parse(bytes.toString("utf8"));
    };
    let manifest = (await read("manifests", digest)) as Manifest;
    if (manifest.manifests !== undefined) {
      const linux = manifest.manifests.find(
        ({ platform }) => platform?.os === "linux" && platform.architecture === "amd64",
      );
      manifest = (await read("manifests", linux?.digest ?? "")) as Manifest;
    }
    const config = (await read("blobs", manifest.config?.digest ?? "")) as {
      config?: { Labels?: Record<string, string> };
    };
    const revision = config.config?.Labels?.["org.opencontainers.image.revision"];
    return revision !== undefined && SHA.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
}

// --- the comparison ---------------------------------------------------------------------------------------------------------------------

export interface Change {
  status: string;
  file: string;
}

/** Git as this file needs it, over a clone with the whole history and the tags. */
export interface Repository {
  has(commit: string): boolean;
  changes(from: string, to: string): Change[];
  isAncestor(older: string, newer: string): boolean;
  /** A file at a commit, or undefined when it is not there. */
  show(commit: string, file: string): string | undefined;
}

/**
 * A migration that takes something away (tools/src/policy/migration-safety.ts) names the commit that stopped using it:
 * `-- contract-after: <commit>`. Every version that runs on the new schema must hold that commit.
 */
export function contractAfter(sql: string): string | undefined {
  return /^-- contract-after: ([0-9a-f]{40})$/m.exec(sql.replace(/\r\n/g, "\n"))?.[1];
}

/** The contracting migrations that `schema` holds, `without` lacks, and the version `runs` cannot live with. */
function contractionProblems(
  repo: Repository,
  schema: string,
  without: string,
  runs: string,
): string[] {
  return repo
    .changes(without, schema)
    .filter(
      ({ status, file }) =>
        status !== "D" && file.startsWith(MIGRATIONS_FOLDER) && file.endsWith(".sql"),
    )
    .flatMap(({ file }) => {
      const after = contractAfter(repo.show(schema, file) ?? "");
      if (after === undefined || (repo.has(after) && repo.isAncestor(after, runs))) return [];
      return [`${file} needs ${after.slice(0, 12)} in every running version`];
    });
}

const pgBossVersion = (repo: Repository, commit: string): string | undefined => {
  try {
    const manifest = JSON.parse(repo.show(commit, "packages/db/package.json") ?? "") as {
      dependencies?: Record<string, string>;
    };
    return manifest.dependencies?.["pg-boss"];
  } catch {
    return undefined;
  }
};

export interface PlanInput {
  mode: "release" | "manual";
  forwardOnly: boolean;
  live: string | undefined;
  target: string | undefined;
}

export interface Plan {
  deploy: boolean;
  migrate: boolean;
  /**
   * The target is an older commit of the live one: a rollback by hand. It is judged by what every version must do, not by today's exact
   * values, and it is never undone automatically: that would put the version the owner is leaving back.
   */
  backwards: boolean;
  /** Set when the run must stop, red, with nothing changed. */
  stop?: string;
  notes: string[];
}

const PG_BOSS =
  "the pg-boss version changes: pg-boss starts only on exactly its own schema, so neither the running version nor a rollback would survive the migration. Plan it: migrate by hand, then start this workflow by hand with forward_only";

/** What to do with the target commit, given the commit of the live image. */
export function planDeploy(repo: Repository, input: PlanInput): Plan {
  const stop = (reason: string): Plan => ({
    deploy: false,
    migrate: false,
    backwards: false,
    stop: reason,
    notes: [],
  });
  const known = (commit: string | undefined): commit is string =>
    commit !== undefined && repo.has(commit);

  if (input.mode === "manual") {
    // First, with or without forward_only (the landing row "forward_only must not deploy a digest that this repository's registry does
    // not hold", note N447): the digest must be this repository's image, with a commit label, of a commit the clone holds. Render keeps
    // a digest it cannot pull as the service's image (N430), so a typo or another repository's digest would leave the site down at its
    // next start, with no rollback.
    if (!known(input.target)) {
      return stop(
        "the commit of this digest is not known: it is not in this repository's registry with a commit label, or that commit is not in the clone",
      );
    }
    const backwards = known(input.live) && repo.isAncestor(input.target, input.live);
    if (input.forwardOnly) {
      return {
        deploy: true,
        migrate: false,
        backwards,
        notes: [
          "forward only: the checks on the schema are skipped and a failure is not rolled back",
        ],
      };
    }
    if (!known(input.live)) {
      return stop("the commit of the live image is not known, so the schema cannot be compared");
    }
    const { live, target } = input;
    if (pgBossVersion(repo, live) !== pgBossVersion(repo, target)) return stop(PG_BOSS);
    // A rollback runs an older version on the newer schema: fine, unless a contraction took away something it still uses.
    const contractions = contractionProblems(repo, live, target, target);
    if (contractions.length > 0) return stop(contractions.join("; "));
    if (!backwards && repo.changes(live, target).some(({ file }) => isMigrateInput(file))) {
      return stop("this image needs a migration: it goes through main, not by hand");
    }
    return {
      deploy: true,
      migrate: false,
      backwards,
      notes: [
        backwards
          ? "by hand, back to an older version: no migration, and no automatic rollback"
          : "by hand: an image already published, no migration",
      ],
    };
  }

  if (!known(input.target)) return stop("the commit to deploy is not in the clone");
  if (!known(input.live)) {
    return {
      deploy: true,
      migrate: true,
      backwards: false,
      notes: [
        "the live image's commit is not known, so the migrate job runs and waits for its reviewer: check by hand that the pg-boss version did not change",
      ],
    };
  }
  const { live, target } = input;
  const changes = repo.changes(live, target);
  if (changes.every(({ file }) => isDocs(file))) {
    return {
      deploy: false,
      migrate: false,
      backwards: false,
      notes: [
        changes.length === 0
          ? "this commit is already live"
          : "only Markdown and diagrams changed since the live image",
      ],
    };
  }
  if (pgBossVersion(repo, live) !== pgBossVersion(repo, target)) return stop(PG_BOSS);
  const contractions = contractionProblems(repo, target, live, live);
  if (contractions.length > 0) return stop(contractions.join("; "));
  const inputs = changes.filter(({ file }) => isMigrateInput(file)).map(({ file }) => file);
  return {
    deploy: true,
    migrate: inputs.length > 0,
    backwards: false,
    notes: [
      inputs.length > 0
        ? `ops migrate has something to apply: ${inputs.join(", ")}`
        : "nothing that ops migrate applies changed since the live image: no migration",
    ],
  };
}

// --- the command line -------------------------------------------------------------------------------------------------------------------

export function gitRepository(cwd: string): Repository {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  const succeeds = (...args: string[]) => {
    try {
      git(...args);
      return true;
    } catch {
      return false;
    }
  };
  return {
    has: (commit) => SHA.test(commit) && succeeds("cat-file", "-e", `${commit}^{commit}`),
    isAncestor: (older, newer) => succeeds("merge-base", "--is-ancestor", older, newer),
    show: (commit, file) => {
      try {
        return git("show", `${commit}:${file}`);
      } catch {
        return undefined;
      }
    },
    // No renames: a moved migration is a deletion and an addition. -z: no quoting of unusual names.
    changes: (from, to) => {
      const fields = git("diff", "--no-renames", "--name-status", "-z", from, to).split("\0");
      const changes: Change[] = [];
      for (let at = 0; at + 1 < fields.length; at += 2) {
        changes.push({ status: fields[at]!, file: fields[at + 1]! });
      }
      return changes;
    },
  };
}

function tipOfMain(repository: string): string {
  const listed = execFileSync(
    "git",
    ["ls-remote", `https://github.com/${repository}.git`, "refs/heads/main"],
    { encoding: "utf8", timeout: 30_000 },
  );
  return listed.split(/\s/)[0] ?? "";
}

async function main(command: string | undefined, env: NodeJS.ProcessEnv): Promise<number> {
  const value = (name: string) => env[name] ?? "";
  const output = (values: Record<string, string | boolean>, lines: string[]) => {
    for (const line of lines) console.log(`deploy plan: ${line}`);
    const text = Object.entries(values).map(([key, v]) => `${key}=${String(v)}\n`);
    if (env["GITHUB_OUTPUT"]) appendFileSync(env["GITHUB_OUTPUT"], text.join(""));
    if (env["GITHUB_STEP_SUMMARY"]) {
      appendFileSync(env["GITHUB_STEP_SUMMARY"], lines.map((line) => `- ${line}\n`).join(""));
    }
  };

  if (command === "gate") {
    const result = gate({
      event: value("EVENT"),
      ref: value("REF"),
      repository: value("REPOSITORY"),
      tip: value("EVENT") === "workflow_run" ? tipOfMain(value("REPOSITORY")) : "",
      ci: {
        conclusion: value("CI_CONCLUSION"),
        event: value("CI_EVENT"),
        branch: value("CI_BRANCH"),
        repository: value("CI_REPOSITORY"),
        sha: value("CI_SHA"),
      },
      digest: value("DIGEST"),
      forwardOnly: value("FORWARD_ONLY"),
    });
    output(
      {
        go: result.go,
        mode: result.mode ?? "",
        sha: result.sha ?? "",
        digest: result.digest ?? "",
        forward_only: result.forwardOnly ?? false,
      },
      [`${result.go ? "go" : "nothing to deploy"}: ${result.reason}`],
    );
    return 0;
  }

  if (command === "compare") {
    const mode = value("MODE");
    const liveDigest = value("LIVE_DIGEST");
    if ((mode !== "release" && mode !== "manual") || !DIGEST.test(liveDigest)) {
      console.error("deploy plan: MODE or LIVE_DIGEST is missing");
      return 1;
    }
    const digest = value("DIGEST");
    const forwardOnly = value("FORWARD_ONLY") === "true";
    const live = await imageRevision(liveDigest, value("REPOSITORY"));
    const target =
      mode === "manual" ? await imageRevision(digest, value("REPOSITORY")) : value("SHA");
    const plan: Plan =
      mode === "manual" && digest === liveDigest
        ? {
            deploy: false,
            migrate: false,
            backwards: false,
            notes: ["this digest is already live"],
          }
        : planDeploy(gitRepository(process.cwd()), { mode, forwardOnly, live, target });
    output(
      {
        deploy: plan.deploy,
        migrate: plan.migrate,
        smoke: plan.backwards ? "restored" : "full",
        // What a failed deploy or smoke test goes back to; empty means there is no automatic way back.
        previous: plan.deploy && !forwardOnly && !plan.backwards ? liveDigest : "",
      },
      [
        `the live image was built from ${live ?? "an unknown commit"}, the target from ${target ?? "an unknown commit"}`,
        ...plan.notes,
        ...(plan.stop === undefined ? [] : [`STOP, nothing was changed: ${plan.stop}`]),
      ],
    );
    return plan.stop === undefined ? 0 : 1;
  }

  console.error("usage: node tools/src/deploy/plan.ts gate|compare");
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv[2], process.env);
