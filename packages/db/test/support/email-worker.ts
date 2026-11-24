import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CloneDatabase, trackClones } from "./harness.js";
import { buildProblems } from "./ops-cli.js";
import { waitFor } from "./worker-kit.js";

// Test support: the real `email.send` handler under the real job layer, as a child process (auth stop 5a; `email-test-worker.ts` says why).
// A captured message arrives over IPC. The child's standard output holds only what its logger wrote.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENTRY = path.join(
  repoRoot,
  "apps",
  "worker",
  "dist",
  "test",
  "support",
  "email-test-worker.js",
);
const TSCONFIG = path.join(repoRoot, "apps", "worker", "tsconfig.json");

/**
 * The handlers' pool of 2, plus pg-boss's own pool (the rule of `poolSizeFor` for the real registry: email.send 4 + auth.cleanup 1 +
 * invitation.send 2, since orgs-and-invites stop 4a, + the headroom of 4 = 11). With the API child beside it (api-auth-flow.test.ts) a file
 * holds 2 + 5 + 13 = 20, the budget.
 */
const WORKER_CONNECTIONS = 13;

const CREDENTIAL_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
];

export interface CapturedMail {
  to: string;
  subject: string;
  text: string;
  html: string;
  messageId: string;
}

export interface EmailWorker {
  /** Every message the mail transport accepted, in order. */
  mails(): readonly CapturedMail[];
  /** Waits until a message has arrived for this address, and returns the last one. */
  waitForMail(to: string, count?: number): Promise<CapturedMail>;
  /** The next send fails. `after-send`: the message arrives and the job retries. */
  failNext(failure: "after-send" | "permanent"): Promise<void>;
  /** Everything the worker's logger wrote. */
  logs(): string;
  stop(): Promise<void>;
}

type Incoming = { kind: "started" } | { kind: "ack" } | { kind: "mail"; message: CapturedMail };

export async function startEmailWorker(
  clones: ReturnType<typeof trackClones>,
  clone: CloneDatabase,
  appBaseUrl: string,
): Promise<EmailWorker> {
  if (!existsSync(ENTRY)) throw new Error("apps/worker is not built. Run `pnpm build`.");
  const problems = buildProblems(TSCONFIG);
  if (problems.length > 0) throw new Error(`apps/worker is out of date: ${problems.join("; ")}`);

  const give = clones.reserve(WORKER_CONNECTIONS, "the email worker child process");
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of CREDENTIAL_VARIABLES) delete env[name];
  Object.assign(env, {
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    RUNTIME_DATABASE_URL: clone.url.runtime,
    APP_BASE_URL: appBaseUrl,
    MAIL_TRANSPORT: "memory",
    MAIL_FROM: "no-reply@example.test",
  });
  const child = spawn(process.execPath, [ENTRY], {
    cwd: repoRoot,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));

  const mails: CapturedMail[] = [];
  let acks = 0;
  let started = false;
  child.on("message", (incoming: Incoming) => {
    if (incoming.kind === "started") started = true;
    else if (incoming.kind === "ack") acks += 1;
    else mails.push(incoming.message);
  });
  let exited = false;
  child.on("close", () => (exited = true));
  await waitFor(
    () => {
      if (exited) throw new Error(`the worker exited; output: ${output.slice(-800)}`);
      return started;
    },
    "the email worker to start",
    30_000,
  );

  return {
    mails: () => mails,
    async waitForMail(to, count = 1) {
      const matching = () => mails.filter((mail) => mail.to === to);
      await waitFor(() => matching().length >= count, `email ${count} to arrive`, 30_000);
      return matching()[count - 1] as CapturedMail;
    },
    async failNext(failure) {
      const seen = acks;
      child.send({ failNext: failure });
      await waitFor(() => acks > seen, "the worker to take the instruction");
    },
    logs: () => output,
    stop() {
      return new Promise<void>((resolve) => {
        const done = () => {
          give();
          resolve();
        };
        if (exited) {
          done();
          return;
        }
        child.once("close", done);
        child.kill("SIGKILL");
      });
    },
  };
}

/** The token in a verification link: from the URL fragment, or undefined. */
export function tokenFrom(mail: CapturedMail): string | undefined {
  const link = /https?:\/\/\S+/.exec(mail.text)?.[0];
  return link === undefined
    ? undefined
    : (new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? undefined);
}
