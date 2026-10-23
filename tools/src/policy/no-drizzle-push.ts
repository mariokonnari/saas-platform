// Decision note N56: never use `drizzle-kit push`. In the runnable spike it dropped the partitions of a
// hand-written partitioned table, and the rows in them, because it reads each partition as an ordinary
// table that the schema does not mention (note N55). Schema changes go through reviewed SQL migrations.
//
// These checks read text and fail closed. They cover three places where a command can live: the scripts
// of a package.json, the lines GitHub reads in a workflow file, and the commands in Markdown. A sentence in
// Markdown that mentions the command in order to forbid it is allowed (see `forbidsIt`).

/**
 * Matches an invocation of the push subcommand: `drizzle-kit push`, `npx drizzle-kit push`,
 * `pnpm exec drizzle-kit --config x.ts push`, `drizzle-kit push:pg` (the old spelling), and a direct call
 * of the binary such as `node node_modules/drizzle-kit/bin.cjs push`. Options before the subcommand are
 * skipped, so `drizzle-kit --config file push` is caught too.
 */
const PUSH_INVOCATION =
  /\bdrizzle-kit(?:[\\/]bin\.cjs)?["']?\s+(?:--?[\w-]+(?:[= ](?!push\b)[^\s"']+)?\s+)*push(?::[a-z]+)?\b/i;

export function invokesPush(text: string): boolean {
  return PUSH_INVOCATION.test(text);
}

/** The scripts of one package.json that run the push subcommand, as "name: command". */
export function pushScripts(packageJson: string): string[] {
  const parsed = JSON.parse(packageJson) as { scripts?: Record<string, string> };
  return Object.entries(parsed.scripts ?? {})
    .filter(([, command]) => invokesPush(command))
    .map(([name, command]) => `${name}: ${command}`);
}

/** The lines of a workflow file that run the push subcommand. Comments are not read by GitHub. */
export function pushWorkflowLines(workflow: string): string[] {
  return workflow
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#") && invokesPush(line))
    .map((line) => line.trim());
}

/** Words that make a Markdown sentence a prohibition, not an instruction. */
const FORBIDS_IT = /\b(never|must not|do not|don't|dropped|forbidden|banned|refuse[sd]?)\b/i;

export function forbidsIt(line: string): boolean {
  return FORBIDS_IT.test(line);
}

/**
 * The places in a Markdown file that tell a reader to run the push subcommand. Inside a fenced code
 * block (other than a mermaid diagram) any mention counts. In prose, a line counts unless it forbids the
 * command in the same line.
 */
export function pushMarkdownLines(markdown: string): string[] {
  const found: string[] = [];
  let fence: string | undefined; // the language of the open fenced block, or "" when it has none
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const opening = /^\s*```\s*([\w-]*)/.exec(line);
    if (opening) {
      fence = fence === undefined ? opening[1]! : undefined;
      continue;
    }
    if (!invokesPush(line)) continue;
    if (fence === "mermaid") continue;
    if (fence !== undefined || !forbidsIt(line)) found.push(line.trim());
  }
  return found;
}
