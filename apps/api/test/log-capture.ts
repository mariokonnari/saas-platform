/** Collects what the logger writes, so a test can read the log lines. */
export function createLogCapture() {
  const chunks: string[] = [];
  return {
    stream: {
      write(line: string): void {
        chunks.push(line);
      },
    },
    /** Everything written so far, exactly as written. */
    raw: (): string => chunks.join(""),
    /** The log lines, parsed. */
    lines: (): Record<string, unknown>[] =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
