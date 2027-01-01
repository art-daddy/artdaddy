// The card that asks before the assistant spends or deletes (Allow or Deny), in the REAL app (art-daddy/backlog#841).
//
// The assistant is on pre-written replies, the service is the busy lane's in-process stand-in: nothing is ever bought.
// At the smallest window and at the size the app opens with, with the chat as narrow as it goes and at its own width, the
// price and both buttons can be pressed and lie on no words; a double click on the first of three cards starts one
// paid call; Deny starts none; the card of a delete names the file that is gone afterwards, and only that one.
//
//   python <wiki>/scripts/dispatch.py slot heavy --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/askCard.desktop.mjs --build-only
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/askCard.desktop.mjs
//
// It runs the MCP lane's test app (../mcp/app.mjs: own identity, own web view storage, no model key), with the page on
// 5403, debugging on 9403 and the stand-in on 8403. The window's size is set in the web view (CDP), not in Windows.
// Output: reports/qa/ask-card/<stamp>/ (report.json, a picture of each case). Exit code 1 when a check failed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { newProject, removeProjects } from "../export/journey.mjs";
import { callTools, GenStandIn, say } from "../generation/standIn.mjs";
import { projectsRoot } from "../webdriver.mjs";

process.env.ARTDADDY_QA_MCP_PAGE_PORT = "5403";
process.env.ARTDADDY_QA_MCP_CDP_PORT = "9403";
const A = await import("../mcp/app.mjs");
const { root, sleep } = A;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "ask-card", stamp);
mkdirSync(runDir, { recursive: true });
const shell = A.buildShell(path.join(runDir, "cargo.log"));
if (process.argv.includes("--build-only")) process.exit(0);

const PANE = `document.querySelector('section[aria-label="Assistant"]')`;
const COMPOSER = 'textarea[placeholder="Message the editor…"]';
const PNG = readFileSync(path.join(root, "e2e/ui/agent-and-models/fixtures/media/still.png"));
const made = {
  result: { ok: true },
  media: [{ b64: PNG.toString("base64"), ext: ".png", kind: "image" }],
};
const image = (prompt) => ({
  name: "generate_image",
  arguments: {
    prompt,
    model: "gpt-image-2",
    aspect_ratio: "16:9",
    resolution: "1K",
    quality: "high",
    count: 1,
  },
});
const checks = [];
const check = (what, ok, detail = "") => {
  checks.push({ what, ok: !!ok, detail });
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${detail ? ` (${JSON.stringify(detail).slice(0, 300)})` : ""}`,
  );
};

/** Each waiting card: its words, and for its price and buttons whether five points of each can be pressed; words under a button. */
const readCards = `(() => [...${PANE}.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Deny').map((deny) => {
  let card = deny; while (!/ wants to: /.test(card.textContent)) card = card.parentElement;
  const open = (el, r) => [[.5,.5],[.05,.2],[.95,.2],[.05,.8],[.95,.8]].every(([x, y]) => { const at = document.elementFromPoint(r.left + r.width * x, r.top + r.height * y); return !!at && (el === at || el.contains(at)); });
  const buttons = [...card.querySelectorAll('button')], price = [...card.querySelectorAll('p')].find((p) => /^(About|Up to) [\\d.,]+ credit/.test(p.textContent));
  const words = [...card.querySelectorAll('p')].flatMap((p) => { const g = document.createRange(); g.selectNodeContents(p); return [...g.getClientRects()]; });
  const line = price && (() => { const g = document.createRange(); g.selectNodeContents(price); return g.getClientRects()[0]; })();
  return { text: card.innerText, price: price?.textContent ?? '', priceSeen: !!line && open(price, line), buttons: buttons.map((b) => b.textContent.trim()),
    pressable: buttons.every((b) => open(b, b.getBoundingClientRect())),
    onWords: buttons.some((b) => { const r = b.getBoundingClientRect(); return words.some((w) => Math.min(w.right, r.right) - Math.max(w.left, r.left) > 1 && Math.min(w.bottom, r.bottom) - Math.max(w.top, r.top) > 1); }) };
}))()`;

const standIn = await new GenStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(8403);
const page = await A.startPage(standIn.url);
const app = new A.App(runDir);
const link = A.signInLinkTarget();
let project;
try {
  await app.launch("ask-card");
  const d = app.d;
  const id = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')");
  if (id !== A.IDENTIFIER) throw new Error(`a foreign build: ${id}`);
  await d.waitFor(
    "import('/src/store/auth.ts').then(({ useAuth }) => useAuth.getState().status !== 'checking')",
    90_000,
  );
  await d.eval(
    "import('/src/store/auth.ts').then(({ useAuth }) => { useAuth.setState({ status: 'unlocked' }); return import('/src/api/usage.ts'); }).then((m) => m.refreshUsage()).then(() => true, () => false)",
  );
  project = await newProject(d, `ask card ${stamp}`);
  const files = () =>
    JSON.parse(
      readFileSync(path.join(projectsRoot(), project.id, "internals", "library.json"), "utf8"),
    ).clips.map((c) => [c.id, c.filename]);
  const mouse = (type, x, y, more = {}) =>
    d.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...more });
  const room = async (width, height, chat) => {
    await d.cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1.25,
      mobile: false,
    });
    await sleep(400);
    const at = await d.eval(
      `(() => { const p = ${PANE}.closest('[data-panel]'), r = p.previousElementSibling.getBoundingClientRect(), g = p.parentElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height * .3, to: g.right - g.width * ${chat} }; })()`,
    );
    await mouse("mousePressed", at.x, at.y, { clickCount: 1, buttons: 1 });
    for (let i = 1; i <= 8; i++)
      await mouse("mouseMoved", at.x + ((at.to - at.x) * i) / 8, at.y, { buttons: 1 });
    await mouse("mouseReleased", at.to, at.y, { clickCount: 1 });
    await sleep(300);
  };
  const ask = async (text, calls, after) => {
    standIn.script(callTools(calls, "I'll do that."), say(after));
    await d.click(COMPOSER);
    await d.type(text);
    await d.key("Enter");
    return d.waitFor(
      `(() => { const c = ${readCards}; return c.length === ${calls.length} && ${calls[0].name === "generate_image"} === c.every((x) => x.price) ? c : null; })()`,
      30_000,
    );
  };
  const press = async (label, times = 1) => {
    await sleep(900); // longer than the guard against a second click
    const at = await d.eval(
      `(() => { const b = [...${PANE}.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    for (let clickCount = 1; clickCount <= times; clickCount++) {
      for (const type of ["mousePressed", "mouseReleased"])
        await mouse(type, at.x, at.y, { clickCount });
      await sleep(120);
    }
    await sleep(600);
    return (await d.eval(readCards)).length;
  };
  const said = (text) => d.waitFor(`${PANE}.innerText.includes(${JSON.stringify(text)})`, 30_000);

  await ask(
    "A picture",
    [image("A red kite over a green hill at sunrise, soft light, wide shot")],
    "Left it.",
  );
  for (const [w, h] of [
    [900, 600],
    [1280, 820],
  ])
    for (const chat of [0.02, 0.2]) {
      await room(w, h, chat);
      const [c] = await d.eval(readCards);
      await d.screenshot(path.join(runDir, `${w}-${chat}.png`));
      check(
        `${w}x${h}, chat ${chat}: price and both buttons in sight, on no words`,
        c.priceSeen && c.pressable && !c.onWords && c.buttons.join() === "Allow,Deny",
        c,
      );
    }
  await press("Deny");
  await said("Left it.");
  check("Deny starts nothing", standIn.paid.length === 0);

  await room(900, 600, 0.2);
  for (let i = 0; i < 3; i++) standIn.next("generate_image", { answer: made });
  await ask("Three pictures", [image("First"), image("Second"), image("Third")], "On its way.");
  check(
    "a double click on the first of three cards answers that one",
    (await press("Allow", 2)) === 2,
  );
  check("the next press answers the next card", (await press("Allow")) === 1);
  while ((await d.eval(readCards)).length) await press("Deny");
  await said("On its way.");
  for (let i = 0; i < 40 && (standIn.orders.size < 2 || files().length < 2); i++) {
    for (const o of standIn.orders.values()) if (o.state === "running") standIn.finish(o.id);
    await sleep(500);
  }
  await sleep(3000); // a third one would show up by now
  check(
    "two allowed, the last denied: two paid calls, two pictures",
    standIn.paid.length === 2 && files().length === 2,
    [standIn.paid.length, files()],
  );

  const before = files();
  const [card] = await ask(
    "Delete it",
    [{ name: "library_op", arguments: { action: "delete", id: before[0][0] } }],
    "Gone.",
  );
  check("the delete card names the file", card.text.includes(before[0][1]), card.text);
  await press("Delete");
  await said("Gone.");
  check(
    "exactly that file is gone",
    JSON.stringify(files()) === JSON.stringify(before.slice(1)),
    files(),
  );
} catch (e) {
  check("the lane ran to its end", false, String(e?.stack ?? e));
} finally {
  if (project)
    await removeProjects(app.d, [project.id]).catch((e) =>
      check("its project is removed", false, String(e)),
    );
  await app.stop().catch(() => app.kill());
  await page.close();
  await standIn.close();
  A.removeLinkKey();
  check("the artdaddy:// link is as before", A.signInLinkTarget() === link);
  writeFileSync(path.join(runDir, "report.json"), JSON.stringify({ shell, checks }, null, 1));
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
