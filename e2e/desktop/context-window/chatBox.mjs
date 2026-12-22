// The context-window lane's chat-box helpers, apart from run.mjs (which starts the lane when it is imported) so a unit
// test can reach them: chatBox.test.mjs.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

/** JS: what the chat box shows about sending, as the app decides it (src/components/ChatView.tsx): its Send button,
 *  disabled while a document is read, a file uploads or the box is empty, and absent while an answer streams (Stop in
 *  its place); and the "Reading <name>" chips of the documents still being read. */
const boxState = (ui) => `(() => {
  const pane = document.querySelector(${JSON.stringify(ui.pane)}) ?? document;
  const b = pane.querySelector(${JSON.stringify(ui.send)});
  const reading = [...pane.querySelectorAll('[role="status"]')]
    .map((s) => s.getAttribute("aria-label") ?? "")
    .filter((n) => n.startsWith(${JSON.stringify(ui.readingPrefix)}));
  return { send: b ? (b.disabled ? "disabled" : "enabled") : "absent", reading };
})()`;

/** Type a message in the chat box and press Enter once the app takes it. The app's Enter sends nothing while a
 *  dropped document is still being read or an answer still streams, and says nothing either, so an early Enter lost
 *  the lane's message (art-daddy/backlog#862): wait up to `readyMs` for Send to be enabled with no "Reading" chip in
 *  the box, and fail with what the box shows when it never is. `ui` is the lane's UI table (run.mjs). */
export async function send(d, text, ui, { readyMs = 60_000 } = {}) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(ui.composer)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(ui.composer);
  await d.type(text);
  const look = boxState(ui);
  const ready = await d
    .waitFor(
      `(() => { const s = ${look}; return s.send === "enabled" && s.reading.length === 0; })()`,
      readyMs,
      150,
    )
    .then(
      () => true,
      () => false,
    );
  if (!ready) {
    const s = await d.eval(look).catch(() => null);
    const shown = s
      ? `Send ${s.send}${s.reading.length ? `; ${s.reading.join(", ")}` : ""}`
      : "the page did not answer";
    throw new Error(`the chat box was not ready to send within ${readyMs / 1000} s: ${shown}`);
  }
  await d.key("Enter");
}

/** The size of `file`, or null when it is gone. */
function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/** Every file under `dir`, with its size (relative paths). A file gone between the listing and its stat is left out:
 *  the app writes its files under a temporary name and renames them into place (`internals\transcript.tmp-z9vjv7.json`
 *  was gone by its stat, art-daddy/backlog#862), so it is no longer there to be counted. */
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
    else if (e.isFile()) {
      const bytes = sizeOf(path.join(dir, r));
      if (bytes !== null) out.push({ rel: r, bytes });
    }
  }
  return out;
}
