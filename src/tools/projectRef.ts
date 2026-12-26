// How the agent names a project: by the id list_projects gives it, never by a folder on disk. A refusal that said
// only "project not found: <x>" left an agent guessing one folder or name after another (art-daddy/backlog#745), so
// each refusal of a project it named ends with the way to name one. Imports nothing, so the registry can read it.

/** How to name a project, for every tool that takes one. */
export const PROJECT_ID_HELP =
  "Call list_projects for each project's id and pass that id as project_id, never a folder path.";

/** open_project's: it only points at a project, so it also names the call that switches to one over MCP. */
export const OPEN_PROJECT_HELP = `${PROJECT_ID_HELP} (Over MCP, manage_project {action:'open', id} switches.)`;

const HELP: Readonly<Record<string, string>> = {
  open_project: OPEN_PROJECT_HELP,
  rename_project: PROJECT_ID_HELP,
  duplicate_project: PROJECT_ID_HELP,
};

/** What the registry adds to its refusal of arguments a tool cannot read (not an object, or a parameter it does not
 *  take). open_project takes nothing but a project, so there such a call is a project named the wrong way (`{path}`,
 *  `{id}`, or `{project}`, the parameter's name before it was project_id); the other tools' refusals already list the
 *  parameters they take. */
export function argumentsHelp(tool: string): string {
  return tool === "open_project" ? ` ${OPEN_PROJECT_HELP}` : "";
}

/** A folder path rather than an id: a separator, a drive (`C:`), a home (`~`) or a step (`.`, `..`). */
export function isFolderPath(ref: string): boolean {
  return /[\\/]/.test(ref) || /^[A-Za-z]:/.test(ref) || /^(?:~|\.\.?$)/.test(ref);
}

/** Why `ref` names no project, before anything is looked up, or null when it has the shape of an id. A path is
 *  never repeated: every absolute path in a reply is cut to its last folder, which would read as a project's name. */
export function projectRefProblem(
  ref: string,
  isProjectId: (ref: string) => boolean,
): string | null {
  if (!ref) return "project id is required.";
  if (isFolderPath(ref)) return "a folder path is not a project id.";
  return isProjectId(ref) ? null : `unknown or invalid project: ${ref}.`;
}

export const projectNotFound = (ref: string): string => `project not found: ${ref}.`;

/** A tool's refusal of the project it was given: what was wrong, then how to name one. */
export function refuseProjectRef(tool: string, problem: string): { ok: false; error: string } {
  const help = HELP[tool];
  return { ok: false, error: help ? `${problem} ${help}` : problem };
}
