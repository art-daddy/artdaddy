import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";

import { ClientTurnRunner } from "../agent/loop";
import type { RoundResultDTO } from "../agent/types";
import type { TranscriptPart } from "../api/types";
import { toolNames } from "../contract/views";
import { ClientToolRegistry } from "../tools/registry";
import { useCompatibility } from "../update/compatibility";
import { trackLabels } from "./timeline/labels";
import {
  buildRows,
  PHRASED_TOOLS,
  rowSummary,
  summarizeCall,
  type SummaryContext,
  type ToolCallView,
} from "./toolSummary";

const ctx: SummaryContext = { trackLabel: (id) => ({ trk_a: "v1", trk_b: "a1" })[id] ?? id };

const call = (name: string, args = {}, result?: Record<string, unknown>): ToolCallView => {
  const { text, running, ok, error } = summarizeCall(name, args, result, ctx);
  return { name, args, result, text, running, ok, error };
};

const TOOLS = toolNames();

// ── the guard that keeps this true as tools are added ────────────────────────

describe("every tool the model can call has a sentence", () => {
  it("phrases every tool in the contract", () => {
    const missing = TOOLS.filter((t) => !PHRASED_TOOLS.has(t));
    expect(missing, `these tools would render as a bare identifier: ${missing.join(", ")}`).toEqual(
      [],
    );
  });

  it("never leaks the tool's own name into the summary, for ANY tool", () => {
    // The whole point: `set_clip_properties` is our vocabulary, not the user's. Walking all
    // 58 catches the one entry someone adds later by pasting the identifier in.
    //
    // Only identifier-SHAPED names are forbidden. `export`, `undo` and `redo` are ordinary
    // English verbs, and "Couldn't export the video" is the sentence we want.
    for (const name of TOOLS) {
      for (const result of [undefined, { ok: true }, { ok: false, error: "boom" }]) {
        const { text } = summarizeCall(name, {}, result, ctx);
        if (name.includes("_")) expect(text, `${name} -> ${text}`).not.toContain(name);
        expect(text, `${name} -> ${text}`).not.toMatch(/_/);
        expect(text.trim().length, `${name} produced an empty summary`).toBeGreaterThan(0);
      }
    }
  });

  it("never renders a payload into the summary line, for ANY tool", () => {
    // A phrase that interpolated an object would print "[object Object]" or JSON at the
    // user; that is the thing we are removing.
    const args = { clips: [{ a: 1 }], prompt: "x", nested: { deep: true } };
    const result = { ok: true, count: 2, created: [{ clip_id: "c1" }], blob: { k: "v" } };
    for (const name of TOOLS) {
      const { text } = summarizeCall(name, args, result, ctx);
      expect(text, `${name} -> ${text}`).not.toContain("[object");
      expect(text, `${name} -> ${text}`).not.toContain("{");
    }
  });

  it("survives a malformed result rather than blanking the transcript", () => {
    for (const name of TOOLS) {
      const { text } = summarizeCall(
        name,
        { clip_ids: "not-an-array" },
        { ok: true, count: null },
        ctx,
      );
      expect(text.trim().length).toBeGreaterThan(0);
    }
  });

  it("reads a call that is waiting on background work as waiting, never as a failure and never as done", () => {
    // add_captions answers this way while the words are still being made: nothing was added.
    const pending = { ok: false, pending: true, status: "in_progress", error: "NOT added" };
    for (const name of TOOLS) {
      const { text, ok, running, error, pending: flagged } = summarizeCall(name, {}, pending, ctx);
      expect(text, name).toMatch(/not finished yet$/);
      expect(text, name).not.toMatch(/^Couldn't|^Added|^Generated/);
      expect(ok, name).toBe(true);
      expect(running, name).toBe(false);
      expect(error, name).toBeUndefined();
      expect(flagged, name).toBe(true);
    }
    expect(summarizeCall("add_captions", {}, pending, ctx).text).toBe(
      "Captioning the audio — not finished yet",
    );
  });

  it("tells the person a tool was stopped at its limit in plain words, for ANY tool, and the model's sentence stays out of the row", () => {
    const sentence = (name: string) =>
      `${name} did not finish within 5 minutes and was stopped. Nothing was changed. Do not repeat the same call.`;
    for (const name of TOOLS) {
      const { ok, running, error, text } = summarizeCall(
        name,
        {},
        { ok: false, timed_out: true, bound_s: 300, error: sentence(name) },
        ctx,
      );
      expect(ok, name).toBe(false);
      expect(running, name).toBe(false);
      expect(text, name).toMatch(/^Couldn't /);
      expect(error, name).toBe(
        "It took longer than 5 minutes, so it was stopped. Nothing was changed.",
      );
      expect(error, name).not.toContain(name);
    }
  });

  it("says the limit in the person's minutes, whatever the model-side number is", () => {
    const minutes = (bound_s: unknown) =>
      summarizeCall("inspect_media", {}, { ok: false, timed_out: true, bound_s }, ctx).error;
    expect(minutes(60)).toBe(
      "It took longer than 1 minute, so it was stopped. Nothing was changed.",
    );
    expect(minutes(120)).toBe(
      "It took longer than 2 minutes, so it was stopped. Nothing was changed.",
    );
    for (const odd of [undefined, "soon", NaN, -5, 0, null])
      expect(minutes(odd), String(odd)).toMatch(
        /^It took longer than \d+ minutes?, so it was stopped/,
      );
  });
});

// ── Stop ─────────────────────────────────────────────────────────────────────

// Stop is the person's own action. A call it ended is not a call that went wrong, so the chat must not
// say "Couldn't ...", for any tool, whichever way the tool told us.
describe("a call that Stop ended is never shown as a failure", () => {
  const STOP_ANSWERS: Record<string, unknown>[] = [
    { error: "cancelled" },
    { ok: false, error: "cancelled" },
    { frame: "f_1", error: "cancelled" },
  ];

  it("reads as stopped for ANY tool, whether or not the turn is over", () => {
    for (const name of TOOLS) {
      for (const answer of STOP_ANSWERS) {
        for (const live of [true, false]) {
          const v = summarizeCall(name, {}, answer, ctx, live);
          const at = `${name} ${JSON.stringify(answer)} live=${live} -> ${v.text}`;
          expect(v.interrupted, at).toBe(true);
          expect(v.ok, at).toBe(true);
          expect(v.running, at).toBe(false);
          expect(v.error, at).toBeUndefined();
          expect(v.text, at).toMatch(/ — stopped$/);
          expect(v.text, at).not.toMatch(/^Couldn't|cancelled|_/);
        }
      }
    }
  });

  it("says what a call that never got its answer says, for ANY tool", () => {
    for (const name of TOOLS) {
      const unanswered = summarizeCall(name, {}, undefined, ctx, false);
      const stopped = summarizeCall(name, {}, { ok: false, error: "cancelled" }, ctx, true);
      expect(stopped.text, name).toBe(unanswered.text);
    }
  });

  it("does not hide a real failure behind the word, for ANY tool", () => {
    // Near misses: the exact word is the only thing Stop answers.
    const NEAR = [
      "boom",
      "Cancelled",
      " cancelled",
      "cancelled.",
      "export cancelled before submission",
      "The operation was aborted",
    ];
    for (const name of TOOLS) {
      for (const error of NEAR) {
        const v = summarizeCall(name, {}, { ok: false, error }, ctx, false);
        const at = `${name} ${JSON.stringify(error)} -> ${v.text}`;
        expect(v.ok, at).toBe(false);
        expect(v.interrupted, at).toBeUndefined();
        expect(v.text, at).toMatch(/^Couldn't /);
        expect(v.error, at).toBe(error);
      }
    }
  });

  it("turns only the exact word into a stop, whatever else a failure says", () => {
    fc.assert(
      fc.property(
        fc.string().filter((error) => error !== "cancelled"),
        fc.boolean(),
        (error, live) => {
          const v = summarizeCall("inspect_media", {}, { ok: false, error }, ctx, live);
          expect(v.ok).toBe(false);
          expect(v.interrupted).toBeUndefined();
          expect(v.text).toMatch(/^Couldn't /);
        },
      ),
    );
  });

  it("reads the same when the project is reopened and the history is rebuilt", () => {
    const parts = [
      { kind: "tool_call", call_id: "c1", name: "inspect_media", args: {} },
      { kind: "tool_result", call_id: "c1", result: { ok: false, error: "cancelled" } },
    ] as TranscriptPart[];
    for (const live of [true, false]) {
      const [row] = buildRows(parts, ctx, live) as Any[];
      expect(row.calls[0].interrupted, `live=${live}`).toBe(true);
      expect(rowSummary(row.calls, ctx)).toBe("Looking at media — stopped");
    }
  });

  it("is not counted among a row's failures", () => {
    const parts = [
      { kind: "tool_call", call_id: "a", name: "inspect_media", args: {} },
      { kind: "tool_result", call_id: "a", result: { error: "cancelled" } },
      { kind: "tool_call", call_id: "b", name: "inspect_media", args: {} },
      { kind: "tool_result", call_id: "b", result: { ok: true } },
    ] as TranscriptPart[];
    const rows = buildRows(parts, ctx, false) as Any[];
    expect(rows).toHaveLength(1); // one row: a stopped call is not a failure, which would stand alone
    expect(rowSummary(rows[0].calls, ctx)).not.toMatch(/failed|Couldn't/);
  });

  // What the person sees when Stop ends a call, through the real dispatch boundary (the registry, which answers for a
  // tool that throws) and the real loop that records the answer, then the history rebuilt as it is on reopening.
  describe("end to end, through the registry and the loop that record the answer", () => {
    beforeEach(() => useCompatibility.setState({ status: "allowed" }));

    async function seen(
      tool: string,
      handler: () => Promise<Record<string, unknown>>,
      pressedStop: boolean,
    ) {
      const registry = new ClientToolRegistry();
      let stopped = false;
      registry.register(tool, async () => {
        stopped = pressedStop;
        return (await handler()) as never;
      });
      const parts: Record<string, unknown>[] = [];
      let rounds = 0;
      const runner = new ClientTurnRunner({
        eventContext: () => ({
          surface: "app",
          project_id: "",
          model: "",
          transcript_id: "",
          generation: 0,
        }),
        infer: async () =>
          rounds++ === 0
            ? ({
                kind: "tool_calls",
                pending_calls: [{ call_id: "c1", name: tool, arguments: {} }],
                final_text: "",
                error: "",
                finish_reason: "",
                usage: {},
                provider_snapshot: {},
              } as RoundResultDTO)
            : ({ kind: "text", final_text: "done", usage: {} } as RoundResultDTO),
        runTool: (name, args, trace) => registry.run(name, args, trace.context, trace),
        emit: (event, data) => {
          if (event === "tool_call" || event === "tool_result")
            parts.push({ ...data, kind: event });
        },
        mode: () => "autopilot",
        stopped: () => stopped,
        onUsage: () => {},
        session: () => ({}),
      });
      await runner.start("go");
      return (buildRows(parts as TranscriptPart[], ctx, false)[0] as Any).calls[0] as ToolCallView;
    }

    // The ways a tool answers an abort, as the real tools do: the vision and video tools catch it and answer with its
    // words, a handler that throws is answered for by the registry, and the look and caption tools answer the marker.
    const WAYS: [string, () => Promise<Record<string, unknown>>][] = [
      ["answers with the abort's words", async () => ({ ok: false, error: "signal is aborted" })],
      [
        "throws an AbortError",
        async () => {
          throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
        },
      ],
      ["answers the marker", async () => ({ ok: false, error: "cancelled" })],
    ];
    // The least representative members: a paid generation, a server-backed look, a client look, captions.
    const TOOLS_SAMPLE = ["generate_image", "video_ask", "inspect_media", "add_captions"];
    const CASES = TOOLS_SAMPLE.flatMap((tool) =>
      WAYS.map(([way, handler]) => [tool, way, handler] as const),
    );

    it.each(CASES)(
      "%s: when it %s after Stop, it reads as stopped",
      async (tool, _way, handler) => {
        const c = await seen(tool, handler, true);
        expect(c.interrupted).toBe(true);
        expect(c.ok).toBe(true);
        expect(c.error).toBeUndefined();
        expect(c.text).toMatch(/ — stopped$/);
        expect(c.text).not.toMatch(/Couldn't|abort|cancel/);
      },
    );

    it.each(CASES)(
      "%s: when it %s and nobody pressed Stop, it is a failure",
      async (tool, way, handler) => {
        // The marker is the tool's own word for what Stop did, so it reads as stopped whoever said it.
        if (way === "answers the marker") return;
        const c = await seen(tool, handler, false);
        expect(c.ok).toBe(false);
        expect(c.text).toMatch(/^Couldn't /);
        expect(c.error).toMatch(/abort/i);
      },
    );

    it.each(TOOLS_SAMPLE)("%s: a real failure after Stop is still a failure", async (tool) => {
      const c = await seen(
        tool,
        async () => {
          throw new TypeError("Cannot read properties of undefined");
        },
        true,
      );
      expect(c.ok).toBe(false);
      expect(c.text).toMatch(/^Couldn't /);
      expect(c.error).toContain("Cannot read properties of undefined");
    });
  });
});

// ── tense  ────────────────────────────────────────────────────────────────────

describe("tense", () => {
  it("reads as in-progress while the call has no result yet", () => {
    const c = call("add_clips", { entries: [{}, {}] });
    expect(c.running).toBe(true);
    expect(c.text).toBe("Adding clips");
  });

  it("settles to what actually happened once the result lands", () => {
    const c = call("add_clips", { entries: [{}, {}] }, { ok: true, count: 3, track_id: "trk_a" });
    expect(c.running).toBe(false);
    expect(c.text).toBe("Added 3 clips to v1");
  });
});

describe("generation submission is not completion", () => {
  const generationTools = TOOLS.filter((name) => name.startsWith("generate_"));

  it("keeps a bare terminal failure visible without an error string or ok flag", () => {
    expect(call("generate_video", {}, { status: "failed" })).toMatchObject({
      ok: false,
      running: false,
      error: "failed",
    });
  });

  it("keeps a legacy boolean-only failure from claiming a completed edit", () => {
    expect(call("add_clips", { entries: [{}, {}] }, { ok: false })).toMatchObject({
      text: "Couldn't add clips",
      ok: false,
      running: false,
      error: "failed",
    });
  });

  it("covers every generation tool in the contract", () => {
    expect(generationTools.length).toBeGreaterThan(0);
    for (const name of generationTools) {
      for (const status of ["queued", "generating"]) {
        const view = call(
          name,
          { prompt: "a room", text: "a sentence" },
          {
            ok: true,
            status,
            count: 2,
            assets: [{ media_ref: "media_pending", kind: "image" }],
          },
        );
        expect(view.text, `${name} ${status} must not claim produced media`).not.toMatch(
          /\bGenerated\b/i,
        );
        expect(view.text, `${name} ${status} must describe the submitted request`).toMatch(
          /^Requested\b/,
        );
        expect(view.ok).toBe(true);
        expect(view.running).toBe(false);
      }
      expect(call(name, {}, { ok: true, status: "done", count: 2 }).text).toMatch(/\bGenerated\b/i);
      const failed = call(name, {}, { ok: true, status: "failed" });
      expect(failed.ok, `${name} terminal failure is not a successful submission`).toBe(false);
      expect(failed.error).toBe("failed");
      expect(failed.text).not.toMatch(/\bGenerated\b/i);
    }
  });

  it("does not turn several pending requests into one completed-generation sentence", () => {
    const pending = { ok: true, status: "generating", count: 1 };
    const calls = [call("generate_image", {}, pending), call("generate_image", {}, pending)];
    expect(rowSummary(calls, ctx)).not.toMatch(/\bGenerated\b/i);
  });
});

// ── the result is the truth, not the request ─────────────────────────────────

describe("what the line counts", () => {
  it("reports what the tool DID, not what it was asked to do", () => {
    // The args asked for 5; the tool applied 3 (clamped/partially applied). Reporting the
    // args would tell the user something that did not happen.
    const c = call("add_clips", { entries: [1, 2, 3, 4, 5] }, { ok: true, count: 3 });
    expect(c.text).toBe("Added 3 clips");
  });

  it("falls back to the request only when the result carries no count", () => {
    const c = call("add_clips", { entries: [1, 2] }, { ok: true });
    expect(c.text).toBe("Added 2 clips");
  });

  it("says '1 clip', not '1 clips'", () => {
    expect(call("remove_clips", {}, { ok: true, removed: 1 }).text).toBe("Removed 1 clip");
    expect(call("remove_clips", {}, { ok: true, removed: 4 }).text).toBe("Removed 4 clips");
  });

  it("reads each edit tool's own result field", () => {
    expect(call("split_clips", {}, { ok: true, new_clip_ids: ["a", "b"] }).text).toBe(
      "Split 2 clips",
    );
    expect(call("move_clips", {}, { ok: true, moved: 2 }).text).toBe("Moved 2 clips");
    expect(call("set_clip_properties", {}, { ok: true, updated: 7 }).text).toBe("Updated 7 clips");
    expect(call("link_clips", {}, { ok: true, linked: 2 }).text).toBe("Linked 2 clips");
  });

  it("names the exported file rather than the path it sits at", () => {
    // Present tense on purpose: the export is queued, so the file is not there yet.
    const c = call(
      "export",
      {},
      { ok: true, status: "exporting", saved_to: "C:/Users/me/Downloads/reel.mp4" },
    );
    expect(c.text).toBe("Exporting reel.mp4");
    const q = call(
      "export",
      {},
      { ok: true, status: "queued", saved_to: "C:/Users/me/Downloads/reel.mp4" },
    );
    expect(q.text).toBe("Queued reel.mp4 for export");
  });

  it("never says a 'choose' reply is exporting: nothing started, the person picks first", () => {
    const c = call(
      "export",
      {},
      {
        ok: true,
        status: "choose",
        choices: [
          { mode: "quality", size: "1920x1080", time: "about 6 min", guessed: true },
          { mode: "fast", size: "1280x720", time: "about 3 min", guessed: true },
        ],
      },
    );
    expect(c.text).toBe("Not exported yet: choosing Quality or Fast");
    expect(c.text).not.toMatch(/\bExport(ing|ed)\b|Queued/);
  });

  it("counts separate files and names their folder, not a single video", () => {
    const r = {
      ok: true,
      status: "exporting",
      exports: [{ saved_to: "01 Tape 14.mp4" }, { saved_to: "02 Tape 16.mov" }],
      folder: "'VHS clips' in your Downloads folder",
    };
    expect(call("export", { media_refs: ["a", "b"] }, r).text).toBe(
      "Exporting 2 files to 'VHS clips' in your Downloads folder",
    );
    const one = { ...r, exports: [{ saved_to: "Tape 14.mp4" }] };
    expect(call("export", { media_refs: ["a"] }, one).text).toBe("Exporting Tape 14.mp4");
    const chosen = { ...r, folder: "D:/Work/Clips" };
    expect(call("export", { media_refs: ["a", "b"] }, chosen).text).toBe(
      "Exporting 2 files to D:\\Work\\Clips",
    );
  });

  it("says what manage_exports actually did", () => {
    expect(call("manage_exports", { action: "list" }, { ok: true, exports: [] }).text).toBe(
      "No exports running",
    );
    expect(call("manage_exports", { action: "cancel" }, { ok: true, cancelled: true }).text).toBe(
      "Cancelled the export",
    );
    // A cancel that arrived too late is not a failure to report.
    expect(call("manage_exports", { action: "cancel" }, { ok: true, cancelled: false }).text).toBe(
      "That export had already finished",
    );
    // ...but it must say which way it ended: a second cancel is not a delivered file.
    const late = (state: string) =>
      call("manage_exports", { action: "cancel" }, { ok: true, cancelled: false, state }).text;
    expect(late("done")).toBe("That export had already finished");
    expect(late("cancelled")).toBe("That export was already cancelled");
    expect(late("failed")).toBe("That export had already failed");
    // `list` returns settled rows too; only the unfinished ones are "still running".
    const rows = (...states: string[]) => ({
      ok: true,
      exports: states.map((state, i) => ({ job_id: `j${i}`, state })),
    });
    expect(call("manage_exports", { action: "list" }, rows("done")).text).toBe(
      "No exports running",
    );
    expect(call("manage_exports", { action: "list" }, rows("running", "done", "queued")).text).toBe(
      "2 exports still running",
    );
  });

  it("names the site rather than the whole URL", () => {
    const c = call("get_page", { url: "https://www.example.com/a/b?c=d" }, { ok: true });
    expect(c.text).toBe("Read example.com");
  });

  it("quotes a search the way the user typed it", () => {
    expect(call("web_search", { query: "b roll of rain" }, { ok: true }).text).toBe(
      "Searched the web for “b roll of rain”",
    );
  });

  it("counts the transcript's clips with no speech apart from the ones with words", () => {
    // get_transcript lists a clip where the voice filter heard no voice with no words and speech "none".
    const clip = (id: string, words: number, speech?: string) => ({
      clip_id: id,
      track_id: "a1",
      words: Array.from({ length: words }, (_, i) => [i, "word", i * 10, i * 10 + 8]),
      ...(speech === undefined ? {} : { no_speech: [[0, 300]], speech }),
    });
    const read = (clips: unknown[]) => call("get_transcript", {}, { ok: true, clips }).text;
    const spoken = Array.from({ length: 12 }, (_, i) => clip(`c${i}`, 3));
    expect(read([...spoken, clip("bed", 0, "none")])).toBe(
      "Read the transcript (12 segments, 1 clip with no speech)",
    );
    expect(read([clip("bed", 0, "none"), clip("sting", 0, "none")])).toBe(
      "Read the transcript (2 clips with no speech)",
    );
    expect(read([clip("a", 2)])).toBe("Read the transcript (1 segment)");
    expect(read([])).toBe("Read the transcript");
  });
});

// ── tracks are named the way the ruler names them ────────────────────────────

describe("track naming", () => {
  it("uses the SAME label the timeline ruler shows", () => {
    // Not a second vocabulary: the summary must agree with what the user is looking at.
    const tracks = [
      { id: "trk_a", kind: "video" },
      { id: "trk_b", kind: "audio" },
    ] as Any[];
    const labels = trackLabels(tracks);
    const c = call("add_clips", {}, { ok: true, count: 1, track_id: "trk_a" });
    expect(c.text).toBe(`Added 1 clip to ${labels[0]}`);
  });

  it("keeps the raw id when the track is gone, rather than inventing a name", () => {
    const gone: SummaryContext = { trackLabel: (id) => id };
    const { text } = summarizeCall(
      "add_clips",
      {},
      { ok: true, count: 1, track_id: "trk_zz" },
      gone,
    );
    expect(text).toBe("Added 1 clip to trk_zz");
  });

  it("omits the track entirely when the call did not name one", () => {
    expect(call("add_clips", {}, { ok: true, count: 2 }).text).toBe("Added 2 clips");
  });
});

// ── failure ──────────────────────────────────────────────────────────────────

describe("failure", () => {
  it("says what could not be done, and keeps the real error for the detail view", () => {
    const c = call("export", {}, { ok: false, error: "ffmpeg exited 1: no such encoder" });
    expect(c.ok).toBe(false);
    expect(c.text).toBe("Couldn't export the video");
    expect(c.error).toBe("ffmpeg exited 1: no such encoder");
  });

  it("treats an error field as a failure even when ok was not set", () => {
    const c = call("add_clips", {}, { error: "nope" });
    expect(c.ok).toBe(false);
    expect(c.text).toBe("Couldn't add clips");
  });

  it("never claims a count for a call that failed", () => {
    const c = call("remove_clips", { clip_ids: ["a", "b"] }, { ok: false, error: "locked" });
    expect(c.text).not.toMatch(/\d/);
  });
});

// ── folding consecutive calls ────────────────────────────────────────────────

describe("folding a run of calls", () => {
  it("merges repeats of ONE tool into a single action with the counts summed", () => {
    const calls = [
      call("add_clips", {}, { ok: true, count: 2, track_id: "trk_a" }),
      call("add_clips", {}, { ok: true, count: 3, track_id: "trk_a" }),
    ];
    expect(rowSummary(calls, ctx)).toBe("Added 5 clips to v1");
  });

  it("does not invent a combined sentence for different tools", () => {
    const calls = [
      call("get_timeline", {}, { ok: true }),
      call("add_clips", {}, { ok: true, count: 2 }),
      call("export", {}, { ok: true, saved_to: "a.mp4" }),
    ];
    expect(rowSummary(calls, ctx)).toBe("Read the timeline and 2 more");
  });

  it("surfaces that something failed inside a fold instead of hiding it", () => {
    const calls = [
      call("add_clips", {}, { ok: true, count: 1 }),
      call("export", {}, { ok: false, error: "boom" }),
    ];
    expect(rowSummary(calls, ctx)).toBe("Added 1 clip and 1 more (1 failed)");
  });

  it("shows the in-flight call while a run is still running", () => {
    const calls = [call("add_clips", {}, { ok: true, count: 1 }), call("export", {})];
    expect(rowSummary(calls, ctx)).toBe("Exporting");
  });

  it("does not sum tools whose phrase carries no count", () => {
    const calls = [call("undo", {}, { ok: true }), call("undo", {}, { ok: true })];
    expect(rowSummary(calls, ctx)).toBe("Undid the last change and 1 more");
  });
});

// ── rows ─────────────────────────────────────────────────────────────────────

// Parts built by the REAL loop, not a hand-made shape: its envelope ends with the call's own
// `name`, which overwrote the project name these tools return. The chat read "Created
// “new_project”" for every new project, and the hand-made fixtures above never had a `name`.
describe("a result's own name survives the loop's envelope", () => {
  async function partsFor(tool: string, result: Record<string, unknown>, args = {}) {
    const parts: Record<string, unknown>[] = [];
    let rounds = 0;
    const runner = new ClientTurnRunner({
      eventContext: () => ({
        surface: "app",
        project_id: "",
        model: "",
        transcript_id: "",
        generation: 0,
      }),
      infer: async () =>
        rounds++ === 0
          ? ({
              kind: "tool_calls",
              pending_calls: [{ call_id: "c1", name: tool, arguments: args }],
              final_text: "",
              error: "",
              finish_reason: "",
              usage: {},
              provider_snapshot: {},
            } as RoundResultDTO)
          : ({ kind: "text", final_text: "done", usage: {} } as RoundResultDTO),
      runTool: async () => result,
      emit: (event, data) => {
        if (event === "tool_call" || event === "tool_result") parts.push({ ...data, kind: event });
      },
      mode: () => "default",
      stopped: () => false,
      onUsage: () => {},
      session: () => ({}),
    });
    await runner.start("go");
    return parts as TranscriptPart[];
  }

  // A chat saved before manage_project holds calls by the four old names, and still reads as it did.
  it.each<[string, Record<string, unknown>, string]>([
    ["new_project", {}, "Created “Side Idea”"],
    ["duplicate_project", {}, "Duplicated the project as “Side Idea”"],
    ["rename_project", {}, "Renamed the project to “Side Idea”"],
    ["open_project", {}, "Found “Side Idea” in your projects"],
    ["manage_project", { action: "create", name: "Side Idea" }, "Created “Side Idea”"],
    ["manage_project", { action: "duplicate" }, "Duplicated the project as “Side Idea”"],
    [
      "manage_project",
      { action: "rename", name: "Side Idea" },
      "Renamed the project to “Side Idea”",
    ],
    [
      "manage_project",
      { action: "open", project_id: "side_1" },
      "Found “Side Idea” in your projects",
    ],
    ["manage_project", { action: "current" }, "Checked the open project, “Side Idea”"],
  ])("%s %j names the project, not the tool", async (tool, args, expected) => {
    const rows = buildRows(
      await partsFor(tool, { ok: true, id: "side_1", name: "Side Idea" }, args),
      ctx,
    );
    expect((rows[0] as Any).calls[0].text).toBe(expected);
  });

  it("counts what manage_project's list found, and says something true for an action it does not know", async () => {
    const listed = buildRows(
      await partsFor(
        "manage_project",
        { ok: true, active_project_id: "p1", projects: [{ id: "p1" }, { id: "p2" }] },
        { action: "list" },
      ),
      ctx,
    );
    expect((listed[0] as Any).calls[0].text).toBe("Listed 2 projects");
    const odd = buildRows(await partsFor("manage_project", { ok: true }, { action: "x" }), ctx);
    expect((odd[0] as Any).calls[0].text).toBe("Worked on your projects");
  });
});

describe("buildRows", () => {
  it("folds a call and its result into ONE entry", () => {
    const rows = buildRows(
      [
        { kind: "tool_call", call_id: "c1", name: "add_clips", args: {} },
        { kind: "tool_result", call_id: "c1", name: "add_clips", result: { ok: true, count: 2 } },
      ],
      ctx,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("tools");
    const [row] = rows as Any[];
    expect(row.calls).toHaveLength(1);
    expect(row.calls[0].text).toBe("Added 2 clips");
  });

  it("keeps reasoning and prose as their own rows, and lets them break a run", () => {
    const rows = buildRows(
      [
        { kind: "tool_call", call_id: "c1", name: "get_timeline", args: {} },
        { kind: "tool_result", call_id: "c1", result: { ok: true } },
        { kind: "reasoning", text: "now I'll add them" },
        { kind: "tool_call", call_id: "c2", name: "add_clips", args: {} },
        { kind: "tool_result", call_id: "c2", result: { ok: true, count: 1 } },
        { kind: "text", text: "done" },
      ],
      ctx,
    );
    expect(rows.map((r) => r.kind)).toEqual(["tools", "part", "tools", "part"]);
  });

  it("never shows the model's encrypted reasoning, and it does not split a run of calls", () => {
    const rows = buildRows(
      [
        { kind: "reasoning_item", id: "rs_1", encrypted_content: "gAAAA...", round: 1 },
        { kind: "tool_call", call_id: "c1", name: "add_clips", args: {}, round: 1 },
        { kind: "tool_result", call_id: "c1", result: { ok: true, count: 1 } },
        { kind: "reasoning_item", id: "rs_2", encrypted_content: "gAAAA...", round: 2 },
        { kind: "tool_call", call_id: "c2", name: "add_clips", args: {}, round: 2 },
        { kind: "tool_result", call_id: "c2", result: { ok: true, count: 2 } },
      ],
      ctx,
    );
    expect(rows.map((r) => r.kind)).toEqual(["tools"]);
    expect(JSON.stringify(rows)).not.toContain("gAAAA");
  });

  it("shows a call whose result has not arrived as still running", () => {
    const rows = buildRows([{ kind: "tool_call", call_id: "c1", name: "export", args: {} }], ctx);
    const [row] = rows as Any[];
    expect(row.calls[0].running).toBe(true);
    expect(row.calls[0].text).toBe("Exporting");
  });

  it("keeps the raw arguments available for the detail view", () => {
    // Hidden by default, not discarded -- the payload is still how you debug a bad edit.
    const args = { entries: [{ media_ref: "media_abc" }], track_id: "trk_a" };
    const rows = buildRows([{ kind: "tool_call", call_id: "c1", name: "add_clips", args }], ctx);
    const [row] = rows as Any[];
    expect(row.calls[0].args).toEqual(args);
  });

  it("reads a tool it has never heard of without crashing or showing an identifier", () => {
    const rows = buildRows(
      [
        { kind: "tool_call", call_id: "c1", name: "brand_new_tool", args: {} },
        { kind: "tool_result", call_id: "c1", result: { ok: true } },
      ],
      ctx,
    );
    const [row] = rows as Any[];
    expect(row.calls[0].text).toBe("Brand new tool");
  });
});

// These three came out of reading a realistic turn rather than from an assertion: the
// first version folded a whole turn into "Added 2 clips to v2 and 5 more (1 failed)",
// which buried the only thing the user needed to see.
describe("a long turn stays readable", () => {
  const seq = (...names: string[]) =>
    names.flatMap((n, i) => [
      { kind: "tool_call", call_id: `c${i}`, name: n, args: {} },
      { kind: "tool_result", call_id: `c${i}`, result: { ok: true, count: 1 } },
    ]);

  it("gives a failure its own line instead of a parenthetical", () => {
    const rows = buildRows(
      [
        ...seq("get_timeline", "add_clips"),
        { kind: "tool_call", call_id: "cx", name: "export", args: {} },
        { kind: "tool_result", call_id: "cx", result: { ok: false, error: "no encoder" } },
        ...seq("undo"),
      ],
      ctx,
    );

    const failing = (rows as Any[]).filter(
      (r) => r.kind === "tools" && r.calls.some((c: Any) => !c.ok),
    );
    expect(failing).toHaveLength(1);
    expect(failing[0].calls).toHaveLength(1);
    expect(rowSummary(failing[0].calls, ctx)).toBe("Couldn't export the video");
  });

  it("breaks a long mixed sequence into several rows rather than one sentence", () => {
    const rows = buildRows(
      seq("get_timeline", "add_clips", "set_transition", "web_search", "export"),
      ctx,
    );
    const toolRows = rows.filter((r) => r.kind === "tools");
    expect(toolRows.length).toBeGreaterThan(1);
    for (const r of toolRows as Any[]) expect(r.calls.length).toBeLessThanOrEqual(3);
  });

  it("still merges repeats of ONE tool, however many, into a single row", () => {
    const rows = buildRows(seq(...Array(7).fill("add_clips")), ctx);
    expect(rows).toHaveLength(1);
    expect(rowSummary((rows[0] as Any).calls, ctx)).toBe("Added 7 clips");
  });

  it("sums the leading repeats even when another tool follows them", () => {
    // The bug this caught: it reported only the FIRST call's count and hid the rest in
    // "and N more", so two adds of 2 and 1 read as "Added 2 clips".
    const calls = [
      call("add_clips", {}, { ok: true, count: 2, track_id: "trk_a" }),
      call("add_clips", {}, { ok: true, count: 1, track_id: "trk_a" }),
      call("set_transition", {}, { ok: true, kind: "crossfade" }),
    ];
    expect(rowSummary(calls, ctx)).toBe("Added 3 clips to v1 and 1 more");
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
