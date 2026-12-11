// The context-window lane's fixture (art-daddy/backlog#229): the agent lane's rig (a fake ArtDaddy server on a real
// socket, a QA shell with a real disk, the app's own bundle in a real browser; e2e/ui/agent-and-models/lib/qa.ts)
// plus the compaction route (compactDesk.ts) and the helpers this feature's tests share: the ring and its popover,
// the composer's new controls, the compaction line, the "too long" card, documents put on the shell's disk, and
// what the app sent.
//
//   import { test, expect } from "./lib/rig";
//   test("...", async ({ qa, cw }) => { ... });
//
// The locators follow the approved mockups (mockups-final.html, 11 Dec 2026) by role and visible words, never by
// class names, so a style change does not break them and a wording change does (on purpose: the words are the spec).
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { Locator, TestInfo } from "@playwright/test";

import { expect, test as agentTest, type AgentRig } from "../../agent-and-models/lib/qa";
import type { Seen } from "../../agent-and-models/lib/fakeServer";
import { FIXTURES } from "../fixtures/generate.mjs";
import { CompactDesk } from "./compactDesk";

/** The palette the mockup draws the ring in (tailwind.config.js `warning`/`error`, neutral-400 at rest). */
export const RING_COLOURS = {
  ok: "rgb(163, 163, 163)",
  amber: "rgb(251, 191, 36)",
  red: "rgb(248, 113, 113)",
} as const;

export class ContextRig {
  constructor(
    readonly qa: AgentRig,
    readonly desk: CompactDesk,
    readonly info: TestInfo,
  ) {}

  get page() {
    return this.qa.page;
  }

  /** A wait's name for the shared timing file: "context-window: <what> [<browser>]". */
  wait(what: string): string {
    return `context-window: ${what} [${this.info.project.name}]`;
  }

  // ── the composer (mockup frames 1 to 3) ──────────────────────────────────────────────────────────────────────────
  /** The one box: attach, @, the files, the text, the model, the effort and window, Send. */
  get box(): Locator {
    return this.qa.pane.locator("div").filter({ has: this.qa.composer }).last();
  }
  get attachButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^Attach/ });
  }
  get mentionButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^(@|Add editor context)/ });
  }
  get modelButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /GPT-6/ }).first();
  }
  /** "Medium · 272K": one button for the effort and the window. */
  get effortButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /· 272K|· 1M/ });
  }
  get effortPanel(): Locator {
    return this.page.getByRole("dialog", { name: "Effort and context size" });
  }
  /** "Ask" or "Auto", under the box on the left. */
  get modeButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^(Ask|Auto)\b/ });
  }
  get modeMenu(): Locator {
    return this.page.getByRole("menu", { name: "Permissions" });
  }
  get mcpChip(): Locator {
    return this.qa.pane.getByText("Connect your own agent/MCP");
  }

  // ── the ring and its popover (frames 1, 4, 5) ────────────────────────────────────────────────────────────────────
  get ring(): Locator {
    return this.qa.pane.getByRole("button", { name: /^Context window/ });
  }
  get popover(): Locator {
    return this.page.getByRole("dialog", { name: "Context window" });
  }
  /** The ring's whole-percent figure, as it reads. */
  async ringPercent(): Promise<number> {
    const text = (await this.ring.innerText()).trim();
    const m = /(\d+)%/.exec(text);
    if (!m) throw new Error(`the ring reads "${text}", no percent`);
    return Number(m[1]);
  }
  /** "ok", "amber" or "red", from the colour the ring is drawn in. */
  async ringLevel(): Promise<keyof typeof RING_COLOURS | string> {
    const colour = await this.ring.evaluate((el) => getComputedStyle(el).color);
    const found = Object.entries(RING_COLOURS).find(([, c]) => c === colour);
    return found ? found[0] : colour;
  }
  /** From now on, note every text the ring shows and when (epoch ms, the page's clock), however briefly. */
  async watchRing(): Promise<void> {
    await this.page.evaluate(() => {
      const w = window as unknown as { __cwRing?: Array<{ at: number; text: string }> };
      const seen: Array<{ at: number; text: string }> = [];
      w.__cwRing = seen;
      const note = () => {
        const el = [...document.querySelectorAll('section[aria-label="Assistant"] button')].find(
          (b) => (b.getAttribute("aria-label") ?? "").startsWith("Context window"),
        );
        const text = (el?.textContent ?? "").trim();
        if (text && seen[seen.length - 1]?.text !== text)
          seen.push({ at: performance.timeOrigin + performance.now(), text });
      };
      new MutationObserver(note).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      note();
    });
  }
  /** When the ring first read `re` since `watchRing()` (epoch ms), or null. */
  async ringReadAt(re: RegExp): Promise<number | null> {
    const seen = await this.page.evaluate(
      () =>
        (window as unknown as { __cwRing?: Array<{ at: number; text: string }> }).__cwRing ?? [],
    );
    return seen.find((s) => re.test(s.text))?.at ?? null;
  }
  /** The texts the ring showed since `watchRing()`, in order. */
  async ringTexts(): Promise<string[]> {
    return this.page.evaluate(() =>
      ((window as unknown as { __cwRing?: Array<{ text: string }> }).__cwRing ?? []).map(
        (s) => s.text,
      ),
    );
  }
  /** A moment the fake server noted (performance.now() in this process), as epoch ms. */
  epoch(t: number | undefined): number {
    if (t === undefined) throw new Error("the server noted no time for it");
    return performance.timeOrigin + t;
  }
  /** From now on, note when the assistant pane's text first matches each pattern (epoch ms, the page's clock), so a
   *  wait is timed from the event that started it to the moment the words appeared, not to the next poll. */
  async watchPane(...patterns: RegExp[]): Promise<void> {
    await this.page.evaluate(
      (sources) => {
        const w = window as unknown as { __cwSeen?: Record<string, number> };
        const seen: Record<string, number> = (w.__cwSeen = w.__cwSeen ?? {});
        const res = sources.map(([s, f]) => [`${s}/${f}`, new RegExp(s, f)] as const);
        const note = () => {
          const text = document.querySelector('section[aria-label="Assistant"]')?.textContent ?? "";
          for (const [key, re] of res)
            if (seen[key] === undefined && re.test(text))
              seen[key] = performance.timeOrigin + performance.now();
        };
        new MutationObserver(note).observe(document.body, {
          subtree: true,
          childList: true,
          characterData: true,
        });
        note();
      },
      patterns.map((p) => [p.source, p.flags] as [string, string]),
    );
  }
  /** When the pane first showed `pattern` (given to `watchPane` before), epoch ms. */
  async textSeenAt(pattern: RegExp): Promise<number> {
    const key = `${pattern.source}/${pattern.flags}`;
    const at = await this.page.evaluate(
      (k) => (window as unknown as { __cwSeen?: Record<string, number> }).__cwSeen?.[k],
      key,
    );
    if (at === undefined)
      throw new Error(`the pane never showed ${pattern} (or it was not watched)`);
    return at;
  }
  async openPopover(how: "hover" | "click"): Promise<void> {
    if (how === "hover") await this.ring.hover();
    else await this.ring.click();
    await expect(this.popover).toBeVisible();
  }
  get compactNowButton(): Locator {
    return this.popover.getByRole("button", { name: "Compact now" });
  }
  get newChatInPopover(): Locator {
    return this.popover.getByRole("button", { name: "Start a new chat" });
  }

  // ── compaction (frames 6 and 7) ──────────────────────────────────────────────────────────────────────────────────
  get compactDialog(): Locator {
    return this.page.getByRole("dialog", { name: "Compact the conversation" });
  }
  /** Compact now from the ring's popover, with an optional focus, and press Compact. Returns the moment (epoch ms)
   *  just before the press, to time what follows. */
  async compactByHand(focus?: string): Promise<number> {
    await this.openPopover("click");
    await this.compactNowButton.click();
    await expect(this.compactDialog).toBeVisible();
    if (focus) await this.compactDialog.getByRole("textbox").fill(focus);
    const pressed = Date.now();
    await this.compactDialog.getByRole("button", { name: "Compact", exact: true }).click();
    return pressed;
  }
  /** "Compacting the conversation…" while it runs. */
  get compactingStatus(): Locator {
    return this.qa.pane.getByRole("status").filter({ hasText: "Compacting the conversation" });
  }
  /** The dim line a compaction folds into: "▸ Conversation compacted · 231K → 47K · 2 credits". */
  get compactedLine(): Locator {
    return this.qa.pane.getByText(/Conversation compacted/);
  }
  get undoCompaction(): Locator {
    return this.qa.pane.getByRole("button", { name: "Undo", exact: true });
  }

  // ── too long (frame 8) ───────────────────────────────────────────────────────────────────────────────────────────
  get tooLongCard(): Locator {
    return this.qa.pane.getByRole("alert").filter({ hasText: "Too long for this chat" });
  }
  get compactAndRetry(): Locator {
    return this.qa.pane.getByRole("button", { name: "Compact and retry" });
  }
  get newChatOnCard(): Locator {
    return this.qa.pane.getByRole("button", { name: "Start a new chat" });
  }

  // ── what the app sent ────────────────────────────────────────────────────────────────────────────────────────────
  rounds(): Seen[] {
    return this.qa.server.modelRounds();
  }
  lastRound(): Record<string, unknown> {
    const all = this.rounds();
    if (!all.length) throw new Error("the app sent no model round");
    return all[all.length - 1].body as Record<string, unknown>;
  }
  /** Everything the app sent the model in one round, as text, for "did it send X" checks. */
  roundText(i = -1): string {
    const all = this.rounds();
    const pick = i < 0 ? all[all.length + i] : all[i];
    return JSON.stringify(pick?.body ?? {});
  }

  // ── documents on the shell's disk (outside the project) ─────────────────────────────────────────────────────────
  /** Copy a committed fixture (fixtures/documents/<name>) to the shell's disk; the page path the app sees. */
  async putDocument(name: string, folder = "home/Documents", as = name): Promise<string> {
    const dir = path.join(this.qa.shell.root, ...folder.split("/"));
    await mkdir(dir, { recursive: true });
    await copyFile(path.join(FIXTURES, name), path.join(dir, as));
    return this.qa.shell.virtual(`${folder}/${as}`);
  }
  /** The real folder behind a page folder, for the generators (generate.mjs) to write into. */
  async realFolder(folder = "home/Documents"): Promise<string> {
    const dir = path.join(this.qa.shell.root, ...folder.split("/"));
    await mkdir(dir, { recursive: true });
    return dir;
  }
  /** The page path of a real file under the shell's disk. */
  pagePath(real: string): string {
    const rel = path.relative(this.qa.shell.root, real).split(path.sep).join("/");
    return this.qa.shell.virtual(rel);
  }
}

export const test = agentTest.extend<{ cw: ContextRig }>({
  cw: async ({ qa }, use, info) => {
    const desk = new CompactDesk(qa.server.origin);
    await desk.install(qa.page);
    const rig = new ContextRig(qa, desk, info);
    await use(rig);
    await info.attach("compactions.json", {
      body: JSON.stringify(
        desk.requests.map((r) => ({
          ...r,
          body: {
            ...r.body,
            requests: `[${(r.body.requests as unknown[] | undefined)?.length ?? 0} requests]`,
          },
        })),
        null,
        2,
      ),
      contentType: "application/json",
    });
    if (desk.unscripted.length)
      throw new Error(
        `the app asked for ${desk.unscripted.length} compaction(s) no answer was scripted for: an extra or looping compaction`,
      );
  },
});

export { expect };
