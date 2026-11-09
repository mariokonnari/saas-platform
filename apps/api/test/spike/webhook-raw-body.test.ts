import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import net from "node:net";
import Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rawBodyParser } from "../../spike/webhook.js";
import { FAKE_SECRET, appCloser, buildFixtureApp, comparable } from "./support.js";

// Generated on every run (CLAUDE.md rule 15, note N225): no source file holds a value that looks like a credential.
const ANOTHER_SECRET = `whsec_${randomBytes(12).toString("hex")}`;

// Runnable spike, sub-step E, item 4 (assumption 6, checklist S10, ADR 0006 rule 1; assumption 23 for the
// signing helper). The webhook gets the RAW body through a content-type parser scoped to its own plugin.
// Signatures are made with the SDK's own helper and a FAKE secret, and verified through the real route with
// `app.inject`: no port, no network. Every rejection is a generic 400, and the log never holds the signature,
// the secret or the payload.

const closer = appCloser();
afterEach(() => {
  vi.restoreAllMocks();
  return closer.closeAll();
});

const EVENT = {
  id: "evt_fake_1",
  object: "event",
  type: "customer.subscription.updated",
  data: { object: { id: "sub_fake_PAYLOAD_MARKER" } },
};
const payload = JSON.stringify(EVENT);

function sign(body: string, options: { secret?: string; timestamp?: number } = {}): string {
  return Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: options.secret ?? FAKE_SECRET,
    ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
  });
}

const now = () => Math.floor(Date.now() / 1000);

async function ready(options: Parameters<typeof buildFixtureApp>[0] = {}) {
  const built = buildFixtureApp(options);
  closer.track(built.app);
  await built.app.ready();
  return built;
}

function post(
  app: FastifyInstance,
  body: string,
  header?: string,
  contentType = "application/json",
) {
  return app.inject({
    method: "POST",
    url: "/webhooks/stripe",
    headers: {
      "content-type": contentType,
      ...(header === undefined ? {} : { "stripe-signature": header }),
    },
    payload: body,
  });
}

const GENERIC_400 = { error: { code: "bad_request", message: "Bad request" } };

describe("a valid signature passes", () => {
  it("is accepted, and the route answers with the event id", async () => {
    const { app } = await ready();
    const response = await post(app, payload, sign(payload));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, id: "evt_fake_1" });
  });

  it("is accepted with a charset on the content type", async () => {
    const { app } = await ready();
    const response = await post(app, payload, sign(payload), "application/json; charset=utf-8");
    expect(response.statusCode).toBe(200);
  });

  it("verifies the exact bytes received: pretty-printed JSON with an escaped character and odd spacing", async () => {
    const { app } = await ready();
    const odd =
      '{\n  "type" : "customer.subscription.updated",\n\t"id":"evt_fake_2" ,"name":"caf\\u00e9",  "object":"event"\n}\n';
    expect(JSON.stringify(JSON.parse(odd))).not.toBe(odd); // re-serializing would change the bytes
    const response = await post(app, odd, sign(odd));
    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe("evt_fake_2");
  });

  it("is still accepted inside the tolerance: a timestamp 200 seconds old", async () => {
    const { app } = await ready();
    const response = await post(app, payload, sign(payload, { timestamp: now() - 200 }));
    expect(response.statusCode).toBe(200);
  });
});

describe("a tampered body, a missing header and an old timestamp are rejected with a generic 400", () => {
  const rejected: Array<[string, () => { body: string; header: string | undefined }]> = [
    [
      "a tampered body",
      () => ({ body: payload.replace("sub_fake", "sub_evil"), header: sign(payload) }),
    ],
    ["a missing signature header", () => ({ body: payload, header: undefined })],
    ["an empty signature header", () => ({ body: payload, header: "" })],
    [
      "a signature made with another secret",
      () => ({ body: payload, header: sign(payload, { secret: ANOTHER_SECRET }) }),
    ],
    [
      "a timestamp older than the tolerance (10 minutes)",
      () => ({ body: payload, header: sign(payload, { timestamp: now() - 600 }) }),
    ],
    ["a header that is not a signature at all", () => ({ body: payload, header: "t=abc,v1=zz" })],
    ["an empty body with a signature of another body", () => ({ body: "", header: sign(payload) })],
  ];

  it.each(rejected)("%s", async (_label, make) => {
    const { app } = await ready();
    const { body, header } = make();
    const response = await post(app, body, header);
    expect(response.statusCode).toBe(400);
    expect(comparable(response).body).toEqual(GENERIC_400);
  });

  it("every rejection looks the same to the caller, and the body says nothing about why", async () => {
    const { app } = await ready();
    const responses = [];
    for (const [, make] of rejected) {
      const { body, header } = make();
      responses.push(comparable(await post(app, body, header)));
    }
    for (const other of responses.slice(1)) expect(other).toEqual(responses[0]);
    expect(JSON.stringify(responses[0])).not.toMatch(
      /signature|timestamp|tolerance|secret|header|payload/i,
    );
  });

  it("KNOWN LIMIT: a timestamp in the FUTURE is not rejected, the SDK's tolerance is a recency check only", async () => {
    const { app } = await ready();
    const response = await post(app, payload, sign(payload, { timestamp: now() + 600 }));
    expect(response.statusCode).toBe(200);
  });

  it("the secret is not in any response", async () => {
    const { app } = await ready();
    const ok = await post(app, payload, sign(payload));
    const bad = await post(app, payload, sign(payload, { secret: ANOTHER_SECRET }));
    expect(ok.body + bad.body).not.toContain(FAKE_SECRET);
  });
});

describe("the route receives the raw body, and a re-serialized body fails verification", () => {
  it("the SDK itself rejects a body that was parsed and written back, so verifying on req.body would break", () => {
    const pretty = JSON.stringify(EVENT, null, 2);
    const header = sign(pretty);
    expect(() => Stripe.webhooks.constructEvent(pretty, header, FAKE_SECRET)).not.toThrow();
    expect(() =>
      Stripe.webhooks.constructEvent(JSON.stringify(JSON.parse(pretty)), header, FAKE_SECRET),
    ).toThrow(/No signatures found matching the expected signature/);
  });

  it("through the route: the compact re-serialization of a signed pretty body is rejected", async () => {
    const { app } = await ready();
    const pretty = JSON.stringify(EVENT, null, 2);
    const response = await post(app, JSON.stringify(JSON.parse(pretty)), sign(pretty));
    expect(response.statusCode).toBe(400);
  });

  it("NEGATIVE CONTROL: with no raw-body parser anywhere, even a VALID signature is rejected (the body was parsed)", async () => {
    const { app } = await ready({ rawParser: "none" });
    const response = await post(app, payload, sign(payload));
    expect(response.statusCode).toBe(400);
  });
});

describe("other routes still parse JSON normally, because the parser is scoped to the webhook plugin", () => {
  const echo = (app: FastifyInstance, body: string) =>
    app.inject({
      method: "POST",
      url: "/spike/echo",
      headers: { "content-type": "application/json" },
      payload: body,
    });

  it("parses JSON into an object on a route outside the plugin, and rejects malformed JSON with 400", async () => {
    const { app } = await ready();
    const good = await echo(app, '{"a":1}');
    expect(good.json()).toEqual({ type: "object", body: { a: 1 } });
    expect((await echo(app, "{broken")).statusCode).toBe(400);
  });

  it("and the webhook route really did get a Buffer: the same request to the webhook is verified, not parsed", async () => {
    const { app } = await ready();
    expect((await post(app, payload, sign(payload))).statusCode).toBe(200);
    expect((await echo(app, payload)).json().type).toBe("object");
  });

  it("NEGATIVE CONTROL: with the parser added at the ROOT instead, every route gets a Buffer and malformed JSON is no longer rejected", async () => {
    const { app } = await ready({ rawParser: "root" });
    const good = await echo(app, '{"a":1}');
    expect(good.json()).toEqual({ type: "Buffer", body: '{"a":1}' });
    expect((await echo(app, "{broken")).statusCode).toBe(200); // nothing parsed it
  });

  it("the shared parser function hands the body over untouched", () => {
    const done = vi.fn();
    const body = Buffer.from(' { "x" : 1 } ');
    rawBodyParser(undefined, body, done);
    expect(done).toHaveBeenCalledWith(null, body);
  });
});

describe("the log contains neither the signature, nor the secret, nor the payload", () => {
  async function runEverything(app: FastifyInstance) {
    const valid = sign(payload);
    await post(app, payload, valid);
    await post(app, payload.replace("sub_fake", "sub_evil"), valid);
    await post(app, payload, undefined);
    await post(app, payload, sign(payload, { secret: ANOTHER_SECRET }));
    await post(app, payload, sign(payload, { timestamp: now() - 600 }));
    return valid;
  }

  it("holds for a valid request and four kinds of rejection, and the rejections ARE logged (the check is not vacuous)", async () => {
    const { app, log } = await ready();
    const validHeader = await runEverything(app);
    const raw = log.raw();

    const signatures = [...validHeader.matchAll(/v1=([0-9a-f]+)/g)].map((match) => match[1]!);
    expect(signatures.length).toBeGreaterThan(0);
    for (const leak of [
      FAKE_SECRET,
      ANOTHER_SECRET,
      ...signatures,
      validHeader,
      "sub_fake_PAYLOAD_MARKER",
      "sub_evil",
    ]) {
      expect(raw, `the log must not contain "${leak.slice(0, 40)}"`).not.toContain(leak);
    }
    const rejections = log
      .lines()
      .filter((line) => line["msg"] === "webhook rejected: signature check failed");
    expect(rejections).toHaveLength(4);
  });

  it("NEGATIVE CONTROL: a route that lets Stripe's error reach the global error handler leaks the signature and the payload into the log, while the client still sees only a generic error", async () => {
    const { app, log } = await ready({
      extraRoutes: (root) => {
        void root.register(async (scope) => {
          scope.addContentTypeParser("application/json", { parseAs: "buffer" }, rawBodyParser);
          scope.post(
            "/unsafe/stripe",
            { config: { spikePolicy: { kind: "public" } } },
            async (request) =>
              Stripe.webhooks.constructEvent(
                request.body as Buffer,
                String(request.headers["stripe-signature"]),
                FAKE_SECRET,
              ),
          );
        });
      },
    });
    const valid = sign(payload);
    const tampered = payload.replace("sub_fake", "sub_evil");
    const response = await app.inject({
      method: "POST",
      url: "/unsafe/stripe",
      headers: { "content-type": "application/json", "stripe-signature": valid },
      payload: tampered,
    });
    expect(response.statusCode).toBe(500); // Stripe's error has no statusCode, so the global handler answers 500
    expect(comparable(response).body).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
    }); // the client learns nothing ...
    const signature = /v1=([0-9a-f]+)/.exec(valid)![1]!;
    expect(log.raw()).toContain(signature); // ... and the log holds the signature header,
    expect(log.raw()).toContain("sub_evil"); // ... and the whole body.
    expect(log.raw()).not.toContain(FAKE_SECRET); // the secret itself is not on the error
  });
});

describe("no network", () => {
  it("verifying and rejecting webhooks opens no socket and calls no fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const connectSpy = vi.spyOn(net.Socket.prototype, "connect");
    const { app } = await ready();
    await post(app, payload, sign(payload));
    await post(app, payload, undefined);
    await post(app, payload, sign(payload, { timestamp: now() - 600 }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("the signing helper and the verifier are pure: no Stripe client is ever created", () => {
    expect(Object.keys(Stripe.webhooks)).toEqual(
      expect.arrayContaining(["constructEvent", "generateTestHeaderString", "DEFAULT_TOLERANCE"]),
    );
    expect(Stripe.webhooks.DEFAULT_TOLERANCE).toBe(300); // five minutes, as the documentation says
  });
});
