import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type InvitationCreate,
  type VerifiedContext,
} from "../../src/index.js";
import { AUDIT } from "./audit.js";
import { addMember, newOrganization, newUser } from "./seed.js";

// Test support for accept and register (orgs-and-invites stop 4b): a team, an invitation made through the real `create`, and a token
// whose SHA-256 is stored as the invitation job stores it (the job itself is tested in invitation-email.test.ts). Every token and
// address is made at run time (CLAUDE.md rule 15).

export const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();
export const newToken = (): string => randomBytes(32).toString("base64url");
export const address = (label = "invitee"): string =>
  `${label}-${randomBytes(6).toString("hex")}@example.test`;

export interface Pending {
  id: string;
  organizationId: string;
  email: string;
  token: string;
  hash: Buffer;
}

export function invitationKit(owner: pg.Client, database: () => Database) {
  /** A fresh organization with an owner and an admin, and their contexts. */
  async function team() {
    const organizationId = (await newOrganization(owner)).id;
    const ownerUser = await newUser(owner, `Owner ${randomBytes(3).toString("hex")}`);
    const adminUser = await newUser(owner, `Admin ${randomBytes(3).toString("hex")}`);
    await addMember(owner, organizationId, ownerUser.id, "owner");
    await addMember(owner, organizationId, adminUser.id, "admin");
    return {
      organizationId,
      ownerUser,
      adminUser,
      owner: (await verifyMembership(database(), ownerUser.id, organizationId))!,
      admin: (await verifyMembership(database(), adminUser.id, organizationId))!,
    };
  }

  /** An invitation made by `create`, then given a token as the job would: only the hash is stored. */
  async function pending(
    context: VerifiedContext,
    email = address(),
    role: "admin" | "member" | "viewer" = "member",
  ): Promise<Pending> {
    const result = await withOrganization(database(), context, (scope) =>
      scope.invitations.create({ email, role }, AUDIT),
    );
    if (!result.ok) throw new Error(`create refused: ${result.reason}`);
    const id = (result as Extract<InvitationCreate, { ok: true }>).invitation.id;
    const token = newToken();
    const hash = sha256(token);
    await owner.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [id, hash]);
    return { id, organizationId: context.organizationId, email, token, hash };
  }

  /** An account that signed up and never verified: a users row, no credential, one live verification token (its hash returned). */
  async function unverifiedAccount(email: string, name: string) {
    const { rows } = await owner.query<{ id: string }>(
      "INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id",
      [email, name],
    );
    const id = rows[0]!.id;
    const verificationToken = newToken();
    await owner.query(
      `INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at)
       VALUES ($1, $2, 'email_verification', now() + interval '1 day')`,
      [sha256(verificationToken), id],
    );
    return { id, verificationToken };
  }

  return { team, pending, unverifiedAccount };
}
