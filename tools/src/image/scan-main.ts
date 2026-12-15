import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretScanCases } from "./secret-scan.js";

// `pnpm image:scan <image>`: the image holds no secret (going-public stop 4, the owner's Q1 = A, note N444). The publish workflow
// (.github/workflows/publish-image.yml) runs it on the image it built, BEFORE it logs in to the registry and pushes; `pnpm image` runs
// the same two cases on every pull request. First the control (a derived image with planted values must fail by name), then the image.
// Exit 0 only when both pass. Nothing it prints holds a matched value: Gitleaks runs redacted, and the problems name files and rules.

const image = process.argv[2];
if (image === undefined || image.startsWith("-")) {
  console.error("usage: pnpm image:scan <image>");
  process.exit(2);
}

const scratch = mkdtempSync(path.join(os.tmpdir(), "saas-image-scan-"));
let ok: boolean;
try {
  ok = await secretScanCases(
    image,
    process.cwd(),
    scratch,
    (label, problems, detail, output = "") => {
      if (problems.length === 0) {
        console.log(`ok   ${label}: ${detail}`);
        return;
      }
      console.log(`FAIL ${label}: ${problems.join("; ")}`);
      if (output !== "") {
        console.log(
          output
            .trimEnd()
            .split("\n")
            .slice(-60)
            .map((line) => `       | ${line}`)
            .join("\n"),
        );
      }
    },
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(ok ? "\nimage scan: PASS" : "\nimage scan: FAIL");
process.exitCode = ok ? 0 : 1;
