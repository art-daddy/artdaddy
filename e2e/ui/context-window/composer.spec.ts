// The Copilot-style composer (art-daddy/backlog#229; mockups-final.html frames 1 to 3): the model, the effort and
// window, Attach and @ inside the box; "Ask" or "Auto" and "Connect your own agent/MCP" under it on the left, the
// ring on the right; no Undo or Redo in the composer. Judged on what the person sees and on what the next round ASKS
// for (the model, the effort), never on a component's props.
import { record } from "../../lib/timing";
import { callTools, say } from "../agent-and-models/lib/reply";
import { sayAt } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_composer";

test("A1/A14: at rest the box holds Attach, @, the text, the model, the effort and Send; Ask, the MCP chip and the ring sit under it", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  const box = await qa.composer.boundingBox();
  const inBox = async (l: import("@playwright/test").Locator) => {
    const b = await l.boundingBox();
    expect(b, "on screen").not.toBeNull();
    return b!;
  };
  const attach = await inBox(cw.attachButton);
  const mention = await inBox(cw.mentionButton);
  const model = await inBox(cw.modelButton);
  const effort = await inBox(cw.effortButton);
  const send = await inBox(qa.sendButton);
  const mode = await inBox(cw.modeButton);
  const mcp = await inBox(cw.mcpChip);
  const ring = await inBox(cw.ring);
  // Attach and @ on the top row, above the text; the model and the effort under the text; Send at the right.
  expect(attach.y + attach.height).toBeLessThanOrEqual(box!.y + 2);
  expect(mention.x).toBeGreaterThan(attach.x);
  expect(model.y).toBeGreaterThanOrEqual(box!.y + box!.height - 2);
  expect(effort.x).toBeGreaterThan(model.x);
  expect(send.x).toBeGreaterThan(effort.x);
  // Under the box: Ask on the left, the chip next to it, the ring at the right end.
  expect(mode.y).toBeGreaterThan(model.y);
  expect(mcp.x).toBeGreaterThan(mode.x);
  expect(ring.x).toBeGreaterThan(mcp.x);
  await expect(cw.modelButton).toContainText("GPT-6 Luna");
  await expect(cw.effortButton).toContainText("Medium · 272K");
  await expect(cw.modeButton).toContainText("Ask");
  // Gone: the composer's Undo and Redo, the old mode names.
  await expect(qa.pane.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await expect(qa.pane.getByRole("button", { name: "Redo", exact: true })).toHaveCount(0);
  await expect(qa.pane).not.toContainText(/Default permissions|Autopilot/);
  await qa.page.screenshot({ path: test.info().outputPath("at-rest.png") });
});

test("A2: the model picker changes the model the next round asks for; Escape changes nothing", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.modelButton.click();
  await qa.page.keyboard.press("Escape");
  await expect(cw.modelButton).toContainText("GPT-6 Luna");
  await cw.modelButton.click();
  await qa.page
    .getByRole("menuitemradio", { name: /GPT-6\.1 Sol/ })
    .or(qa.page.getByRole("option", { name: /GPT-6\.1 Sol/ }))
    .click();
  await expect(cw.modelButton).toContainText("GPT-6.1 Sol");
  qa.server.script(say("Sol here."));
  await qa.send("hello");
  await qa.idle();
  expect((cw.lastRound() as { model?: string }).model).toBe("gpt-6.1-sol");
});

test("A3/A5: one panel for the effort and the window; 1M is shown, off, with its relative cost only", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  const t0 = Date.now();
  await cw.effortButton.click();
  await expect(cw.effortPanel).toBeVisible();
  record(cw.wait("effort panel opens"), Date.now() - t0);
  await expect(cw.effortPanel).toContainText("GPT-6 Luna");
  await expect(cw.effortPanel).toContainText("Effort");
  await expect(cw.effortPanel).toContainText("Context size");
  await expect(cw.effortPanel).toContainText("Higher cost: about 2x per step above 272K");
  await expect(cw.effortPanel).toContainText("Longer sessions, available when our quota allows.");
  await expect(cw.effortPanel).not.toContainText(/\$|per token|per 1M|USD/i);
  const oneM = cw.effortPanel
    .getByRole("radio", { name: /1M/ })
    .or(cw.effortPanel.getByRole("button", { name: /1M/ }));
  await expect(oneM).toBeDisabled();
  await oneM.click({ force: true });
  await expect(cw.effortButton).toContainText("· 272K");
  await qa.page.keyboard.press("Escape");
  await expect(cw.effortPanel).toBeHidden();
});

test("A4: the chosen effort reads on the button and is what the next round asks for", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.effortButton.click();
  await cw.effortPanel
    .getByRole("radio", { name: "High", exact: true })
    .or(cw.effortPanel.getByRole("button", { name: "High", exact: true }))
    .click();
  await qa.page.keyboard.press("Escape");
  await expect(cw.effortButton).toContainText("High · 272K");
  qa.server.script(say("Thinking harder."));
  await qa.send("hello");
  await qa.idle();
  expect((cw.lastRound() as { effort?: string }).effort).toBe("high");
});

test("A6: Ask and Auto each say what they mean on hover", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  await cw.modeButton.click();
  await expect(cw.modeMenu).toBeVisible();
  const ask = cw.modeMenu
    .getByRole("menuitemradio", { name: /^Ask/ })
    .or(cw.modeMenu.getByRole("menuitem", { name: /^Ask/ }));
  const auto = cw.modeMenu
    .getByRole("menuitemradio", { name: /^Auto/ })
    .or(cw.modeMenu.getByRole("menuitem", { name: /^Auto/ }));
  await ask.hover();
  await expect(qa.page.getByRole("tooltip")).toHaveText(
    "You're asked before anything that spends credits or deletes.",
  );
  await auto.hover();
  await expect(qa.page.getByRole("tooltip")).toHaveText(
    "Works on its own to finish the job; it doesn't ask you before generating.",
  );
});

test("A7: Ask asks before a paid tool and a delete; Auto does not", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  qa.server.script(
    callTools(
      [{ name: "generate_image", arguments: { prompt: "a paper boat", aspect_ratio: "16:9" } }],
      "Making it.",
    ),
  );
  await qa.send("make a picture");
  await expect(qa.pane.getByRole("button", { name: /^Allow/ })).toBeVisible();
  // The price question (/quote) is free and asked first; nothing paid is called before Allow.
  expect(qa.server.requests("/ai/").filter((r) => !r.path.endsWith("/quote"))).toHaveLength(0);
  qa.server.script(say("Left it."));
  await qa.pane.getByRole("button", { name: /^Deny/ }).click();
  await qa.idle();

  await cw.modeButton.click();
  await cw.modeMenu.getByText("Auto", { exact: true }).click();
  await expect(cw.modeButton).toContainText("Auto");
  qa.server.script(
    callTools(
      [{ name: "generate_image", arguments: { prompt: "a paper boat", aspect_ratio: "16:9" } }],
      "Making it.",
    ),
    say("Tried."),
  );
  await qa.send("make a picture");
  await qa.idle(60_000);
  await expect(qa.pane.getByRole("button", { name: /^Allow/ })).toHaveCount(0);
  expect(
    qa.server.requests("/ai/").filter((r) => !r.path.endsWith("/quote")).length,
  ).toBeGreaterThan(0);
});

test("A8: after a project switch, the mode the button names is the mode the app applies (the switch starts at Ask, as before this feature: store/chat.ts is unchanged there)", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.modeButton.click();
  await cw.modeMenu.getByText("Auto", { exact: true }).click();
  await expect(cw.modeButton).toContainText("Auto");
  await cw.reopenInPlace(PROJECT);
  const shown = (await cw.modeButton.innerText()).trim();
  test.info().annotations.push({ type: "observation", description: `after the switch: ${shown}` });
  // A paid call: Ask must ask, Auto must not.
  qa.server.script(
    callTools(
      [{ name: "generate_image", arguments: { prompt: "a paper boat", aspect_ratio: "16:9" } }],
      "Making it.",
    ),
  );
  await qa.send("make a picture");
  const allow = qa.pane.getByRole("button", { name: /^Allow/ });
  if (shown.startsWith("Ask")) {
    await expect(allow).toBeVisible();
    qa.server.script(say("Left it."));
    await qa.pane.getByRole("button", { name: /^Deny/ }).click();
  } else {
    qa.server.script(say("Tried."));
    await qa.idle(60_000);
    await expect(allow).toHaveCount(0);
  }
  await qa.idle(60_000);
});

test("A9: 'Connect your own agent/MCP' still opens its panel (a regression guard: green before and after)", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.mcpChip.click();
  await expect(qa.page.getByText("Connect an AI agent", { exact: true })).toBeVisible();
});

test("A11: @ opens the editor context from its new place, and so does typing @", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  // Its new place: inside the box, on the top row above the text (mockup frame 1).
  const at = await cw.mentionButton.boundingBox();
  const text = await qa.composer.boundingBox();
  expect(at!.y + at!.height).toBeLessThanOrEqual(text!.y + 2);
  await cw.mentionButton.click();
  await expect(qa.pane.getByText(/playhead/i).first()).toBeVisible();
  await qa.page.keyboard.press("Escape");
  await qa.composer.fill("");
  await qa.composer.type("@");
  await expect(qa.pane.getByText(/playhead/i).first()).toBeVisible();
});

test("A12: keys: Enter sends once, Shift+Enter breaks the line, Tab walks the controls in order", async ({
  qa,
  browserName,
}) => {
  await qa.openProject(PROJECT);
  await qa.composer.click();
  await qa.composer.type("line one");
  await qa.page.keyboard.press("Shift+Enter");
  await qa.composer.type("line two");
  await expect(qa.composer).toHaveValue("line one\nline two");
  qa.server.script(sayAt("Got both lines.", { input: 20_000, credits: 0.1 }));
  await qa.page.keyboard.press("Enter");
  await expect(qa.reply("Got both lines.")).toBeVisible();
  expect(qa.server.modelRounds()).toHaveLength(1);
  // The order a keyboard user meets: the text, the model, the effort, Send, the mode, the chip, the ring.
  // On macOS, WebKit's Tab moves only between text fields and lists unless the system's Keyboard navigation
  // is on, which it is not by default; Option+Tab is the key a Mac user presses to reach every control
  // (art-daddy/backlog#638). The order is the same.
  const next = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
  await qa.composer.focus();
  const order: string[] = [];
  for (let i = 0; i < 6; i++) {
    await qa.page.keyboard.press(next);
    order.push(
      await qa.page.evaluate(() =>
        (
          document.activeElement?.getAttribute("aria-label") ||
          document.activeElement?.textContent ||
          ""
        )
          .trim()
          .slice(0, 40),
      ),
    );
  }
  expect(order.join(" | ")).toMatch(/GPT-6.*Medium · 272K.*(Ask|Auto).*Context window/s);
});

test("A13: in the narrowest pane nothing is cut off and the ring stays on screen", async ({
  qa,
  cw,
}) => {
  await qa.page.setViewportSize({ width: 1024, height: 700 });
  await qa.openProject(PROJECT);
  for (const l of [
    cw.attachButton,
    cw.modelButton,
    cw.effortButton,
    qa.sendButton,
    cw.modeButton,
    cw.ring,
  ]) {
    await expect(l).toBeVisible();
    const fits = await l.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    expect(fits).toBe(true);
  }
  const pane = await qa.pane.boundingBox();
  const ring = await cw.ring.boundingBox();
  expect(ring!.x + ring!.width).toBeLessThanOrEqual(pane!.x + pane!.width);
  await qa.page.screenshot({ path: test.info().outputPath("narrow.png") });
});
