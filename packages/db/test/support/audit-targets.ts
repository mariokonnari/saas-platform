import { randomUUID } from "node:crypto";
import type pg from "pg";

// Test support (orgs-and-invites stop 2): a real target for an audit event. Since ADR 0014 D7 the writer refuses a target
// that is not in the context's organization (TARGET_NOT_FOUND), so a test that needs "some project event" names a real
// project. It is inserted as the table OWNER (the migration role), which records no event, so a test's event counts stay
// exactly what they were: the project exists only to be the target.

/** Inserts a project of `organizationId` as the owner and returns its id. The name is unique per call. */
export async function seedProject(
  owner: pg.Client,
  context: { readonly organizationId: string; readonly userId: string },
): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO projects (organization_id, name, created_by_user_id) VALUES ($1, $2, $3) RETURNING id",
    [context.organizationId, `Target ${randomUUID().slice(0, 8)}`, context.userId],
  );
  return rows[0]!.id;
}
