import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "./db-scoped-layer.js";

// Register row 23 and its landing row "Only the request pre-handler may call verifyMembership" (the owner's note N137;
// authorization foundation stop 2). `verifyMembership` is the one function that takes a client-supplied organization id, and
// the check the whole design rests on: called from a handler with the path's id, it would be that check done in the wrong
// place, and a second call would be a second lookup. So exactly three shipped files may name it: the module that defines it,
// the package entry that re-exports it, and the organization group's hook. The tests are outside the scan (they call it on
// clones to prove it), like every caller scan of this repository.
//
// What it reads: every .ts and .tsx file under apps/<x>/src and packages/<x>/src, tests excluded, with the comments removed.
// What it reports: the name `verifyMembership` as a whole word, in any position, so a named, aliased, namespace (`db.x`),
// computed-string (`db["x"]`), dynamic-import or require use, and a named re-export, are all seen; and a star re-export of the
// package entry (`export * from "@saas/db"`), which re-exports it without naming it. STATED LIMIT: a name built at run time
// (`db["verify" + "Membership"]`) is not seen; the package's import boundary and the lint rule against casting to the context
// are the second guard (a context can only come from the real function).

export const VERIFY_MEMBERSHIP_ALLOWED: readonly string[] = [
  "apps/api/src/organizations/membership-hook.ts",
  "packages/db/src/context.ts",
  "packages/db/src/index.ts",
];

export interface MembershipCaller {
  file: string;
  line: number;
  form: "name" | "star-reexport";
}

const NAME = /(?<![\w$])verifyMembership(?![\w$])/g;
const STAR_REEXPORT = /\bexport\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*["']@saas\/db["']/g;

/** Every use in one file's source. `file` is repository-relative with forward slashes. */
export function membershipCalls(file: string, source: string): MembershipCaller[] {
  const code = stripComments(source);
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  return [
    ...[...code.matchAll(NAME)].map((m) => ({
      file,
      line: lineOf(m.index),
      form: "name" as const,
    })),
    ...[...code.matchAll(STAR_REEXPORT)].map((m) => ({
      file,
      line: lineOf(m.index),
      form: "star-reexport" as const,
    })),
  ];
}

/** Every shipped source file of every workspace, tests excluded, repository-relative and sorted. */
export function shippedSourceFiles(repoRoot: string): string[] {
  const files: string[] = [];
  for (const group of ["apps", "packages"]) {
    for (const workspace of readdirSync(path.join(repoRoot, group))) {
      const src = path.join(repoRoot, group, workspace, "src");
      let entries: string[];
      try {
        entries = readdirSync(src, { recursive: true, encoding: "utf8" });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const relative = entry.split(path.sep).join("/");
        if (!/\.tsx?$/.test(relative) || /\.test\.tsx?$/.test(relative)) continue;
        if (relative.split("/").includes("node_modules")) continue;
        files.push(path.posix.join(group, workspace, "src", relative));
      }
    }
  }
  return files.sort();
}

export function scanMembershipCallers(
  files: readonly string[],
  read: (file: string) => string,
): { outside: MembershipCaller[]; inside: MembershipCaller[] } {
  const calls = files.flatMap((file) => membershipCalls(file, read(file)));
  return {
    outside: calls.filter((call) => !VERIFY_MEMBERSHIP_ALLOWED.includes(call.file)),
    inside: calls.filter((call) => VERIFY_MEMBERSHIP_ALLOWED.includes(call.file)),
  };
}

export const readFrom =
  (repoRoot: string) =>
  (file: string): string =>
    readFileSync(path.join(repoRoot, file), "utf8");
