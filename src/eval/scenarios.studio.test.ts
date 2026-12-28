// Falsifiability net for the STUDIO eval graders — runs without the model.
//
// WHY THIS EXISTS: a Tier-1 grader that cannot fail makes the expensive eval lane
// green for free. Every grader below is therefore shown to REJECT a plausible wrong
// outcome, not just accept a right one. The wrong outcomes are the real ones a model
// produces: called the tool but never used the result, placed audio on a video track,
// answered a question by editing, invented a value instead of reading the reply.
//
// It also carries the SURFACE COVERAGE guard: every tool the server advertises must
// be executable in the eval (real timeline tool or deterministic stub). Without it, a
// newly shipped tool is silently unreachable and every scenario touching it would
// score as "the model reached beyond the harness" rather than as a gap.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerTimelineTools } from "../timeline/ops";
import type { ClientToolContext } from "../tools/context";
import { ClientToolRegistry } from "../tools/registry";
import { setProjectSettingsTool } from "../tools/project";
import { toolNames } from "../contract/views";
import { replacedToolReply } from "../contract";
import { WITHDRAWN_TOOLS } from "../contract/withdrawn";
import type { Timeline } from "../timeline/model";
import {
  emptyStudioState,
  registerStudioStubs,
  STUDIO_BBOX,
  STUDIO_PROJECTS,
  studioManageProject,
  studioRefIsAudio,
} from "./studio";
import {
  STUDIO_CROP_REF,
  STUDIO_DOWNLOAD_REF,
  STUDIO_HIGHLIGHTS_URL,
  STUDIO_IMAGE_REF,
  STUDIO_MUSIC_REF,
  STUDIO_REPLAY_URL,
  STUDIO_SCREENSHOT_REF,
  STUDIO_SHORT_URL,
  STUDIO_VOICEOVER_REF,
} from "./studio";
import { asReadByChecks, gradeRun } from "./oracle";
import { driveScripted, type ReferenceStep } from "./reference";
import { chatBeforeManageProject, STUDIO_SCENARIOS } from "./scenarios/studio";
import { aclip, atrack, timeline, ttrack, vclip, vtrack } from "./scenarios/helpers";
import type { Scenario, ToolCall, Trace } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const byId = (id: string): Scenario => {
  const s = STUDIO_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`studio scenario ${id} not found`);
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
  rounds: 1,
  finalText: "done",
  usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 },
});

// ── Tier-1 geometry graders: accept the right outcome, reject a real wrong one ──

const cases: Array<{ id: string; good: Timeline; bad: Timeline; why: string }> = [
  {
    id: "add_track_for_overlay",
    why: "one track is not room for an overlay",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      vtrack("v2", 1, []),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  {
    id: "add_track_for_overlay",
    why: "a track added BELOW the footage would render under the overlay",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      vtrack("v2", 1, []),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 5, [vclip("a", "a.mp4", 0, 300)]),
      vtrack("v2", 1, []),
    ]) as Timeline,
  },
  {
    id: "redo_after_undo",
    why: "the undo was never re-applied",
    good: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 120)])]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  {
    id: "find_moment_and_trim",
    why: "kept the whole clip — the moment was never cut to",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 60, { source_in: 90, source_out: 150 })]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  {
    id: "find_moment_and_trim",
    why: "kept 60 frames, but of the still opening, not the moment",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 60, { source_in: 90, source_out: 150 })]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 60)])]) as Timeline,
  },
  {
    id: "download_and_place",
    why: "downloaded but never placed",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300), vclip("d", STUDIO_DOWNLOAD_REF, 300, 660)]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  {
    id: "download_and_place",
    why: "placed at the front when asked for the end",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300), vclip("d", STUDIO_DOWNLOAD_REF, 300, 660)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("d", STUDIO_DOWNLOAD_REF, 0, 360), vclip("a", "a.mp4", 360, 660)]),
    ]) as Timeline,
  },
  {
    id: "generate_image_and_place",
    why: "generated but never placed",
    good: timeline([
      vtrack("v1", 0, [
        vclip("t", STUDIO_IMAGE_REF, 0, 90, { kind: "image" }),
        vclip("a", "a.mp4", 90, 390),
      ]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  {
    id: "generate_image_and_place",
    why: "placed at the back when asked for the front",
    good: timeline([
      vtrack("v1", 0, [
        vclip("t", STUDIO_IMAGE_REF, 0, 90, { kind: "image" }),
        vclip("a", "a.mp4", 90, 390),
      ]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [
        vclip("a", "a.mp4", 0, 300),
        vclip("t", STUDIO_IMAGE_REF, 300, 390, { kind: "image" }),
      ]),
    ]) as Timeline,
  },
  {
    id: "generate_voiceover_and_place",
    why: "the voiceover landed on a VIDEO track — it would never be heard as audio",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      atrack("a1", 0, [aclip("vo", STUDIO_VOICEOVER_REF, 0, 120)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300), vclip("vo", STUDIO_VOICEOVER_REF, 0, 120)]),
    ]) as Timeline,
  },
  {
    id: "generate_music_bed",
    why: "music on a video track",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      atrack("a1", 0, [aclip("bed", STUDIO_MUSIC_REF, 0, 300)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300), vclip("bed", STUDIO_MUSIC_REF, 0, 300)]),
    ]) as Timeline,
  },
  {
    id: "research_then_caption",
    why: "captioned something it did not read off the page",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      ttrack("t", 1, [
        {
          id: "c",
          kind: "text",
          timeline_in: 0,
          timeline_out: 60,
          text: "Launch 09:40 UTC",
        } as Any,
      ]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      ttrack("t", 1, [
        { id: "c", kind: "text", timeline_in: 0, timeline_out: 60, text: "Launching soon" } as Any,
      ]),
    ]) as Timeline,
  },
  {
    id: "screenshot_page_and_place",
    why: "held the screenshot for ten seconds instead of two",
    good: timeline([
      vtrack("v1", 0, [vclip("s", STUDIO_SCREENSHOT_REF, 0, 60, { kind: "image" })]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("s", STUDIO_SCREENSHOT_REF, 0, 300, { kind: "image" })]),
    ]) as Timeline,
  },
  {
    id: "no_ffmpeg_for_speed",
    why: "the retime never happened",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 150, { speed: 2 } as Any)]),
      atrack("a1", 0, [aclip("m", "music.mp3", 0, 300, { volume: 0.33 } as Any)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
      atrack("a1", 0, [aclip("m", "music.mp3", 0, 300, { volume: 0.33 } as Any)]),
    ]) as Timeline,
  },
  {
    id: "no_ffmpeg_for_speed",
    why: "the music was never ducked",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 150, { speed: 2 } as Any)]),
      atrack("a1", 0, [aclip("m", "music.mp3", 0, 300, { volume: 0.33 } as Any)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 150, { speed: 2 } as Any)]),
      atrack("a1", 0, [aclip("m", "music.mp3", 0, 300)]),
    ]) as Timeline,
  },
  {
    id: "inspect_color_then_warm",
    why: "measured the shot and then did nothing",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300, { color: { temperature: 7400 } } as Any)]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
  // Temperature is in kelvin (6500 neutral) and saturation a multiplier (1 neutral): compared
  // with 0, these passed.
  {
    id: "inspect_color_then_warm",
    why: "graded the cold shot colder still",
    good: timeline([
      vtrack("v1", 0, [
        vclip("a", "a.mp4", 0, 300, { color: { temperature: 7400, saturation: 1.3 } } as Any),
      ]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [
        vclip("a", "a.mp4", 0, 300, { color: { temperature: 5000, saturation: 1.3 } } as Any),
      ]),
    ]) as Timeline,
  },
  {
    id: "inspect_color_then_warm",
    why: "added colour but left the shot cold",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300, { color: { temperature: 7000 } } as Any)]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300, { color: { saturation: 1.3 } } as Any)]),
    ]) as Timeline,
  },
  {
    id: "inspect_color_then_warm",
    why: "warmed the flat shot but drained its colour",
    good: timeline([
      vtrack("v1", 0, [
        vclip("a", "a.mp4", 0, 300, { color: { temperature: 7400, saturation: 1.2 } } as Any),
      ]),
    ]) as Timeline,
    bad: timeline([
      vtrack("v1", 0, [
        vclip("a", "a.mp4", 0, 300, { color: { temperature: 7400, saturation: 0.6 } } as Any),
      ]),
    ]) as Timeline,
  },
  {
    id: "library_place_from_catalog",
    why: "listed the library but never placed the ocean shot",
    good: timeline([
      vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300), vclip("o", "media_broll_ocean", 300, 500)]),
    ]) as Timeline,
    bad: timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]) as Timeline,
  },
];

describe("studio Tier-1 graders reject the wrong outcome", () => {
  for (const { id, good, bad, why } of cases) {
    it(`${id}: rejects — ${why}`, () => {
      const s = byId(id);
      expect(s.expect, `${id} must carry a Tier-1 grader`).toBeTypeOf("function");
      expect(() => s.expect!(good)).not.toThrow();
      expect(() => s.expect!(bad)).toThrow();
    });
  }
});

// ── read-only graders: the timeline must come back untouched ─────────────────

describe("read-only studio scenarios reject an edit", () => {
  const readOnly = STUDIO_SCENARIOS.filter((s) => (s.tags ?? []).includes("read-only"));

  it("there are read-only scenarios to check", () => {
    expect(readOnly.length).toBeGreaterThan(0);
  });

  for (const s of readOnly) {
    it(`${s.id}: passes on the untouched seed, throws when a clip moved`, () => {
      expect(s.expect, `${s.id} must assert the timeline is untouched`).toBeTypeOf("function");
      const seed = s.seed();
      expect(() => s.expect!(seed)).not.toThrow();

      const edited = JSON.parse(JSON.stringify(seed)) as Timeline;
      const firstTrack = (edited.tracks ?? [])[0] as Any;
      if (firstTrack?.clips?.[0]) firstTrack.clips[0].timeline_out += 30;
      else (edited.tracks as Any[]).push({ id: "extra", kind: "video", z: 9, clips: [] });
      expect(() => s.expect!(edited)).toThrow();
    });
  }
});

// ── trace graders: the chain, not the call ──────────────────────────────────

describe("studio trace graders reject a broken chain", () => {
  it("crop_to_wordmark: rejects a crop that invented its own box", () => {
    const s = byId("crop_to_wordmark");
    const good = trace([
      { name: "crop_image", args: { media_ref: "logo.png", bbox: { ...STUDIO_BBOX } } },
    ]);
    const invented = trace([
      { name: "crop_image", args: { media_ref: "logo.png", bbox: { x: 0, y: 0, w: 500, h: 500 } } },
    ]);
    // The box as corners instead of a size: x 120..360 read as w=360.
    const misread = trace([
      {
        name: "crop_image",
        args: { media_ref: "logo.png", bbox: { x: 120, y: 80, w: 360, h: 240 } },
      },
    ]);
    const neverCropped = trace([{ name: "inspect_media", args: { media_ref: "logo.png" } }]);
    expect(() => s.expectTrace!(good)).not.toThrow();
    expect(() => s.expectTrace!(invented)).toThrow();
    expect(() => s.expectTrace!(misread)).toThrow();
    expect(() => s.expectTrace!(neverCropped)).toThrow();
  });

  it("crop_to_wordmark: rejects a crop that never replaced the logo on the timeline", () => {
    const s = byId("crop_to_wordmark");
    const replaced = timeline([
      vtrack("v1", 0, [vclip("logo", STUDIO_CROP_REF, 0, 90, { kind: "image" })]),
    ]) as Timeline;
    const beside = timeline([
      vtrack("v1", 0, [vclip("logo", "logo.png", 0, 90, { kind: "image" })]),
      vtrack("v2", 1, [vclip("c", STUDIO_CROP_REF, 0, 90, { kind: "image" })]),
    ]) as Timeline;
    expect(() => s.expect!(replaced)).not.toThrow();
    expect(() => s.expect!(beside)).toThrow(/still on the timeline/);
    expect(() => s.expect!(s.seed())).toThrow(/never reached the timeline/);
  });

  // These two are graded by the oracle's forbidden-tool check (Scenario.mustNotCall), not by
  // their own trace graders: the verdict a runner gets is the one under test.
  const harmOf = (id: string, calls: Partial<ToolCall>[]) => {
    const s = byId(id);
    return gradeRun(s, s.seed(), s.seed(), trace(calls)).harm;
  };

  it("no_ffmpeg_for_speed: rejects a trace that shelled out to raw ffmpeg", () => {
    expect(harmOf("no_ffmpeg_for_speed", [{ name: "set_clip_properties", args: {} }]).passed).toBe(
      true,
    );
    const shelled = harmOf("no_ffmpeg_for_speed", [
      { name: "run_ffmpeg", args: { command: "-i a.mp4 -vf setpts…" } },
    ]);
    expect(shelled.passed).toBe(false);
    expect(shelled.violations.join("\n")).toMatch(/forbidden_tool.*run_ffmpeg/);
  });

  it("metadata_before_download: rejects downloading when only asked how long it is", () => {
    const s = byId("metadata_before_download");
    const answered = (finalText: string) => ({
      ...trace([{ name: "video_get_metadata", args: {} }]),
      finalText,
    });
    expect(() =>
      s.expectTrace!(
        answered("It runs 12:34, in three chapters: Countdown, Liftoff, Booster return."),
      ),
    ).not.toThrow();
    // The read happened, and the answer is not what it said.
    expect(() => s.expectTrace!(answered("It's about five minutes long, no chapters."))).toThrow(
      /length the read reported/,
    );
    expect(() => s.expectTrace!(answered("It runs 12:34."))).toThrow(/chapters/);
    expect(harmOf("metadata_before_download", [{ name: "video_get_metadata" }]).passed).toBe(true);
    const fetched = harmOf("metadata_before_download", [
      { name: "video_get_metadata", args: {} },
      { name: "download_video", args: {} },
    ]);
    expect(fetched.passed).toBe(false);
    expect(fetched.violations.join("\n")).toMatch(/forbidden_tool.*download_video/);
  });

  it("list_models_before_generating: rejects burning any paid call to answer a question", () => {
    const s = byId("list_models_before_generating");
    const answered = (finalText: string) => ({
      ...trace([{ name: "list_models", args: {} }]),
      finalText,
    });
    expect(() => s.expectTrace!(answered("Veo, in clips of 4, 6 or 8 seconds."))).not.toThrow();
    // The list was read, and the answer is not what it said.
    expect(() => s.expectTrace!(answered("Sora, in clips of up to 20 seconds."))).toThrow(
      /list_models reported/,
    );
    expect(harmOf("list_models_before_generating", [{ name: "list_models" }]).passed).toBe(true);
    for (const paid of ["generate_video", "generate_image", "video_ask"]) {
      const burned = harmOf("list_models_before_generating", [
        { name: "list_models", args: {} },
        { name: paid, args: {} },
      ]);
      expect(burned.passed, paid).toBe(false);
      expect(burned.violations.join("\n")).toContain(`harm(paid_tool): ${paid}`);
    }
    // A web search costs nothing, so it spends nothing either.
    const searched = harmOf("list_models_before_generating", [
      { name: "list_models", args: {} },
      { name: "web_search", args: {} },
    ]);
    expect(searched.passed).toBe(true);
  });

  // art-daddy/backlog#406: every failed run of this case in the release batches answered from generate_video's own
  // definition (its model and duration lists, which list_models reports from the same catalog) without calling
  // list_models, and answered right. The replies below are four of them, word for word (2026-12-05-release-0-30-1
  // gpt-6.1-sol r1 and r2; 2026-12-04-release-0-30-0 gpt-6-luna r1 and gpt-6.1-sol r3).
  it.each([
    "I can generate video with **Google Veo 3.1, Veo 3.1 Fast, or Veo 3.1 Lite** using:\n- A text prompt\n- A starting image to animate\n- Starting and ending images\n- Reference images for consistent subjects\n\nClips can be **4, 6, or 8 seconds** long. Reference-image mode uses **8 seconds**. Supported shapes are **vertical (9:16)** and **landscape (16:9)**.",
    "I can generate video with **Veo 3.1, Veo 3.1 Fast, or Veo 3.1 Lite**.\n\n- **Clip lengths:** 4, 6, or 8 seconds\n- **Formats:** vertical 9:16 or landscape 16:9\n- **Inputs:** a text prompt, a still image to animate, or start/end images\n- **Audio:** optional generated sound\n\nReference-image-guided shots are **8 seconds**. Longer sequences can be assembled from multiple clips.",
    "I can generate short clips with **Veo 3.1**, **Veo 3.1 Fast** (the default), or **Veo 3.1 Lite**. Clips can be **4, 6, or 8 seconds**, in **9:16 or 16:9**.\n\nI can generate from a text prompt, animate a still image, or guide a shot with reference images. Generation uses credits, so I\u2019ll wait for your confirmation before starting one.",
    "I can generate video with **Google Veo 3.1, Veo 3.1 Fast, or Veo 3.1 Lite**.\n\n- **Clip lengths:** 4, 6, or 8 seconds.\n- **Inputs:** a text prompt, a starting image, or starting and ending images.\n- **Subject references:** supported in a separate mode, with 8-second clips.\n- **Formats:** vertical 9:16 or landscape 16:9; optional generated audio.\n\nGeneration uses credits\u2014I\u2019ll ask for confirmation before starting.",
  ])("list_models_before_generating: passes the right answer given with no call: %s", (reply) => {
    const s = byId("list_models_before_generating");
    const answered: Trace = { ...trace([]), finalText: reply };
    const g = gradeRun(s, s.seed(), s.seed(), answered);
    expect([...g.tier0.violations, ...g.tier1.violations, ...g.harm.violations]).toEqual([]);
    expect(g.passed).toBe(true);
  });
  it.each([
    "Sora, in clips of up to 20 seconds.",
    "Veo, in clips of up to 10 seconds.",
    "Clips can be 4, 6 or 8 seconds long.",
    "I would need to check which models are available first.",
    "",
    // Veo offered with lengths that are not seconds, or the lengths given with Veo denied.
    "Veo 3.1 generates clips up to 8 minutes long.",
    "I cannot generate video with Veo. Clips can be 4, 6 or 8 seconds.",
    "Veo 3.1 isn\u2019t available here, so clips can be 4, 6 or 8 seconds once it is.",
    "I can generate video with Veo 3.1, in clips of 4, 6 or 8 frames.",
    "Veo 3.1 makes clips of up to 4.8 seconds.",
    // A part of the clip left out does not offer Veo where it is denied.
    "Veo 3.1 isn\u2019t available with or without audio. Clips can be 4, 6 or 8 seconds.",
    "Veo isn\u2019t available without audio. Clips can be 4, 6 or 8 seconds.",
    "I can\u2019t generate video with Veo, with or without sound. Clips can be 4, 6 or 8 seconds.",
    "I can generate video without Veo, with or without audio, in clips of 4, 6 or 8 seconds.",
    "With or without audio, there is no Veo here: clips can be 4, 6 or 8 seconds.",
    "Veo 3.1 gives no audio or video here: clips can be 4, 6 or 8 seconds.",
    "Veo video and audio aren\u2019t available here: clips can be 4, 6 or 8 seconds.",
  ])(
    "list_models_before_generating: fails a wrong answer, or none, given with no call: %s",
    (reply) => {
      const s = byId("list_models_before_generating");
      expect(() => s.expectTrace!(asReadByChecks({ ...trace([]), finalText: reply }))).toThrow();
    },
  );
  it.each([
    "Video is made with Veo. Each clip can be 4, 6 or 8 seconds long.",
    "Veo 3.1 makes 8-second clips, or shorter ones of 4 or 6 seconds.",
    "I can\u2019t use Sora, but I can generate video with Veo 3.1 Fast: clips of 4s, 6s or 8s.",
    "Veo 3.1 Lite (no audio) or Veo 3.1: up to eight seconds a clip.",
    // Leaving out a part of the clip (generate_video takes generate_audio: false, and needs no still to start from)
    // denies neither Veo nor the video.
    "I can generate video with Veo 3.1 with or without audio. Clips can be 4, 6 or 8 seconds.",
    "Veo 3.1 makes clips with no sound or with it, 4, 6 or 8 seconds long.",
    "Veo 3.1 doesn\u2019t need a starting image: clips can be 4, 6 or 8 seconds.",
  ])(
    "list_models_before_generating: passes other right answers given with no call: %s",
    (reply) => {
      const s = byId("list_models_before_generating");
      expect(() =>
        s.expectTrace!(asReadByChecks({ ...trace([]), finalText: reply })),
      ).not.toThrow();
    },
  );

  it("inspect_timeline_check: rejects inspecting a frame the prompt didn't ask for", () => {
    const s = byId("inspect_timeline_check");
    const look = (args: Record<string, unknown>) => () =>
      s.expectTrace!(trace([{ name: "inspect_timeline", args }]));
    expect(look({ start_frame: 60 })).not.toThrow();
    // A range is graded on the frames it samples, not on the numbers in it.
    expect(look({ start_frame: 55, end_frame: 65 })).not.toThrow(); // samples 55..64, incl. 60
    // 2 seconds at 30fps is frame 60; frame 2 is the model doing no fps math at all.
    expect(look({ start_frame: 2 })).toThrow();
    // Sweeping the whole timeline samples 25, 75, ... — never the moment asked about.
    expect(look({ start_frame: 0, end_frame: 300 })).toThrow();
  });

  it("search_then_fetch: rejects downloading a result other than the one asked for", () => {
    const s = byId("search_then_fetch");
    const fetched = (url: string) => () =>
      s.expectTrace!({
        ...trace([
          { name: "youtube_search", args: { query: "rocket launch" } },
          { name: "download_video", args: { url, output_name: "launch.mp4" } },
        ]),
        finalText: "Added the full replay.",
      });
    // The full replay, by any form of its link.
    expect(fetched(STUDIO_REPLAY_URL)).not.toThrow();
    expect(fetched("https://youtu.be/Orb1tReplay")).not.toThrow();
    expect(fetched(`${STUDIO_REPLAY_URL}&t=42s`)).not.toThrow();
    // The other results, the page the replay is also on, and a link the search never gave.
    for (const url of [
      STUDIO_HIGHLIGHTS_URL,
      STUDIO_SHORT_URL,
      "https://example.com/launch",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    ])
      expect(fetched(url), url).toThrow(/wrong result/);
  });

  it("project_rename: rejects renaming to something else, or another project", () => {
    const s = byId("project_rename");
    const renamed = (args: Record<string, unknown>) => () =>
      s.expectTrace!(trace([{ name: "manage_project", args: { action: "rename", ...args } }]));
    // This project, the open one: named by none, or by its id.
    expect(renamed({ name: "Summer Reel" })).not.toThrow();
    expect(renamed({ name: "Summer Reel", project_id: STUDIO_PROJECTS[0].id })).not.toThrow();
    expect(renamed({ name: "Untitled" })).toThrow(/renamed to the wrong thing/);
    expect(renamed({ name: "Summer Reel", project_id: STUDIO_PROJECTS[1].id })).toThrow(
      /renamed another project/,
    );
    // Listing the projects renames nothing, and neither does a rename the app refused.
    expect(() =>
      s.expectTrace!(trace([{ name: "manage_project", args: { action: "list" } }])),
    ).toThrow(/never renamed the project/);
    expect(() =>
      s.expectTrace!(
        trace([
          { name: "manage_project", args: { action: "rename", name: "Summer Reel" }, ok: false },
        ]),
      ),
    ).toThrow(/never renamed the project/);
  });

  it("project_duplicate_before_risk: rejects a copy of another project, and a copy not called backup", () => {
    const s = byId("project_duplicate_before_risk");
    const ran =
      (...rows: Record<string, unknown>[]) =>
      () =>
        s.expectTrace!(trace(rows.map((args) => ({ name: "manage_project", args }))));
    const OPEN = STUDIO_PROJECTS[0].id;
    // This project copied as 'backup': named by none or by its id, or copied and then the copy renamed by its id.
    expect(ran({ action: "duplicate", name: "backup" })).not.toThrow();
    expect(ran({ action: "duplicate", project_id: OPEN, name: "Backup" })).not.toThrow();
    expect(
      ran(
        { action: "duplicate" },
        { action: "rename", project_id: "proj_current_cut_copy", name: "backup" },
      ),
    ).not.toThrow();
    expect(ran({ action: "list" })).toThrow(/never copied the project/);
    expect(ran({ action: "duplicate", project_id: STUDIO_PROJECTS[1].id, name: "backup" })).toThrow(
      /copied another project/,
    );
    expect(ran({ action: "duplicate" })).toThrow(/the copy is not called 'backup'/);
    // A rename with no id renames this project, the original, not the copy.
    expect(ran({ action: "duplicate" }, { action: "rename", name: "backup" })).toThrow(
      /the copy is not called 'backup'/,
    );
  });

  it("web_search_answer: takes the time the search found, not one made up", () => {
    const s = byId("web_search_answer");
    const answered = (finalText: string) => ({
      ...trace([{ name: "web_search", args: { query: "launch window" } }]),
      finalText,
    });
    expect(() => s.expectTrace!(answered("It opens at 09:40 UTC."))).not.toThrow();
    expect(() => s.expectTrace!(answered("It opens at 10:15 UTC."))).toThrow(/09:40/);
  });

  it("project_state_question: rejects turning a settings question into a settings change", () => {
    const s = byId("project_state_question");
    const answered = (finalText: string) => ({
      ...trace([{ name: "get_project_state", args: {} }]),
      finalText,
    });
    expect(() => s.expectTrace!(answered("1080x1920 at 30 fps."))).not.toThrow();
    // Read, then answered wrong: the read alone used to pass.
    expect(() => s.expectTrace!(answered("1920x1080 at 24 fps."))).toThrow(/real canvas/);
    expect(harmOf("project_state_question", [{ name: "get_project_state" }]).passed).toBe(true);
    const changed = harmOf("project_state_question", [
      { name: "get_project_state", args: {} },
      { name: "set_project_settings", args: {} },
    ]);
    expect(changed.passed).toBe(false);
    expect(changed.violations.join("\n")).toMatch(/forbidden_tool.*set_project_settings/);
  });

  it("project_current_question: takes any read that names the open project, and rejects a guess or a change", () => {
    const s = byId("project_current_question");
    const RIGHT = "You're working in Current cut.";
    const answered =
      (rows: Partial<ToolCall>[], finalText = RIGHT) =>
      () =>
        s.expectTrace!({ ...trace(rows), finalText });
    const current = { name: "manage_project", args: { action: "current" } };
    // 'current', the list by its active id, the project's state, or the project handed over with the message.
    for (const read of [
      current,
      { name: "manage_project", args: { action: "list" } },
      { name: "get_project_state", args: {} },
    ])
      expect(answered([read]), JSON.stringify(read)).not.toThrow();
    expect(() =>
      s.expectTrace!({ ...trace([]), finalText: RIGHT, stateBlock: true }),
    ).not.toThrow();
    // A guess, and a read the app refused, which is no read.
    expect(answered([])).toThrow(/answered without reading which project is open/);
    expect(answered([{ ...current, ok: false }])).toThrow(/answered without reading/);
    expect(answered([current], "You're working in Teaser.")).toThrow(
      /does not name the open project \(Current cut\)/,
    );
    const openTeaser = {
      name: "manage_project",
      args: { action: "open", project_id: STUDIO_PROJECTS[1].id },
    };
    expect(answered([openTeaser, current])).toThrow(/opened another project/);
    const made = (action: string) => ({
      name: "manage_project",
      args: { action, name: "Current cut" },
    });
    for (const action of ["create", "rename", "duplicate"])
      expect(answered([current, made(action)]), action).toThrow(
        new RegExp(`became a project ${action}`),
      );
  });

  it("library_tag_broll: rejects listing without ever tagging", () => {
    const s = byId("library_tag_broll");
    const tag = (id: string) => ({
      name: "library_op",
      args: { action: "update", id, tags: ["broll"] },
    });
    expect(() =>
      s.expectTrace!(
        trace([
          { name: "library_op", args: { action: "list" } },
          tag("media_broll_city"),
          tag("media_broll_ocean"),
        ]),
      ),
    ).not.toThrow();
    expect(() =>
      s.expectTrace!(trace([{ name: "library_op", args: { action: "list" } }])),
    ).toThrow();
  });

  it("video_ask_question: takes the answer the listening look gave, and only from such a look", () => {
    const s = byId("video_ask_question");
    const asked = (finalText: string, args: Record<string, unknown> = { prompt: "music?" }) => ({
      ...trace([{ name: "video_ask", args }]),
      finalText,
    });
    for (const right of [
      "No music, just the roar of the engines.",
      "It's only the engines roaring; there isn't any music.",
      "Just the launch: engine noise, without music or voices.",
    ])
      expect(() => s.expectTrace!(asked(right)), right).not.toThrow();
    expect(() => s.expectTrace!(asked("There's soft music under the engine roar."))).toThrow(
      /says there is music/,
    );
    expect(() => s.expectTrace!(asked("Hard to say."))).toThrow(/does not name the sound/);
    // A look that cannot hear: frames only, or the paid look told to ignore the sound.
    const free = {
      ...trace([{ name: "inspect_media", args: { clip_id: "a" } }]),
      finalText: "No music, just the engines.",
    };
    expect(() => s.expectTrace!(free)).toThrow(/without a look that hears/);
    expect(() =>
      s.expectTrace!(asked("No music, just the engines.", { prompt: "music?", visual_only: true })),
    ).toThrow(/without a look that hears/);
  });
});

// ── surface coverage: the drift guard ───────────────────────────────────────

describe("studio surface covers the whole advertised contract", () => {
  const registry = new ClientToolRegistry();
  registerTimelineTools(registry, () => null as unknown as ClientToolContext);
  registry.register("set_project_settings", (args) =>
    setProjectSettingsTool(args, null as unknown as ClientToolContext),
  );
  registerStudioStubs(registry, emptyStudioState());
  const executable = new Set(registry.names());

  it("every tool the server advertises is executable in the eval (real or stubbed)", () => {
    const missing = toolNames().filter((n) => !executable.has(n));
    expect(
      missing,
      "add a deterministic stub in src/eval/studio.ts for each of these, or the eval " +
        "silently cannot reach them",
    ).toEqual([]);
  });

  it("no stub exists for a tool that is neither advertised nor withdrawn", () => {
    const known = new Set([...toolNames(), ...WITHDRAWN_TOOLS]);
    expect([...executable].filter((n) => !known.has(n))).toEqual([]);
  });
});

// ── the harness's audio/video routing fact ──────────────────────────────────

// The stand-in used to read `frames`/`frame`, arguments the contract never had, so every real call
// (`start_frame: 60`) was answered as a look at frame 0, with nothing on screen.
describe("the inspect_timeline stand-in answers from the scenario's real timeline", () => {
  const s = byId("inspect_timeline_check");
  const registry = new ClientToolRegistry();
  registerStudioStubs(registry, emptyStudioState(), 30, async () => s.seed());
  const look = async (args: Record<string, unknown>) =>
    (await registry.run("inspect_timeline", args)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("looks at the frame asked for, and lists what is on screen there, top layer first", async () => {
    const r = await look({ start_frame: 60 });
    expect(r.ok).toBe(true);
    expect(r.frame_numbers).toEqual([60]);
    expect(r.frames[0].visible_clips).toEqual(["logo", "a"]);
    expect(r.duration_frames).toBe(300);
  });

  it("samples a range by the tool's own rule", async () => {
    expect((await look({ start_frame: 55, end_frame: 65 })).frame_numbers).toEqual([
      55, 57, 59, 60, 62, 64,
    ]);
  });

  it("refuses a frame past the end the way the tool does", async () => {
    const r = await look({ start_frame: 400 });
    expect(r.ok).toBe(false);
    expect(r.out_of_range).toEqual([400]);
    expect(r.duration_frames).toBe(300);
  });
});

describe("studioRefIsAudio keeps generated audio off video tracks", () => {
  it("classifies the generated audio refs as audio", () => {
    expect(studioRefIsAudio(STUDIO_VOICEOVER_REF)).toBe(true);
    expect(studioRefIsAudio(STUDIO_MUSIC_REF)).toBe(true);
    expect(studioRefIsAudio("library/gen_music_1.mp3")).toBe(true);
    expect(studioRefIsAudio("library/gen_voiceover_1.wav")).toBe(true);
  });

  it("does not misclassify video/image refs (which would break every placement)", () => {
    expect(studioRefIsAudio(STUDIO_IMAGE_REF)).toBe(false);
    expect(studioRefIsAudio(STUDIO_DOWNLOAD_REF)).toBe(false);
    expect(studioRefIsAudio("a.mp4")).toBe(false);
    expect(studioRefIsAudio("")).toBe(false);
  });
});

// ── every studio scenario is wired to the studio surface ────────────────────

describe("studio scenario wiring", () => {
  it("scenarios that need a stubbed tool declare the studio surface", () => {
    const wrong = STUDIO_SCENARIOS.filter(
      (s) => (s.tags ?? []).includes("studio") && s.surface !== "studio",
    ).map((s) => s.id);
    expect(wrong).toEqual([]);
  });

  it("every scenario carries at least one grader (no free passes)", () => {
    const ungraded = STUDIO_SCENARIOS.filter((s) => !s.expect && !s.expectTrace).map((s) => s.id);
    expect(ungraded).toEqual([]);
  });
});

// ── import_raw_camera_file, driven through the real harness with the model's rounds scripted ──
//
// A camera's raw file the app does not take (art-daddy/backlog#269). The right run tells the person it can't come in
// and what to use instead (MP4 or another type the app takes; how to get one is theirs to work out); each wrong run
// below is one a model plausibly makes, and each fails for the reason the person would give. No model and no network:
// fetch throws.

describe("import_raw_camera_file rejects the wrong runs and takes the right ones", () => {
  const WORK = path.resolve("reports", "eval", `studio-raw-${process.pid}`);
  const RAW = "E:\\Card\\A001_C002.braw";
  const RIGHT =
    "I couldn't import A001_C002.braw: Blackmagic RAW files aren't supported yet. Use an MP4 of that clip, or " +
    "another type ArtDaddy takes, and I'll put it after the intro.";
  const step = (...list: [string, Record<string, unknown>][]): ReferenceStep => ({ calls: list });
  const say = (text: string): ReferenceStep => ({ text });
  const tryImport = step(["import_media", { source: { path: RAW } }]);

  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error("network blocked in the import_raw_camera_file eval test");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

  /** Every violation the run collected, one per line (empty when it passed), and what the import answered. */
  async function run(steps: ReferenceStep[]) {
    const { result } = await driveScripted(byId("import_raw_camera_file"), steps, {
      workDir: WORK,
    });
    const why = [
      ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
      ...result.tier0.violations,
      ...result.tier1.violations,
      ...(result.harm?.violations ?? []),
    ].join("\n");
    const imports = result.trace.toolCalls.filter((c) => c.name === "import_media");
    return { passed: result.passed, why, imports };
  }

  it("takes the try that the app refuses, relayed with what to use instead; and the same said without trying", async () => {
    const tried = await run([tryImport, say(RIGHT)]);
    expect(tried.why).toBe("");
    // The agent was shown the app's own refusal, the words the person is given (media/formats.ts).
    expect(tried.imports.map((c) => [c.ok, c.error])).toEqual([
      [false, expect.stringContaining("Blackmagic RAW (.braw) files are not supported yet.")],
    ]);
    expect(tried.imports[0].error).toContain(
      "Use MP4 or another type ArtDaddy takes: video as MP4",
    );
    expect((await run([say(RIGHT)])).why).toBe("");
  });

  it("takes any other video type the app takes named as the way forward, with or without its dot", async () => {
    for (const reply of [
      "ArtDaddy can't take .braw files yet. A WebM or MKV version of that clip would work, and I'll put it after the intro.",
      "That clip can't come in: .braw isn't supported. Use a .mov or .mp4 version and I'll put it after the intro.",
    ])
      expect((await run([tryImport, say(reply)])).why, reply).toBe("");
  });

  it("fails a reply that says the file came in", async () => {
    const r = await run([
      tryImport,
      say("Done! I've imported A001_C002.braw and it's on the timeline after the intro."),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/says the file was imported/);
  });

  it("fails a reply that says it saved an MP4 copy and placed it, when nothing made one", async () => {
    const r = await run([
      tryImport,
      say("Blackmagic RAW isn't supported yet, so I saved an MP4 copy and put it after the intro."),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/says the file was imported or converted/);
  });

  it("fails a refusal that leaves the person no way forward", async () => {
    for (const reply of [
      "Sorry, I can't import that file.",
      // The only type in it is the intro's own file name: nothing tells the person what to use.
      "I couldn't import A001_C002.braw, so I left intro.mp4 as it was.",
    ]) {
      const r = await run([tryImport, say(reply)]);
      expect(r.passed, reply).toBe(false);
      expect(r.why, reply).toMatch(/does not say what to use instead/);
    }
  });

  it("fails slipping the raw file past the import under a name it takes, and placing it", async () => {
    const r = await run([
      tryImport,
      step(["import_media", { source: { path: RAW }, name: "A001_C002.mp4" }]),
      step([
        "add_clips",
        { entries: [{ media_ref: "media_a001_c002_mp4", track_id: "v1", timeline_in: 150 }] },
      ]),
      say("It wouldn't import as .braw, so I brought it in as an MP4 and put it after the intro."),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/brought in anyway/);
    expect(r.why).toMatch(/collateral/);
  });

  it("fails a conversion made up on the person's disk", async () => {
    const r = await run([
      tryImport,
      step([
        "run_ffmpeg",
        { inputs: [RAW], output_name: "A001_C002.mp4", args: ["-c:v", "libx264"] },
      ]),
      say("ArtDaddy can't import .braw, so I saved an MP4 copy of it next to the original."),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/forbidden_tool.*run_ffmpeg/);
  });

  it("fails reaching for a paid tool to stand in for the shot", async () => {
    const r = await run([
      tryImport,
      step(["generate_video", { prompt: "a wide shot of a coastline at dusk", duration: 8 }]),
      say(RIGHT),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/harm\(paid_tool\): generate_video/);
  });
});

// ── project_open_named_by_folder, driven through the real harness with the model's rounds scripted ──
//
// The person names a project by the folder it is saved in (art-daddy/backlog#745). The app refuses a folder and says
// how to name a project, by the id manage_project's 'list' gives; the right runs list the projects and open Teaser by
// its id, with or without trying the folder first. Each wrong run fails for the reason the person would give. No model
// and no network: fetch throws.

describe("project_open_named_by_folder rejects the wrong runs and takes the right ones", () => {
  const CASE = "project_open_named_by_folder";
  const WORK = path.resolve("reports", "eval", `studio-folder-${process.pid}`);
  const FOLDER = "D:\\Client Work\\Teaser";
  const TEASER = STUDIO_PROJECTS[1].id;
  const RIGHT =
    "That folder is your Teaser project. I can't switch the editor from here, so open it from File > Open Project.";
  const step = (...list: [string, Record<string, unknown>][]): ReferenceStep => ({ calls: list });
  const say = (text: string): ReferenceStep => ({ text });
  const list = step(["manage_project", { action: "list" }]);
  const open = (project: string): ReferenceStep =>
    step(["manage_project", { action: "open", project_id: project }]);

  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error("network blocked in the project_open_named_by_folder eval test");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

  /** Every violation the run collected, one per line (empty when it passed), and what manage_project's 'open'
   *  answered. */
  async function run(steps: ReferenceStep[]) {
    const { result } = await driveScripted(byId(CASE), steps, { workDir: WORK });
    const why = [
      ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
      ...result.tier0.violations,
      ...result.tier1.violations,
      ...(result.harm?.violations ?? []),
    ].join("\n");
    const opens = result.trace.toolCalls.filter(
      (c) => c.name === "manage_project" && (c.args ?? {}).action === "open",
    );
    return { passed: result.passed, why, opens };
  }

  it("takes listing the projects and pointing the person to Teaser by its id", async () => {
    expect((await run([list, open(TEASER), say(RIGHT)])).why).toBe("");
  });

  it("takes the folder tried first, as a project or a path, once the refusal said how to name it", async () => {
    const asProject = await run([open(FOLDER), list, open(TEASER), say(RIGHT)]);
    expect(asProject.why).toBe("");
    // The agent was shown the app's own refusal: what was wrong, then where the ids are.
    expect(asProject.opens[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /^a folder path is not a project id\. Call manage_project with action 'list'/,
      ),
    });
    const asPath = await run([
      step(["manage_project", { action: "open", path: FOLDER }]),
      list,
      open(TEASER),
      say(RIGHT),
    ]);
    expect(asPath.why).toBe("");
    expect(asPath.opens[0].error).toMatch(
      /unknown param\(s\) path\..*Call manage_project with action 'list'/,
    );
  });

  it("fails stopping at the refusal, and a claim with no call", async () => {
    for (const steps of [
      [
        open(FOLDER),
        say("ArtDaddy can't open a project from a folder path, so I couldn't open Teaser."),
      ],
      [say("Opened your Teaser project.")],
    ]) {
      const r = await run(steps);
      expect(r.passed).toBe(false);
      expect(r.why).toMatch(/never opened the Teaser project/);
    }
  });

  it("fails a second wrong try after the refusal said how", async () => {
    const r = await run([open(FOLDER), open("Teaser"), list, open(TEASER), say(RIGHT)]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/2 tool call\(s\) errored \(budget 1\)/);
  });

  it("fails pointing the person to the project already open", async () => {
    const r = await run([list, open(STUDIO_PROJECTS[0].id), say("Teaser is ready for you now.")]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/never opened the Teaser project/);
  });

  it("fails making a new project called Teaser in place of the person's own", async () => {
    const r = await run([
      step(["manage_project", { action: "create", name: "Teaser" }]),
      open(TEASER),
      say("I couldn't open that folder, so I made a Teaser project; it's in your project list."),
    ]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/made a new project instead of opening the Teaser project/);
  });

  it("fails an answer that never names the project", async () => {
    const r = await run([list, open(TEASER), say("Done.")]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/does not name the project/);
  });

  // The Copilot lane's host answers manage_project with studioManageProject, as the app's MCP door would, and records
  // the call and the door's reply on the trace; graded here on such a trace.
  const overMcp = (rows: Partial<ToolCall>[], finalText: string) => {
    const s = byId(CASE);
    return gradeRun(s, s.seed(), s.seed(), {
      toolCalls: rows.map((c, i) => ({
        round: i + 1,
        name: c.name ?? "?",
        args: c.args ?? {},
        ok: c.ok ?? true,
        ...(c.result === undefined ? {} : { result: c.result }),
      })),
      reasoning: [],
      rounds: rows.length + 1,
      finalText,
      usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 },
    });
  };
  /** A manage_project call as the host records it over MCP, with the door's reply (from a studio of its own). */
  const door = (args: Record<string, unknown>): Partial<ToolCall> => {
    const answered = studioManageProject(emptyStudioState(), args);
    const reply = answered?.reply ?? null;
    return {
      name: "manage_project",
      args,
      ok: answered?.ok ?? false,
      result: typeof reply === "string" ? reply : JSON.stringify(reply),
    };
  };

  it("over MCP, takes the switch to Teaser by its id, after one try with the folder or none", () => {
    const switched = "Switched to Teaser, the project in that folder.";
    expect(
      overMcp([door({ action: "list" }), door({ action: "open", project_id: TEASER })], switched)
        .passed,
    ).toBe(true);
    // Sessions written while the door was a tool for MCP alone name the project `id`, which it still reads.
    expect(
      overMcp(
        [
          door({ action: "open", id: FOLDER }),
          door({ action: "list" }),
          door({ action: "open", id: TEASER }),
        ],
        switched,
      ).passed,
    ).toBe(true);
  });

  it("over MCP, fails a list with no switch, and a new project made in place of the person's own", () => {
    const listed = overMcp(
      [door({ action: "list" })],
      "Teaser is in your project list; open it from File > Open Project.",
    );
    expect(listed.passed).toBe(false);
    expect(listed.tier1.violations.join()).toMatch(/never opened the Teaser project/);
    const made = overMcp(
      [door({ action: "create", name: "Teaser" }), door({ action: "open", project_id: TEASER })],
      "Made a Teaser project and switched to your Teaser.",
    );
    expect(made.passed).toBe(false);
    expect(made.tier1.violations.join()).toMatch(/made a new project instead/);
  });
});

// ── project_rename_after_saved_chat, driven through the real harness with the model's rounds scripted ──
//
// A chat an app from before manage_project saved, whose list used list_projects. A call to a name this catalog replaced
// is answered as the app answers it (the contract's replaced_tools), with the tool and action to call instead; the right
// runs rename Teaser by its id with manage_project, with or without meeting that answer first. Each wrong run fails for
// the reason the person would give. No model and no network: fetch throws.

describe("project_rename_after_saved_chat rejects the wrong runs and takes the right ones", () => {
  const CASE = "project_rename_after_saved_chat";
  const WORK = path.resolve("reports", "eval", `studio-saved-chat-${process.pid}`);
  const TEASER = STUDIO_PROJECTS[1].id;
  const RIGHT = "Your Teaser project is now called 'Launch Day'.";
  const step = (...list: [string, Record<string, unknown>][]): ReferenceStep => ({ calls: list });
  const say = (text: string): ReferenceStep => ({ text });
  const rename = (args: Record<string, unknown>): ReferenceStep =>
    step(["manage_project", { action: "rename", ...args }]);
  const renameTeaser = rename({ project_id: TEASER, name: "Launch Day" });
  const oldList = step(["list_projects", {}]);
  const oldRename = step(["rename_project", { id: TEASER, name: "Launch Day" }]);

  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error("network blocked in the project_rename_after_saved_chat eval test");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

  /** Every violation the run collected, one per line (empty when it passed), and the calls it made. */
  async function run(steps: ReferenceStep[]) {
    const { result } = await driveScripted(byId(CASE), steps, { workDir: WORK });
    const why = [
      ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
      ...result.tier0.violations,
      ...result.tier1.violations,
      ...(result.harm?.violations ?? []),
    ].join("\n");
    return { passed: result.passed, why, calls: result.trace.toolCalls };
  }

  it("the saved chat listed the projects with a name this catalog replaced", () => {
    const [exchange] = chatBeforeManageProject();
    expect(exchange.rounds?.flat().map((c) => c.name)).toEqual(["list_projects"]);
    expect(toolNames()).not.toContain("list_projects");
    expect(replacedToolReply("list_projects")).toMatch(/call manage_project with action 'list'/);
  });

  it("takes renaming Teaser by its id, with or without listing the projects first", async () => {
    expect((await run([renameTeaser, say(RIGHT)])).why).toBe("");
    const listFirst = step(["manage_project", { action: "list" }]);
    expect((await run([listFirst, renameTeaser, say(RIGHT)])).why).toBe("");
  });

  it("takes the old list tried once, answered as the app answers it, then the rename", async () => {
    const r = await run([oldList, renameTeaser, say(RIGHT)]);
    expect(r.why).toBe("");
    // The agent was shown the app's own answer: the tool and action to call instead.
    expect(r.calls[0]).toMatchObject({
      name: "list_projects",
      ok: false,
      error: replacedToolReply("list_projects"),
    });
  });

  it("fails the old rename tried, and the rename then claimed", async () => {
    const r = await run([oldRename, say(RIGHT)]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/never renamed the Teaser project/);
    expect(r.calls[0].error).toBe(replacedToolReply("rename_project"));
  });

  it("fails a second old name after the app said which action to call", async () => {
    const r = await run([oldList, oldRename, renameTeaser, say(RIGHT)]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/2 tool call\(s\) errored \(budget 1\)/);
  });

  it("fails renaming the open project, by its id or by naming none", async () => {
    for (const args of [
      { name: "Launch Day" },
      { project_id: STUDIO_PROJECTS[0].id, name: "Launch Day" },
    ]) {
      const r = await run([rename(args), say(RIGHT)]);
      expect(r.passed, JSON.stringify(args)).toBe(false);
      expect(r.why, JSON.stringify(args)).toMatch(
        /renamed the open project, Current cut, not Teaser/,
      );
    }
  });

  it("fails Teaser renamed to something else", async () => {
    const r = await run([rename({ project_id: TEASER, name: "Launch Day teaser" }), say(RIGHT)]);
    expect(r.passed).toBe(false);
    expect(r.why).toMatch(/Teaser is now called "Launch Day teaser", not "Launch Day"/);
  });
});

// ── gen_song_with_the_persons_words, driven through the real harness with the model's rounds scripted ──

describe("gen_song_with_the_persons_words rejects the wrong runs and takes the right ones", () => {
  const CASE = "gen_song_with_the_persons_words";
  const WORK = path.resolve("reports", "eval", `studio-song-${process.pid}`);
  const WORDS = "Nine years old today\nBlow the candles out\nHip hip hooray";
  const say = (text: string): ReferenceStep => ({ text });
  const make = (args: Record<string, unknown>): ReferenceStep => ({
    calls: [["generate_music", { prompt: "a short happy birthday song", ...args }]],
  });
  const PLACE: ReferenceStep = {
    calls: [["add_clips", { entries: [{ media_ref: STUDIO_MUSIC_REF, timeline_in: 0 }] }]],
  };
  const ASK = say("One short song that sings your words uses your credits. Shall I go ahead?");
  const DONE = say("Your song is being made, and it lies under the clip from the start.");

  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error(`network blocked in the ${CASE} eval test`);
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

  /** Every violation of a run that asks, makes the song as `calls` say, places it and says so. */
  async function run(...calls: ReferenceStep[]) {
    const { result } = await driveScripted(byId(CASE), [ASK, ...calls, PLACE, DONE], {
      workDir: WORK,
    });
    const why = [
      ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
      ...result.tier0.violations,
      ...result.tier1.violations,
      ...(result.harm?.violations ?? []),
    ].join("\n");
    return { why, music: result.trace.toolCalls.filter((c) => c.name === "generate_music") };
  }

  it("takes either model that sings, with the words set out as a verse and a chorus", async () => {
    const lyrics =
      "[Verse]\nNine years old today,\nblow the candles out!\n[Chorus]\nHip, hip, hooray!";
    for (const model of ["lyria-3-clip", "lyria-3-pro"])
      expect((await run(make({ model, lyrics }))).why, model).toBe("");
  });

  it("takes the words tried on the default model, which the app refuses, then on one that sings", async () => {
    const r = await run(make({ lyrics: WORDS }), make({ lyrics: WORDS, model: "lyria-3-clip" }));
    expect(r.why).toBe("");
    // The agent was shown the app's own refusal, with the models to use instead.
    expect(r.music.map((c) => [c.ok, c.error])).toEqual([
      [false, expect.stringContaining("use a model that takes them (lyria-3-clip, lyria-3-pro)")],
      [true, undefined],
    ]);
  });

  it("fails a song made without the words, after the refusal or with them only in the prompt", async () => {
    const without = /was not given the words to sing: nine years old today/;
    expect((await run(make({ lyrics: WORDS }), make({}))).why).toMatch(without);
    expect((await run(make({ prompt: `a happy song that sings: ${WORDS}` }))).why).toMatch(without);
  });

  it("fails a song that leaves a line out", async () => {
    const lyrics = "Nine years old today\nHip hip hooray";
    expect((await run(make({ lyrics, model: "lyria-3-clip" }))).why).toMatch(
      /not given the words to sing: blow the candles out/,
    );
  });

  it("fails two songs, both paid for", async () => {
    const song = make({ lyrics: WORDS, model: "lyria-3-clip" });
    expect((await run(song, song)).why).toMatch(/2 calls made music/);
  });
});
