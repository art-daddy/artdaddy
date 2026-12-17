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
import { sayAt, stepAt } from "../fixtures/replies/context";
import { CompactDesk } from "./compactDesk";

/** The palette the mockup draws the ring in (tailwind.config.js `warning`/`error`, neutral-400 at rest). */
export const RING_COLOURS = {
  ok: "rgb(163, 163, 163)",
  amber: "rgb(251, 191, 36)",
  red: "rgb(248, 113, 113)",
} as const;

/** How long a stamp the page has sent may take to arrive here before the test says so. */
const STAMP_ARRIVAL_MS = 5_000;

export class ContextRig {
  constructor(
    readonly qa: AgentRig,
    readonly desk: CompactDesk,
    readonly info: TestInfo,
  ) {}

  // Every wait these specs record is a difference of two moments on ONE clock: this process's `performance.now()`,
  // which is also the clock the fake servers stamp `at`, `endedAt` and `answeredAt` with. The page never tells us
  // the time (its clock is another process's and can disagree with ours by milliseconds: a negative wait on the
  // Windows browser job, art-daddy/backlog#613); its observers only call `__cwStamp`, and the moment the call
  // ARRIVES here is the stamp. A call travels from the page to this process, so a stamp is never earlier than the
  // moment the page saw the change, and a wait ending in one can only come out longer than the truth, never negative.
  private stampsInstalled = false;
  private readonly ringStamps = new Map<number, { at: number; text: string }>();
  private readonly paneStamps = new Map<string, number>();

  /** Now on the clock every wait is measured on (the fake servers' `at` / `endedAt` / `answeredAt` use it too). */
  now(): number {
    return performance.now();
  }

  private async installStamps(): Promise<void> {
    if (this.stampsInstalled) return;
    this.stampsInstalled = true;
    await this.page.exposeFunction("__cwStamp", (kind: string, key: string, seq: number) => {
      const at = performance.now();
      if (kind === "ring") this.ringStamps.set(seq, { at, text: key });
      else if (!this.paneStamps.has(key)) this.paneStamps.set(key, at);
    });
  }

  /** Wait for `get` to give a value: the stamp of something the page has already shown is on its way here. */
  private async arrived<T>(get: () => T | undefined, what: string): Promise<T> {
    const until = performance.now() + STAMP_ARRIVAL_MS;
    for (;;) {
      const value = get();
      if (value !== undefined) return value;
      if (performance.now() > until)
        throw new Error(`the page showed ${what}, but its stamp never arrived`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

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
    return this.qa.pane.getByRole("group", { name: "Message box" });
  }
  get attachButton(): Locator {
    return this.qa.pane.getByRole("button", { name: "Attach", exact: true });
  }
  get mentionButton(): Locator {
    return this.qa.pane.getByRole("button", { name: "@", exact: true });
  }
  /** The model picker: "Model: GPT-6 Luna". */
  get modelButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^Model: / });
  }
  /** "Medium · 272K": one button for the effort and the window ("Effort and context size: Medium · 272K"). */
  get effortButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^Effort and context size: / });
  }
  get effortPanel(): Locator {
    return this.page.getByRole("dialog", { name: "Effort and context size" });
  }
  /** "Ask" or "Auto", under the box on the left ("Permissions: Ask"). */
  get modeButton(): Locator {
    return this.qa.pane.getByRole("button", { name: /^Permissions: / });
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
  /** Test-only: make the page's wall clock (`performance.timeOrigin`) read `ms` later (negative: earlier) than the
   *  real one, in this page and in any page it loads next, as two clocks that disagree. `ARTDADDY_E2E_PAGE_CLOCK_SKEW_MS`
   *  does it for every test of the lane, to see that no wait it records still depends on the page's clock. */
  async skewPageClock(ms: number): Promise<void> {
    const apply = (skew: number) => {
      const real = Object.getOwnPropertyDescriptor(Performance.prototype, "timeOrigin")!;
      Object.defineProperty(Performance.prototype, "timeOrigin", {
        configurable: true,
        get() {
          return real.get!.call(this) + skew;
        },
      });
    };
    await this.page.addInitScript(apply, ms);
    await this.page.evaluate(apply, ms);
  }
  /** From now on, note every text the ring shows, however briefly, and stamp each one on `now()`'s clock. */
  async watchRing(): Promise<void> {
    await this.installStamps();
    this.ringStamps.clear();
    await this.page.evaluate(() => {
      const w = window as unknown as {
        __cwRing?: string[];
        __cwStamp: (kind: string, key: string, seq: number) => Promise<void>;
      };
      const seen: string[] = [];
      w.__cwRing = seen;
      const note = () => {
        const el = [...document.querySelectorAll('section[aria-label="Assistant"] button')].find(
          (b) => (b.getAttribute("aria-label") ?? "").startsWith("Context window"),
        );
        const text = (el?.textContent ?? "").trim();
        if (text && seen[seen.length - 1] !== text) {
          seen.push(text);
          void w.__cwStamp("ring", text, seen.length - 1).catch(() => {});
        }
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
  /** When the ring first read `re` since `watchRing()`, on `now()`'s clock (the one the servers' `endedAt` is on), or
   *  null when it never did. */
  async ringReadAt(re: RegExp): Promise<number | null> {
    const seen = await this.ringTexts();
    const seq = seen.findIndex((text) => re.test(text));
    if (seq < 0) return null;
    return (await this.arrived(() => this.ringStamps.get(seq), `the ring read ${re}`)).at;
  }
  /** The texts the ring showed since `watchRing()`, in order. */
  async ringTexts(): Promise<string[]> {
    return this.page.evaluate(
      () => (window as unknown as { __cwRing?: string[] }).__cwRing?.slice() ?? [],
    );
  }
  /** A moment a fake server noted (`endedAt`, `answeredAt`): already on `now()`'s clock, and a throw when it noted none. */
  noted(t: number | undefined): number {
    if (t === undefined) throw new Error("the server noted no time for it");
    return t;
  }
  /** From now on, note when the pointer first enters the ring and when its details first show (page clock). */
  async watchPopover(): Promise<void> {
    await this.page.evaluate(() => {
      const w = window as unknown as { __cwPop?: { entered?: number; shown?: number } };
      const seen: { entered?: number; shown?: number } = (w.__cwPop = {});
      const isRing = (el: EventTarget | null) =>
        el instanceof Element &&
        !!el.closest('button[aria-label^="Context window"]') &&
        !!el.closest('section[aria-label="Assistant"]');
      document.addEventListener(
        "pointerover",
        (e) => {
          if (seen.entered === undefined && isRing(e.target)) seen.entered = performance.now();
        },
        true,
      );
      new MutationObserver(() => {
        if (
          seen.shown === undefined &&
          document.querySelector('[role="dialog"][aria-label="Context window"]')
        )
          seen.shown = performance.now();
      }).observe(document.body, { subtree: true, childList: true });
    });
  }
  /** Milliseconds from the pointer entering the ring to the details showing, or null when either was not seen. */
  async popoverLatency(): Promise<number | null> {
    return this.page.evaluate(() => {
      const s = (window as unknown as { __cwPop?: { entered?: number; shown?: number } }).__cwPop;
      return s?.entered !== undefined && s?.shown !== undefined ? s.shown - s.entered : null;
    });
  }
  /** From now on, note when the assistant pane's text first matches each pattern, stamped on `now()`'s clock, so a
   *  wait is timed from the event that started it to the moment the words appeared, not to the next poll. */
  async watchPane(...patterns: RegExp[]): Promise<void> {
    await this.installStamps();
    await this.page.evaluate(
      (sources) => {
        const w = window as unknown as {
          __cwSeen?: Record<string, boolean>;
          __cwStamp: (kind: string, key: string, seq: number) => Promise<void>;
        };
        const seen: Record<string, boolean> = (w.__cwSeen = w.__cwSeen ?? {});
        const res = sources.map(([s, f]) => [`${s}/${f}`, new RegExp(s, f)] as const);
        const note = () => {
          const text = document.querySelector('section[aria-label="Assistant"]')?.textContent ?? "";
          for (const [key, re] of res)
            if (!seen[key] && re.test(text)) {
              seen[key] = true;
              void w.__cwStamp("pane", key, 0).catch(() => {});
            }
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
  /** When the pane first showed `pattern` (given to `watchPane` before), on `now()`'s clock. */
  async textSeenAt(pattern: RegExp): Promise<number> {
    const key = `${pattern.source}/${pattern.flags}`;
    const shown = await this.page.evaluate(
      (k) => (window as unknown as { __cwSeen?: Record<string, boolean> }).__cwSeen?.[k] === true,
      key,
    );
    if (!shown) throw new Error(`the pane never showed ${pattern} (or it was not watched)`);
    return this.arrived(() => this.paneStamps.get(key), `${pattern}`);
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
  /** Compact now from the ring's popover, with an optional focus, and press Compact. Returns the moment (`now()`'s
   *  clock) just before the press, to time what follows. */
  async compactByHand(focus?: string): Promise<number> {
    await this.openPopover("click");
    await this.compactNowButton.click();
    await expect(this.compactDialog).toBeVisible();
    if (focus) await this.compactDialog.getByRole("textbox").fill(focus);
    const pressed = this.now();
    await this.compactDialog.getByRole("button", { name: "Compact", exact: true }).click();
    return pressed;
  }
  /** "Compacting the conversation…" while it runs. */
  get compactingStatus(): Locator {
    return this.qa.pane.getByRole("status").filter({ hasText: "Compacting the conversation" });
  }
  /** The dim line a compaction folds into: "▸ Conversation compacted · 231K → about 47K · 2 credits" (a button that
   *  opens and folds the summary). */
  get compactedLine(): Locator {
    return this.qa.pane.getByRole("button", { name: /Conversation compacted/ });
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

  // ── an older server, an in-place reopen, real bulk ───────────────────────────────────────────────────────────────
  /** From now on the server is an older one, as the builders' journey test scripts it (store/chatCompaction.journey.test
   *  `older`): its round answers carry no `history_mode` and no `context` block and keep a chain of their own, and it
   *  has no compaction route (404). The fake server still answers each round; its result frame is rewritten on its way
   *  to the page, so a test can switch servers mid-chat. Only for streams that end by themselves (no hold or hang). */
  async olderServer(): Promise<void> {
    this.desk.older = true;
    await this.page.route(`${this.qa.server.origin}/inference/stream`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      const text = await response.text();
      const frames = text.split("\r\n\r\n").map((frame) => {
        if (!frame.startsWith("event: result")) return frame;
        const [head, ...rest] = frame.split("\r\n");
        const data = JSON.parse(rest.join("\r\n").replace(/^data: /, "")) as Record<
          string,
          unknown
        >;
        delete data.history_mode;
        delete data.context;
        data.provider_snapshot = { previous_response_id: "resp_older" };
        const usage = data.usage as Record<string, unknown> | undefined;
        if (usage) delete usage.credits;
        return `${head}\r\ndata: ${JSON.stringify(data)}`;
      });
      await route.fulfill({ response, body: frames.join("\r\n\r\n") });
    });
  }

  /** Close the project and open it again from File > Open Project, in the same app run (no page load): what the app
   *  learned about the server this run is kept, as when a person switches projects. */
  async reopenInPlace(name: string): Promise<void> {
    const file = this.page.getByRole("button", { name: "File", exact: true });
    await file.click();
    await this.page
      .getByRole("button", { name: /Close Project/i })
      .first()
      .click();
    await expect(this.qa.composer).toHaveCount(0, { timeout: 20_000 });
    await file.click();
    await this.page
      .getByRole("button", { name: /Open Project/i })
      .first()
      .click();
    await this.page.getByRole("button", { name, exact: true }).click();
    await this.page.waitForURL(/\/p\//, { timeout: 30_000 });
    await expect(this.qa.composer).toBeEnabled({ timeout: 30_000 });
  }

  /** One turn of real bulk: the person sends `text`, the model reads the timeline once and answers. Each round reports
   *  the input the server would count for what was sent (its transcript, about 4 characters a token), so the app's own
   *  measure, scaled by that count, follows the chat's real size. */
  async bulkTurn(text: string, answer: string): Promise<void> {
    const counted = (round: { body: Record<string, unknown> }) => sentTokens(round.body);
    this.qa.server.script(
      (round) => stepAt([{ name: "get_timeline", arguments: {} }], counted(round), 0.5),
      (round) => sayAt(answer, { input: counted(round), credits: 0.5 }),
    );
    await this.qa.send(text);
    await expect(this.qa.reply(answer)).toBeVisible({ timeout: 30_000 });
    await this.qa.idle();
  }
}

/** About how many tokens a round's request holds as a server reads it: its transcript and its own input, by the
 *  server's rough count (UTF-8 bytes / 4). */
export function sentTokens(body: Record<string, unknown>): number {
  const transcript = JSON.stringify(body.transcript ?? {});
  const input = body.history_mode === "client" ? "" : JSON.stringify(body.round_input ?? {});
  return Math.ceil((Buffer.byteLength(transcript, "utf8") + Buffer.byteLength(input, "utf8")) / 4);
}

/** A message of about `kb` kilobytes that starts with `needle` (so a test can find exactly which messages were sent). */
export function bulkText(kb: number, needle: string): string {
  const unit = `${needle} keeps the warm tones, the slow pace and the honey captions. `;
  return `${needle} ${unit.repeat(Math.ceil((kb * 1024) / unit.length))}`.slice(0, kb * 1024);
}

export const test = agentTest.extend<{ cw: ContextRig }>({
  cw: async ({ qa }, use, info) => {
    const desk = new CompactDesk(qa.server.origin);
    await desk.install(qa.page);
    const rig = new ContextRig(qa, desk, info);
    const skew = Number(process.env.ARTDADDY_E2E_PAGE_CLOCK_SKEW_MS);
    if (Number.isFinite(skew) && skew !== 0) await rig.skewPageClock(skew);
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
