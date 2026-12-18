import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createRenderClient, RenderError } from "../src/deploy/render.js";

// The Render client of the deploy workflow (going-public stop 5, note N446), against a stand-in for Render's API. The Actions logs are
// public, so besides the behaviour these tests hold that no message carries the key, the service id, a deploy id or a body.

const IMAGE = "ghcr.io/owner/repo";
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const NEW = digest("a");
const OLD = digest("b");
const randomKey = () => `rnd_${randomBytes(12).toString("hex")}`;

type Step = { status?: number; body?: unknown } | "lost";

function setup(steps: Step[], options: { key?: string; serviceId?: string } = {}) {
  const key = options.key ?? randomKey();
  const serviceId = options.serviceId ?? `srv-${randomBytes(8).toString("hex")}`;
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const lines: string[] = [];
  let clock = 0;
  const left = [...steps];
  const client = createRenderClient({
    key,
    serviceId,
    image: IMAGE,
    log: (line) => lines.push(line),
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    fetchFn: ((url: string, init: RequestInit) => {
      requests.push({ url, init });
      // The last step repeats, so that a wait can run to its end.
      const step = left.length > 1 ? left.shift()! : left[0]!;
      if (step === "lost")
        return Promise.reject(new Error(`socket hang up, sent ${key} to ${url}`));
      return Promise.resolve(
        Response.json("body" in step ? step.body : {}, { status: step.status ?? 200 }),
      );
    }) as unknown as typeof fetch,
  });
  return { client, key, serviceId, requests, lines };
}

const DEPLOY_ID = "dep-abc123";
const started = { status: 201, body: { id: DEPLOY_ID, status: "created" } };
const state = (status: string, of = NEW) => ({
  body: { id: DEPLOY_ID, status, image: { ref: `${IMAGE}@${of}` } },
});

async function failure(run: Promise<unknown>): Promise<RenderError> {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RenderError);
  return error as RenderError;
}

describe("which digest is live", () => {
  const listed = (ref: string): Step[] => [
    { body: [{ deploy: { status: "live", image: { ref } } }] },
  ];

  it("reads it from the one live deploy", async () => {
    const { client, requests, serviceId, key } = setup(listed(`${IMAGE}@${OLD}`));
    expect(await client.live()).toBe(OLD);
    expect(requests[0]!.url).toBe(
      `https://api.render.com/v1/services/${serviceId}/deploys?status=live&limit=1`,
    );
    expect(new Headers(requests[0]!.init.headers).get("authorization")).toBe(`Bearer ${key}`);
    expect(requests[0]!.init.redirect).toBe("error"); // the key is never sent on to another host
  });

  it.each<[string, Step[]]>([
    ["a tag", listed(`${IMAGE}:main`)],
    ["another image", listed(`ghcr.io/stranger/repo@${OLD}`)],
    ["nothing live", [{ body: [] }]],
    ["a body that is not a list", [{ body: null }]],
  ])("negative control: %s is an error, never a guess", async (_what, steps) => {
    await failure(setup(steps).client.live());
  });
});

describe("a deploy", () => {
  it("sends the digest, says it has started, and returns only when Render says live", async () => {
    const { client, requests, lines } = setup([
      started,
      state("update_in_progress"),
      state("update_in_progress"),
      state("live"),
    ]);
    let begun = 0;
    await client.deploy(NEW, () => (begun += 1));
    expect(begun).toBe(1);
    expect(requests.map(({ init }) => init.method)).toEqual(["POST", "GET", "GET", "GET"]);
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({ imageUrl: `${IMAGE}@${NEW}` });
    expect(lines).toEqual(["update_in_progress after 10 s", "live after 30 s"]);
  });

  it.each(["build_failed", "update_failed", "pre_deploy_failed", "canceled", "deactivated"])(
    "negative control: %s is a failure",
    async (status) => {
      const { client } = setup([started, state(status)]);
      expect((await failure(client.deploy(NEW, () => undefined))).message).toContain(status);
    },
  );

  it("negative control: live with another digest is a failure", async () => {
    const { client } = setup([started, state("live", OLD)]);
    expect((await failure(client.deploy(NEW, () => undefined))).message).toContain(
      "not the digest",
    );
  });

  it("survives a lost answer while waiting, but not many in a row, and not a wait without end", async () => {
    await setup([started, "lost", { status: 502 }, state("live")]).client.deploy(
      NEW,
      () => undefined,
    );
    const gone = setup([started, "lost"]);
    await failure(gone.client.deploy(NEW, () => undefined));
    expect(gone.requests).toHaveLength(1 + 6);
    const slow = setup([started, state("update_in_progress")]);
    expect((await failure(slow.client.deploy(NEW, () => undefined))).message).toContain(
      "12 minutes",
    );
  });

  it.each<[string, Step[], boolean]>([
    ["refused (a 4xx): nothing was started", [{ status: 403 }], false],
    ["a 5xx: it may have started", [{ status: 500 }], true],
    ["no answer: it may have started", ["lost"], true],
    ["queued (202, no id): it has started", [{ status: 202, body: {} }], true],
  ])("whether a rollback is due: %s", async (_what, steps, expected) => {
    let begun = false;
    const error = await failure(setup(steps).client.deploy(NEW, () => (begun = true)));
    expect(begun).toBe(expected);
    expect(error.message).not.toBe("");
  });

  it("refuses anything that is not a digest before a request is made", async () => {
    for (const not of ["", "latest", `${NEW}x`, `${IMAGE}@${NEW}`]) {
      const { client, requests } = setup([started]);
      await failure(client.deploy(not, () => undefined));
      expect(requests).toHaveLength(0);
    }
  });
});

describe("what is printed", () => {
  it("no message holds the key, the service id, the deploy id or the answer's body", async () => {
    const sentinel = randomBytes(12).toString("hex");
    const cases: Step[][] = [
      ["lost"],
      [{ status: 401, body: { message: sentinel } }],
      [{ status: 400, body: { code: sentinel, message: sentinel } }],
      [started, { status: 404, body: { message: `${DEPLOY_ID} ${sentinel}` } }],
      [started, state("update_failed")],
      [started, { body: { id: DEPLOY_ID, status: `x ${sentinel}` } }],
    ];
    for (const [index, steps] of cases.entries()) {
      const { client, key, serviceId, lines } = setup(steps);
      const { message } = await failure(client.deploy(NEW, () => undefined));
      const text = [message, ...lines].join("\n");
      for (const secret of [key, serviceId, DEPLOY_ID, sentinel]) {
        expect(text.includes(secret), `case ${index}`).toBe(false);
      }
    }
  });

  it("a missing permission is named, with every identifier in Render's sentence cut out", async () => {
    const key = randomKey();
    const body = {
      code: "insufficient_token_scope",
      message: `key ${key} of tea-abc123 lacks deploys:run on srv-zzz999`,
    };
    const { client } = setup([{ status: 403, body }], { key });
    const { message } = await failure(client.live());
    expect(message).toContain("403 (insufficient_token_scope)");
    expect(message).toContain("lacks deploys:run on [redacted]");
    expect(message).not.toMatch(/rnd_|tea-|srv-/);
  });

  it("a key or service id that is missing or pasted with a line break is refused without being quoted", () => {
    const value = randomKey();
    for (const options of [
      { key: "" },
      { key: `${value}\n` },
      { serviceId: "" },
      { serviceId: value },
    ]) {
      let message = "";
      try {
        setup([started], options);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/^RENDER_(API_KEY|SERVICE_ID) is missing/);
      expect(message).not.toContain(value);
    }
  });
});
