// What the video tools hand the agent from the model's answer: the times it cites, and the moment and shots it found.
// The reply is pre-written and the clip is never encoded; the store is in memory. Each test loads video.ts afresh: its
// patterns and the prompt's fixed text are built when the file loads, and the mutation run only sees a test read
// load-time code when the test itself did the loading.
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { HANG_TIMEOUT_MS } from "../test/busyPc";
import type { CommandRunner } from "./command";
import type { FsLike } from "./store";

vi.mock("../api/ai", () => ({ callAiProxy: vi.fn() }));
vi.mock("./geminiEncode", () => ({ encodeVideoForGemini: vi.fn() }));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./store"), import("./registry"), import("./video")]);
}, 120_000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const norm = (p: string): string => p.replace(/\\/g, "/");

class MemoryFs implements FsLike {
  files = new Map<string, Uint8Array>();
  put(p: string, content: string | Uint8Array): void {
    this.files.set(
      norm(p),
      typeof content === "string" ? new TextEncoder().encode(content) : content,
    );
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(norm(p));
  }
  async readTextFile(p: string): Promise<string> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return new TextDecoder().decode(b);
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.put(p, c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return b;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.put(p, b);
  }
  async mkdir(): Promise<void> {}
}

/** ffprobe answering for a clip of `seconds` (none: a probe that knows no length). */
function probing(seconds: number | null): CommandRunner {
  const probe = JSON.stringify({
    format: {
      format_name: "mp4",
      size: "1000",
      ...(seconds != null ? { duration: String(seconds) } : {}),
    },
    streams: [
      { codec_type: "video", width: 1280, height: 720, r_frame_rate: "30/1", codec_name: "h264" },
    ],
  });
  return {
    run: vi.fn(async (program: string) =>
      program === "ffprobe"
        ? { code: 0, stdout: probe, stderr: "" }
        : { code: 0, stdout: "", stderr: "" },
    ),
  };
}

/** The tools from a fresh load, over a library holding media_a, answered by `answer`. */
async function load(answer: string, seconds: number | null = 60) {
  vi.resetModules();
  const ai = await import("../api/ai");
  const encode = await import("./geminiEncode");
  const { ProjectStoreAccess, joinPath } = await import("./store");
  const { ClientToolRegistry } = await import("./registry");
  const { registerVideoTools } = await import("./video");
  const fs = new MemoryFs();
  fs.put(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({ clips: [{ id: "media_a", path: "library/a.mp4", filename: "a.mp4" }] }),
  );
  fs.put(joinPath(DIR, "library/a.mp4"), "");
  const encoded = joinPath(DIR, "internals/cache/gemini/enc.mp4");
  fs.put(encoded, new Uint8Array([1, 2, 3]));
  vi.mocked(encode.encodeVideoForGemini).mockReset().mockResolvedValue(encoded);
  const proxy = vi.mocked(ai.callAiProxy);
  proxy.mockReset().mockResolvedValue({ result: { ok: true, text: answer } } as Any);
  const registry = new ClientToolRegistry();
  const ctx = { store: new ProjectStoreAccess(DIR, fs), runner: probing(seconds) };
  registerVideoTools(registry, () => ctx as Any);
  return {
    run: (name: string, args: Record<string, unknown>): Promise<Any> =>
      registry.run(name, args) as Promise<Any>,
    /** The prompt the last call sent the model. */
    prompt: (): string => (proxy.mock.calls.at(-1)?.[1] as Any)?.args?.prompt ?? "",
    unbound: async (name: string): Promise<Any> => {
      const bare = new ClientToolRegistry();
      registerVideoTools(bare, () => null);
      return bare.run(
        name,
        name === "video_ask"
          ? { media_ref: "media_a", prompt: "x" }
          : { media_ref: "media_a", query: "x" },
      );
    },
  };
}

/** Seconds of "H:MM:SS.sss" or "MM:SS.sss", counted here, not by the code under test. */
function secondsOf(text: string): number {
  const parts = text.split(":").map(Number);
  const s = parts.reduce((total, part) => total * 60 + part, 0);
  return Math.round(s * 1000) / 1000;
}
const mmss = (s: number, decimals = 3): string => {
  const m = Math.floor(s / 60);
  const rest = (s - m * 60).toFixed(decimals);
  return `${String(m).padStart(2, "0")}:${rest.padStart(decimals ? 3 + decimals : 2, "0")}`;
};

describe("video_ask: the times the agent is handed from the model's answer", () => {
  it("reads back, at its exact second, every time written the way the prompt tells the model to write one", async () => {
    const tools = await load("");
    await tools.run("video_ask", { media_ref: "media_a", prompt: "When does the kite lift off?" });
    const taught = [...tools.prompt().matchAll(/'((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})'/g)].map(
      (m) => m[1],
    );
    expect(taught.length).toBeGreaterThan(2);
    expect(
      taught.some((t) => t.split(":").length === 3),
      "an hour form is taught",
    ).toBe(true);
    const answer = `It lifts off at ${taught.join(", then at ")}.`;
    const again = await load(answer);
    const reply = await again.run("video_ask", { media_ref: "media_a", prompt: "When?" });
    expect(reply.ok).toBe(true);
    expect(reply.timing).toBe("source_seconds");
    expect(reply.timestamps_found).toEqual(
      taught.map((text) => ({ text, seconds: secondsOf(text) })),
    );
  });

  it("reads any time in the answer, in any of its forms, to the millisecond", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            hours: fc.integer({ min: 0, max: 9 }),
            minutes: fc.integer({ min: 0, max: 59 }),
            millis: fc.integer({ min: 0, max: 59_999 }),
            decimals: fc.constantFrom(0, 1, 2, 3, 4),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (times) => {
          const written = times.map(({ hours, minutes, millis, decimals }) => {
            const sec = (millis / 1000)
              .toFixed(decimals)
              .padStart(decimals ? 3 + decimals : 2, "0");
            return hours
              ? `${hours}:${String(minutes).padStart(2, "0")}:${sec}`
              : `${String(minutes).padStart(2, "0")}:${sec}`;
          });
          const tools = await load(`Seen at ${written.join(" and at ")}.`);
          const reply = await tools.run("video_ask", { media_ref: "media_a", prompt: "When?" });
          expect(reply.timestamps_found).toEqual(
            written.map((text) => ({ text, seconds: secondsOf(text) })),
          );
        },
      ),
      { numRuns: 10 },
    );
  });

  it("does not take a part of a longer number, a version or a ratio for a time", async () => {
    for (const [answer, found] of [
      ["version 1.10:30 shipped", []],
      ["frame 1234:56 of the scan", []],
      ["the ratio 12:345", []],
      ["at 12:34.5x and 3:07", ["12:34.5", "3:07"]],
      ["(00:07.250)", ["00:07.250"]],
      ["from 123:45 on", ["123:45"]],
      ["1:02:04.250", ["1:02:04.250"]],
    ] as const) {
      const tools = await load(answer);
      const reply = await tools.run("video_ask", { media_ref: "media_a", prompt: "When?" });
      expect(
        reply.timestamps_found.map((t: Any) => t.text),
        answer,
      ).toEqual(found);
      for (const t of reply.timestamps_found) expect(t.seconds, t.text).toBe(secondsOf(t.text));
    }
  });

  it("tells the model to judge by the picture alone unless asked to listen", async () => {
    const tools = await load("");
    await tools.run("video_ask", { media_ref: "media_a", prompt: "What is shown?" });
    expect(tools.prompt()).toMatch(/IGNORE the audio track/);
    expect(tools.prompt().startsWith("What is shown?")).toBe(true);
    await tools.run("video_ask", {
      media_ref: "media_a",
      prompt: "What is said?",
      visual_only: false,
    });
    expect(tools.prompt()).not.toMatch(/IGNORE the audio track/);
    expect(tools.prompt()).toMatch(/MM:SS\.sss/);
  });

  it("says the runtime is not ready, rather than answering, before a project is open", async () => {
    const tools = await load("");
    for (const name of ["video_ask", "video_find_moment"])
      expect(await tools.unbound(name)).toEqual({
        ok: false,
        error: "client tool runtime not ready",
      });
  });
});

/** The moment block of the prompt's own format, filled in: what a model that follows it writes. */
function followFormat(
  prompt: string,
  moment: [number, number],
  why: string,
  shots: Array<{ at: [number, number]; what: string; text: string; tone: string }>,
): string {
  const lines = prompt.split("\n");
  const from = lines.findIndex((l) => l.startsWith("## Moment 1"));
  const second = lines.findIndex((l) => l.startsWith("**Shot 2**"));
  expect(from, "the prompt shows the moment line").toBeGreaterThan(-1);
  expect(second, "the prompt shows a second shot").toBeGreaterThan(from);
  const template = lines.slice(from, second);
  const RANGE = /MM:SS\.sss (\S) MM:SS\.sss/;
  const shotStart = template.findIndex((l) => /^\*\*Shot 1\*\*/.test(l));
  expect(shotStart).toBeGreaterThan(0);
  const head = template
    .slice(0, shotStart)
    .filter((l) => l.startsWith("## Moment") || l.startsWith("**Why"));
  const shotLines = template.slice(shotStart).filter((l) => l.trim().startsWith("*"));
  const range =
    ([a, b]: [number, number]) =>
    (l: string) =>
      l.replace(RANGE, (_m, dash) => `${mmss(a)} ${dash} ${mmss(b)}`);
  const out = [range(moment)(head[0]), head[1].replace(/<[^>]*>/, why), ""];
  shots.forEach((shot, i) => {
    for (const line of shotLines) {
      if (/^\*\*Shot 1\*\*/.test(line)) out.push(`**Shot ${i + 1}**`);
      else if (/Timestamp/.test(line)) out.push(range(shot.at)(line));
      else if (/What is in frame/.test(line)) out.push(line.replace(/<[^>]*>/, shot.what));
      else if (/On-screen text/.test(line)) out.push(line.replace(/<[^>]*>/, shot.text));
      else if (/Tone/.test(line)) out.push(line.replace(/<[^>]*>/, shot.tone));
    }
    out.push("");
  });
  return out.join("\n");
}

describe("video_find_moment: the moment the agent is handed from the model's answer", () => {
  const SHOTS = [
    {
      at: [12.48, 15] as [number, number],
      what: "a red kite on a beach",
      text: "none",
      tone: "hopeful launch",
    },
    {
      at: [15, 19.125] as [number, number],
      what: "the kite climbs past the pier",
      text: "KITE FEST 2026",
      tone: "high-energy ascent",
    },
  ];

  it("reads an answer written in the format its own prompt asks for, every field of it", async () => {
    const tools = await load("", 60);
    await tools.run("video_find_moment", { media_ref: "media_a", query: "the kite lifting off" });
    const answer = followFormat(tools.prompt(), [12.48, 19.125], "the kite leaves the sand", SHOTS);
    const again = await load(answer, 60);
    const reply = await again.run("video_find_moment", {
      media_ref: "media_a",
      query: "the kite lifting off",
    });
    expect(reply).toEqual({
      ok: true,
      timing: "source_seconds",
      video_duration_s: 60,
      raw_text: null,
      moments: [
        {
          start_s: 12.48,
          end_s: 19.125,
          peak_s: 15.803,
          why: "the kite leaves the sand",
          shots: [
            { in_s: 12.48, out_s: 15, description: "a red kite on a beach | tone: hopeful launch" },
            {
              in_s: 15,
              out_s: 19.125,
              description:
                "the kite climbs past the pier | on-screen: KITE FEST 2026 | tone: high-energy ascent",
            },
          ],
        },
      ],
    });
  });

  it("tells the model how long the video is, and to keep every time inside it", async () => {
    const tools = await load("", 754.5);
    await tools.run("video_find_moment", { media_ref: "media_a", query: "the kite" });
    expect(tools.prompt()).toContain("exactly 754.50 seconds long (=12:34.500 in MM:SS)");
    expect(tools.prompt()).toContain("within [00:00, 12:34.500]");
    expect(tools.prompt()).toContain("INTENT: the kite");
  });

  // However the model sets the format down (any bullet, bold or none, a colon or none, any dash, any case, fewer
  // decimals), the moment is the same. Each field starts a bulleted line, as the prompt shows: without its bullet a
  // field runs on into the next one.
  it(
    "reads the same moment from every common way of writing the format",
    async () => {
      const variant = fc.record({
        bullet: fc.constantFrom("*   ", "* ", "*\t", "*"),
        bold: fc.boolean(),
        colon: fc.boolean(),
        indent: fc.constantFrom("", "  ", "\t"),
        dash: fc.constantFrom("\u2013", "-", "\u2012", "\u2014"),
        gap: fc.constantFrom(" ", "", "  "),
        decimals: fc.constantFrom(0, 1, 2, 3),
        label: fc.constantFrom(
          (s: string) => s,
          (s: string) => s.toLowerCase(),
          (s: string) => s.toUpperCase(),
        ),
        headerHashes: fc.constantFrom("#", "##", "###"),
      });
      await fc.assert(
        fc.asyncProperty(variant, async (v) => {
          const t = (s: number) => mmss(s, v.decimals);
          const range = (a: number, b: number) => `${t(a)}${v.gap}${v.dash}${v.gap}${t(b)}`;
          const field = (name: string, value: string) =>
            `${v.indent}${v.bullet}${v.bold ? "**" : ""}${v.label(name)}${v.colon ? ":" : ""}${v.bold ? "**" : ""} ${value}`;
          const answer = [
            `${v.headerHashes} Moment 1  ${range(12, 19)}`,
            `${v.bold ? "**" : ""}${v.label("Why")}${v.colon ? ":" : ""}${v.bold ? "**" : ""} the kite leaves the sand`,
            "",
            `${v.bold ? "**" : ""}${v.label("Shot")} 1${v.bold ? "**" : ""}`,
            field("Timestamp", range(12, 15)),
            field("What is in frame", "a red kite on a beach"),
            field("On-screen text", "KITE FEST"),
            field("Tone/mood", "hopeful launch"),
            "",
            `${v.bold ? "**" : ""}${v.label("Shot")} 2${v.bold ? "**" : ""}`,
            field("Timestamp", range(15, 19)),
            field("What is in frame", "the kite climbs"),
          ].join("\n");
          const tools = await load(answer, 60);
          const reply = await tools.run("video_find_moment", {
            media_ref: "media_a",
            query: "the kite",
          });
          const [m] = reply.moments;
          expect(m, answer).toBeDefined();
          expect([m.start_s, m.end_s, m.peak_s, m.why]).toEqual([
            12,
            19,
            15.5,
            "the kite leaves the sand",
          ]);
          expect(m.shots).toEqual([
            {
              in_s: 12,
              out_s: 15,
              description: "a red kite on a beach | on-screen: KITE FEST | tone: hopeful launch",
            },
            { in_s: 15, out_s: 19, description: "the kite climbs" },
          ]);
        }),
        { numRuns: 24 },
      );
      // A fresh load of video.ts in every run: it ran past 30 s in the 0.32.0 release lane on a busy PC, and its
      // last run then answered the next two tests (busyPc.ts).
    },
    HANG_TIMEOUT_MS,
  );

  it("hands back the answer itself, and no moment, when it holds no moment in that format", async () => {
    for (const answer of [
      "I could not find the kite.",
      "Moment 1: 00:12 - 00:19",
      "## Moment one 00:12.000 \u2013 00:19.000",
    ]) {
      const tools = await load(answer, 60);
      const reply = await tools.run("video_find_moment", {
        media_ref: "media_a",
        query: "the kite",
      });
      expect(reply.moments, answer).toEqual([]);
      expect(reply.raw_text, answer).toBe(answer);
    }
  });

  it("never hands a moment that ends where it starts, runs backwards, or reaches past the end of the video", async () => {
    for (const range of [
      "00:19.000 \u2013 00:19.000",
      "00:19.000 \u2013 00:12.000",
      "00:50.000 \u2013 01:01.000",
      "01:30.000 \u2013 01:40.000",
    ]) {
      const tools = await load(`## Moment 1  ${range}\n**Why:** x`, 60);
      const reply = await tools.run("video_find_moment", {
        media_ref: "media_a",
        query: "the kite",
      });
      expect(reply.moments, range).toEqual([]);
    }
    // Half a second past the probed end is the probe's rounding, not a wrong answer.
    const tools = await load("## Moment 1  00:50.000 \u2013 01:00.400\n**Why:** x", 60);
    expect(
      (await tools.run("video_find_moment", { media_ref: "media_a", query: "k" })).moments,
    ).toHaveLength(1);
  });
});
