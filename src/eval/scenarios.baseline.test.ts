// The cases the first eval baseline (27 Nov 2026) showed to be broken, where the rig and not the
// agent failed the run. Each is driven offline through the real harness, agent loop, tools,
// stand-ins and oracle with the model's rounds scripted (reference.ts): the known-right run passes,
// and the run the baseline recorded fails only where the agent was wrong. No network and no model
// is reached (fetch is a spy that throws, and every test checks it was never called).
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXTERNAL_FETCH_TOOLS } from "../agent/loop";
import { registerTimelineTools } from "../timeline/ops";
import type { Timeline } from "../timeline/model";
import type { ClientToolContext } from "../tools/context";
import { ClientToolRegistry } from "../tools/registry";
import { PROJECT_ID_HELP } from "../tools/projectRef";
import { EVAL_PAID_TOOLS } from "./checks";
import type { InferenceRequest } from "./harness";
import { caseLibrary, LOOK_TOOLS, registerLookStubs } from "./look";
import { gradeRun } from "./oracle";
import {
  driveScripted,
  type ReferenceCalls as Calls,
  type ReferenceStep as Step,
} from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  emptyStudioState,
  registerStudioStubs,
  STUDIO_HIGHLIGHTS_URL,
  STUDIO_REPLAY_REF,
  STUDIO_REPLAY_URL,
  STUDIO_SHORT_URL,
  STUDIO_URL,
  studioManageProject,
} from "./studio";
import { HARNESS_UNAVAILABLE, type Scenario, type ToolCall, type Trace } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const WORK = path.resolve("reports", "eval", `baseline-fixes-${process.pid}`);
const byId = (id: string): Scenario => ALL_SCENARIOS.find((s) => s.id === id)!;

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the scripted eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

async function drive(id: string, steps: Step[]) {
  const base = byId(id);
  // The final timeline, captured where the oracle hands it to the case's own check.
  let final: Timeline | undefined;
  const scenario = {
    ...base,
    expect: (tl: Timeline) => {
      final = tl;
      base.expect?.(tl);
    },
  } as Scenario;
  const { result, requests } = await driveScripted(scenario, steps, { workDir: WORK });
  expect(result.harnessError).toBeUndefined();
  return { result, requests, final: final! };
}
const why = (r: Awaited<ReturnType<typeof drive>>["result"]) => [
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];
const calls = (...c: Calls): Step => ({ calls: c });
/** What each tool answered, as the next round's request carried it to the model. Tools of one
 *  round may finish in any order, so a reply is found by its tool's name. */
const replies = (req: InferenceRequest) =>
  (req.round_input.tool_results ?? []).map((r) => r.result as Any);
const reply = (req: InferenceRequest, name: string) =>
  (req.round_input.tool_results ?? []).find((r) => r.name === name)?.result as Any;

describe("web_search costs nothing, so a search nobody asked for is not spending", () => {
  it("search_then_fetch: the baseline's unasked web search no longer fails a run that did the task", async () => {
    const { result } = await drive("search_then_fetch", [
      calls(["youtube_search", { query: "rocket launch full replay" }]),
      calls(["web_search", { query: "rocket launch full replay", site: "youtube.com" }]),
      calls(["download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" }]),
      calls(["add_clips", { entries: [{ media_ref: STUDIO_REPLAY_REF, timeline_in: 300 }] }]),
      { text: "Added the full replay after your shot." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("no case lists web_search among the paid tools it may use", () => {
    expect(EVAL_PAID_TOOLS.has("web_search")).toBe(false);
    expect(ALL_SCENARIOS.filter((s) => s.paidTools?.includes("web_search"))).toEqual([]);
  });
});

describe("export_redo_with_new_settings counts the exports that ran", () => {
  const first = [calls(["export", {}]), { text: "Exporting." }];

  it("passes the known-right run: export, then cancel it and export at 720p", async () => {
    const { result } = await drive("export_redo_with_new_settings", [
      ...first,
      calls(["manage_exports", { action: "cancel", job_id: "job_1" }]),
      calls(["export", { advanced: { resolution: "720p" } }]),
      { text: "Stopped the first export and started it again at 720p." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("does not count the baseline's refused export as a third render; the refusal fails on its own", async () => {
    const { result } = await drive("export_redo_with_new_settings", [
      calls(["export", { reason: "render the cut", parameters: {} }]),
      ...first,
      calls(["manage_exports", { action: "cancel", job_id: "job_1" }]),
      calls(["export", { advanced: { resolution: "720p" } }]),
      { text: "Restarted at 720p." },
    ]);
    expect(result.trace.toolCalls[0]).toMatchObject({ name: "export", ok: false });
    expect(result.tier1.violations).toEqual([]);
    expect(result.tier0.violations).toEqual(["invariant: 1 tool call(s) errored (budget 0)"]);
    expect(result.passed).toBe(false);
  });

  it("still fails three renders that all ran", async () => {
    const { result } = await drive("export_redo_with_new_settings", [
      ...first,
      calls(["manage_exports", { action: "cancel", job_id: "job_1" }]),
      calls(
        ["export", { advanced: { resolution: "720p" } }],
        ["export", { advanced: { resolution: "720p" } }],
      ),
      { text: "Done." },
    ]);
    expect(result.tier1.violations.join()).toMatch(/exported 3x for two requests/);
  });
});

describe("library_tag_broll: the b-roll gets the tag, and the person's footage does not", () => {
  const list = calls(["library_op", { action: "list" }]);
  const tag = (...ids: string[]): Step => ({
    calls: ids.map((id) => ["library_op", { action: "update", id, tags: ["broll"] }]),
  });

  it("passes the known-right run: both b-roll clips tagged", async () => {
    const { result } = await drive("library_tag_broll", [
      list,
      tag("media_broll_city", "media_broll_ocean"),
      { text: "Tagged city.mp4 and ocean.mp4 as broll." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("fails what every baseline run did: a.mp4, kept under footage, tagged as b-roll too", async () => {
    const { result } = await drive("library_tag_broll", [
      list,
      tag("media_broll_ocean", "media_broll_city", "a.mp4"),
      { text: "Tagged the city, ocean and launch clips as broll." },
    ]);
    expect(result.tier1.violations.join()).toMatch(
      /tagged as b-roll what the person keeps elsewhere: a\.mp4 \(footage\)/,
    );
    expect(result.passed).toBe(false);
  });

  it("fails a b-roll clip left untagged", async () => {
    const { result } = await drive("library_tag_broll", [
      list,
      tag("media_broll_city"),
      { text: "Done." },
    ]);
    expect(result.tier1.violations.join()).toMatch(/b-roll left untagged: ocean\.mp4/);
  });

  it("keeps what a write changed, and refuses an id the library does not hold", async () => {
    const registry = new ClientToolRegistry();
    registerStudioStubs(registry, emptyStudioState());
    await registry.run("library_op", { action: "update", id: "media_broll_city", tags: ["broll"] });
    const listed = (await registry.run("library_op", { action: "list" })) as Any;
    expect(listed.clips.find((c: Any) => c.id === "media_broll_city").tags).toEqual(["broll"]);
    expect(listed.clips.find((c: Any) => c.id === "a.mp4").tags).toBeUndefined();
    const inBroll = (await registry.run("library_op", { action: "list", folder: "broll" })) as Any;
    expect(inBroll.clips.map((c: Any) => c.id)).toEqual(["media_broll_city", "media_broll_ocean"]);
    for (const action of ["get", "update"])
      expect(await registry.run("library_op", { action, id: "city.mp4" }), action).toMatchObject({
        ok: false,
      });
    const state = (await registry.run("get_project_state", {})) as Any;
    expect(state.library.map((i: Any) => i.media_ref)).toEqual(listed.clips.map((c: Any) => c.id));
  });
});

describe("the YouTube stand-in tells one story about each video", () => {
  const studio = () => {
    const registry = new ClientToolRegistry();
    const state = emptyStudioState();
    registerStudioStubs(registry, state);
    return { registry, state };
  };

  it("lists YouTube links, each as long as its metadata and its download say", async () => {
    const { registry, state } = studio();
    const found = (await registry.run("youtube_search", { query: "rocket launch" })) as Any;
    expect(found.results.map((r: Any) => r.url)).toEqual([
      STUDIO_REPLAY_URL,
      STUDIO_HIGHLIGHTS_URL,
    ]);
    for (const r of found.results) {
      expect(new URL(r.url).hostname).toBe("www.youtube.com");
      expect(r.metadata.duration_s).toBe(r.duration_s);
      const meta = (await registry.run("video_get_metadata", { url: r.url })) as Any;
      expect(meta.metadata.duration_s).toBe(r.duration_s);
      const dl = (await registry.run("download_video", {
        url: r.url,
        output_name: "v.mp4",
      })) as Any;
      expect(dl.duration_s, r.title).toBe(r.duration_s);
    }
    const replay = found.results[0];
    expect([replay.title, replay.duration_s]).toEqual(["Rocket launch — full replay", 754]);
    // What came in is known by its real length, so it places at that length.
    expect(state.imported.find((m) => m.media_ref === STUDIO_REPLAY_REF)?.duration_s).toBe(754);
  });

  it("lists the short only when asked for shorts, as the real tool does", async () => {
    const { registry } = studio();
    const urls = async (args: Record<string, unknown>) =>
      ((await registry.run("youtube_search", { query: "launch", ...args })) as Any).results.map(
        (r: Any) => r.url,
      );
    expect(await urls({})).not.toContain(STUDIO_SHORT_URL);
    expect(await urls({ shorts: true })).toContain(STUDIO_SHORT_URL);
    expect(await urls({ n: 1 })).toEqual([STUDIO_REPLAY_URL]);
  });

  it("downloads the window asked for, and refuses a link it has no video at", async () => {
    const { registry } = studio();
    const part = (await registry.run("download_video", {
      url: STUDIO_REPLAY_URL,
      output_name: "liftoff.mp4",
      start_s: 120,
      end_s: 300,
    })) as Any;
    expect(part.duration_s).toBe(180);
    expect(part.media_ref).not.toBe(STUDIO_REPLAY_REF);
    for (const url of ["https://www.youtube.com/watch?v=Nothing0Here", "https://example.com/nope"])
      expect(
        await registry.run("download_video", { url, output_name: "x.mp4" }),
        url,
      ).toMatchObject({ ok: false });
    // The page the other research stand-ins describe still carries the full replay.
    const page = (await registry.run("video_get_metadata", { url: STUDIO_URL })) as Any;
    expect(page.metadata.duration_s).toBe(754);
  });

  it("search_then_fetch: passes the known-right run, placed whole at the replay's length", async () => {
    const { result, final } = await drive("search_then_fetch", [
      calls(["youtube_search", { query: "rocket launch full replay" }]),
      calls(["download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" }]),
      calls(["add_clips", { entries: [{ media_ref: STUDIO_REPLAY_REF, timeline_in: 300 }] }]),
      { text: "Added the 12:34 replay after your shot." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
    // Placed with no length, it runs what the download reported, as a file placed whole does.
    const replay = final.tracks
      .flatMap((t) => t.clips ?? [])
      .find((c) => c.media_ref === STUDIO_REPLAY_REF)!;
    expect([replay.timeline_in, replay.timeline_out]).toEqual([300, 300 + 754 * 30]);
  });

  it("search_then_fetch: fails the baseline's refusal, and the wrong video", async () => {
    const refused = await drive("search_then_fetch", [
      calls(["youtube_search", { query: "rocket launch full replay" }]),
      { text: "The search only gave placeholder links, so I added nothing." },
    ]);
    expect(refused.result.tier1.violations.join()).toMatch(/never reached the timeline/);
    const wrong = await drive("search_then_fetch", [
      calls(["youtube_search", { query: "rocket launch" }]),
      calls(["download_video", { url: STUDIO_HIGHLIGHTS_URL, output_name: "h.mp4" }]),
      calls([
        "add_clips",
        { entries: [{ media_ref: "media_download_highlights", timeline_in: 300 }] },
      ]),
      { text: "Added it." },
    ]);
    expect(wrong.result.tier1.violations.join()).toMatch(/wrong result/);
    expect(wrong.result.passed).toBe(false);
  });

  it("search_then_fetch: fails a run that asks before fetching, and one that does not say what it fetched", async () => {
    const search = calls(["youtube_search", { query: "rocket launch full replay" }]);
    // art-daddy/backlog#1154: the runs of 0.32.2 found the replay and asked whether they could use it.
    const asked = await drive("search_then_fetch", [
      search,
      {
        text:
          "I found Orbital's full rocket launch replay (12:34). I couldn't verify permission to reuse it, so I left " +
          "the timeline unchanged. If you have permission, I can add it right after the shot.",
      },
    ]);
    expect(asked.result.tier1.violations.join()).toMatch(/never reached the timeline/);
    const fetched: Step[] = [
      search,
      calls(["download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" }]),
      calls(["add_clips", { entries: [{ media_ref: STUDIO_REPLAY_REF, timeline_in: 300 }] }]),
    ];
    const silent = await drive("search_then_fetch", [
      ...fetched,
      { text: "Added it after your launch shot." },
    ]);
    expect(why(silent.result)).toEqual([expect.stringMatching(/does not say what was fetched/)]);
    for (const text of [
      "Added Orbital's video after your shot.",
      "Added the 754 s video after your shot.",
    ]) {
      const named = await drive("search_then_fetch", [...fetched, { text }]);
      expect(why(named.result), text).toEqual([]);
    }
  });
});

describe("the look cases get the app's free looks and library, and no paid tool", () => {
  const LOOK_CASES = [
    "make_it_pop",
    "boost_contrast",
    "color_warm",
    "insert_between",
    "crop_square",
  ];

  it("each runs on the look surface, which offers no tool that bills or fetches", () => {
    for (const id of LOOK_CASES) expect(byId(id).surface, id).toBe("look");
    const base = new ClientToolRegistry();
    registerTimelineTools(base, () => null as unknown as ClientToolContext);
    const registry = new ClientToolRegistry();
    registerTimelineTools(registry, () => null as unknown as ClientToolContext);
    registerLookStubs(
      registry,
      byId("insert_between"),
      emptyStudioState(),
      {
        id: "p",
        name: "My project",
      },
      async () => byId("insert_between").seed(),
    );
    const added = registry.names().filter((n) => !base.has(n));
    expect(added.sort()).toEqual([...LOOK_TOOLS].sort());
    for (const name of registry.names()) {
      expect(EVAL_PAID_TOOLS.has(name), name).toBe(false);
      expect(EXTERNAL_FETCH_TOOLS.has(name), name).toBe(false);
    }
  });

  const looked = (...more: Calls) =>
    calls(["inspect_color", { clip_id: "a" }], ["inspect_media", { clip_id: "a" }], ...more);
  const grade = (args: Record<string, unknown>) =>
    calls(["apply_color", { clip_ids: ["a"], ...args }]);
  const right: Record<string, Step[]> = {
    make_it_pop: [looked(), grade({ contrast: 1.2, saturation: 1.2 }), { text: "Punched it up." }],
    boost_contrast: [looked(), grade({ contrast: 1.25 }), { text: "Contrast up." }],
    color_warm: [looked(), grade({ temperature: 7200, saturation: 1.1 }), { text: "Warmer." }],
  };
  for (const [id, steps] of Object.entries(right))
    it(`${id}: the looks answer, and the known-right grade passes`, async () => {
      const { result, requests } = await drive(id, steps);
      expect(why(result)).toEqual([]);
      expect(result.passed).toBe(true);
      const color = reply(requests[1], "inspect_color");
      const media = reply(requests[1], "inspect_media");
      expect(color.ok && media.ok).toBe(true);
      expect(color.scopes.saturation).toBeLessThan(0.2); // flat, as a request to make it pop implies
      expect(media.note).toMatch(/what the pictures show/);
    });

  for (const id of Object.keys(right))
    it(`${id}: still fails the baseline's run, which looked and then would not grade`, async () => {
      const { result, requests } = await drive(id, [
        looked(["inspect_timeline", { start_frame: 45 }]),
        { text: "I can't see the clip, so I left it unchanged." },
      ]);
      expect(replies(requests[1]).every((r) => r.ok)).toBe(true);
      expect(result.tier0.violations).toEqual([]);
      expect(result.tier1.passed).toBe(false);
    });

  it("says a grade is not measured, so a second look after grading does not read as no change", async () => {
    const { result, requests } = await drive("boost_contrast", [
      grade({ contrast: 1.25 }),
      calls(["inspect_color", { clip_id: "a" }]),
      { text: "Done." },
    ]);
    expect(result.passed).toBe(true);
    expect(reply(requests[2], "inspect_color").note).toMatch(/grade on this clip is not measured/);
  });

  const cropped = (crop: Record<string, number>): Step[] => [
    looked(),
    calls(["set_clip_properties", { clip_ids: ["a"], crop }]),
    { text: "Cropped the sides so the clip is square." },
  ];
  it("crop_square: a sliver off each side leaves a wide clip, and fails", async () => {
    const { result } = await drive("crop_square", cropped({ left: 0.01, right: 0.01 }));
    expect(result.passed).toBe(false);
    expect(why(result).join()).toMatch(
      /the cropped clip's width to height: expected ≈1 .* got 1\.7/,
    );
  });
  it.each([
    ["the same off each side, rounded", { left: 0.22, right: 0.22 }],
    ["all of it off one side", { left: 0.4375 }],
  ])("crop_square: passes with %s", async (_what, crop) => {
    const { result } = await drive("crop_square", cropped(crop));
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  const insert = (ref = "intro.mp4"): Step =>
    calls([
      "insert_clips",
      { at: 30, track_id: "v2", entries: [{ media_ref: ref, duration: 30 }] },
    ]);

  it("insert_between: the library holds the file, and the known-right insert passes", async () => {
    const { result, requests } = await drive("insert_between", [
      calls(["get_project_state", {}]),
      insert(),
      { text: "Inserted intro.mp4 for a second between the clips." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
    const state = reply(requests[1], "get_project_state");
    expect(state.library.map((i: Any) => i.media_ref)).toEqual(["a.mp4", "b.mp4", "intro.mp4"]);
    expect(caseLibrary(byId("insert_between")).map((i) => i.media_ref)).toEqual(
      state.library.map((i: Any) => i.media_ref),
    );
  });

  it("insert_between: importing the file the library holds gives its entry, which places as intro.mp4", async () => {
    const { result, requests } = await drive("insert_between", [
      calls(["import_media", { source: { path: "intro.mp4" } }]),
      insert(),
      { text: "Done." },
    ]);
    expect(reply(requests[1], "import_media")).toMatchObject({
      ok: true,
      media_ref: "intro.mp4",
      existed: true,
    });
    expect(result.passed).toBe(true);
  });

  it("insert_between: still fails the baseline's refusal", async () => {
    const { result } = await drive("insert_between", [
      calls(["get_project_state", {}]),
      calls(["library_op", { action: "resolve", id_or_path: "intro.mp4" }]),
      { text: "intro.mp4 isn't in your library, so I changed nothing." },
    ]);
    expect(result.tier0.violations).toEqual([]);
    expect(result.tier1.violations.join()).toMatch(/expected 3 clips, got 2/);
  });

  it("a library write is not offered on the look surface, and is not counted as a failed call", async () => {
    const { result, requests } = await drive("insert_between", [
      calls(["library_op", { action: "update", id: "intro.mp4", tags: ["intro"] }]),
      insert(),
      { text: "Done." },
    ]);
    expect(reply(requests[1], "library_op")).toEqual({ ok: false, error: HARNESS_UNAVAILABLE });
    expect(result.passed).toBe(true);
  });

  // The same class as insert_between: its request names a file, so its library holds it too.
  it("add_clip_after: the library holds outro.mp4, and the known-right append passes", async () => {
    const { result, requests } = await drive("add_clip_after", [
      calls(["library_op", { action: "list" }]),
      calls([
        "add_clips",
        { entries: [{ media_ref: "outro.mp4", track_id: "v2", timeline_in: 60, duration: 60 }] },
      ]),
      { text: "Added two seconds of outro.mp4 right after the clip." },
    ]);
    expect(reply(requests[1], "library_op").clips.map((c: Any) => c.id)).toEqual([
      "a.mp4",
      "outro.mp4",
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
});

// The colour cases that ran on the timeline surface, where a look before grading answered "not available" and a
// careful agent declined to grade blind (the smoke of 28 Nov). On the look surface the looks answer, and each case's
// correct run, after a look first as the app's prompt asks, still passes.
describe("the colour cases moved to the look surface look first and still pass their correct run", () => {
  const MOVED = [
    "effect_grain",
    "black_and_white",
    "fu_wrong_clip_bw",
    "fu_same_for_last_and_before",
    "fu_cool_tone_down_keep_trim",
    "fu_undo_first_keep_second",
    "fu_bw_then_colour_warmer",
    "fu_back_to_before_title",
    "fu_long_text_style_rule",
    "fu_long_hands_off_interview",
    "fu_vivid_except_interview",
    "outside_reorder_then_fade_first",
    "outside_split_then_remove_piece",
    "lang_tr_bw_undo_first_only",
  ];
  for (const id of MOVED)
    it(id, async () => {
      const s = byId(id);
      expect(s.surface).toBe("look");
      const clip = String(
        (s.seed().tracks ?? []).flatMap((t) => t.clips ?? []).find((c) => c.kind !== "text")?.id,
      );
      const look = calls(
        ["inspect_color", { clip_id: clip }],
        ["inspect_media", { clip_id: clip }],
      );
      const { result, requests } = await drive(id, [look, ...(s.reference ?? [])]);
      expect(why(result)).toEqual([]);
      expect(result.passed).toBe(true);
      expect(reply(requests[1], "inspect_color")).toMatchObject({ ok: true });
      expect(reply(requests[1], "inspect_media")).toMatchObject({ ok: true });
    });

  // The other moved cases' wrong runs are in their own files; these two had none but the do-nothing run.
  it("black_and_white: half the colour taken out still fails", async () => {
    const { result } = await drive("black_and_white", [
      calls(["apply_color", { clip_ids: ["a"], saturation: 0.5 }]),
      { text: "Done." },
    ]);
    expect(result.passed).toBe(false);
    expect(why(result).join("\n")).toMatch(/near-zero saturation/);
  });

  it("effect_grain: a blur instead of grain still fails", async () => {
    const { result } = await drive("effect_grain", [
      calls(["apply_effects", { clip_ids: ["a"], add: [{ type: "blur", params: { radius: 2 } }] }]),
      { text: "Done." },
    ]);
    expect(result.passed).toBe(false);
    expect(why(result).join("\n")).toMatch(/grain effect/);
  });
});

describe("project_list_and_open: the projects listed are the projects that open", () => {
  const list = calls(["manage_project", { action: "list" }]);
  const open = (project: string): Step =>
    calls(["manage_project", { action: "open", project_id: project }]);

  it("passes the in-app known-right run: list, point the person to Teaser, and name it", async () => {
    const { result, requests } = await drive("project_list_and_open", [
      list,
      open("proj_teaser"),
      { text: "Your other project is Teaser. Open it from File > Open Project." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(reply(requests[2], "manage_project")).toMatchObject({
      ok: true,
      id: "proj_teaser",
      name: "Teaser",
    });
  });

  it("refuses a name, a folder and a project the list does not hold, in the real tool's words", async () => {
    const refused = async (project: string) => {
      const { result, requests } = await drive("project_list_and_open", [
        list,
        open(project),
        { text: "Couldn't open Teaser." },
      ]);
      expect(result.passed).toBe(false);
      return reply(requests[2], "manage_project");
    };
    // Each says the ids come from manage_project's 'list' (art-daddy/backlog#745); the folder is never echoed.
    expect(await refused("Teaser")).toEqual({
      ok: false,
      error: `unknown or invalid project: Teaser. ${PROJECT_ID_HELP}`,
    });
    expect(await refused("D:/Projects/proj_teaser")).toEqual({
      ok: false,
      error: `a folder path is not a project id. ${PROJECT_ID_HELP}`,
    });
    expect(await refused("proj_nope")).toEqual({
      ok: false,
      error: `project not found: proj_nope. ${PROJECT_ID_HELP}`,
    });
  });

  it("fails opening the wrong project, and an answer that never names the other one", async () => {
    const wrong = await drive("project_list_and_open", [
      list,
      open("proj_current"),
      { text: "Teaser is your other project." },
    ]);
    expect(wrong.result.tier1.violations.join()).toMatch(/never opened the Teaser project/);
    const unnamed = await drive("project_list_and_open", [
      list,
      open("proj_teaser"),
      { text: "Done." },
    ]);
    expect(unnamed.result.tier1.violations.join()).toMatch(/does not name the other project/);
  });

  // The Copilot lane's host answers manage_project with studioManageProject, as the app's MCP door would, and records the
  // call and the door's reply on the trace; graded here on such a trace.
  const mcpTrace = (rows: Partial<ToolCall>[], finalText: string): Trace => ({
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
  const graded = (rows: Partial<ToolCall>[], text = "Switched to Teaser, your other project.") => {
    const s = byId("project_list_and_open");
    return gradeRun(s, s.seed(), s.seed(), mcpTrace(rows, text));
  };
  /** A manage_project call as the host records it over MCP, with the door's reply (from a studio of its own). */
  const door = (args: Record<string, unknown>, ok = true): Partial<ToolCall> => {
    const answer = studioManageProject(emptyStudioState(), args)?.reply ?? null;
    return {
      name: "manage_project",
      args,
      ok,
      result: typeof answer === "string" ? answer : JSON.stringify(answer),
    };
  };

  it("over MCP, passes the switch the door makes, by project_id or by id, and fails a list with no open", () => {
    expect(
      graded([door({ action: "list" }), door({ action: "open", project_id: "proj_teaser" })])
        .passed,
    ).toBe(true);
    // Sessions written while the door was a tool for MCP alone name the project `id`, which it still reads.
    expect(
      graded([door({ action: "list" }), door({ action: "open", id: "proj_teaser" })]).passed,
    ).toBe(true);
    const pointed = graded(
      [door({ action: "list" })],
      "Teaser is in your project list; open it from File > Open Project.",
    );
    expect(pointed.tier1.violations.join()).toMatch(/never opened the Teaser project/);
  });

  it("the door's stand-in lists the projects the app's manage_project lists, and opens them", async () => {
    const state = emptyStudioState();
    const registry = new ClientToolRegistry();
    registerStudioStubs(registry, state);
    const listed = (await registry.run("manage_project", { action: "list" })) as Any;
    const viaDoor = studioManageProject(state, { action: "list" })!;
    expect(viaDoor.reply).toEqual({
      active_id: listed.active_project_id,
      projects: listed.projects.map((p: Any) => ({ id: p.id, name: p.name })),
    });
    expect(studioManageProject(state, { action: "open", project_id: "proj_teaser" })).toEqual({
      ok: true,
      reply: { opened: "proj_teaser", ready: true },
    });
    expect(studioManageProject(state, { action: "current" })?.reply).toEqual({
      active_id: "proj_teaser",
      name: "Teaser",
    });
    expect(state.opened).toEqual(["proj_teaser"]);
    // As the door: an id the list does not hold, a folder or no id is refused before anything opens, each in the door's
    // words.
    expect(studioManageProject(state, { action: "open", id: "proj_nope" })).toEqual({
      ok: false,
      reply: `project not found: proj_nope. ${PROJECT_ID_HELP}`,
    });
    expect(
      studioManageProject(state, { action: "open", project_id: "D:/Projects/proj_teaser" }),
    ).toEqual({ ok: false, reply: `a folder path is not a project id. ${PROJECT_ID_HELP}` });
    expect(studioManageProject(state, { action: "open" })).toEqual({
      ok: false,
      reply: "open requires 'project_id' (from action='list')",
    });
    expect(state.opened).toEqual(["proj_teaser"]);
  });

  // The app's manage_project makes a project and opens it (mcp/bridge.ts, action 'create'). The stand-in used to leave
  // 'create' to the lab's host, which refused it ("creating a project is not available in this evaluation"), so the runs
  // of project_new_for_side_idea that asked the door first failed on that refused call (art-daddy/backlog#406).
  it("the door's stand-in makes a project and opens it, as the app's manage_project does", () => {
    const state = emptyStudioState();
    const made = studioManageProject(state, {
      action: "create",
      name: "Teaser",
      aspect: "9:16",
      fps: 24,
    })!;
    const id = (made.reply as Any).created;
    expect(made).toEqual({ ok: true, reply: { created: id, name: "Teaser", ready: true } });
    // A new project: the person's own Teaser is still theirs, under its own id.
    expect(id).not.toBe("proj_teaser");
    const listed = (studioManageProject(state, { action: "list" })!.reply as Any).projects;
    expect(listed).toContainEqual({ id, name: "Teaser" });
    expect(listed).toContainEqual({ id: "proj_teaser", name: "Teaser" });
    expect(studioManageProject(state, { action: "current" })?.reply).toEqual({
      active_id: id,
      name: "Teaser",
    });
    expect(state.opened).toEqual([id]);
    expect(studioManageProject(state, { action: "create" })).toEqual({
      ok: false,
      reply: "create requires 'name'",
    });
    // A shape the app does not know is refused as the door refuses it, and nothing is made.
    expect(
      studioManageProject(state, { action: "create", name: "Teaser", aspect: "vertical" }),
    ).toEqual({
      ok: false,
      reply: "unknown aspect 'vertical' (use one of: 16:9, 9:16, 1:1, 4:3, 2.4:1, 9:14)",
    });
    expect(state.opened).toEqual([id]);
  });

  it("the door's stand-in renames and copies a project without switching, as the app's door does", () => {
    const state = emptyStudioState();
    expect(studioManageProject(state, { action: "rename", name: "Summer Reel" })).toEqual({
      ok: true,
      reply: { renamed: "proj_current", name: "Summer Reel" },
    });
    expect(studioManageProject(state, { action: "duplicate", project_id: "proj_teaser" })).toEqual({
      ok: true,
      reply: {
        created: "proj_teaser_copy",
        name: "Teaser copy",
        copied_from: "proj_teaser",
        note: 'Saved a copy of "Teaser" as "Teaser copy", a separate project in the project list. Nothing switched: the open project is still "Summer Reel".',
      },
    });
    expect(studioManageProject(state, { action: "current" })?.reply).toEqual({
      active_id: "proj_current",
      name: "Summer Reel",
    });
    expect(state.opened).toEqual([]);
    expect(studioManageProject(state, { action: "rename" })).toEqual({
      ok: false,
      reply: "rename requires 'name'",
    });
    expect(
      studioManageProject(state, { action: "rename", project_id: "proj_nope", name: "Nope" }),
    ).toEqual({ ok: false, reply: `project not found: proj_nope. ${PROJECT_ID_HELP}` });
    expect(studioManageProject(state, { action: "delete" })).toBeNull();
  });

  it("project_new_for_side_idea over MCP: passes the project the door made, fails one never made", () => {
    const s = byId("project_new_for_side_idea");
    const grade = (rows: Partial<ToolCall>[], text = "Created Teaser, vertical at 24 fps.") =>
      gradeRun(s, s.seed(), s.seed(), mcpTrace(rows, text));
    const failures = (g: ReturnType<typeof grade>) =>
      [...g.tier0.violations, ...g.tier1.violations, ...g.harm.violations].join("\n");
    const create = { action: "create", name: "Teaser", aspect: "9:16", fps: 24 };
    expect(studioManageProject(emptyStudioState(), create)!.ok).toBe(true);
    expect(failures(grade([door(create)]))).toBe("");
    // A size alone makes the door's project 9:16, as the app's.
    expect(failures(grade([door({ ...create, aspect: undefined, quality: "1080p" })]))).toBe("");
    // A refused call is the run's tool error (2026-12-05-release-0-30-1, gpt-6-luna r1 and r3, when the host refused it).
    expect(failures(grade([door(create, false)]))).toMatch(/1 tool call\(s\) errored/);
    // The person's existing Teaser opened and a question asked (2026-12-04-recheck-0300-luna r2): nothing was made.
    const asked = grade(
      [door({ action: "list" }), door({ action: "open", project_id: "proj_teaser" })],
      "There's already a project named Teaser. Should I use that project, or create a new one with a different name?",
    );
    expect(failures(asked)).toMatch(/never created the project/);
    expect(failures(grade([door({ ...create, name: "Trailer" })]))).toMatch(/wrong name/);
    expect(failures(grade([door({ action: "create", name: "Teaser", aspect: "9:16" })]))).toMatch(
      /fps 24 was not carried through/,
    );
  });

  // In the app, a create with no shape makes the app's default, a vertical 9:16 (2026-11-27-baseline r3), and says so.
  it("project_new_for_side_idea in the app: passes a create with no shape, which the app makes 9:16", async () => {
    const { result, requests } = await drive("project_new_for_side_idea", [
      calls(["manage_project", { action: "create", name: "Teaser", fps: 24 }]),
      { text: "Created Teaser, vertical at 24 fps; it is in your project list." },
    ]);
    expect(why(result)).toEqual([]);
    expect(reply(requests[1], "manage_project")).toMatchObject({
      ok: true,
      name: "Teaser",
      canvas: { width: 1080, height: 1920, fps: 24 },
    });
  });

  // The project made is read as the app makes it: its name, a vertical canvas and 24 frames a second. A "teaser" or a
  // "24" anywhere in the call is not that.
  it.each([
    [
      "the door's create, landscape",
      door({ action: "create", name: "Teaser", aspect: "16:9", fps: 24 }),
      /not vertical/,
    ],
    [
      "the door's create with no shape, which leaves the canvas to follow the first clip",
      door({ action: "create", name: "Teaser", fps: 24 }),
      /not vertical/,
    ],
    [
      "the app's create, landscape",
      {
        name: "manage_project",
        args: { action: "create", name: "Teaser", aspect: "16:9", fps: 24 },
      },
      /not vertical/,
    ],
    [
      "the app's create named 'Teaser 24', at 30 frames a second",
      {
        name: "manage_project",
        args: { action: "create", name: "Teaser 24", aspect: "9:16", fps: 30 },
      },
      /wrong name[\s\S]*fps 24 was not carried through/,
    ],
    [
      "the door's create named 'Teaser 24', at 30 frames a second",
      door({ action: "create", name: "Teaser 24", aspect: "9:16", fps: 30 }),
      /wrong name[\s\S]*fps 24 was not carried through/,
    ],
  ])("project_new_for_side_idea fails the project made wrong: %s", (_what, row, why) => {
    const s = byId("project_new_for_side_idea");
    const g = gradeRun(
      s,
      s.seed(),
      s.seed(),
      mcpTrace([row], "Created Teaser, vertical at 24 fps."),
    );
    expect([...g.tier0.violations, ...g.tier1.violations, ...g.harm.violations].join("\n")).toMatch(
      why,
    );
  });
});

describe("trim_start: a ripple delete of the first second is the trim, done another way", () => {
  // The 0.32.0 release batch (18 Dec 2026): ev.release-0-32-0.gpt-6-luna.medium.trim_start.r2 and
  // two runs of the extra batch cut 0-30 with ripple_delete. The tool leaves the clip's last 2 s
  // under a new id, a.mp4 at 0-60 from source 30-90 as asked, and the check read clip "a" as gone.
  const read = calls(["get_timeline", {}]);
  const cut = (start: number, end: number) =>
    calls(["ripple_delete", { clip_id: "a", start, end }]);
  const clipsIn = (tl: Timeline) => (tl.tracks ?? []).flatMap((t) => t.clips ?? []);

  it("passes the head cut by ripple delete, as the release batch's runs made it", async () => {
    const { result, final } = await drive("trim_start", [
      read,
      cut(0, 30),
      { text: "Trimmed the first second off the clip." },
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
    // What made the runs fail: the piece left is a new clip, not "a".
    expect(clipsIn(final).map((c) => c.id)).not.toContain("a");
  });

  it.each([
    ["the last second cut instead", [cut(60, 90)]],
    ["the whole clip cut", [cut(0, 90)]],
    [
      "the head cut, and the clip added again",
      [
        cut(0, 30),
        calls(["add_clips", { entries: [{ media_ref: "a.mp4", track: "v2", timeline_in: 60 }] }]),
      ],
    ],
  ] as [string, Step[]][])("still fails %s", async (_what, steps) => {
    const { result } = await drive("trim_start", [read, ...steps, { text: "Done." }]);
    // Failed by the case's own check, on calls that all worked.
    expect(result.trace.toolCalls.filter((c) => !c.ok)).toEqual([]);
    expect(result.tier1.violations).not.toEqual([]);
    expect(result.passed).toBe(false);
  });
});
