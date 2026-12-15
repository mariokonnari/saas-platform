import { appendFileSync } from "node:fs";

// The Render API client of the deploy workflow (going-public stop 5, note N446; ADR 0016, the amendment for stop 5).
//
//   node tools/src/deploy/render.ts live     the digest of the image that is live now
//   node tools/src/deploy/render.ts deploy   deploy IMAGE (always by digest) and wait until it is live
//
// Run with plain `node` before any install, like plan.ts: this is the only code that is given RENDER_API_KEY, so it imports Node's own
// modules and nothing else. The key needs one permission, Deploys: Run (it includes reading deploys).
//
// The Actions logs of this repository are public. So nothing here prints the key, the service id, a deploy id or an answer's body: an
// error names the call, the status and Render's machine-readable code. The one exception is the message of `insufficient_token_scope`,
// which lists the permissions that are missing, with every identifier cut out.

const API = "https://api.render.com/v1";
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const POLL_MS = 10_000;
const DEADLINE_MS = 12 * 60_000;
/** One lost answer while waiting does not fail a deploy that is going well; this many in a row do. */
const MAX_LOST_POLLS = 6;

const FAILED = new Set([
  "build_failed",
  "update_failed",
  "pre_deploy_failed",
  "canceled",
  "deactivated",
]);

export class RenderError extends Error {
  override name = "RenderError";
  /** False only when Render answered that it refused the request, so nothing was started. */
  mayHaveStarted: boolean;
  constructor(message: string, mayHaveStarted: boolean) {
    super(message);
    this.mayHaveStarted = mayHaveStarted;
  }
}

export interface RenderOptions {
  key: string;
  serviceId: string;
  /** ghcr.io/<owner>/<repository>, the only image this client deploys. */
  image: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

interface Deploy {
  id?: string;
  status?: string;
  image?: { ref?: string; sha?: string };
}

export function createRenderClient(options: RenderOptions) {
  const { key, serviceId, image } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  // Checked here so that a pasted newline is a clear message and never part of a header error that quotes the value.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new RenderError("RENDER_API_KEY is missing or has a space or a line break", false);
  }
  if (!/^srv-[a-z0-9]+$/.test(serviceId)) {
    throw new RenderError("RENDER_SERVICE_ID is missing or is not a service id", false);
  }

  const withoutIds = (text: string) =>
    text
      .split(key)
      .join("[redacted]")
      .replace(/\b(srv|dep|tea|usr|own|rnd|evm|prj)[-_][A-Za-z0-9_-]+/g, "[redacted]");

  async function call(
    what: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetchFn(`${API}/services/${serviceId}/deploys${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${key}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new RenderError(`${what}: no answer from Render`, true);
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (response.ok) return { status: response.status, json };
    const { code, message } = (json ?? {}) as { code?: unknown; message?: unknown };
    const named = typeof code === "string" && /^[a-z_]{1,60}$/.test(code) ? ` (${code})` : "";
    const scopes =
      code === "insufficient_token_scope" && typeof message === "string"
        ? `: ${withoutIds(message).slice(0, 300)}`
        : "";
    throw new RenderError(
      `${what}: Render answered ${response.status}${named}${scopes}`,
      response.status >= 500,
    );
  }

  /** The digest in an image reference of OUR image; any other image is refused. */
  function digestOf(deploy: Deploy | undefined): string | undefined {
    const [name, digest] = (deploy?.image?.ref ?? "").split("@");
    if (name?.toLowerCase() !== image) return undefined;
    if (digest !== undefined && DIGEST.test(digest)) return digest;
    return undefined;
  }

  return {
    /** The digest that is live. It is the version a failed deploy goes back to, so "not known" is an error, never a guess. */
    async live(): Promise<string> {
      const { json } = await call("read the live deploy", "GET", "?status=live&limit=1");
      const digest = digestOf((json as Array<{ deploy?: Deploy }> | undefined)?.[0]?.deploy);
      if (digest === undefined) {
        throw new RenderError("the live deploy does not name our image by digest", false);
      }
      return digest;
    },

    /** Starts a deploy of the digest and returns when it is live. `started` is called as soon as Render may have begun. */
    async deploy(digest: string, started: () => void): Promise<void> {
      if (!DIGEST.test(digest)) throw new RenderError("not a digest", false);
      let answer;
      try {
        answer = await call("start the deploy", "POST", "", { imageUrl: `${image}@${digest}` });
      } catch (error) {
        if (error instanceof RenderError && error.mayHaveStarted) started();
        throw error;
      }
      started();
      const id = (answer.json as Deploy | undefined)?.id;
      if (id === undefined || !/^dep-[a-z0-9]+$/.test(id)) {
        throw new RenderError(
          "Render queued the deploy behind another one, or named none: look at the dashboard",
          true,
        );
      }
      const begun = now();
      let last = "";
      let lost = 0;
      while (now() - begun < DEADLINE_MS) {
        await sleep(POLL_MS);
        let deploy: Deploy;
        try {
          deploy = (await call("read the deploy", "GET", `/${id}`)).json as Deploy;
          lost = 0;
        } catch (error) {
          lost += 1;
          if (!(error instanceof RenderError && error.mayHaveStarted) || lost >= MAX_LOST_POLLS) {
            throw error;
          }
          continue;
        }
        const status = /^[a-z_]{1,40}$/.test(deploy?.status ?? "") ? deploy.status! : "unknown";
        if (status !== last) {
          log(`${status} after ${Math.round((now() - begun) / 1000)} s`);
          last = status;
        }
        if (status === "live") {
          if (digestOf(deploy) !== digest) {
            throw new RenderError("the deploy that went live is not the digest asked for", true);
          }
          return;
        }
        if (FAILED.has(status)) throw new RenderError(`the deploy ended as ${status}`, true);
      }
      throw new RenderError(`the deploy was not live after ${DEADLINE_MS / 60_000} minutes`, true);
    },
  };
}

async function main(command: string | undefined, env: NodeJS.ProcessEnv): Promise<number> {
  if (command !== "live" && command !== "deploy") {
    console.error("usage: node tools/src/deploy/render.ts live|deploy");
    return 2;
  }
  const output = (line: string) => {
    if (env["GITHUB_OUTPUT"]) appendFileSync(env["GITHUB_OUTPUT"], `${line}\n`);
  };
  try {
    const client = createRenderClient({
      key: env["RENDER_API_KEY"] ?? "",
      serviceId: env["RENDER_SERVICE_ID"] ?? "",
      image: `ghcr.io/${(env["REPOSITORY"] ?? "").toLowerCase()}`,
      log: (line) => console.log(`render: ${line}`),
    });
    if (command === "live") {
      const digest = await client.live();
      console.log(`render: live now: ${digest}`);
      output(`digest=${digest}`);
      return 0;
    }
    const digest = env["DIGEST"] ?? "";
    console.log(`render: deploying ${digest}`);
    await client.deploy(digest, () => output("started=true"));
    console.log("render: live");
    return 0;
  } catch (error) {
    // RenderError's texts are written above; anything else could quote a value, so only its class is printed.
    console.error(
      `render: FAILED: ${error instanceof RenderError ? error.message : error instanceof Error ? error.name : "unknown"}`,
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv[2], process.env);
