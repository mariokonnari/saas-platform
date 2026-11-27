import { randomBytes, randomUUID } from "node:crypto";
import {
  AuditErasureError,
  ROLE_NAMES,
  type AuditErasureOptions,
  type AuditErasureReport,
  type InviteeErasureOptions,
} from "@saas/db/ops";
import { describe, expect, it } from "vitest";
import { runErasure, type ErasureDeps } from "../src/commands/erasure.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../src/io.js";

// `ops erasure --user <uuid>` (audit foundation stop 7) with the database function replaced by a fake: the command
// line it accepts, the one variable it reads, the user it insists on, the exit codes, and that it prints counts only,
// never the URL, the password or the person's id. The real function runs against PostgreSQL in
// packages/db/test/audit-erasure.test.ts, including the real command as a child process.

// Sentinels made at run time (CLAUDE.md rule 15).
const token = () => randomBytes(12).toString("hex");
const ERASURE_PASSWORD = `erasure-${token()}`;
const erasureUrl = `postgres://${ROLE_NAMES.erasure}:${ERASURE_PASSWORD}@127.0.0.1:5432/db`;
const env = { ERASURE_DATABASE_URL: erasureUrl };

function fakes(
  result: AuditErasureReport | Error = {
    organizations: 2,
    deletedPerOrganization: [3, 1],
    deletedRows: 4,
  },
) {
  const calls: AuditErasureOptions[] = [];
  const inviteeCalls: InviteeErasureOptions[] = [];
  const deps: ErasureDeps = {
    eraseAuditSubjects: async (options) => {
      calls.push(options);
      if (result instanceof Error) throw result;
      return result;
    },
    eraseInviteeSnapshots: async (options) => {
      inviteeCalls.push(options);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { deps, calls, inviteeCalls };
}

async function run(
  args: string[],
  deps: ErasureDeps,
  environment: Record<string, string | undefined> = env,
  stdin?: string,
) {
  const out: string[] = [];
  const err: string[] = [];
  let reads = 0;
  const code = await runErasure(
    {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      env: environment,
      args,
      ...(stdin === undefined
        ? {}
        : {
            stdin: async () => {
              reads += 1;
              return stdin;
            },
          }),
    },
    deps,
  );
  return { code, out: out.join("\n"), err: err.join("\n"), reads: () => reads };
}

describe("ops erasure: the command line", () => {
  it.each([
    ["nothing", []],
    ["no user id", ["--user"]],
    ["an id that is not a uuid", ["--user", "someone@example.test"]],
    ["another flag", ["--email", randomUUID()]],
    ["a second person", ["--user", randomUUID(), randomUUID()]],
  ])(
    "refuses %s with 64, before reading the environment or calling anything",
    async (_label, args) => {
      const { deps, calls } = fakes();
      const result = await run(args as string[], deps, {});
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("expected --user <uuid>");
      expect(calls).toEqual([]);
    },
  );

  it("passes the id lower-cased and the erasure URL, and nothing else", async () => {
    const { deps, calls } = fakes();
    const id = randomUUID();
    const result = await run(["--user", id.toUpperCase()], deps);
    expect(result.code).toBe(EXIT_OK);
    expect(calls).toEqual([{ connectionString: erasureUrl, userId: id }]);
  });
});

describe("ops erasure: the environment and the role", () => {
  it("reads only ERASURE_DATABASE_URL: without it, 78 and no call; the other URLs are not enough", async () => {
    const { deps, calls } = fakes();
    const result = await run(["--user", randomUUID()], deps, {
      MIGRATION_DATABASE_URL: `postgres://${ROLE_NAMES.migration}:${token()}@127.0.0.1:5432/db`,
      RUNTIME_DATABASE_URL: `postgres://${ROLE_NAMES.runtime}:${token()}@127.0.0.1:5432/db`,
    });
    expect(result.code).toBe(EXIT_CONFIG);
    expect(result.err).toContain("ERASURE_DATABASE_URL");
    expect(calls).toEqual([]);
  });

  it("refuses a URL whose user is not the erasure role, with 78 and no call; CONTROL: the erasure role runs", async () => {
    for (const user of [ROLE_NAMES.migration, ROLE_NAMES.runtime, "admin_user"]) {
      const { deps, calls } = fakes();
      const result = await run(["--user", randomUUID()], deps, {
        ERASURE_DATABASE_URL: `postgres://${user}:${token()}@127.0.0.1:5432/db`,
      });
      expect(result.code, user).toBe(EXIT_CONFIG);
      expect(result.err, user).toContain(`must use the user ${ROLE_NAMES.erasure}`);
      expect(calls, user).toEqual([]);
    }
    expect((await run(["--user", randomUUID()], fakes().deps)).code).toBe(EXIT_OK);
  });
});

describe("ops erasure: what it prints", () => {
  it("counts only: the rows, the organizations and the rows per organization; never the id, the URL or the password", async () => {
    const id = randomUUID();
    const result = await run(["--user", id], fakes().deps);
    expect(result.out).toContain(
      "ops erasure: deleted 4 audit_subjects row(s) of this person in 2 organization(s) (3, 1).",
    );
    expect(result.out).toContain("audit_logs is unchanged");
    for (const secret of [id, erasureUrl, ERASURE_PASSWORD]) {
      expect(result.out + result.err).not.toContain(secret);
    }
  });

  it("a second run that finds nothing reports zero and exits 0", async () => {
    const result = await run(
      ["--user", randomUUID()],
      fakes({ organizations: 0, deletedPerOrganization: [], deletedRows: 0 }).deps,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain(
      "deleted 0 audit_subjects row(s) of this person in 0 organization(s).",
    );
  });

  it("a failure after some organizations: exit 1, the SQLSTATE and what was already erased, nothing else", async () => {
    const failure = new AuditErasureError(
      "a statement failed; run the command again to finish",
      "55P03",
      {
        organizations: 3,
        deletedPerOrganization: [2],
        deletedRows: 2,
      },
    );
    const result = await run(["--user", randomUUID()], fakes(failure).deps);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.err).toContain("(55P03)");
    expect(result.err).toContain("Already erased: 2 row(s) in 1 of 3 organization(s).");
  });

  it("a connection failure that names the URL is redacted", async () => {
    const result = await run(
      ["--user", randomUUID()],
      fakes(new Error(`connect ECONNREFUSED ${erasureUrl}`)).deps,
    );
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.err).not.toContain(ERASURE_PASSWORD);
    expect(result.err).not.toContain(erasureUrl);
  });
});

// `ops erasure --email-stdin` (ADR 0014 D8, orgs-and-invites stop 4b): the invitee's address on standard input, never the command line.
describe("ops erasure --email-stdin", () => {
  const address = () => `invitee-${token()}@example.test`;

  it("reads the address from standard input (its first line, trimmed) and passes it to the address erasure; prints counts only", async () => {
    const f = fakes();
    const email = address();
    const result = await run(["--email-stdin"], f.deps, env, `  ${email}  \nignored second line\n`);
    expect(result.code).toBe(EXIT_OK);
    expect(f.inviteeCalls).toEqual([{ connectionString: erasureUrl, email }]);
    expect(f.calls).toEqual([]);
    expect(result.out).toContain(
      "deleted 4 audit_subjects row(s) of this invitee (no user id) in 2 organization(s) (3, 1).",
    );
    for (const text of [result.out, result.err]) {
      expect(text).not.toContain(email);
      expect(text).not.toContain(ERASURE_PASSWORD);
    }
  });

  it.each([
    ["the address as an argument after the flag", (email: string) => ["--email-stdin", email]],
    ["the address as an argument with another flag", (email: string) => ["--email", email]],
    ["the address alone", (email: string) => [email]],
  ])(
    "%s: refused (64) before standard input is read, and the address is not echoed",
    async (_, argv) => {
      const f = fakes();
      const email = address();
      const result = await run(argv(email), f.deps, env, `${address()}\n`);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.reads()).toBe(0);
      expect(f.inviteeCalls).toEqual([]);
      expect(result.err).not.toContain(email);
    },
  );

  it.each([
    ["empty standard input", ""],
    ["a blank first line", "   \nsomeone@example.test\n"],
    ["more than 1024 characters", `${"a".repeat(1100)}@example.test`],
  ])("%s: refused (64), nothing erased", async (_, stdin) => {
    const f = fakes();
    const result = await run(["--email-stdin"], f.deps, env, stdin);
    expect(result.code).toBe(EXIT_USAGE);
    expect(f.inviteeCalls).toEqual([]);
  });

  it("a failure of the address erasure: exit 1 with counts of what was done, never the address", async () => {
    const email = address();
    const f = fakes(
      new AuditErasureError(
        "a statement failed; the organizations already done stay erased, run the command again to finish",
        "57014",
        {
          organizations: 2,
          deletedPerOrganization: [1],
          deletedRows: 1,
        },
      ),
    );
    const result = await run(["--email-stdin"], f.deps, env, email);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.err).toContain("Already erased: 1 row(s) in 1 of 2 organization(s).");
    expect(result.err).not.toContain(email);
  });

  it("the wrong role in the URL: 78 before standard input is read", async () => {
    const f = fakes();
    const result = await run(
      ["--email-stdin"],
      f.deps,
      { ERASURE_DATABASE_URL: `postgres://${ROLE_NAMES.runtime}:${token()}@127.0.0.1:5432/db` },
      address(),
    );
    expect(result.code).toBe(EXIT_CONFIG);
    expect(result.reads()).toBe(0);
  });
});
