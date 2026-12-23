// The context-window lane's chat box (chatBox.mjs) waiting for the app to take a message (art-daddy/backlog#862): the
// lane pressed Enter while the PDF it had dropped was still being read, the app sends nothing then and says nothing,
// and the run failed for the lane's own race. A lane fails for what the app did, never for its own race.
// No app is needed: the box is a page in happy-dom that keeps ChatView's rules for sending, driven through the lane's
// own page driver (../export/cdp.mjs) with its input played by the test.
//
//   node --test e2e/desktop/context-window/chatBox.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Window } from "happy-dom";

import { Driver } from "../export/cdp.mjs";
import { filesUnder, send } from "./chatBox.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const fs = createRequire(import.meta.url)("node:fs");

mkdirSync(path.join(root, "reports", "unit"), { recursive: true });
const scratch = mkdtempSync(path.join(root, "reports", "unit", "chat-box-"));
const pages = [];
after(async () => {
  await Promise.all(pages.map((w) => w.happyDOM.close()));
  rmSync(scratch, { recursive: true, force: true });
});

/** The words and selectors of the app's chat box (src/components/ChatView.tsx), as the lane's UI table names them. */
const UI = {
  pane: 'section[aria-label="Assistant"]',
  composer: 'textarea[placeholder="Message the editor…"]',
  send: 'button[aria-label="Send"]',
  readingPrefix: "Reading ",
};

/** A chat box with ChatView's rules for sending: Send is disabled while a document is read or the box is empty, and
 *  Stop takes its place while an answer streams; Enter then sends nothing and says nothing (onSend). `sent` holds what
 *  went, `dropped` counts the Enters it ignored. */
function chatBox() {
  const page = new Window();
  pages.push(page);
  const doc = page.document;
  doc.body.innerHTML =
    '<section aria-label="Assistant"><div data-artdaddy-drop="chat"></div></section>';
  const app = { text: "", reading: [], attached: [], streaming: false, sent: [], dropped: 0 };
  const element = (tag, attributes, text = "") => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v);
    e.textContent = text;
    return e;
  };
  const render = () => {
    const zone = doc.querySelector('[data-artdaddy-drop="chat"]');
    zone.replaceChildren();
    for (const name of app.attached) zone.append(element("span", {}, name));
    for (const name of app.reading)
      zone.append(element("span", { role: "status", "aria-label": `Reading ${name}` }, `${name}…`));
    const box = element("textarea", { placeholder: "Message the editor…" });
    box.value = app.text;
    zone.append(box);
    if (app.streaming) zone.append(element("button", {}, "⏹ Stop"));
    else {
      const button = element("button", { "aria-label": "Send" });
      button.toggleAttribute("disabled", app.reading.length > 0 || !app.text.trim());
      zone.append(button);
    }
  };
  const set = (patch) => {
    Object.assign(app, patch);
    render();
  };
  const enter = () => {
    if (!app.text.trim() || app.streaming || app.reading.length) {
      app.dropped++;
      return;
    }
    app.sent.push({ text: app.text, attached: app.attached });
    set({ text: "", attached: [] });
  };
  render();
  // The lane's driver, its waiting included; only what reaches the page is played here.
  const d = Object.create(Driver.prototype);
  d.eval = async (expr) => {
    const v = page.eval(expr);
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  };
  d.click = async (selector) => {
    if (!doc.querySelector(selector)) throw new Error(`click: nothing matches ${selector}`);
  };
  d.type = async (text) => set({ text: app.text + text });
  d.key = async (combo) => {
    if (combo === "Enter") enter();
  };
  return { app, d, set };
}

test("Enter waits for the dropped document's read to end, and the message goes with it", async () => {
  // 0.32.0, row R1m: the "Reading brief-3p.pdf" chip showed, the lane typed and pressed Enter with Send disabled, the
  // read ended 0.3 s later and nothing was ever sent.
  const { app, d, set } = chatBox();
  set({ reading: ["brief-3p.pdf"] });
  setTimeout(() => set({ reading: [], attached: ["brief-3p.pdf"] }), 400);
  await send(d, "what does the brief say?", UI);
  assert.deepEqual(app.sent, [{ text: "what does the brief say?", attached: ["brief-3p.pdf"] }]);
  assert.equal(app.dropped, 0, "no Enter the app ignored");
});

test("Enter waits for an answer still streaming to end", async () => {
  const { app, d, set } = chatBox();
  set({ streaming: true });
  setTimeout(() => set({ streaming: false }), 400);
  await send(d, "and the second page?", UI);
  assert.deepEqual(app.sent, [{ text: "and the second page?", attached: [] }]);
  assert.equal(app.dropped, 0, "no Enter the app ignored");
});

test("a read that never ends fails the step with what the box shows, and presses nothing", async () => {
  const { app, d, set } = chatBox();
  set({ reading: ["brief-3p.pdf"] });
  await assert.rejects(
    send(d, "what does the brief say?", UI, { readyMs: 500 }),
    /not ready to send within 0\.5 s: Send disabled; Reading brief-3p\.pdf$/,
  );
  assert.deepEqual(app.sent, []);
  assert.equal(app.dropped, 0, "no Enter the app ignored");
});

test("a file renamed into place while the project is walked is left out; any other failure still stops the walk", () => {
  const dir = mkdtempSync(path.join(scratch, "project-"));
  const internals = path.join(dir, "internals");
  mkdirSync(internals);
  writeFileSync(path.join(internals, "library.json"), '{"clips":[]}');
  const temporary = path.join(internals, "transcript.tmp-z9vjv7.json");
  writeFileSync(temporary, '{"requests":[]}');
  const realStat = fs.statSync;
  try {
    // The app's own write lands between the walk's listing and its stat: the temporary file is renamed into place.
    fs.statSync = (file, ...rest) => {
      if (path.resolve(String(file)) === temporary && existsSync(temporary))
        renameSync(temporary, path.join(internals, "transcript.json"));
      return realStat(file, ...rest);
    };
    syncBuiltinESMExports();
    assert.deepEqual(filesUnder(dir), [{ rel: path.join("internals", "library.json"), bytes: 12 }]);

    fs.statSync = (file, ...rest) => {
      if (String(file).endsWith("library.json"))
        throw Object.assign(new Error(`EPERM: operation not permitted, stat '${file}'`), {
          code: "EPERM",
        });
      return realStat(file, ...rest);
    };
    syncBuiltinESMExports();
    assert.throws(() => filesUnder(dir), /EPERM/);
  } finally {
    fs.statSync = realStat;
    syncBuiltinESMExports();
  }
});
