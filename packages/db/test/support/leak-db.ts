import type pg from "pg";

// The ONLY raw SQL of the cross-tenant leak suite (decision D6, note N120): `test/leak/**` may not import `sql`
// or `pg` or call `.query()` (a scoped lint profile, note N138), so everything the suite asks the database
// directly, as the table owner or as the runtime role, is a function here, with a name that says what it shows.
//
// "Directly" is the point. The leak suite attacks through the PUBLIC API of the data layer; when it then asks
// "is the other organization's row still the same?", the answer must not come from the layer under test.

export interface ProjectRow {
  id: string;
  organization_id: string;
  name: string;
  created_by_user_id: string;
  created_at: Date;
  updated_at: Date;
}

/** `"ok"` when the statement worked, otherwise its SQLSTATE (or `"error"` for something that has none). */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "error";
  }
}

/** The table owner (migration role) for seeding and for reading rows back, and the runtime role for what it must NOT do. */
export function leakDb(owner: pg.Client, runtime: pg.Client) {
  const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    (await owner.query<T>(text, values)).rows;

  return {
    // ---- reading rows back, as the owner -------------------------------------------------------------------
    async projectRow(id: string): Promise<ProjectRow | undefined> {
      return (await rows<ProjectRow>("SELECT * FROM projects WHERE id = $1", [id]))[0];
    },
    async projectIdsOf(organizationId: string): Promise<string[]> {
      const found = await rows<{ id: string }>(
        "SELECT id FROM projects WHERE organization_id = $1",
        [organizationId],
      );
      return found.map((row) => row.id).sort();
    },
    async projectCount(): Promise<number> {
      return (await rows<{ n: number }>("SELECT count(*)::int AS n FROM projects"))[0]!.n;
    },
    async tableExists(name: string): Promise<boolean> {
      return (
        await rows<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [
          `public.${name}`,
        ])
      )[0]!.found;
    },
    async organizationRow(id: string) {
      return (
        await rows<{ id: string; name: string }>(
          "SELECT id, name FROM organizations WHERE id = $1",
          [id],
        )
      )[0];
    },
    async membershipUserIds(organizationId: string): Promise<string[]> {
      const found = await rows<{ user_id: string }>(
        "SELECT user_id FROM memberships WHERE organization_id = $1",
        [organizationId],
      );
      return found.map((row) => row.user_id).sort();
    },
    async membershipRole(organizationId: string, userId: string): Promise<string | undefined> {
      return (
        await rows<{ role: string }>(
          "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
          [organizationId, userId],
        )
      )[0]?.role;
    },
    /** The column lists of the UNIQUE constraints of a table, read from the catalog. */
    async uniqueConstraints(table: string): Promise<string[][]> {
      const found = await rows<{ columns: string[] }>(
        `SELECT ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
                        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
                       ORDER BY u.ord) AS columns
           FROM pg_constraint c WHERE c.conrelid = ('public.' || $1)::regclass AND c.contype = 'u'`,
        [table],
      );
      return found.map((row) => row.columns);
    },

    // ---- changing the world, as the owner ------------------------------------------------------------------
    async deleteMembership(organizationId: string, userId: string): Promise<void> {
      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        organizationId,
        userId,
      ]);
    },
    /** A SQLSTATE or "ok": the database's own constraints, shown without the data layer. */
    insertMembership(organizationId: string, userId: string, role: string): Promise<string> {
      return outcome(() =>
        owner.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
          [organizationId, userId, role],
        ),
      );
    },

    /** A new person, inserted as the owner, for a test that must not change the fixture's members. Returns the id. */
    async insertUser(): Promise<string> {
      const [row] = await rows<{ id: string }>(
        "INSERT INTO users (email, name) VALUES ('temp-' || gen_random_uuid() || '@example.com', 'A temporary member') RETURNING id",
      );
      return row!.id;
    },
    /** Every membership of one organization as (user id, role), in a fixed order: the "nothing changed" check. */
    async membershipRows(organizationId: string) {
      return rows<{ user_id: string; role: string }>(
        "SELECT user_id, role FROM memberships WHERE organization_id = $1 ORDER BY user_id",
        [organizationId],
      );
    },

    // ---- the composite key, on a scratch child table of the real `projects` --------------------------------
    async createScratchChild(): Promise<void> {
      await owner.query(`
        CREATE TABLE leak_scratch_child (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          organization_id uuid NOT NULL REFERENCES organizations (id),
          project_id uuid NOT NULL,
          FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
        )`);
    },
    insertScratchChild(organizationId: string, projectId: string): Promise<string> {
      return outcome(() =>
        owner.query(
          "INSERT INTO leak_scratch_child (organization_id, project_id) VALUES ($1, $2)",
          [organizationId, projectId],
        ),
      );
    },
    /** Points the existing child of `organizationId` at another project: an UPDATE, not only an INSERT. */
    moveScratchChild(organizationId: string, projectId: string): Promise<string> {
      return outcome(() =>
        owner.query("UPDATE leak_scratch_child SET project_id = $2 WHERE organization_id = $1", [
          organizationId,
          projectId,
        ]),
      );
    },
    async dropScratchChild(): Promise<void> {
      await owner.query("DROP TABLE IF EXISTS leak_scratch_child");
    },

    // ---- what the RUNTIME role must not be able to do to memberships --------------------------------------
    runtimeInsertMembership(organizationId: string, userId: string, role: string): Promise<string> {
      return outcome(() =>
        runtime.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
          [organizationId, userId, role],
        ),
      );
    },
    runtimeUpdateMembershipRole(
      organizationId: string,
      userId: string,
      role: string,
    ): Promise<string> {
      return outcome(() =>
        runtime.query(
          "UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2",
          [organizationId, userId, role],
        ),
      );
    },
    /** The runtime role tries to move a membership to another organization: "ok" or the SQLSTATE (orgs-and-invites stop 3). */
    runtimeMoveMembership(
      organizationId: string,
      userId: string,
      otherOrganizationId: string,
    ): Promise<string> {
      return outcome(() =>
        runtime.query(
          "UPDATE memberships SET organization_id = $3 WHERE organization_id = $1 AND user_id = $2",
          [organizationId, userId, otherOrganizationId],
        ),
      );
    },
    /** The runtime role tries to hand a membership to another person: "ok" or the SQLSTATE (orgs-and-invites stop 3). */
    runtimeHandMembership(
      organizationId: string,
      userId: string,
      otherUserId: string,
    ): Promise<string> {
      return outcome(() =>
        runtime.query(
          "UPDATE memberships SET user_id = $3 WHERE organization_id = $1 AND user_id = $2",
          [organizationId, userId, otherUserId],
        ),
      );
    },
    runtimeDeleteMembership(organizationId: string, userId: string): Promise<string> {
      return outcome(() =>
        runtime.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          organizationId,
          userId,
        ]),
      );
    },

    // ---- invitations (orgs-and-invites stop 2; the repository arrived in stop 4a) ----------------------------------
    // Seeded here as the owner, so a fixture invitation exists whatever the repository does; the leak tests then attack it.
    /** Seeds one invitation as the owner and returns its id. The address is unique per call. */
    async insertInvitation(organizationId: string, invitedByUserId: string): Promise<string> {
      const [row] = await rows<{ id: string }>(
        `INSERT INTO invitations (organization_id, email, role, invited_by_user_id)
         VALUES ($1, 'invitee-' || gen_random_uuid() || '@example.com', 'member', $2) RETURNING id`,
        [organizationId, invitedByUserId],
      );
      return row!.id;
    },
    /** Every invitation row, read as the owner, in a fixed order: the "no row changed" check of a test. */
    async allInvitations() {
      return rows<{
        id: string;
        organization_id: string;
        email: string;
        role: string;
        token_hash: string | null;
      }>(
        "SELECT id, organization_id, email, role, encode(token_hash, 'hex') AS token_hash FROM invitations ORDER BY id",
      );
    },

    // ---- the audit tables (audit foundation stop 4) ----------------------------------------------------------
    /** The events of one organization, read as the owner, oldest first. */
    async auditEventsOf(organizationId: string) {
      return rows<{
        id: string;
        organization_id: string;
        action: string;
        actor_user_id: string | null;
        target_id: string | null;
        correlation_id: string | null;
      }>(
        `SELECT id, organization_id, action, actor_user_id, target_id, correlation_id FROM audit.audit_logs
          WHERE organization_id = $1 ORDER BY occurred_at, id`,
        [organizationId],
      );
    },
    /** One event's key, its time as TEXT (never a JavaScript Date: a Date would round the microseconds, note N262). */
    async auditEventKey(id: string) {
      return (
        await rows<{ id: string; organization_id: string; occurred_at: string }>(
          "SELECT id, organization_id, occurred_at::text AS occurred_at FROM audit.audit_logs WHERE id = $1",
          [id],
        )
      )[0];
    },
    /**
     * One event's position as the read writes it (stop 5): its id and its time as UTC text with microseconds, the
     * form inside a cursor. What an attacker who guessed or saw one of B's events would know.
     */
    async auditEventPosition(id: string) {
      return (
        await rows<{ id: string; occurred_at: string }>(
          `SELECT id::text AS id,
                  to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
             FROM audit.audit_logs WHERE id = $1`,
          [id],
        )
      )[0];
    },
    /** The runtime role attaches a subject row to an event, naming `organizationId`: "ok" or the SQLSTATE. */
    runtimeInsertSubject(
      eventId: string,
      occurredAt: string,
      organizationId: string,
      email: string,
    ): Promise<string> {
      return outcome(() =>
        runtime.query(
          `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email)
           VALUES ($1, $2::timestamptz, $3, 'target', $4)`,
          [eventId, occurredAt, organizationId, email],
        ),
      );
    },

    // ---- the control: a read that does NOT go through the data layer, and does leak ------------------------
    /** Every project of every organization: what a forgotten `WHERE organization_id = ...` looks like. */
    async unscopedProjects(): Promise<{ id: string; organizationId: string }[]> {
      const found = await rows<{ id: string; organization_id: string }>(
        "SELECT id, organization_id FROM projects",
      );
      return found.map((row) => ({ id: row.id, organizationId: row.organization_id }));
    },
  };
}

export type LeakDb = ReturnType<typeof leakDb>;
