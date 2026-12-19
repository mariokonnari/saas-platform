import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listTs } from "../src/policy/core-rules.js";
import {
  CLIENT_ADDRESS_CONSUMERS,
  CLIENT_ADDRESS_SOURCE,
  clientAddressProblems,
} from "../src/policy/client-address.js";

// Going-public stop 5b (note N447): the API reads the client address only through request.clientAddress. In-memory samples (the
// controls), then the real files.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const realFiles = () =>
  new Map(
    listTs(repoRoot, "apps/api/src").map((file) => [
      file,
      readFileSync(path.join(repoRoot, file), "utf8"),
    ]),
  );

const LIMITER = 'if (key === "address") value = request.clientAddress;';
const LOGGER = "clientKey: clientPseudonym(clientAddressOf(request), keySecret),";
const sample = (more: Record<string, string> = {}) =>
  new Map<string, string>([
    [CLIENT_ADDRESS_SOURCE, "return this.ip;"],
    ["apps/api/src/auth/rate-limit.ts", LIMITER],
    ["apps/api/src/logger.ts", LOGGER],
    ...Object.entries(more),
  ]);

describe("clientAddressProblems", () => {
  it("accepts .ip in client-address.ts only, and both consumers reading clientAddress", () => {
    expect(
      clientAddressProblems(sample({ "apps/api/src/x.ts": "// request.ip in a comment" })),
    ).toEqual([]);
  });

  it.each([
    ["request.ip", "const a = request.ip;"],
    ["req.ip", "use(req.ip)"],
    ["request.ips", "const all = request.ips;"],
    ["this.ip", "return this.ip"],
    ["a destructured ip", "const { ip } = request;"],
    ["a destructured ip with others", "const { method, ip } = request;"],
  ])("refuses %s outside client-address.ts", (_what, line) => {
    expect(clientAddressProblems(sample({ "apps/api/src/x.ts": line }))).toEqual([
      "apps/api/src/x.ts reads the request's ip: use request.clientAddress (apps/api/src/client-address.ts)",
    ]);
  });

  it.each(Object.keys(CLIENT_ADDRESS_CONSUMERS))("refuses %s going back to request.ip", (file) => {
    const files = sample();
    const before = files.get(file)!;
    const after = before.replace(/request\.clientAddress|clientAddressOf\(request\)/, "request.ip");
    expect(after).not.toBe(before);
    files.set(file, after);
    const problems = clientAddressProblems(files);
    expect(problems).toContain(
      `${file} does not read the client address from apps/api/src/client-address.ts`,
    );
    expect(problems).toContain(
      `${file} reads the request's ip: use request.clientAddress (apps/api/src/client-address.ts)`,
    );
  });

  it("negative control: a method named ip..., an ipv4 word, or a template's ${ip}, is not a read of the ip", () => {
    expect(
      clientAddressProblems(
        sample({ "apps/api/src/x.ts": "net.isIP(a); x.ipv4; s.ip(); `v4:${ip}`" }),
      ),
    ).toEqual([]);
  });
});

describe("the real API", () => {
  it("reads the client address only through request.clientAddress", () => {
    expect(clientAddressProblems(realFiles())).toEqual([]);
  });
});
