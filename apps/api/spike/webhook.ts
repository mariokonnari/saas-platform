// THROWAWAY (runnable spike, sub-step E; assumption 6, ADR 0006 rule 1). A Stripe webhook route that verifies
// the signature on the RAW body. The raw body comes from a content-type parser that is added inside the
// webhook plugin only, so every other route keeps Fastify's normal JSON parsing. No network call: only the
// SDK's pure signature check is used (`Stripe.webhooks`), never a Stripe client.
import type { FastifyInstance } from "fastify";
import Stripe from "stripe";
import { errorBody } from "../src/errors.js";

export interface WebhookOptions {
  /** The signing secret. Fake in every test. */
  secret: string;
  /**
   * Where the raw-body parser lives. "plugin" is the design. "root" and "none" exist only for the controls that
   * show what goes wrong: "root" changes every route, "none" leaves the webhook with a parsed body.
   */
  parser: "plugin" | "root" | "none";
}

/** The parser: hand the body over exactly as received, as a Buffer, without parsing it. */
export function rawBodyParser(
  _request: unknown,
  body: Buffer,
  done: (error: Error | null, body?: Buffer) => void,
): void {
  done(null, body);
}

export function registerStripeWebhook(
  app: FastifyInstance,
  { secret, parser }: WebhookOptions,
): void {
  void app.register(async (scope) => {
    if (parser === "plugin") {
      scope.addContentTypeParser("application/json", { parseAs: "buffer" }, rawBodyParser);
    }

    // No route policy: the spike app has no registry since S8 was retired (brief note N316); the real Stripe route will
    // declare the `webhook` policy that the real registry reserves today.
    scope.post(
      "/webhooks/stripe",
      async (request, reply) => {
        const header = request.headers["stripe-signature"];
        try {
          const event = Stripe.webhooks.constructEvent(
            request.body as Buffer,
            typeof header === "string" ? header : "",
            secret,
          );
          return { received: true, id: event.id };
        } catch {
          // The error is NOT logged and NOT passed on: Stripe's signature error carries the signature
          // header and the whole payload as properties, and the global error handler would log them.
          // A fixed message says that a request was rejected, and nothing about why.
          request.log.warn("webhook rejected: signature check failed");
          return reply.code(400).send(errorBody(400, request.id));
        }
      },
    );
  });
}
