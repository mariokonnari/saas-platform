import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createLogger, createMemoryMailer, MailerError, type Mailer } from "@saas/core";
import type { InvitationSendCheck, TenantHandlerContext } from "@saas/db";
import { describe, expect, it } from "vitest";
import { createHandlers, MailRejectedError } from "../src/handlers.js";

// The invitation.send handler (orgs-and-invites stop 4a; ADR 0014, D15; the owner's choice B), through its public function with a fake job
// scope, the in-memory mailer and the REAL redacting logger. "gone" and D15 are decided by the data layer's findForSend (tested in
// packages/db/test/invitations.test.ts: this file reads no role); what the real job layer and database do end to end is
// packages/db/test/invitation-email.test.ts. Here: the order (the job's transaction closes before the send), which outcome sends, and what
// is logged. Every value that must not leak is made at run time (CLAUDE.md rule 15).

const FROM = "no-reply@example.test";
const unique = (label: string) => `${label}${randomBytes(9).toString("hex")}`;

function ready(): Extract<InvitationSendCheck, { status: "ready" }> {
  return {
    status: "ready",
    invitation: {
      id: randomUUID(),
      email: `${unique("u")}@example.test`,
      expiresAt: new Date("2026-12-01T10:00:00Z"),
    },
  };
}

function setup(options: {
  check: InvitationSendCheck;
  organizationName?: string;
  stored?: boolean;
  mailer?: Mailer;
}) {
  const lines: string[] = [];
  const log = createLogger({
    service: "worker",
    level: "info",
    stream: { write: (line: string) => lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  const memory = createMemoryMailer({ from: FROM });
  const events: string[] = [];
  const hashes: Buffer[] = [];
  const mailer: Mailer = options.mailer ?? {
    send: async (message) => {
      events.push("send");
      await memory.send(message);
    },
  };
  const organizationId = randomUUID();
  const organizationName = options.organizationName ?? unique("Org ");
  const context: TenantHandlerContext = Object.freeze({
    organizationId,
    scoped: async <T>(use: (scope: never) => Promise<T>) => {
      events.push("transaction opened");
      try {
        return await use({
          invitations: {
            findForSend: async () => {
              events.push("find");
              return options.check;
            },
            storeTokenHash: async (_id: string, hash: Buffer) => {
              events.push("store");
              hashes.push(hash);
              return options.stored ?? true;
            },
          },
          organization: { get: async () => ({ id: organizationId, name: organizationName }) },
        } as never);
      } finally {
        events.push("transaction closed");
      }
    },
  });
  const handler = createHandlers({
    log,
    mailer,
    baseUrl: "https://app.example.test",
    production: true,
    messageIdDomain: "example.test",
  })["invitation.send"] as unknown as (job: object, context: TenantHandlerContext) => Promise<void>;
  return {
    memory,
    events,
    hashes,
    text: () => lines.join(""),
    organizationName,
    run: () => {
      const correlationId = randomUUID();
      return handler(
        {
          jobId: randomUUID(),
          attempt: 1,
          correlationId,
          signal: new AbortController().signal,
          payload: { v: 1, correlationId, organizationId, invitationId: randomUUID() },
        },
        context,
      );
    },
  };
}

describe("invitation.send", () => {
  it("sends one email with the token in the fragment, AFTER the job's transaction closed, and the hash it stored is the token's SHA-256", async () => {
    const check = ready();
    const s = setup({ check });
    await s.run();
    expect(s.events).toEqual(["transaction opened", "find", "store", "transaction closed", "send"]);
    const [sent] = s.memory.sent;
    expect(sent!.to).toBe(check.invitation.email);
    const link = /https:\/\/\S+/.exec(sent!.text)![0];
    expect(link.startsWith("https://app.example.test/invitations/accept#token=")).toBe(true);
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
    expect(s.hashes).toHaveLength(1);
    expect(s.hashes[0]!.equals(createHash("sha256").update(token).digest())).toBe(true);
    expect(sent!.text).toContain("until 2026-12-01 (UTC)");
    expect(sent!.text).toContain(s.organizationName);
    // The subject is fixed text: the organization's name (free text) is in the body only. No role is named.
    expect(sent!.subject).toBe("You have been invited to a workspace");
    expect(sent!.subject).not.toContain(s.organizationName);
    expect(sent!.text).not.toMatch(/\bas (owner|admin|member|viewer)\b/);
    // Nothing that names the invitation or the person is logged: ids only.
    for (const value of [token, check.invitation.email, s.organizationName, link]) {
      expect(s.text()).not.toContain(value);
    }
    expect(s.text()).toContain("invitation email sent");
  });

  it("the organization's name is escaped in the HTML (it is typed by a person)", async () => {
    const name = `<script>${unique("x")}</script>`;
    const s = setup({ check: ready(), organizationName: name });
    await s.run();
    const [sent] = s.memory.sent;
    expect(sent!.html).not.toContain("<script>");
    expect(sent!.html).toContain("&lt;script&gt;");
  });

  it("gone (revoked, expired, deleted): nothing is stored or sent, the job completes, one info line", async () => {
    const s = setup({ check: { status: "gone" } });
    await s.run();
    expect(s.events).toEqual(["transaction opened", "find", "transaction closed"]);
    expect(s.memory.sent).toEqual([]);
    expect(s.hashes).toEqual([]);
    expect(s.text()).toContain("invitation no longer pending, nothing sent");
  });

  it("D15, decided by the data layer (inviter_refused): nothing stored or sent, one warning", async () => {
    const s = setup({ check: { status: "inviter_refused" } });
    await s.run();
    expect(s.events).toEqual(["transaction opened", "find", "transaction closed"]);
    expect(s.memory.sent).toEqual([]);
    expect(s.hashes).toEqual([]);
    expect(s.text()).toContain("inviter may no longer invite, nothing sent");
  });

  it("the hash could not be stored (the row went away inside the transaction): nothing is sent", async () => {
    const s = setup({ check: ready(), stored: false });
    await s.run();
    expect(s.memory.sent).toEqual([]);
    expect(s.text()).toContain("invitation no longer pending, nothing sent");
  });

  it("a permanent mail failure is a MailRejectedError (no retries); a transient one is rethrown for the policy to retry", async () => {
    const permanent = setup({
      check: ready(),
      mailer: {
        send: async () =>
          Promise.reject(
            new MailerError({ kind: "permanent", code: "EENVELOPE", responseCode: 550 }),
          ),
      },
    });
    await expect(permanent.run()).rejects.toBeInstanceOf(MailRejectedError);
    const transient = setup({
      check: ready(),
      mailer: {
        send: async () => Promise.reject(new MailerError({ kind: "transient", code: "ESOCKET" })),
      },
    });
    await expect(transient.run()).rejects.toBeInstanceOf(MailerError);
    expect(transient.text()).toContain("email send failed");
  });
});
