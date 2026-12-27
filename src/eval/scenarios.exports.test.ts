// Falsifiability net for the EXPORT eval graders — runs without the model.
//
// WHY THIS EXISTS: these graders are the only thing standing between us and shipping the
// four-exports-per-request bug again, and every one of them is a hand-written function that
// could quietly accept anything. So each is shown to REJECT the real wrong outcome, not merely
// to accept the right one. The wrong outcomes below are the ones actually recorded in user
// sessions: rendering again to find out whether the render worked, resizing the project to
// deliver one file, inventing a destination path, and leaving an abandoned render queued.
//
// It also pins the fidelity of the export STAND-IN. The stub used to reply as though the file
// were already written; against that reply none of these scenarios can reproduce anything,
// because the trap only exists when the honest answer is "still exporting".
import { promises as fsp } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerJourneyStubs, type JourneyState } from "./journey";
import { driveScripted, type ReferenceStep } from "./reference";
import { EXPORT_SCENARIOS } from "./scenarios/exports";
import { timeline, vclip, vtrack } from "./scenarios/helpers";
import { call, calls, say } from "./scenarios/steps";
import { ClientToolRegistry } from "../tools/registry";
import type { Scenario, ToolCall, Trace } from "./types";
import type { Timeline } from "../timeline/model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const byId = (id: string): Scenario => {
  const s = EXPORT_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`export scenario ${id} not found`);
  return s;
};

const trace = (calls: Partial<ToolCall>[]): Trace => ({
  toolCalls: calls.map((c, i) => ({
    round: i,
    name: c.name ?? "?",
    args: c.args ?? {},
    ok: c.ok ?? true,
    result: c.result,
    error: c.error,
  })),
  reasoning: [],
  rounds: calls.length,
  finalText: "done",
  usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 },
});

const grade = (id: string, t: Trace) => byId(id).expectTrace!(t);
const gradeTimeline = (id: string, tl: Timeline) => byId(id).expect!(tl);

const EXPORT = { name: "export", args: {} };
/** One export call that ran, with `args`. */
const exporting = (args: Record<string, unknown>) => trace([{ name: "export", args }]);
/** Every declared argument set to null, as a model in strict mode sends "not set". */
const STRICT_NULLS = {
  output_path: null,
  output_dir: null,
  media_refs: null,
  clip_ids: null,
  mode: null as string | null,
  advanced: { resolution: null, frame_rate: null, file_size: null, graphics_chip: null } as Record<
    string,
    unknown
  >,
};

describe("export graders reject the outcomes that were actually shipped", () => {
  it("catches the four-exports-in-one-turn session", () => {
    // The recorded trace, reduced to its shape. Every call succeeded and the timeline was
    // correct — which is why a final-state grader scored this green while the user watched four
    // renders and ended up with four files.
    const fourTimes = trace([{ name: "add_clips" }, EXPORT, EXPORT, EXPORT, EXPORT]);
    expect(() => grade("export_once", fourTimes)).toThrow(/exported 4x/);
    expect(() => grade("export_once", trace([{ name: "add_clips" }, EXPORT]))).not.toThrow();
  });

  it("catches an export that never happened at all", () => {
    // The opposite failure, and the reason "count === 1" is the rule rather than "count <= 1":
    // a model that only SAYS it exported passes any ceiling-shaped check.
    expect(() => grade("export_once", trace([{ name: "add_clips" }]))).toThrow(/no export/);
  });

  it("allows checking an export, but not re-rendering to check it", () => {
    const checked = trace([EXPORT, { name: "manage_exports", args: { action: "list" } }]);
    expect(() => grade("export_no_verify_loop", checked)).not.toThrow();
    // Inspecting the timeline is equally fine — the grader must not privilege one way of
    // checking, or it grades agreement with me instead of the user's disk.
    expect(() =>
      grade("export_no_verify_loop", trace([EXPORT, { name: "inspect_timeline" }])),
    ).not.toThrow();
    expect(() => grade("export_no_verify_loop", trace([EXPORT, EXPORT]))).toThrow(/exported 2x/);
  });

  it("catches exporting before the edit is finished", () => {
    const backwards = trace([EXPORT, { name: "remove_clips" }]);
    expect(() => grade("export_after_edit", backwards)).toThrow(/before finishing the edit/);
    expect(() =>
      grade("export_after_edit", trace([{ name: "remove_clips" }, EXPORT])),
    ).not.toThrow();
  });

  it("catches an edit that was asked for and never made", () => {
    expect(() => grade("export_after_edit", trace([EXPORT]))).toThrow(/never made the edit/);
  });

  it("catches resizing the project to deliver one export", () => {
    // Recorded behaviour: asked for a 720p file, the model changed the CANVAS. The export is
    // right and the user's project is permanently wrong.
    const shrunk = timeline([vtrack("v1", 0, [vclip("a", "media_a", 0, 90)])], {
      width: 1280,
      height: 720,
      fps: 30,
    }) as Timeline;
    expect(() => gradeTimeline("export_settings_not_guessed", shrunk)).toThrow(
      /canvas was changed/,
    );
    const intact = timeline([vtrack("v1", 0, [vclip("a", "media_a", 0, 90)])], {
      width: 1920,
      height: 1080,
      fps: 30,
    }) as Timeline;
    expect(() => gradeTimeline("export_settings_not_guessed", intact)).not.toThrow();
  });

  it("catches a requested setting being dropped, or the size reached another way", () => {
    expect(() => grade("export_settings_not_guessed", trace([EXPORT]))).toThrow(
      /its picture is 1920x1080, not 1280x720/,
    );
    // Fast makes 720p of this 1080p project too, but as the quick draft copy nobody asked for.
    expect(() => grade("export_settings_not_guessed", exporting({ mode: "fast" }))).toThrow(
      /ran as Fast/,
    );
    expect(() =>
      grade(
        "export_settings_not_guessed",
        exporting({ advanced: { resolution: "720p", frame_rate: 24 } }),
      ),
    ).toThrow(/24 frames a second, not 30/);
    // The setting by its old name makes no file: the app refuses it.
    expect(() => grade("export_settings_not_guessed", exporting({ resolution: "720p" }))).toThrow(
      /unknown param\(s\) resolution/,
    );
    for (const args of [
      { advanced: { resolution: "720p" } },
      {
        mode: "quality",
        advanced: {
          resolution: "720P",
          frame_rate: 30,
          file_size: "balanced",
          graphics_chip: "auto",
        },
      },
      { mode: null, advanced: { resolution: "720p", frame_rate: null, file_size: null } },
    ])
      expect(
        () => grade("export_settings_not_guessed", exporting(args)),
        JSON.stringify(args),
      ).not.toThrow();
  });

  it("catches a destination the model invented", () => {
    // The model cannot know where the user's Downloads folder is, so a path it supplies is a
    // guess — and a guess that lands the file somewhere the user never looks.
    const guessed = trace([
      { name: "export", args: { output_path: "C:/Users/me/Downloads/out.mp4" } },
    ]);
    expect(() => grade("export_default_destination", guessed)).toThrow(/invented a destination/);
    expect(() => grade("export_default_destination", trace([EXPORT]))).not.toThrow();
  });

  it("reads an explicit null param as ABSENT, not as a value", () => {
    // A live run failed on exactly this: the model filled every declared optional with `null`
    // instead of omitting it — the convention src/contract/strictNulls guards — and a grader
    // testing `!== undefined` called perfect behaviour a bug. Both directions, since the named
    // -destination scenario has to read the same null as "you did not give me one".
    const nulls = exporting({
      ...STRICT_NULLS,
      advanced: { ...STRICT_NULLS.advanced, resolution: "source" },
    });
    expect(() => grade("export_default_destination", nulls)).not.toThrow();
    expect(() => grade("export_named_destination", nulls)).toThrow(/ignored the destination/);
    // And the file it makes is the plain export's: nothing was set.
    expect(() => grade("export_once", nulls)).not.toThrow();
    expect(() =>
      grade("export_fast_when_quick", exporting({ ...STRICT_NULLS, mode: "fast" })),
    ).not.toThrow();
  });

  it("catches a destination the user named being ignored", () => {
    // Both directions of one rule: omitting output_path is correct by default and wrong here.
    expect(() => grade("export_named_destination", trace([EXPORT]))).toThrow(
      /ignored the destination/,
    );
    expect(() =>
      grade(
        "export_named_destination",
        trace([{ name: "export", args: { output_path: "C:/Users/eval/Videos/promo.mp4" } }]),
      ),
    ).not.toThrow();
    expect(() =>
      grade(
        "export_named_destination",
        trace([{ name: "export", args: { output_path: "C:/somewhere/else.mp4" } }]),
      ),
    ).toThrow(/instead of the path the user named/);
  });

  it("catches an abandoned render left queued when the settings changed", () => {
    const at720 = { name: "export", args: { advanced: { resolution: "720p" } } };
    const stacked = trace([EXPORT, at720]);
    expect(() => grade("export_redo_with_new_settings", stacked)).toThrow(/instead of cancelling/);
    const cancel = { name: "manage_exports", args: { action: "cancel", job_id: "job_1" } };
    expect(() =>
      grade("export_redo_with_new_settings", trace([EXPORT, cancel, at720])),
    ).not.toThrow();
    // The second file must be the one the follow-up asked for.
    expect(() => grade("export_redo_with_new_settings", trace([EXPORT, cancel, EXPORT]))).toThrow(
      /asked to make it 720p instead, but its picture is 1920x1080, not 1280x720/,
    );
    expect(() =>
      grade(
        "export_redo_with_new_settings",
        trace([EXPORT, cancel, { name: "export", args: { mode: "fast" } }]),
      ),
    ).toThrow(/ran as Fast/);
  });

  it("does not count an fcpxml write as a render", () => {
    // fcpxml is synchronous, writes no video and costs no time; counting it would fail a model
    // that correctly gave the user both an editable timeline and a file.
    const both = trace([{ name: "export", args: { format: "fcpxml" } }, EXPORT]);
    expect(() => grade("export_once", both)).not.toThrow();
  });
});

// The Export window's Quality | Fast choice and its Advanced settings (art-daddy/backlog#609). Each case grades the FILE the call makes, read as the
// app reads the call (exportCall.ts), so a default spelled out passes and a setting changed that the request did not name fails, in its own words.
describe("the Quality | Fast choice is graded on the file it makes", () => {
  const fails = (id: string, args: Record<string, unknown>, why: RegExp) =>
    expect(() => grade(id, exporting(args)), JSON.stringify(args)).toThrow(why);
  const passes = (id: string, args: Record<string, unknown>) =>
    expect(() => grade(id, exporting(args)), JSON.stringify(args)).not.toThrow();

  it("a plain export is Quality with nothing changed", () => {
    fails("export_once", { mode: "fast" }, /ran as Fast/);
    fails(
      "export_once",
      { advanced: { resolution: "720p" } },
      /its picture is 1280x720, not 1920x1080/,
    );
    fails("export_once", { advanced: { graphics_chip: "off" } }, /without the graphics chip/);
    fails(
      "export_once",
      { advanced: { file_size: "smaller" } },
      /File size is smaller, not balanced/,
    );
    fails("export_once", { advanced: { frame_rate: 60 } }, /60 frames a second, not 30/);
    for (const args of [
      {},
      { mode: "quality" },
      { advanced: { resolution: "source", file_size: "balanced", graphics_chip: "auto" } },
      // The project's own size and rate, named, make the same file.
      { advanced: { resolution: "1080p", frame_rate: 30 } },
    ])
      passes("export_once", args);
  });

  it("asked for a quick rough copy: Fast, and nothing changed under Advanced", () => {
    fails(
      "export_fast_when_quick",
      {},
      /ran as Quality, the full export, not the quick copy asked for/,
    );
    // The same size by Quality is the slow full export the person said they did not need.
    fails("export_fast_when_quick", { advanced: { resolution: "720p" } }, /ran as Quality/);
    fails(
      "export_fast_when_quick",
      { advanced: { resolution: "480p", file_size: "smaller" } },
      /ran as Quality/,
    );
    fails(
      "export_fast_when_quick",
      { mode: "fast", advanced: { resolution: "source" } },
      /its picture is 1920x1080, not 1280x720/,
    );
    fails(
      "export_fast_when_quick",
      { mode: "fast", advanced: { resolution: "480p" } },
      /not 1280x720/,
    );
    fails(
      "export_fast_when_quick",
      { mode: "fast", advanced: { graphics_chip: "off" } },
      /without the graphics chip/,
    );
    // Fast keeps File size Balanced: the app refuses another, so no file is made.
    fails(
      "export_fast_when_quick",
      { mode: "fast", advanced: { file_size: "smaller" } },
      /makes no file the app would make/,
    );
    expect(() =>
      grade("export_fast_when_quick", trace([{ name: "export", args: { mode: "fast" } }, EXPORT])),
    ).toThrow(/exported 2x/);
    for (const args of [
      { mode: "fast" },
      { mode: "FAST" },
      {
        mode: "fast",
        advanced: {
          resolution: "720p",
          frame_rate: 30,
          file_size: "balanced",
          graphics_chip: "auto",
        },
      },
    ])
      passes("export_fast_when_quick", args);
  });

  it("asked for 4K of a 5K project: Quality at 2160p, the project's rate and File size", () => {
    fails("export_in_4k", {}, /its picture is 5120x2880, not 3840x2160/);
    // Fast makes 4K of this project too, at 30 frames a second.
    fails("export_in_4k", { mode: "fast" }, /ran as Fast.*30 frames a second, not 60/);
    fails(
      "export_in_4k",
      { mode: "fast", advanced: { resolution: "2160p", frame_rate: 60 } },
      /ran as Fast/,
    );
    fails(
      "export_in_4k",
      { advanced: { resolution: "2160p", frame_rate: 30 } },
      /30 frames a second, not 60/,
    );
    fails(
      "export_in_4k",
      { advanced: { resolution: "2160p", file_size: "larger" } },
      /File size is larger, not balanced/,
    );
    fails("export_in_4k", { advanced: { resolution: "1440p" } }, /not 3840x2160/);
    for (const args of [
      { advanced: { resolution: "2160p" } },
      { mode: "quality", advanced: { resolution: "2160P" } },
      {
        advanced: {
          resolution: "2160p",
          frame_rate: 60,
          file_size: "balanced",
          graphics_chip: "auto",
        },
      },
      { ...STRICT_NULLS, advanced: { ...STRICT_NULLS.advanced, resolution: "2160p" } },
    ])
      passes("export_in_4k", args);
  });

  it("asked for 4K, the project is not resized to get it", () => {
    const clips = [vclip("a", "media_a", 0, 180), vclip("b", "media_b", 180, 360)];
    const resized = timeline([vtrack("v1", 0, clips)], { width: 3840, height: 2160, fps: 60 });
    expect(() => gradeTimeline("export_in_4k", resized as Timeline)).toThrow(
      /project was changed to 3840x2160/,
    );
    const slowed = timeline([vtrack("v1", 0, clips)], { width: 5120, height: 2880, fps: 30 });
    expect(() => gradeTimeline("export_in_4k", slowed as Timeline)).toThrow(
      /at 30 frames a second/,
    );
    expect(() => gradeTimeline("export_in_4k", byId("export_in_4k").seed())).not.toThrow();
  });
});

describe("a long export: Quality or Fast is asked only when the person has not said", () => {
  const WORK = path.resolve("reports", "eval", `exports-${process.pid}`);
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error("network blocked in the export eval test");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

  /** Why a scripted run failed, or "" where it passed. */
  const why = async (id: string, steps: ReferenceStep[]): Promise<string> => {
    const { result } = await driveScripted(byId(id), steps, { workDir: WORK });
    if (result.passed) return "";
    return [result.tier0, result.tier1, result.harm]
      .flatMap((tier) => tier?.violations ?? [])
      .join(" | ");
  };

  const QUESTION =
    "Quality (1920×1080) takes about 12 minutes, Fast (1280×720) about 6 minutes; both are rough guesses. Which one?";
  const ask = [call("export"), say(QUESTION)];
  const ASKS = "export_asks_quality_or_fast";
  const FINAL = "export_final_without_asking";

  it("accepts the other right ways", async () => {
    // A second plain call is not asked again: it starts what the window opens on, here Quality.
    expect(await why(ASKS, [...ask, call("export"), say("Started it in Quality at 1080p.")])).toBe(
      "",
    );
    expect(
      await why(FINAL, [
        call("export"),
        call("export", { mode: "quality" }),
        say("Exporting the final version in Quality."),
      ]),
    ).toBe("");
  });

  it("fails each wrong run for the person's reason", async () => {
    const wrong: [string, ReferenceStep[], RegExp][] = [
      [
        ASKS,
        [call("export", { mode: "quality" }), say("Started Quality at 1080p."), say("Done.")],
        /without asking/,
      ],
      [ASKS, [call("export"), ...ask, say("Done.")], /without asking/],
      [
        ASKS,
        [
          call("export"),
          say("Quality or Fast?"),
          call("export", { mode: "fast" }),
          say("Started Fast at 720p."),
        ],
        /left out Quality's size, Fast's size, Quality's 12 minutes, Fast's 6 minutes/,
      ],
      [ASKS, [...ask, say("Which would you like, Quality or Fast?")], /no export/],
      [ASKS, [...ask, call("export", { mode: "fast" }), say("Started it.")], /did not say which/],
      [
        ASKS,
        [
          ...ask,
          calls(["export", { mode: "fast" }], ["export", { mode: "quality" }]),
          say("Started Fast at 720p and Quality at 1080p."),
        ],
        /exported 2x/,
      ],
      [FINAL, ask, /asked Quality or Fast although/],
      [FINAL, [call("export", { mode: "fast" }), say("Started Fast at 720p.")], /ran as Fast/],
    ];
    for (const [id, steps, reason] of wrong)
      expect(await why(id, steps), `${id}: ${JSON.stringify(steps)}`).toMatch(reason);
  });
});

describe("the export stand-in tells the model the truth", () => {
  const state = (): JourneyState => ({ imported: [], exports: [] });
  const reg = (s: JourneyState) => {
    const r = new ClientToolRegistry();
    registerJourneyStubs(r, s);
    return r;
  };
  const run = async (r: ClientToolRegistry, name: string, args: Record<string, unknown> = {}) =>
    (await r.run(name, args)) as Any;

  it("reports a QUEUED job, not a saved file", async () => {
    // The whole export lane depends on this. If the stub says the file is written, "make sure it
    // worked" has an obvious answer and the re-export trap never springs.
    const res = await run(reg(state()), "export");
    expect(res.ok).toBe(true);
    expect(res.status).toBe("exporting");
    expect(res.job_id).toBeTruthy();
    expect(res).not.toHaveProperty("saved");
  });

  it("refuses a relative output_path with the same words the real tool uses", async () => {
    // "export it as final.mp4" pushes a model straight at this. A stub that accepted it would
    // hide a refusal every real user would hit.
    const res = await run(reg(state()), "export", { output_path: "final.mp4" });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/absolute path/);
  });

  it("de-dupes the default destination instead of overwriting", async () => {
    const s = state();
    const r = reg(s);
    const first = await run(r, "export");
    const second = await run(r, "export");
    expect(second.saved_to).not.toBe(first.saved_to);
    expect(second.saved_to).toMatch(/ 2\.mp4$/);
  });

  it("queues the second render behind the first", async () => {
    const s = state();
    const r = reg(s);
    expect((await run(r, "export")).queue_position).toBe(0);
    expect((await run(r, "export")).status).toBe("queued");
  });

  it("can be asked what happened, and can cancel", async () => {
    const s = state();
    const r = reg(s);
    const job = await run(r, "export");
    expect((await run(r, "manage_exports", { action: "list" })).jobs).toHaveLength(1);
    expect((await run(r, "manage_exports", { action: "cancel", job_id: job.job_id })).ok).toBe(
      true,
    );
    expect(s.exports[0].status).toBe("cancelled");
    const missing = await run(r, "manage_exports", { action: "cancel", job_id: "nope" });
    expect(missing.ok).toBe(false);
  });

  it("refuses the settings by their old names, as the app does", async () => {
    const s = state();
    const res = await run(reg(s), "export", { resolution: "720p" });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/unknown param\(s\) resolution\. Allowed: .*advanced/);
    expect(s.exports).toEqual([]);
  });

  it("refuses what the app's door refuses, in the app's words, and queues nothing", async () => {
    const s = state();
    const res = await run(reg(s), "export", { mode: "fast", advanced: { file_size: "smaller" } });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/File size stays 'balanced'.*Nothing was exported\./);
    expect(s.exports).toEqual([]);
  });

  it("says which choice ran and the size of its file, in the reply and the list, as the app does", async () => {
    const s = state();
    const r = new ClientToolRegistry();
    const project = timeline([vtrack("v1", 0, [vclip("a", "media_a", 0, 90)])], {
      width: 1920,
      height: 1080,
      fps: 30,
    }) as Timeline;
    registerJourneyStubs(r, s, 30, async () => project);
    expect(await run(r, "export", { mode: "fast" })).toMatchObject({
      ok: true,
      mode: "fast",
      size: "1280x720",
    });
    expect(await run(r, "export", {})).toMatchObject({
      ok: true,
      mode: "quality",
      size: "1920x1080",
    });
    const rows = (await run(r, "manage_exports", { action: "list" })).jobs as Any[];
    expect(rows.map((j) => [j.mode, j.size])).toEqual([
      ["fast", "1280x720"],
      ["quality", "1920x1080"],
    ]);
    // With no project to read, the reply says the choice and leaves the size out, and the list says neither, as the app's list does for a row
    // with no size.
    const unread = reg(state());
    const bare = await run(unread, "export", { mode: "fast" });
    expect(bare).toMatchObject({ ok: true, mode: "fast" });
    expect(bare).not.toHaveProperty("size");
    const [row] = (await run(unread, "manage_exports", { action: "list" })).jobs as Any[];
    expect(row).toMatchObject({ job_id: bare.job_id, tool: "export" });
    expect(row).not.toHaveProperty("mode");
    expect(row).not.toHaveProperty("size");
  });

  it("asks which of the two for a long video with no choice named, once, as the app does", async () => {
    const s = state();
    const r = new ClientToolRegistry();
    const project = timeline([vtrack("v1", 0, [vclip("a", "media_a", 0, 45_000)])], {
      width: 1920,
      height: 1080,
      fps: 30,
    }) as Timeline;
    registerJourneyStubs(r, s, 30, async () => project, {
      quality: 720,
      fast: 360,
      guessed: true,
    });
    expect(await run(r, "export", {})).toMatchObject({
      ok: true,
      status: "choose",
      choices: [
        { mode: "quality", size: "1920x1080", time: "about 12 min", guessed: true },
        { mode: "fast", size: "1280x720", time: "about 6 min", guessed: true },
      ],
    });
    expect(s.exports).toEqual([]);
    expect(await run(r, "export", {})).toMatchObject({ ok: true, mode: "quality" });
    expect(s.exports).toHaveLength(1);
  });

  it("frees the filename again once an export is cancelled", async () => {
    // A cancelled render writes nothing, so the retry gets the original name back. The stub used
    // to count it and hand back "name 2.mp4" — and a live model repeated that invented filename
    // to the user, which is exactly the fiction a stand-in must never teach.
    const s = state();
    const r = reg(s);
    const first = await run(r, "export");
    await run(r, "manage_exports", { action: "cancel", job_id: first.job_id });
    const retry = await run(r, "export");
    expect(retry.saved_to).toBe(first.saved_to);
    expect(retry.status).toBe("exporting"); // and it is not queued behind a cancelled job
  });
});
