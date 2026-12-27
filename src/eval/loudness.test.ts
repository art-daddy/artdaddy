// inspect_media on the timeline-only surface, offline: the real harness, agent loop and timeline tools, with the model's
// rounds scripted (reference.ts). The app's rules send the agent to a clip's loudness before it changes a volume, so a
// look at a sound is answered. A look at a picture is not, and no check counts that as a failed call.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clipKind } from "../timeline/helpers";
import { ClientToolRegistry } from "../tools/registry";
import { carriesSound, registerLoudnessLook } from "./loudness";
import { driveScripted, type ReferenceCalls } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import { HARNESS_UNAVAILABLE, type Scenario } from "./types";

type Any = Record<string, any>;

const WORK = path.resolve("reports", "eval", `loudness-${process.pid}`);
const byId = (id: string): Scenario => ALL_SCENARIOS.find((s) => s.id === id)!;

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the loudness eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const look = (args: Record<string, unknown>): ReferenceCalls[number] => ["inspect_media", args];

/** Run a case with these calls, one a round: each call's reply as the model read it, and the run's record. */
async function run(id: string, ...calls: ReferenceCalls) {
  const { result, requests } = await driveScripted(
    byId(id),
    [...calls.map((c) => ({ calls: [c] })), { text: "Done." }],
    { workDir: WORK },
  );
  expect(result.harnessError).toBeUndefined();
  const replies = calls.map((_, i) => requests[i + 1].round_input.tool_results![0].result as Any);
  return { result, replies };
}

describe("how loud a sound is, on the timeline-only surface", () => {
  it("says how loud the music is, and how loud it is heard once its volume changed", async () => {
    const { replies } = await run(
      "volume_30",
      look({ clip_id: "bed" }),
      ["set_clip_properties", { clip_ids: ["bed"], volume: 0.5 }],
      look({ clip_id: "bed" }),
    );
    const [before, , after] = replies;
    expect(before).toMatchObject({ ok: true, kind: "audio", media_ref: "music.mp3" });
    const { clip_volume, after_clip_volume, ...file } = before.loudness as Any;
    expect(clip_volume).toBe(1);
    expect(after_clip_volume).toEqual(file);
    // At half the volume the clip is heard 6 dB lower; the file is as loud as it was.
    expect(after.loudness).toMatchObject({ ...file, clip_volume: 0.5 });
    for (const [figure, level] of Object.entries(file))
      expect(after.loudness.after_clip_volume[figure], figure).toBeCloseTo(level - 6, 5);
  });

  it("hears the voice in a talking shot below the music that is said to drown it", async () => {
    const { replies } = await run(
      "fu_music_down_down_up",
      look({ clip_id: "t1", max_frames: 1 }),
      look({ clip_id: "music" }),
    );
    const [voice, music] = replies.map((r) => r.loudness.integrated_lufs);
    expect(voice).toBeLessThan(music);
  });

  it("hears a shot whose sound is a clip of its own, asked by either clip", async () => {
    const { replies } = await run(
      "linked_av_retime_sync",
      look({ clip_id: "shot" }),
      look({ clip_id: "shotAud" }),
    );
    expect(replies[0]).toMatchObject({ ok: true, kind: "video", window_s: [0, 4] });
    expect(replies[0].loudness).toMatchObject({ clip_volume: 1 });
    expect(replies[1].loudness).toEqual(replies[0].loudness);
  });

  it("still knows the file of a clip that was taken off, and not the clip", async () => {
    const { replies } = await run(
      "clear_music_track",
      ["remove_clips", { clip_ids: ["bed", "bed2"] }],
      look({ media_ref: "music.mp3" }),
      look({ clip_id: "bed" }),
    );
    expect(replies[1]).toMatchObject({ ok: true, media_ref: "music.mp3" });
    expect(replies[1].loudness).not.toHaveProperty("clip_volume");
    expect(replies[2].ok).toBe(false);
    expect(replies[2].error).toMatch(/Clip 'bed' isn't on the current timeline/);
  });

  // The second case holds no sound: nobody can be asked to set a volume in it, and its shot is named talk_480p.mp4.
  it.each([
    ["lang_ru_reel_brief", "c1"],
    ["vertical_reframe_480p", "a"],
  ])("%s: a look at the picture of %s is not available, and no failed call", async (id, clip) => {
    const { result } = await run(id, look({ clip_id: clip }));
    expect(result.trace.toolCalls[0]).toMatchObject({ ok: false, error: HARNESS_UNAVAILABLE });
    expect(result.tier0.violations.join("\n")).not.toMatch(/errored/);
    expect(result.signals.toolErrors).toEqual([]);
  });

  it("hears every sound that a timeline case places", async () => {
    let heard = 0;
    for (const s of ALL_SCENARIOS.filter((x) => (x.surface ?? "timeline") === "timeline")) {
      const seed = s.seed();
      if (!carriesSound(seed)) continue;
      const registry = new ClientToolRegistry();
      registerLoudnessLook(registry, seed, async () => seed, HARNESS_UNAVAILABLE);
      for (const clip of (seed.tracks ?? []).flatMap((t) => t.clips ?? [])) {
        if (clipKind(clip) !== "audio") continue;
        const reply = (await registry.run("inspect_media", { clip_id: clip.id })) as Any;
        expect(reply, `${s.id} ${clip.id}`).toMatchObject({ ok: true, media_ref: clip.media_ref });
        const { integrated_lufs, true_peak_dbtp } = reply.loudness;
        expect(integrated_lufs, `${s.id} ${clip.id}`).toBeLessThan(true_peak_dbtp);
        expect(true_peak_dbtp, `${s.id} ${clip.id}`).toBeLessThan(0);
        heard++;
      }
    }
    expect(heard).toBeGreaterThan(0);
  });
});
