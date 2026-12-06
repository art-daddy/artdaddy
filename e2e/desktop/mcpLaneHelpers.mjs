// What the two top-level MCP lanes (mcpAllTools, mcpBehaviour) share: asking the app's page a question, and putting
// the projects a run made back the way a person would (through the app, so the registry entry goes with the folder).
import { existsSync } from "node:fs";
import path from "node:path";

import { sleep, waitFor } from "./webdriver.mjs";

/** Run an async function body in the app's page (WebDriver's sync execute cannot wait) and return its value.
 *  The body sees `args`. */
export async function inPage(s, body, args = [], timeout = 60_000) {
  const key = `__mcpLane${Math.random().toString(36).slice(2)}`;
  await s.exec(
    `const args = arguments[0];
     window[${JSON.stringify(key)}] = { pending: true };
     (async () => { ${body} })().then(
       (value) => { window[${JSON.stringify(key)}] = { value }; },
       (error) => { window[${JSON.stringify(key)}] = { error: String(error) }; },
     );
     return true;`,
    [args],
  );
  let answer;
  await waitFor(
    async () => {
      answer = await s.exec(`return window[${JSON.stringify(key)}] ?? null;`);
      return answer && !answer.pending;
    },
    { timeout, label: "the page's answer" },
  );
  if (answer.error) throw new Error(answer.error);
  return answer.value;
}

/** Does the app hold a signed-in session? Only then does the MCP bridge fetch the shared system prompt. */
export const appHasSession = (s) =>
  inPage(s, "return (await import('/src/api/auth.ts')).hasSession();");

/** Remove the projects whose id starts with `prefix` through the app's own removal (folder and registry entry).
 *  The open project is never removed by the app, so the page is reloaded onto the start screen first. */
export async function removeProjectsThroughApp(s, prefix, projectsRoot) {
  await s.exec("location.assign('/'); return true;");
  await sleep(2500);
  await waitFor(
    () =>
      s.exec(
        "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');",
      ),
    { label: "the start screen" },
  );
  const ids = await inPage(
    s,
    `const { useProjects } = await import('/src/store/projects.ts');
     await useProjects.getState().refresh();
     const mine = useProjects.getState().projects.map((p) => p.id).filter((id) => id.startsWith(args[0]));
     for (const id of mine) await useProjects.getState().removePermanently(id);
     return mine;`,
    [prefix],
  );
  return ids.map((id) => ({ id, gone: !existsSync(path.join(projectsRoot, id)) }));
}
