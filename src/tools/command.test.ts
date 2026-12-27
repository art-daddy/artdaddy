import { describe, expect, it } from "vitest";

import { anySignal, stderrExcerpt, stderrTail, untilAborted } from "./command";

// The rule: a truncated stderr must still contain the line that EXPLAINS the
// failure. ffmpeg names the cause on one of its first lines and then floods, so
// tail-only truncation kept the noise and dropped the answer — the `-22` abort
// had to be found by bisecting tracks instead of read straight off the error.
describe("stderrExcerpt", () => {
  const CAUSE = "Padded dimensions cannot be smaller than input dimensions";
  const LAST = "conversion failed, exiting";
  const flood = (n: number) => Array.from({ length: n }, (_, i) => `frame ${i} noise`).join("\n");

  it("keeps a cause printed FIRST even when megabytes of noise follow", () => {
    const out = stderrExcerpt(`${CAUSE}\n${flood(5000)}`, 400);
    expect(out).toContain(CAUSE);
    expect(out.length).toBeLessThan(600); // still bounded
  });

  it("keeps a cause printed LAST too (whisper/yt-dlp summarise at the end)", () => {
    expect(stderrExcerpt(`${flood(5000)}\n${LAST}`, 400)).toContain(LAST);
  });

  it("keeps BOTH ends when the cause is first and the summary is last", () => {
    const out = stderrExcerpt(`${CAUSE}\n${flood(5000)}\n${LAST}`, 400);
    expect(out).toContain(CAUSE);
    expect(out).toContain(LAST);
  });

  it("marks the elision so a reader knows the middle is missing", () => {
    expect(stderrExcerpt(flood(5000), 400)).toMatch(/\[\d+ chars elided\]/);
  });

  it("returns short output untouched — no marker, no padding", () => {
    expect(stderrExcerpt(`  ${CAUSE}  `, 400)).toBe(CAUSE);
    expect(stderrExcerpt("")).toBe("");
    expect(stderrExcerpt(null)).toBe("");
    expect(stderrExcerpt(undefined)).toBe("");
  });

  it("never exceeds the budget by more than the elision marker", () => {
    for (const max of [80, 160, 400, 1500]) {
      const out = stderrExcerpt(flood(9000), max);
      expect(out.length).toBeLessThanOrEqual(max + 40);
    }
  });
});

// The rule (backlog #280): what run_ffmpeg's agent reads of a failure ends where ffmpeg ends, with
// the line that stopped it. ffmpeg prints that line last, after its inputs; the head-heavy excerpt
// spent its budget on the banner and the inputs and showed the agent "I/O error".
describe("stderrTail", () => {
  const flood = (n: number) => Array.from({ length: n }, (_, i) => `frame ${i} noise`).join("\n");
  const head = `ffmpeg version N-1\n  configuration: ${"--enable-x ".repeat(200)}`;
  const CAUSE = "[Parsed_amerge_6 @ 0000021b] No channel layout for input 1";
  const stops = Array.from({ length: 6 }, (_, i) => `[aost#0:${i}] Terminating thread`).join("\n");

  it("keeps the cause and what follows it, and none of the banner, however long the head", () => {
    for (const before of [head, `${head}\n${flood(5000)}`]) {
      const out = stderrTail(`${before}\n${CAUSE}\n${stops}\nConversion failed!`);
      expect(out).toContain(CAUSE);
      expect(out.endsWith("Conversion failed!")).toBe(true);
      expect(out).not.toContain("configuration");
    }
  });

  it("is bounded, says how much it left out, and leaves short output whole", () => {
    for (const max of [80, 400, 1500]) {
      const s = `${flood(9000)}\nlast`;
      const out = stderrTail(s, max);
      expect(out.length).toBeLessThanOrEqual(max + 30);
      expect(out).toMatch(new RegExp(`^…\\[${s.length - max} chars elided\\]…\\n`));
      expect(out.endsWith("last")).toBe(true);
    }
    expect(stderrTail(`  ${CAUSE}  `, 400)).toBe(CAUSE);
    expect(stderrTail(null)).toBe("");
    expect(stderrTail(undefined)).toBe("");
  });
});

// A command an export waits on (a source probe) must stop at the first of its stops: its own deadline, the export's
// Cancel, the turn's Stop. A runner wrapper that replaced the caller's signal with its own lost the deadline, and a
// stuck ffprobe held the export for ever (art-daddy/backlog#474, the review of fix 4).
describe("a command's stop is the first of its stops", () => {
  const notYet = <T>(work: Promise<T>): Promise<T | "still waiting"> =>
    Promise.race([work, new Promise<"still waiting">((r) => setTimeout(r, 200, "still waiting"))]);

  it("anySignal aborts when any of its signals does, passes a single one as it is, and nothing reaches it after off", () => {
    expect(anySignal([undefined, undefined]).signal).toBeUndefined();
    const a = new AbortController();
    expect(anySignal([a.signal, undefined, a.signal]).signal).toBe(a.signal);
    const b = new AbortController();
    const either = anySignal([a.signal, b.signal]);
    expect(either.signal?.aborted).toBe(false);
    b.abort();
    expect(either.signal?.aborted, "the second one's abort reaches it").toBe(true);
    const gone = new AbortController();
    gone.abort();
    expect(anySignal([gone.signal, new AbortController().signal]).signal?.aborted).toBe(true);
    const c = new AbortController();
    const d = new AbortController();
    const over = anySignal([c.signal, d.signal]);
    over.off();
    c.abort();
    expect(over.signal?.aborted, "a command that is over holds nothing of its signals").toBe(false);
  });

  it("untilAborted gives the work's value when it comes first, null at the abort, and drops what the work gives after", async () => {
    expect(await untilAborted(Promise.resolve(7), new AbortController().signal)).toBe(7);
    expect(await untilAborted(Promise.resolve(8), undefined)).toBe(8);
    const stop = new AbortController();
    let give!: (value: number) => void;
    const waiting = untilAborted(new Promise<number>((resolve) => (give = resolve)), stop.signal);
    stop.abort();
    expect(await notYet(waiting), "the abort ends the wait").toBeNull();
    give(9);
    expect(await waiting).toBeNull();
    const gone = new AbortController();
    gone.abort();
    expect(await untilAborted(Promise.reject(new Error("late")), gone.signal)).toBeNull();
    await expect(
      untilAborted(Promise.reject(new Error("boom")), new AbortController().signal),
    ).rejects.toThrow("boom");
  });
});
