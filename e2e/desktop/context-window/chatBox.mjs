// The context-window lane's chat-box helpers, apart from run.mjs (which starts the lane when it is imported) so a unit
// test can reach them: chatBox.test.mjs.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

/** Type a message in the chat box and press Enter. `ui` is the lane's UI table (run.mjs). */
export async function send(d, text, ui) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(ui.composer)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(ui.composer);
  await d.type(text);
  await d.key("Enter");
}

/** Every file under `dir`, with its size (relative paths). */
export function filesUnder(dir, rel = "") {
  let entries = [];
  try {
    entries = readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push({ rel: r, bytes: statSync(path.join(dir, r)).size });
  }
  return out;
}
