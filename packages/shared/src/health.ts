import { z } from "zod";

/**
 * The response of the API's liveness endpoint, GET /health. The one example schema of the scaffold:
 * the API builds its response with it and the web app parses the response with it, which proves the
 * wiring through the compiled package. It is not strict: a later field must not break an older client.
 */
export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
