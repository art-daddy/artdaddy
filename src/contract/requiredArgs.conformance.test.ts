// Every argument a tool refuses a call without is marked `required` in the schema the model is given
// (art-daddy/backlog#363). set_transition listed `kind` and `duration` inside `transition_in` without marking
// either required, while the tool refused a transition without them ("transition_in needs a non-empty kind and
// duration > 0"): gpt-6-luna left `duration` out in 1 to 3% of its calls and lost a turn to the refusal each
// time, and in the app's strict mode an optional field is one the model may send as null. The schema is what
// the model reads, so an argument the tool cannot do without must say so there.
//
// The walk: every tool of the catalog the client can run here (no vendor, no network, no real media) gets a
// minimal valid call through the registry, the agent's door, on a seeded project. Each argument of that call,
// at any depth, is then taken out in turn and the call made again on a fresh project. A refusal means the tool
// needs that argument, so the schema must list it in `required` at its level, unless the argument is one of
// several the tool takes in its place (EITHER: "media_ref and/or clip_id", "any property to set"), which a JSON
// schema cannot mark: then the call with the stand-in in its place must be accepted, so the pair is real.
// Every other tool is named in NOT_WALKED with why it cannot run here, so a new tool has to be classified.
import { afterEach, describe, expect, it } from "vitest";

import { toolsForSurface, type ParamSchema, type RawTool } from ".";
import { resetTestDocuments, seededCtx, videoRunner } from "../test/timelineKit";
import { applyOp } from "../timeline/engine";
import { createToolRegistry } from "../tools";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Args = Record<string, unknown>;

afterEach(resetTestDocuments);

/** The ids of the seeded project: two video clips side by side on the video track, an empty second video
 *  track, and a title on a text track. */
interface Seeded {
  a: string;
  b: string;
  title: string;
  video: string;
  video2: string;
  text: string;
}

interface Call {
  /** Calls made first, on the same project, so the walked call has something to act on. */
  before?: (ids: Seeded) => Array<[string, Args]>;
  args: (ids: Seeded) => Args;
}

/** A minimal valid call of each tool the client can run here: nothing in it the tool could do without, except
 *  where an argument is the only way to say what the call is for. */
const CALLS: Record<string, Call> = {
  add_clips: { args: () => ({ entries: [{ media_ref: "c.mp4", timeline_in: 120 }] }) },
  add_text_clips: {
    args: () => ({ entries: [{ timeline_in: 60, duration: 30, content: [{ text: "Bye" }] }] }),
  },
  add_track: { args: () => ({ kind: "audio" }) },
  apply_color: { args: ({ a }) => ({ clip_ids: [a], brightness: 0.1 }) },
  apply_effects: { args: ({ a }) => ({ clip_ids: [a], add: [{ type: "blur" }] }) },
  get_project_state: { args: () => ({}) },
  get_timeline: { args: () => ({}) },
  insert_clips: { args: () => ({ at: 60, entries: [{ media_ref: "c.mp4" }] }) },
  library_op: { args: () => ({ action: "list" }) },
  link_clips: { args: ({ a, b }) => ({ clip_ids: [a, b] }) },
  list_models: { args: () => ({}) },
  manage_exports: { args: () => ({}) },
  move_clips: { args: ({ a }) => ({ moves: [{ clip_id: a, to_timeline_in: 300 }] }) },
  redo: { before: () => [["undo", {}]], args: () => ({}) },
  remove_clips: { args: ({ b }) => ({ clip_ids: [b] }) },
  remove_tracks: { args: ({ text }) => ({ track_ids: [text] }) },
  ripple_delete: { args: ({ video }) => ({ track_id: video, ranges: [{ start: 60, end: 90 }] }) },
  set_clip_properties: { args: ({ a }) => ({ clip_ids: [a], opacity: 0.5 }) },
  set_keyframes: {
    args: ({ a }) => ({
      clip_id: a,
      property: "opacity",
      keyframes: [
        { t: 0, v: 1 },
        { t: 30, v: 0 },
      ],
    }),
  },
  set_project_settings: { args: () => ({ fps: 25 }) },
  set_track: { args: ({ video }) => ({ track_id: video, mute: true }) },
  set_tracks: { args: ({ video }) => ({ tracks: [{ track_id: video, hidden: true }] }) },
  set_transition: {
    args: ({ b }) => ({ clip_id: b, transition_in: { kind: "crossfade", duration: 10 } }),
  },
  split_clips: { args: ({ a }) => ({ splits: [{ clip_id: a, at: 30 }] }) },
  undo: { args: () => ({}) },
  unlink_clips: {
    before: ({ a, b }) => [["link_clips", { clip_ids: [a, b] }]],
    args: ({ a }) => ({ clip_ids: [a] }),
  },
  update_text: { args: ({ title }) => ({ clip_ids: [title], content: [{ text: "Hi" }] }) },
};

/** Arguments the tool takes one of several of, by the level they sit at ("tool" or "tool.param[]"): each maps to
 *  what may stand in its place, and the walk checks that the call with the stand-in is accepted, so the pair is
 *  real and the argument is not one the tool always needs. */
const EITHER: Record<string, Record<string, (ids: Seeded) => Args>> = {
  // "each entry needs 'timeline_out' or 'duration'"
  "add_text_clips.entries[]": { duration: () => ({ timeline_out: 90 }) },
  // "pass 'add' and/or 'remove'"
  apply_effects: { add: () => ({ remove: ["blur"] }) },
  // "needs to_timeline_in and/or to_track"
  "move_clips.moves[]": { to_timeline_in: ({ video2 }) => ({ to_track: video2 }) },
  // "Provide track_id or clip_id"; the cut window is a ranges list or a single start+end pair
  ripple_delete: {
    track_id: ({ b }) => ({ clip_id: b }),
    ranges: () => ({ start: 60, end: 90 }),
  },
  // "pass at least one property to set"
  set_clip_properties: { opacity: () => ({ volume: 0.5 }) },
  // "pass at least one of: fps, width+height, aspect_ratio, quality"
  set_project_settings: { fps: () => ({ size: { aspect_ratio: "1:1" } }) },
  // "pass clip_ids[] or caption_group"; "pass at least one of content, style, transform, animation, rotate"
  update_text: {
    clip_ids: () => ({ caption_group: "captions_1" }),
    content: () => ({ style: { color: "#ff0000" } }),
  },
};

/** Tools this walk cannot run, and why. Their arguments are not checked here. */
const NOT_WALKED: Record<string, string> = {
  add_captions:
    "makes captions from speech (the transcription engine) or an imported subtitle file",
  crop_image: "reads and writes a picture with the real ffmpeg",
  download_video: "needs the network",
  duplicate_project: "works on the app's list of projects, not one open project",
  export: "renders with the real ffmpeg through the export queue",
  generate_image: "a paid vendor call",
  generate_music: "a paid vendor call",
  generate_video: "a paid vendor call",
  generate_voiceover: "a paid vendor call",
  get_page_image: "needs the network",
  get_transcript: "reads speech with the transcription engine",
  import_media: "links or copies a real file and probes it with ffprobe",
  inspect_color: "reads frames with the real ffmpeg",
  inspect_media: "reads frames, loudness and speech with the real ffmpeg",
  inspect_timeline: "renders frames with the real ffmpeg",
  list_projects: "works on the app's list of projects, not one open project",
  manage_project: "MCP only: the MCP door answers it, not the registry",
  new_project: "works on the app's list of projects, not one open project",
  open_project: "works on the app's list of projects, not one open project",
  pack_project: "writes a project bundle with the real file system",
  read_file: "reads a file or folder on the person's computer",
  rename_project: "works on the app's list of projects, not one open project",
  run_ffmpeg: "runs the real ffmpeg",
  video_ask: "a paid vendor call",
  video_find_moment: "a paid vendor call",
  video_get_metadata: "needs the network",
  web_search: "needs the network",
  youtube_search: "needs the network",
};

/** The path of an argument in a call, and the schema it is checked against. */
interface Slot {
  /** "tool.entries[].media_ref" */
  path: string;
  /** The level the argument sits at: "tool" or "tool.entries[]" */
  level: string;
  key: string;
  /** The call without this argument. */
  without: Args;
  /** The call with `stand` in its place (EITHER). */
  instead: (stand: Args) => Args;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Every argument of `args`, at any depth: an object's keys, and the keys of the first object in an array. */
function slots(tool: string, args: Args): Slot[] {
  const out: Slot[] = [];
  const walk = (node: Args, level: string, edit: (copy: Args) => Args): void => {
    for (const [key, value] of Object.entries(node)) {
      out.push({
        path: `${level}.${key}`,
        level,
        key,
        without: (() => {
          const copy = clone(args);
          const at = edit(copy);
          delete at[key];
          return copy;
        })(),
        instead: (stand) => {
          const copy = clone(args);
          const at = edit(copy);
          delete at[key];
          Object.assign(at, clone(stand));
          return copy;
        },
      });
      const deeper = Array.isArray(value) ? value[0] : value;
      if (deeper && typeof deeper === "object" && !Array.isArray(deeper)) {
        const next = Array.isArray(value) ? `${level}.${key}[]` : `${level}.${key}`;
        walk(deeper as Args, next, (copy) => {
          const parent = edit(copy)[key] as Any;
          return (Array.isArray(parent) ? parent[0] : parent) as Args;
        });
      }
    }
  };
  walk(args, tool, (copy) => copy);
  return out;
}

/** The schema at a level ("tool", "tool.entries[]", "tool.transition_in"). */
function schemaAt(tool: RawTool, level: string): ParamSchema | undefined {
  let schema: ParamSchema | undefined = tool.parameters;
  for (const part of level.split(".").slice(1)) {
    const name = part.replace(/\[\]$/, "");
    schema = schema?.properties?.[name];
    if (part.endsWith("[]")) schema = schema?.items;
  }
  return schema;
}

async function project(): Promise<{
  run: (name: string, args: Args) => Promise<Any>;
  ids: Seeded;
}> {
  const { ctx, store } = await seededCtx(videoRunner);
  const registry = createToolRegistry(() => ctx);
  const run = (name: string, args: Args): Promise<Any> => registry.run(name, args) as Promise<Any>;
  const placed = await run("add_clips", {
    entries: [
      { media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 },
      { media_ref: "b.mp4", timeline_in: 60, timeline_out: 120 },
    ],
  });
  expect(placed.ok, JSON.stringify(placed)).toBe(true);
  const titled = await run("add_text_clips", {
    entries: [{ timeline_in: 0, duration: 30, content: [{ text: "Hello" }] }],
  });
  expect(titled.ok, JSON.stringify(titled)).toBe(true);
  const added = await run("add_track", { kind: "video" });
  expect(added.ok, JSON.stringify(added)).toBe(true);
  // The title is a caption of a group, as add_captions leaves its clips, so update_text can be given the group.
  await applyOp(store, "caption group", (tl) => {
    for (const t of tl.tracks)
      for (const c of t.clips ?? []) if (c.kind === "text") c.caption_group = "captions_1";
  });
  const read = await run("get_timeline", {});
  const tracks = read.timeline.tracks as Array<{ id: string; kind: string; clips: Any[] }>;
  const clipOf = (ref: string): string =>
    tracks.flatMap((t) => t.clips).find((c) => c.media_ref === ref)?.id;
  const video = tracks.filter((t) => t.kind === "video");
  return {
    run,
    ids: {
      a: clipOf("a.mp4"),
      b: clipOf("b.mp4"),
      title: tracks.find((t) => t.kind === "text")!.clips[0].id,
      video: video.find((t) => t.clips.length)!.id,
      video2: video.find((t) => !t.clips.length)!.id,
      text: tracks.find((t) => t.kind === "text")!.id,
    },
  };
}

/** Run `tool` once on a fresh project with the args `make` builds from its ids. */
async function attempt(tool: string, make: (ids: Seeded) => Args): Promise<Any> {
  const { run, ids } = await project();
  for (const [name, args] of CALLS[tool].before?.(ids) ?? []) {
    const done = await run(name, args);
    expect(done.ok, `${tool}: its setup call ${name} ${JSON.stringify(done)}`).toBe(true);
  }
  return run(tool, make(ids));
}

/** Everything wrong with one tool's schema against its own refusals; empty when it holds. */
async function violations(tool: RawTool): Promise<string[]> {
  const call = CALLS[tool.name];
  const whole = await attempt(tool.name, call.args);
  if (whole.ok === false) return [`${tool.name}: its valid call was refused: ${whole.error}`];
  const { ids } = await project();
  const found: string[] = [];
  for (const slot of slots(tool.name, call.args(ids))) {
    const pick = (make: (s: Slot) => Args) => (fresh: Seeded) =>
      make(slots(tool.name, call.args(fresh)).find((s) => s.path === slot.path)!);
    const r = await attempt(
      tool.name,
      pick((s) => s.without),
    );
    if (r.ok !== false) continue;
    const stand = EITHER[slot.level]?.[slot.key];
    if (stand) {
      const declared = Object.keys(schemaAt(tool, slot.level)?.properties ?? {});
      const strange = Object.keys(stand(ids)).filter((key) => !declared.includes(key));
      if (strange.length)
        found.push(
          `${slot.path}: its stand-in names ${strange.join(", ")}, which ${slot.level} does not declare`,
        );
      const swapped = await attempt(tool.name, (fresh) =>
        slots(tool.name, call.args(fresh))
          .find((s) => s.path === slot.path)!
          .instead(stand(fresh)),
      );
      if (swapped.ok === false)
        found.push(
          `${slot.path}: refused without it, and with ${JSON.stringify(stand(ids))} in its place too: ${swapped.error}`,
        );
      continue;
    }
    const required = schemaAt(tool, slot.level)?.required ?? [];
    if (!required.includes(slot.key))
      found.push(`${slot.path}: refused without it ("${r.error}") but not marked required`);
  }
  return found;
}

const offered = (): RawTool[] => [
  ...new Map(
    [...toolsForSurface("app"), ...toolsForSurface("mcp")].map((t) => [t.name, t]),
  ).values(),
];

describe("every argument a tool refuses a call without is marked required", () => {
  it("classifies every tool of the catalog: walked here, or not walked and why", () => {
    const names = offered()
      .map((t) => t.name)
      .sort();
    const classified = [...Object.keys(CALLS), ...Object.keys(NOT_WALKED)].sort();
    expect(classified).toEqual(names);
    expect(Object.keys(CALLS).filter((n) => n in NOT_WALKED)).toEqual([]);
  });

  it.each(Object.keys(CALLS).sort())("%s", async (name) => {
    const tool = offered().find((t) => t.name === name)!;
    const found = await violations(tool);
    expect(found, `\n${found.join("\n")}`).toEqual([]);
  });
});
