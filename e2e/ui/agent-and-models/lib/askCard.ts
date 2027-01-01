// The card the agent stops at (Allow or Deny), judged the way a person looks at it: is anything written over anything else,
// is anything cut off, are the price and both buttons there to read and to press, and can they still type. What is measured is
// the drawn text itself (the boxes of its lines) and what a click at a point would hit, never a class name, so a card built
// another way is judged by the same rules.
import { expect, type Locator, type Page } from "@playwright/test";

import type { AgentRig } from "./qa";

/** A window a person can have, and the chat's part of it: as narrow as its edge can be dragged, as it opens, or as wide. */
export interface Room {
  name: string;
  window: { width: number; height: number };
  chat: "narrowest" | "usual" | "widest";
}

const SMALLEST = { width: 900, height: 600 }; // src-tauri/tauri.conf.json, minWidth and minHeight

export const ROOMS: Room[] = [
  { name: "900 window, chat dragged narrow", window: SMALLEST, chat: "narrowest" },
  { name: "900 window", window: SMALLEST, chat: "usual" },
  { name: "1280 window", window: { width: 1280, height: 820 }, chat: "usual" },
  { name: "1920 window", window: { width: 1920, height: 1080 }, chat: "usual" },
  {
    name: "1920 window, chat dragged wide",
    window: { width: 1920, height: 1080 },
    chat: "widest",
  },
];

/** The edge between the chat and the rest. Its value is the share of everything left of the chat, in percent. */
const chatEdge = (qa: AgentRig): Locator =>
  qa.pane.locator("xpath=ancestor::*[@data-panel][1]/preceding-sibling::*[1]");

/** Give the window its size and the chat its share, by the chat's own edge, with the keyboard. */
export async function takeRoom(qa: AgentRig, room: Room): Promise<void> {
  await qa.page.setViewportSize(room.window);
  const edge = chatEdge(qa);
  const left = async () => Math.round(Number(await edge.getAttribute("aria-valuenow")));
  const end = { narrowest: "End", widest: "Home", usual: "Home" }[room.chat];
  if (room.chat === "usual" && (await left()) === 80) return;
  await edge.press(end);
  if (room.chat === "usual") {
    for (let step = 0; step < 8 && (await left()) < 80; step++) await edge.press("ArrowRight");
    expect(await left(), "the chat is back at the share it opens with").toBe(80);
  }
}

/** A tool call the model can make. */
export interface Call {
  name: string;
  arguments: Record<string, unknown>;
}

/** One call for every tool the app asks about first, as the app itself decides it (src/agent/loop.ts needsApproval, over the
 *  tools of its own contract), so a tool added tomorrow is measured without a change here. Each parameter a tool requires is
 *  filled in: `words` for a text, a file that is not there for a file. */
export async function callsThatAsk(page: Page, words: string): Promise<Call[]> {
  return page.evaluate(async (text) => {
    const { needsApproval } = await import("/src/agent/loop.ts");
    const { toolDefinitions } = await import("/src/contract/index.ts");
    const calls: Call[] = [];
    for (const tool of toolDefinitions()) {
      const schema = tool.parameters ?? {};
      const props = schema.properties ?? {};
      const given: Record<string, unknown> = {};
      for (const key of schema.required ?? [])
        given[key] =
          props[key]?.type === "array"
            ? ["media_gone"]
            : /_(ref|id)$/.test(key)
              ? "media_gone"
              : text;
      for (const action of props.action?.enum ?? [undefined]) {
        const args = action === undefined ? given : { ...given, action };
        if (needsApproval(tool.name, args)) calls.push({ name: tool.name, arguments: args });
      }
    }
    return calls;
  }, words);
}

/** Everything wrong with the cards on the screen, one line each; empty when a person would find nothing. `prices` is how many of
 *  them have one. A card is brought into sight first (several can wait, one under another), then judged as it stands and with
 *  its text scrolled to the end. `cramped`: in a room that cannot hold a whole card, so only what must be there even then is
 *  judged, without a scroll: both buttons of the first card, and the text box. */
export async function wrongWith(
  qa: AgentRig,
  expects: { prices: number; cramped?: boolean },
): Promise<string[]> {
  return qa.pane.evaluate((pane, { prices, cramped }) => {
    interface Box {
      left: number;
      top: number;
      right: number;
      bottom: number;
    }
    const SLACK = 1; // px, for the fractions of a pixel a layout leaves
    const wrong = new Set<string>();
    const short = (text: string) => {
      const s = text.replace(/\s+/g, " ").trim();
      return `"${s.length > 30 ? `${s.slice(0, 28)}…` : s}"`;
    };
    const boxOf = (el: Element): Box => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { left, top, right, bottom };
    };
    const cross = (a: Box, b: Box): Box => ({
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    });
    const real = (b: Box) => b.right - b.left > SLACK && b.bottom - b.top > SLACK;
    const within = (a: Box, b: Box) =>
      a.left >= b.left - SLACK &&
      a.top >= b.top - SLACK &&
      a.right <= b.right + SLACK &&
      a.bottom <= b.bottom + SLACK;
    const sight: Box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    /** What a click there would reach. */
    const hit = (x: number, y: number) => document.elementFromPoint(x, y);
    const whole = (el: Element, b: Box) =>
      within(b, sight) &&
      [
        [b.left + 3, b.top + 3],
        [b.right - 3, b.top + 3],
        [(b.left + b.right) / 2, (b.top + b.bottom) / 2],
        [b.left + 3, b.bottom - 3],
        [b.right - 3, b.bottom - 3],
      ].every(([x, y]) => el.contains(hit(x, y)));

    /** Every line of text drawn in the card: where it is, and the part of it that is not cut away. */
    const linesOf = (card: Element) => {
      const lines: Array<{ of: Element; box: Box; seen: Box }> = [];
      const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const parent = node.parentElement;
        if (!node.textContent?.trim() || !parent) continue;
        const of = parent.closest("button, p") ?? parent;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          const box: Box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          let seen = box;
          for (let up: Element | null = parent; up && card.contains(up); up = up.parentElement) {
            const { overflowX, overflowY } = getComputedStyle(up);
            const b = boxOf(up);
            if (overflowX !== "visible") {
              if (box.left < b.left - SLACK || box.right > b.right + SLACK)
                wrong.add(`${short(of.textContent ?? "")} is cut off at the side`);
              seen = cross(seen, { ...seen, left: b.left, right: b.right });
            }
            if (overflowY !== "visible")
              seen = cross(seen, { ...seen, top: b.top, bottom: b.bottom });
          }
          lines.push({ of, box, seen });
        }
      }
      return lines;
    };

    const isPrice = (p: HTMLElement) => /^(Up to|About) [\d.]+ credits?/.test(p.innerText);

    const allToPress = (card: Element) => {
      for (const b of card.querySelectorAll("button")) {
        const name = short(b.textContent ?? "");
        if (!whole(b, boxOf(b))) wrong.add(`${name} is not all there to press`);
      }
      const typing = pane.querySelector("textarea");
      if (!typing || !whole(typing, boxOf(typing))) wrong.add("the text box is not all in sight");
    };

    const judge = (card: Element) => {
      const frame = boxOf(card);
      const buttons = [...card.querySelectorAll("button")];
      const lines = linesOf(card);
      for (const [i, line] of lines.entries()) {
        if (!real(line.seen)) continue;
        const text = short(line.of.textContent ?? "");
        if (!within(line.seen, frame)) wrong.add(`${text} runs out of the card`);
        if (line.of.matches("button")) continue;
        for (const b of buttons)
          if (real(cross(line.seen, boxOf(b))))
            wrong.add(`${short(b.textContent ?? "")} lies over ${text}`);
        for (const other of lines.slice(i + 1))
          if (
            other.of !== line.of &&
            !other.of.matches("button") &&
            real(cross(line.seen, other.seen))
          )
            wrong.add(`${text} and ${short(other.of.textContent ?? "")} lie over each other`);
      }
      for (const b of buttons) {
        const name = short(b.textContent ?? "");
        const box = boxOf(b);
        if (!within(box, frame)) wrong.add(`${name} runs out of the card`);
        for (const line of lines)
          if (b.contains(line.of) && !within(line.box, box))
            wrong.add(`the word on ${name} runs out of it`);
        for (const other of buttons)
          if (other !== b && real(cross(box, boxOf(other))))
            wrong.add(`${name} and ${short(other.textContent ?? "")} lie over each other`);
      }
      const paragraphs = [...card.querySelectorAll("p")].filter((p) => p.textContent?.trim());
      for (const p of paragraphs) {
        // Beside the buttons a text keeps a column that can be read; otherwise it has the card's width.
        const room = p.getBoundingClientRect().width;
        if (room < Math.min(200, (frame.right - frame.left) * 0.7))
          wrong.add(`${short(p.textContent ?? "")} is squeezed into ${Math.round(room)} px`);
        const { overflowY, lineHeight } = getComputedStyle(p);
        const words = (p.textContent ?? "").replace(/^“|”$/g, "");
        if (/hidden|clip/.test(overflowY) && p.scrollHeight > p.clientHeight + SLACK)
          if (!p.title.includes(words)) wrong.add(`the rest of ${short(words)} cannot be read`);
        if (/^“/.test(p.textContent ?? "")) {
          const rows = Math.round(p.clientHeight / parseFloat(lineHeight));
          if (rows > 3) wrong.add(`${short(words)} takes ${rows} lines`);
          if (p.title !== words) wrong.add(`${short(words)} has no full text to hover`);
        }
      }
      const priced = paragraphs.filter(isPrice);
      for (const p of priced)
        for (const { of, box } of lines)
          if (of === p && !whole(p, box)) wrong.add("the price is not all in sight");
      allToPress(card);
      return [...buttons, ...priced].map((el) => boxOf(el));
    };

    const cards = [...pane.querySelectorAll("button")]
      .filter((b) => b.textContent?.trim() === "Deny")
      .map((b) => {
        let card: Element = b;
        while (!/wants to:/.test(card.textContent ?? "") && card.parentElement)
          card = card.parentElement;
        return card;
      });
    if (!cards.length) wrong.add("no card");
    const shown = cards.flatMap((card) => [...card.querySelectorAll("p")].filter(isPrice)).length;
    if (shown !== prices) wrong.add(`${shown} of ${prices} prices`);
    if (cramped) {
      if (cards.length) allToPress(cards[0]);
      return [...wrong];
    }
    for (const card of cards) {
      if (cards.length > 1) card.scrollIntoView({ block: "nearest" });
      const before = judge(card);
      const scrolled = [...card.querySelectorAll("*")].filter(
        (el) =>
          /auto|scroll/.test(getComputedStyle(el).overflowY) &&
          el.scrollHeight > el.clientHeight + SLACK,
      );
      if (!scrolled.length) continue;
      for (const el of scrolled) el.scrollTop = el.scrollHeight;
      const after = judge(card);
      if (JSON.stringify(after) !== JSON.stringify(before))
        wrong.add("the price or a button moves when the text is scrolled");
      for (const el of scrolled) el.scrollTop = 0;
    }
    return [...wrong];
  }, expects);
}
