import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packageRoot } from "./support/kit.js";

// ADR 0014 D6 (orgs-and-invites stop 3): the package-private writer `recordForNewMembership` takes its author from a membership
// row the same transaction has just inserted, for the writes that have no VerifiedContext. It is not exported from the package
// entry (the public-surface allowlist of tools holds that), and inside the package only the named user-scoped functions may call
// it: `myOrganizations.create` (register row 11), and accept and register (row 12, orgs-and-invites stop 4b), whose shared step is in
// invitations.ts. The controls plant a call
// in another file, and a re-export from the entry.

const PRIVATE_WRITER = "recordForNewMembership";
const ALLOWED_CALLERS = ["src/repositories/invitations.ts", "src/repositories/my-organizations.ts"];
const DEFINED_IN = "src/repositories/audit.ts";

const sources = (): Record<string, string> => {
  const root = path.join(packageRoot, "src");
  return Object.fromEntries(
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => [
        `src/${file.split(path.sep).join("/")}`,
        readFileSync(path.join(root, file), "utf8"),
      ]),
  );
};

/** Files that name the writer, outside the file that defines it. Comments count: a mention is a reviewer's question. */
const namingFiles = (all: Record<string, string>) =>
  Object.entries(all)
    .filter(
      ([file, text]) => file !== DEFINED_IN && new RegExp(`\\b${PRIVATE_WRITER}\\b`).test(text),
    )
    .map(([file]) => file)
    .sort();

// Going-public stop 6 (register rows 35 to 37): two more package-private writers, the demo seed's (the system actor `demo-seed`, C6 A)
// and the demo switch's (the caller's membership read in the same transaction, N449 Q2). Each has ONE caller, repositories/demo.ts.
const DEMO_WRITERS = ["recordForDemoSeed", "recordForDemoMember"] as const;
const DEMO_CALLERS = ["src/repositories/demo.ts"];

const filesNaming = (all: Record<string, string>, writer: string) =>
  Object.entries(all)
    .filter(([file, text]) => file !== DEFINED_IN && new RegExp(`\\b${writer}\\b`).test(text))
    .map(([file]) => file)
    .sort();

describe.each(DEMO_WRITERS)(
  "who may call the demo writer %s (register rows 35 to 37)",
  (writer) => {
    it("only repositories/demo.ts names it, and the package entry does not export it", () => {
      const all = sources();
      expect(all[DEFINED_IN]).toContain(`export async function ${writer}(`);
      expect(filesNaming(all, writer)).toEqual(DEMO_CALLERS);
      expect(all["src/index.ts"]).not.toMatch(new RegExp(`\\b${writer}\\b`));
    });

    it("control: a call planted in the projects repository is reported", () => {
      const all = sources();
      const planted = {
        ...all,
        "src/repositories/projects.ts": `${all["src/repositories/projects.ts"]}\nvoid ${writer};`,
      };
      expect(filesNaming(planted, writer)).toEqual(
        [...DEMO_CALLERS, "src/repositories/projects.ts"].sort(),
      );
    });
  },
);

describe("who may call the package-private writer (ADR 0014 D6)", () => {
  it("only the named user-scoped functions name it, and the package entry does not export it", () => {
    const all = sources();
    expect(Object.keys(all).length).toBeGreaterThan(20);
    expect(all[DEFINED_IN]).toContain(`export async function ${PRIVATE_WRITER}(`);
    expect(namingFiles(all)).toEqual(ALLOWED_CALLERS);
    expect(all["src/index.ts"]).not.toMatch(new RegExp(`\\b${PRIVATE_WRITER}\\b`));
  });

  it("control: a call planted in another repository is reported, and so is a re-export from the entry", () => {
    const all = sources();
    const planted = {
      ...all,
      "src/repositories/projects.ts": `${all["src/repositories/projects.ts"]}\nvoid ${PRIVATE_WRITER};`,
    };
    expect(namingFiles(planted)).toEqual(
      [...ALLOWED_CALLERS, "src/repositories/projects.ts"].sort(),
    );
    const exported = `${all["src/index.ts"]}\nexport { ${PRIVATE_WRITER} } from "./repositories/audit.js";`;
    expect(exported).toMatch(new RegExp(`\\b${PRIVATE_WRITER}\\b`));
  });
});
