import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { readFrom, shippedSourceFiles } from "../src/policy/verify-membership-callers.js";

// Exceptions-register rows 10 and 11 (orgs-and-invites stop 3): the named user-scoped functions are "for API routes only and
// never jobs". They are reachable only through `withUser`, which no job is given (the worker gets `withUnscoped`). This scan reads
// every shipped source file of every workspace (tests aside) and lists the files that name `withUser`: only the data package,
// which defines and exports it, and the API, which will call it from the routes with no organization (stop 5). The worker, ops,
// the web app, core and shared must never name it. A text scan, like the other callers scans: a name built from parts would pass
// it; the second guard is that a job handler's context offers `unscoped` only (packages/db/src/jobs/worker.ts).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const files = shippedSourceFiles(repoRoot);
const read = readFrom(repoRoot);
// Since orgs-and-invites stop 4b, register row 12's second named function too: register from an invitation link, with no user yet.
// Since going-public stop 6 (register row 35), the demo seed too: for the demo route only, never a job, ops or the web app.
// Since going-public stop 6.2 (register row 40), the storage fuse's reading too.
const NAME =
  /\b(?:withUser|registerByInvitation|previewInvitation|createDemoOrganization|readDatabaseStorage)\b/;
const ALLOWED = /^(?:packages\/db\/src\/|apps\/api\/src\/)/;

const naming = (reader: (file: string) => string) =>
  files.filter((file) => NAME.test(reader(file))).sort();

describe("register rows 10 and 11: who may name withUser", () => {
  it("only the data package (and the API, once its routes exist) names it; the worker, ops, web, core and shared never do", () => {
    expect(files.length).toBeGreaterThan(80);
    const found = naming(read);
    expect(found.filter((file) => !ALLOWED.test(file))).toEqual([]);
    expect(found).toContain("packages/db/src/database.ts");
    expect(found).toContain("packages/db/src/index.ts");
  });

  it.each(["apps/worker/src/handlers.ts", "apps/ops/src/cli.ts"])(
    "control: createDemoOrganization planted in %s is reported (register row 35)",
    (target) => {
      const planted = (file: string) =>
        file === target ? `${read(file)}\nvoid createDemoOrganization;` : read(file);
      expect(naming(planted).filter((file) => !ALLOWED.test(file))).toEqual([target]);
    },
  );

  it.each(["apps/worker/src/handlers.ts", "apps/ops/src/cli.ts"])(
    "control: readDatabaseStorage planted in %s is reported (register row 40)",
    (target) => {
      const planted = (file: string) =>
        file === target ? `${read(file)}\nvoid readDatabaseStorage;` : read(file);
      expect(naming(planted).filter((file) => !ALLOWED.test(file))).toEqual([target]);
    },
  );

  it.each(["apps/worker/src/handlers.ts", "apps/ops/src/cli.ts"])(
    "control: registerByInvitation planted in %s is reported (register row 12)",
    (target) => {
      const planted = (file: string) =>
        file === target ? `${read(file)}\nvoid registerByInvitation;` : read(file);
      expect(naming(planted).filter((file) => !ALLOWED.test(file))).toEqual([target]);
    },
  );

  it.each([
    "apps/worker/src/main.ts",
    "apps/ops/src/cli.ts",
    "apps/web/src/main.tsx",
    "packages/core/src/index.ts",
  ])("control: a mention planted in %s is reported", (target) => {
    expect(files).toContain(target);
    const planted = (file: string) =>
      file === target ? `${read(file)}\nvoid withUser;` : read(file);
    expect(naming(planted).filter((file) => !ALLOWED.test(file))).toEqual([target]);
  });
});
