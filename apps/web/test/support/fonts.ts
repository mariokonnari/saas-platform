import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BuildOutput } from "./build.js";

// The font scan of the production build (ADR 0009 rule 3: no SF font file ships; decision note N98). Two
// independent guards, so one mistake cannot let an SF file through: a font file must be on the allowlist
// of hashes, AND nothing in the output may be named like an SF font, even if someone adds its hash.

/** File name to sha256, the hashes of the three vendored Inter files. */
export const allowlist = JSON.parse(
  readFileSync(fileURLToPath(new URL("../design/fonts.allowlist.json", import.meta.url)), "utf8"),
) as Record<string, string>;

export const fontsDir = fileURLToPath(new URL("../../src/fonts/", import.meta.url));

const FONT_FILE = /\.(woff2?|ttf|otf|eot|ttc|otc|sfnt)$/i;
// "SF Pro", "SF-Pro-Text", "SFNS", "SF Mono", "SF Symbols", "San Francisco". The leading boundary keeps a
// hash such as "x7sfpro" out of it, and an "sf" inside a word ("transformer") is never followed by a family.
const SF_NAME =
  /(^|[^a-z0-9])(sf[-_ ]?(pro|compact|mono|arabic|hebrew|symbols|ns)|sfns|sfui|san[-_ ]?francisco)/i;
// A font inlined into CSS as a data: URI would not be a file at all.
const INLINED_FONT = /data:(font\/|application\/(x-)?font|application\/vnd\.ms-fontobject)/i;
// A font file is also recognised by what it starts with, so renaming one to data.bin does not hide it:
// woff2, woff, OpenType with CFF, TrueType (two spellings) and a TrueType collection.
const FONT_MAGIC = new Set([
  "wOF2",
  "wOFF",
  "OTTO",
  String.fromCharCode(0, 1, 0, 0),
  "true",
  "ttcf",
]);
const TEXT_FILE = /\.(css|html|js|mjs|json|svg)$/i;

/** What is wrong with the fonts in a build output; empty when the output is clean. */
export function fontProblems(
  output: Pick<BuildOutput, "files" | "contents" | "sha256" | "magic">,
  allowed: Readonly<Record<string, string>> = allowlist,
): string[] {
  const hashes = new Set(Object.values(allowed));
  const problems: string[] = [];
  for (const file of output.files) {
    if (SF_NAME.test(file)) problems.push(`${file}: named like an SF font`);
    const isFont = FONT_FILE.test(file) || FONT_MAGIC.has(output.magic.get(file) ?? "");
    if (isFont && !hashes.has(output.sha256.get(file) ?? ""))
      problems.push(`${file}: a font file that is not on the allowlist`);
    if (TEXT_FILE.test(file) && INLINED_FONT.test(output.contents.get(file) ?? ""))
      problems.push(`${file}: a font inlined as a data: URI`);
  }
  for (const [name, hash] of Object.entries(allowed)) {
    if (SF_NAME.test(name)) problems.push(`allowlist entry ${name}: named like an SF font`);
    if (![...output.sha256.values()].includes(hash))
      problems.push(`allowlisted ${name} is not in the build (the scan would prove nothing)`);
  }
  return problems.sort();
}
