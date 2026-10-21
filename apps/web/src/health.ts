import { healthResponseSchema, type HealthResponse } from "@saas/shared";

/**
 * Asks the API whether it is up. The request is relative, `/api/health`, so the browser always talks
 * to its own origin: in development the Vite proxy forwards it, in production a reverse proxy does
 * (ADR 0003 and ADR 0007: no hard-coded absolute API URL in the frontend). The response is parsed
 * with the same schema the API builds it with, from `@saas/shared`.
 *
 * `fetchImpl` is an injected seam (ADR 0008 rule 17): production uses the browser's fetch.
 */
export async function fetchHealth(fetchImpl: typeof fetch = fetch): Promise<HealthResponse> {
  const response = await fetchImpl("/api/health");
  if (!response.ok) throw new Error(`health check failed with status ${response.status}`);
  return healthResponseSchema.parse(await response.json());
}
