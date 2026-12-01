// Test support: the project of a write that must have succeeded (projects step, stop 2: create and rename answer
// `{ ok: true, project }` or a refusal, `project_name_taken` or `not_found`). A refusal here fails the test with its reason.

import type { Project, ProjectCreate, ProjectRename } from "../../src/index.js";

export function project(result: ProjectCreate | ProjectRename): Project {
  if (!result.ok)
    throw new Error(`expected a project, and the write was refused: ${result.reason}`);
  return result.project;
}
