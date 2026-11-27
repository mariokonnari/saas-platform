import { PROJECT_NAME_MAX_LENGTH } from "@saas/shared";

// The project name field's own check (projects stop 4), before anything is sent: the same rules as the server's schema (packages/shared,
// projects-api.ts: trimmed, 1 to 200 characters, no control character), each in words. The server decides again; its 400 and 409 are shown
// on the field too.

const CONTROL = /\p{Cc}/u;

export function projectNameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === "") return "Enter a name for the project.";
  if (trimmed.length > PROJECT_NAME_MAX_LENGTH)
    return `Use at most ${PROJECT_NAME_MAX_LENGTH} characters.`;
  if (CONTROL.test(trimmed)) return "Remove the tab or line break from the name.";
  return undefined;
}
