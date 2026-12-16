// What the desktop shell says this build is. src-tauri/src/build_profile.rs runs a script in the page before any of the
// page's own (`page_script`), and it says `production: true` only in a production build of the shipped app: compiled
// by `tauri build`, under exactly the shipped identifier. `tauri dev`, `tauri build --debug`, the QA lanes' builds and
// a release build under any other identifier say `production: false` (art-daddy/backlog#465 and #442). A page with no
// shell, or under a shell from before the script, finds nothing and is neither.

/** The global the shell's script defines (build_profile.rs `PAGE_SCRIPT`; buildProfile.test.ts runs that script). */
export const SHELL_BUILD_GLOBAL = "__ARTDADDY_BUILD__";

function said(): boolean | undefined {
  const value: unknown = (globalThis as Record<string, unknown>)[SHELL_BUILD_GLOBAL];
  if (typeof value !== "object" || value === null) return undefined;
  const production = (value as { production?: unknown }).production;
  return typeof production === "boolean" ? production : undefined;
}

/** The shell says this is a production build of the shipped app. */
export function shellSaysProduction(): boolean {
  return said() === true;
}

/** The shell says this is a test build: it keeps its own data and sign-in, and it cannot take the shipped app's
 *  sign-in link. */
export function shellSaysTestBuild(): boolean {
  return said() === false;
}
