import { randomBytes } from "node:crypto";
import {
  AuditMaintenanceError,
  ROLE_NAMES,
  type AuditMaintenanceOptions,
  type AuditPartitionReport,
  type AuditPartitionStatus,
} from "@saas/db/ops";
import { describe, expect, it } from "vitest";
import { runAuditPartitions, type AuditPartitionsDeps } from "../src/commands/audit-partitions.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../src/io.js";

// `ops audit-partitions` (audit foundation stop 3) with the database functions replaced by fakes: what it reads, which
// subcommand calls what, the exit codes of the alarms and failures, and that it prints counts and months only, never
// a URL, a password or a value from a row. The real functions run against PostgreSQL in
// packages/db/test/audit-maintenance.test.ts (including the real command as a child process).

// Sentinels made at run time (CLAUDE.md rule 15).
const token = () => randomBytes(12).toString("hex");
const MIGRATION_PASSWORD = `migration-${token()}`;
const migrationUrl = `postgres://${ROLE_NAMES.migration}:${MIGRATION_PASSWORD}@127.0.0.1:5432/db`;
const env = { MIGRATION_DATABASE_URL: migrationUrl };
const NOW = new Date("2031-04-15T12:00:00Z");

const status = (overrides: Partial<AuditPartitionStatus> = {}): AuditPartitionStatus => ({
  currentMonth: "2031-04",
  headroomMonths: 6,
  defaultRows: { logs: 0, subjects: 0 },
  alarms: [],
  ...overrides,
});
const report = (overrides: Partial<AuditPartitionReport> = {}): AuditPartitionReport => ({
  ...status(),
  createdMonths: ["2031-10"],
  skippedMonths: [],
  droppedSubjectsMonths: ["2030-03"],
  droppedLogsMonths: [],
  failures: [],
  ...overrides,
});

function fakes(overrides: Partial<AuditPartitionsDeps> = {}) {
  const calls: Array<{ fn: string; options: AuditMaintenanceOptions }> = [];
  const deps: AuditPartitionsDeps = {
    maintainAuditPartitions: async (options) => {
      calls.push({ fn: "maintain", options });
      return report();
    },
    auditPartitionStatus: async (options) => {
      calls.push({ fn: "status", options });
      return status();
    },
    repairAuditDefault: async (options) => {
      calls.push({ fn: "repair", options });
      return { movedLogs: 2, movedSubjects: 3, createdMonths: ["2032-01"] };
    },
    now: () => NOW,
    ...overrides,
  };
  return { deps, calls };
}

async function run(
  args: string[],
  deps: AuditPartitionsDeps,
  environment: Record<string, string> = env,
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAuditPartitions(
    { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, env: environment, args },
    deps,
  );
  return { code, out: out.join("\n"), err: err.join("\n"), all: [...out, ...err].join("\n") };
}

describe("ops audit-partitions", () => {
  it("run (the default) calls the maintenance once with the migration URL and the clock, and prints counts and months; exit 0", async () => {
    for (const args of [[], ["run"]]) {
      const { deps, calls } = fakes();
      const result = await run(args, deps);
      expect(result.code).toBe(EXIT_OK);
      expect(calls).toEqual([
        { fn: "maintain", options: { connectionString: migrationUrl, now: NOW } },
      ]);
      expect(result.out).toContain("month partitions created on both tables: 2031-10.");
      expect(result.out).toContain(
        "expired partitions dropped: audit_subjects 2030-03; audit_logs none.",
      );
      expect(result.out).toContain("headroom 6 month(s) ahead");
      expect(result.err).toBe("");
      expect(result.all).not.toContain(MIGRATION_PASSWORD);
    }
  });

  it("status and repair-default call only their function", async () => {
    const one = fakes();
    expect((await run(["status"], one.deps)).code).toBe(EXIT_OK);
    expect(one.calls.map((c) => c.fn)).toEqual(["status"]);
    const two = fakes();
    const repaired = await run(["repair-default"], two.deps);
    expect(repaired.code).toBe(EXIT_OK);
    expect(two.calls.map((c) => c.fn)).toEqual(["repair"]);
    expect(repaired.out).toContain(
      "repaired: 2 audit_logs row(s) and 3 audit_subjects row(s) moved out of the DEFAULT partitions, into the month(s) 2032-01.",
    );
  });

  it("exits 1 with the alarm on standard error: headroom, DEFAULT rows, a skipped month, a failed stage (its SQLSTATE only)", async () => {
    const cases: Array<[string, AuditPartitionReport, string]> = [
      ["headroom", report({ headroomMonths: 2, alarms: ["headroom"] }), "ALARM headroom"],
      [
        "default",
        report({ defaultRows: { logs: 1, subjects: 0 }, alarms: ["default"] }),
        "ALARM DEFAULT",
      ],
      [
        "skipped",
        report({ skippedMonths: ["2031-12"] }),
        "not created, because a DEFAULT partition holds rows of the month: 2031-12.",
      ],
      [
        "failure",
        report({ failures: [{ stage: "logs retention", code: "23503" }] }),
        "the logs retention stage failed (23503) and changed nothing.",
      ],
    ];
    for (const [label, result, words] of cases) {
      const { deps } = fakes({ maintainAuditPartitions: async () => result });
      const outcome = await run([], deps);
      expect(outcome.code, label).toBe(EXIT_FAILURE);
      expect(outcome.err, label).toContain(words);
    }
    const { deps } = fakes({
      auditPartitionStatus: async () => status({ headroomMonths: 1, alarms: ["headroom"] }),
    });
    expect((await run(["status"], deps)).code).toBe(EXIT_FAILURE);
  });

  it("a failure prints its code, never the driver's message (a 23503 message carries key values) or the URL", async () => {
    const secretKey = token();
    const { deps } = fakes({
      repairAuditDefault: async () => {
        throw Object.assign(
          new Error(`Key (organization_id)=(${secretKey}) is still referenced, ${migrationUrl}`),
          {
            code: "23503",
          },
        );
      },
    });
    const result = await run(["repair-default"], deps);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.err).toContain("failed (23503). Nothing was changed.");
    expect(result.all).not.toContain(secretKey);
    expect(result.all).not.toContain(MIGRATION_PASSWORD);
    const refusal = fakes({
      repairAuditDefault: async () => {
        throw new AuditMaintenanceError(
          "the DEFAULT partitions hold no row: there is nothing to repair",
        );
      },
    });
    const empty = await run(["repair-default"], refusal.deps);
    expect(empty.code).toBe(EXIT_FAILURE);
    expect(empty.err).toContain("there is nothing to repair");
  });

  it("a wrong subcommand or an extra word exits 64 and calls nothing; a missing URL 78; another role's user 78", async () => {
    for (const args of [["drop-everything"], ["status", "now"]]) {
      const { deps, calls } = fakes();
      expect((await run(args, deps)).code).toBe(EXIT_USAGE);
      expect(calls).toEqual([]);
    }
    const missing = fakes();
    expect((await run([], missing.deps, {})).code).toBe(EXIT_CONFIG);
    for (const user of [ROLE_NAMES.runtime, ROLE_NAMES.erasure, "admin_user"]) {
      const wrong = fakes();
      const result = await run([], wrong.deps, {
        MIGRATION_DATABASE_URL: `postgres://${user}:${MIGRATION_PASSWORD}@127.0.0.1:5432/db`,
      });
      expect(result.code, user).toBe(EXIT_CONFIG);
      expect(result.err).toContain(`must use the user ${ROLE_NAMES.migration}`);
      expect(result.all).not.toContain(MIGRATION_PASSWORD);
      expect(wrong.calls).toEqual([]);
    }
  });
});
