// "Clip and project differ" is asked once per project (art-daddy/backlog#1231), followed through what a person really does: place,
// remove, undo, close, open again, start another project, change their mind in the Inspector. The doors are the real ones (the
// editor's commands, the assistant's tools, the question's host, the setting), on a disk held in memory, and what is checked is what
// the person ends up with: whether they were asked, the shape of their project, what they were told, and that every clip landed.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectDisk } from "../test/projectDisk";
import { makeRunner, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import type { ClientToolContext } from "../tools/context";
import { beginProjectClose } from "../tools/coordinator";
import { ProjectStoreAccess } from "../tools/store";
import { clearClipShapeCache } from "../timeline/canvasAuto";
import type { CanvasChoice } from "../timeline/canvasQuestion";
import { doRedo, doUndo, loadTimeline } from "../timeline/engine";
import type { Canvas } from "../timeline/model";
import {
  addClipsTool,
  clearDurationCache,
  clearHasAudioCache,
  clearHasVideoCache,
} from "../timeline/placement";
import {
  answerCanvasQuestion,
  mountCanvasQuestionBox,
  useCanvasQuestion,
} from "./canvasQuestionHost";
import { useCanvasSetting } from "./canvasSetting";
import { makeEditorCommands } from "./editorCommands";
import { useProjectNotice } from "./projectNotice";

interface File {
  kind: "video" | "image" | "audio";
  w: number;
  h: number;
  fps: number;
}
/** Every video is 10 s long. */
const FILES: Record<string, File> = {
  "wide.mp4": { kind: "video", w: 1920, h: 1080, fps: 24 },
  "tall.mp4": { kind: "video", w: 1080, h: 1920, fps: 30 },
  "uhd.mp4": { kind: "video", w: 3840, h: 2160, fps: 60 },
  "land.jpg": { kind: "image", w: 1920, h: 1080, fps: 25 },
  "port.jpg": { kind: "image", w: 1080, h: 1920, fps: 25 },
  "square.jpg": { kind: "image", w: 1200, h: 1200, fps: 25 },
};
/** The one file here that no video lane takes. */
const SONG: File = { kind: "audio", w: 0, h: 0, fps: 0 };
const fileOf = (path: string): File | undefined => {
  const name = path.split("/").pop() ?? "";
  return name === "song.mp3" ? SONG : FILES[name];
};

/** ffprobe and ffmpeg, for those files. Any other file is not there. */
const runner = makeRunner((program, args) => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  if (program !== "ffprobe") return ok("");
  const f = fileOf(args[args.length - 1]);
  if (!f) return { code: 1, stdout: "", stderr: "No such file or directory" };
  const rate = `${f.fps}/1`;
  if (args.includes("-show_streams"))
    return ok(
      JSON.stringify({
        format: { format_name: f.kind === "image" ? "png_pipe" : "mov,mp4", duration: "10" },
        streams: [
          {
            codec_type: "video",
            width: f.w,
            height: f.h,
            r_frame_rate: rate,
            avg_frame_rate: rate,
          },
        ],
      }),
    );
  if (args.some((a) => a.includes("frame_side_data"))) return ok('{"frames":[{}]}');
  if (args.includes("-select_streams"))
    return ok(args[args.indexOf("-select_streams") + 1] === "v" ? "1" : "");
  return ok(args.some((a) => a.includes("format=duration")) ? "10" : "");
});

const PORTRAIT: Canvas = { width: 1080, height: 1920, fps: 30 };
const WIDE: Canvas = { width: 1920, height: 1080, fps: 24 };
const SQUARE: Canvas = { width: 1080, height: 1080, fps: 30 };

interface Answer {
  change: boolean;
  /** "Don't ask again" is ticked. */
  remember?: boolean;
}
const KEEP: Answer = { change: false };
const CHANGE: Answer = { change: true };

/** A moment in a drop that takes time: a file is measured, or something is read from the project's folder. */
type Moment = "the size" | "the length" | "timeline.json" | "project.json";
const MEASURES: Partial<Record<Moment, (args: readonly string[]) => boolean>> = {
  "the size": (args) => args.includes("-show_streams"),
  "the length": (args) => args.some((a) => a.includes("format=duration")),
};

const DATA = "C:/data/ArtDaddy";

/** One computer: its projects, the one that is open, and the person at it. */
class Desk {
  readonly disk = new ProjectDisk();
  /** What the person answers when they are asked. Null: there is no box on screen to ask them in. */
  answer: Answer | null = KEEP;
  private questions: string[] = [];
  private readonly made: string[] = [];
  private readonly state: {
    store: ProjectStoreAccess | null;
    timeline: Awaited<ReturnType<typeof loadTimeline>> | null;
  } = { store: null, timeline: null };
  private doc: ReturnType<typeof registerTestDocument> | null = null;
  /** ffprobe and ffmpeg, as the editor reaches them. */
  runner = runner;
  readonly person = makeEditorCommands(
    () => this.state as never,
    vi.fn() as never,
    () => this.runner,
  );
  private removeBox: (() => void) | null = null;
  private readonly unsubscribe = useCanvasQuestion.subscribe(({ open }) => {
    if (!open) return;
    this.questions.push(open.title);
    const answer = this.answer;
    if (answer && this.answersByItself)
      queueMicrotask(() => answerCanvasQuestion(open.id, answer.change, answer.remember === true));
  });
  /** False: the box stays up until the test does something about it. */
  answersByItself = true;

  constructor() {
    // The files are on this computer, so what the app has once read of one it knows.
    for (const name of Object.keys(FILES)) this.disk.put(name, name);
  }

  get id(): string {
    return this.made[this.at];
  }
  get projects(): number {
    return this.made.length;
  }
  get store(): ProjectStoreAccess {
    if (!this.state.store) throw new Error("no project is open");
    return this.state.store;
  }
  /** The assistant, at work in the open project. */
  get assistant(): ClientToolContext {
    const ctx = { store: this.store, runner: this.runner, origin: { executionId: "turn-1" } };
    return ctx as unknown as ClientToolContext;
  }
  private at = -1;

  private dir(id = this.id): string {
    return `${DATA}/projects/${id}`;
  }

  /** A new project, open: with a shape somebody chose, or "Auto". */
  async create(canvas: Canvas, how: "chosen" | "Auto" = "chosen"): Promise<void> {
    await this.close();
    const id = `proj_${this.made.length + 1}`;
    this.made.push(id);
    const say = (name: string, value: unknown) =>
      this.disk.put(`${this.dir(id)}/internals/${name}`, JSON.stringify(value));
    say("project.json", { id, name: `Project ${id}`, schemaVersion: 1, settings: { canvas } });
    say("timeline.json", {
      units: "frames",
      canvas,
      tracks: [
        { id: "v1", kind: "video", z: 1, clips: [] },
        { id: "a1", kind: "audio", z: 0, clips: [] },
      ],
      ...(how === "Auto" ? { canvas_auto: true } : {}),
    });
    await this.open(this.made.length - 1);
  }

  async open(at: number): Promise<void> {
    await this.close();
    this.at = at;
    this.disk.put(
      `${DATA}/projects.json`,
      JSON.stringify({
        version: 1,
        activeProjectId: this.id,
        projects: this.made.map((id) => ({ id, name: `Project ${id}`, path: this.dir(id) })),
      }),
    );
    this.doc = registerTestDocument(this.dir());
    expect(await this.doc.open()).toBe("loaded");
    this.state.store = new ProjectStoreAccess(this.dir(), this.disk);
    await this.refresh();
  }

  /** Close the open project, as leaving it does: what runs for it ends, it is saved, and the editor lets it go. */
  async close(): Promise<void> {
    if (!this.doc) return;
    expect(await this.doc.close()).toEqual({ ok: true });
    await beginProjectClose(this.dir());
    this.state.store = null;
    this.state.timeline = null;
    this.doc = null;
    await resetTestDocuments();
  }
  async reopen(): Promise<void> {
    await this.open(this.at);
  }
  /** The person leaves the project, it cannot be saved, and they choose to keep editing. */
  async failToClose(): Promise<void> {
    const doc = this.doc!;
    vi.spyOn(doc.autosave, "flush").mockRejectedValueOnce(new Error("the disk is full"));
    expect(await doc.close()).toEqual({ ok: false });
    doc.cancelClose();
  }

  /** The app stands still the next time it comes to `moment`, or the `moment`th time it reads a file: `there` settles when it has,
   *  and `go` lets it go on. */
  hold(moment: Moment | number): { there: Promise<void>; go: () => void } {
    let arrive = (): void => {};
    let go = (): void => {};
    const there = new Promise<void>((resolve) => (arrive = resolve));
    const gone = new Promise<void>((resolve) => (go = resolve));
    let passed = false;
    const stop = async (here: boolean): Promise<void> => {
      if (!here || passed) return;
      passed = true;
      arrive();
      await gone;
    };
    let reads = 0;
    const measures = typeof moment === "number" ? () => ++reads === moment : MEASURES[moment];
    if (measures)
      this.runner = {
        run: async (program, args) => {
          await stop(measures(args));
          return runner.run(program, args);
        },
      };
    else {
      const read = this.disk.readTextFile.bind(this.disk);
      this.disk.readTextFile = async (path) => {
        await stop(path.endsWith(`/${moment}`));
        return read(path);
      };
    }
    return { there, go };
  }

  private async refresh(): Promise<void> {
    if (this.state.store) this.state.timeline = await loadTimeline(this.state.store);
  }
  private clips() {
    return (this.state.timeline?.tracks ?? []).flatMap((t) => t.clips ?? []);
  }
  async look(): Promise<{ canvas: Canvas; auto: boolean; clips: number }> {
    await this.refresh();
    return {
      canvas: { ...this.state.timeline!.canvas },
      auto: this.state.timeline!.canvas_auto === true,
      clips: this.clips().length,
    };
  }

  /** The person drops `sources` at the end of the timeline: how often they were asked, what they were told, and the shape after. */
  async place(...sources: string[]): Promise<{ asked: number; told: string | null; now: Canvas }> {
    return this.placing(sources.length, async (end) => {
      await this.person.addClips(sources, "v1", end);
    });
  }
  /** The same for the assistant, in the app. */
  async agentPlaces(source: string): Promise<{
    asked: number;
    told: string | null;
    now: Canvas;
    note: unknown;
  }> {
    let note: unknown;
    const seen = await this.placing(1, async (end) => {
      const entries = [{ media_ref: source, timeline_in: end }];
      const r = await addClipsTool({ entries }, this.assistant);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      note = (r as { canvas_note?: unknown }).canvas_note;
    });
    return { ...seen, note };
  }
  private async placing(count: number, place: (end: number) => Promise<void>) {
    const before = await this.look();
    const end = Math.max(0, ...this.clips().map((c) => Number(c.timeline_out)));
    this.questions = [];
    useProjectNotice.getState().clear();
    this.removeBox = this.answer ? mountCanvasQuestionBox() : null;
    try {
      await place(end);
    } finally {
      this.removeBox?.();
    }
    const after = await this.look();
    expect(after.clips - before.clips, "every clip lands").toBe(count);
    expect(useProjectNotice.getState().message).toBeNull();
    return {
      asked: this.questions.length,
      told: useProjectNotice.getState().passing,
      now: after.canvas,
    };
  }

  /** The person removes every clip. */
  async clear(): Promise<void> {
    await this.refresh();
    await this.person.deleteClips(this.clips().map((c) => String(c.id)));
    expect((await this.look()).clips).toBe(0);
  }
  async undo(): Promise<void> {
    await doUndo(this.store);
  }
  async redo(): Promise<void> {
    await doRedo(this.store);
  }

  async savedText(): Promise<string> {
    return this.disk.readTextFile(`${this.dir()}/internals/project.json`);
  }
  async saved(): Promise<Record<string, unknown>> {
    return JSON.parse(await this.savedText());
  }
  /** What is in the open project's project.json is no longer what the app wrote. */
  async damage(text: string): Promise<void> {
    this.disk.put(`${this.dir()}/internals/project.json`, text);
  }

  async leave(): Promise<void> {
    this.unsubscribe();
    await this.close();
  }
}

const pick = (choice: CanvasChoice) => useCanvasSetting.getState().pick(choice);

/** The two ways a person puts media on a lane of the open project. */
const DOORS: Array<[string, (sources: string[], lane: string) => Promise<void>]> = [
  ["dragged from the library", (sources, lane) => desk.person.addClip(sources[0], lane, 0)],
  ["dropped as files", (sources, lane) => desk.person.addClips(sources, lane, 0)],
];
/** The open project, whole: its timeline, and its project.json as it is saved. */
const projectNow = async () => ({
  timeline: await loadTimeline(desk.store),
  saved: await desk.savedText(),
});
/** The question, once it is up. */
const questionUp = () =>
  vi.waitFor(() => {
    const { open } = useCanvasQuestion.getState();
    expect(open).not.toBeNull();
    return open!;
  });

/** `drop` comes to nothing: nobody is asked, the project is as it was, and the person is told nothing but `refusal`. */
async function expectNothing(
  label: string,
  drop: () => Promise<unknown>,
  refusal: unknown = null,
): Promise<void> {
  const before = await projectNow();
  const asked: string[] = [];
  const off = useCanvasQuestion.subscribe(({ open }) => open && asked.push(open.title));
  const removeBox = mountCanvasQuestionBox();
  await drop();
  removeBox();
  off();
  const { message, passing } = useProjectNotice.getState();
  expect
    .soft({ asked, message, passing, ...(await projectNow()) }, label)
    .toEqual({ asked: [], message: refusal, passing: null, ...before });
  useProjectNotice.getState().clear();
}

let desk: Desk;
function fresh(): Desk {
  useCanvasSetting.setState({ setting: { choice: "ask", since: 0 } });
  useProjectNotice.getState().clear();
  return new Desk();
}
/** Nothing has been read of any file yet. */
function forgetFiles(): void {
  clearClipShapeCache();
  clearDurationCache();
  clearHasAudioCache();
  clearHasVideoCache();
}
beforeEach(() => {
  forgetFiles();
  desk = fresh();
});
afterEach(async () => {
  await desk.leave();
  await resetTestDocuments();
  useProjectNotice.getState().clear();
});

describe("the question comes once in a project", () => {
  it.each([
    ["Keep Current", KEEP, PORTRAIT],
    ["Change to Match", CHANGE, WIDE],
  ])(
    "%s: not again after removing the clip, Undo, Redo, or closing and opening the project",
    async (_name, answer, shape) => {
      desk.answer = answer;
      await desk.create(PORTRAIT);
      expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: shape });

      const silent = { asked: 0, told: null, now: shape };
      await desk.clear();
      expect(await desk.place("uhd.mp4"), "removed and added again").toEqual(silent);
      await desk.undo();
      expect(await desk.place("uhd.mp4"), "after Undo").toEqual(silent);
      await desk.undo();
      await desk.redo();
      await desk.clear();
      expect(await desk.place("uhd.mp4"), "after Redo").toEqual(silent);
      await desk.clear();
      await desk.reopen();
      expect(await desk.place("uhd.mp4"), "opened again").toEqual(silent);
    },
  );

  it("Undo of everything, the change of shape included, does not bring it back either", async () => {
    desk.answer = CHANGE;
    await desk.create(PORTRAIT);
    await desk.place("wide.mp4");
    for (let i = 0; i < 4; i++) await desk.undo();
    expect(await desk.look()).toMatchObject({ canvas: PORTRAIT, clips: 0 });
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: PORTRAIT });
  });

  it("pictures and clips share the one question; an Auto project still follows its first clip after it, silently, and is then a shape somebody chose", async () => {
    await desk.create(PORTRAIT, "Auto");
    expect(await desk.place("land.jpg")).toEqual({ asked: 1, told: null, now: PORTRAIT });
    await desk.clear();
    expect(await desk.place("square.jpg")).toEqual({ asked: 0, told: null, now: PORTRAIT });
    await desk.clear();
    await desk.reopen();
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: WIDE });
    await desk.clear();
    expect(await desk.place("tall.mp4")).toEqual({ asked: 0, told: null, now: WIDE });
  });

  it("another project is asked on its own", async () => {
    await desk.create(PORTRAIT);
    await desk.place("wide.mp4");
    desk.answer = CHANGE;
    await desk.create(PORTRAIT);
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: WIDE });
  });

  it("a question nobody could be shown changes nothing, and the next clip asks it", async () => {
    await desk.create(PORTRAIT);
    desk.answer = null;
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: PORTRAIT });
    await desk.clear();
    desk.answer = CHANGE;
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: WIDE });
  });

  it("two drops at once are one question, and both clips land", async () => {
    await desk.create(PORTRAIT);
    const box = mountCanvasQuestionBox();
    const asked: string[] = [];
    const off = useCanvasQuestion.subscribe(({ open }) => open && asked.push(open.message));
    await Promise.all([
      desk.person.addClip("wide.mp4", "v1", 0),
      desk.person.addClip("uhd.mp4", "v1", 600),
    ]);
    off();
    box();
    expect(asked).toHaveLength(1);
    expect(await desk.look()).toEqual({ canvas: PORTRAIT, auto: false, clips: 2 });
  });
});

describe("'Don't ask again'", () => {
  it("with Keep Current: no project is asked any more, old or new, and each keeps its shape", async () => {
    await desk.create(SQUARE); // made before, never asked
    await desk.create(PORTRAIT);
    desk.answer = { change: false, remember: true };
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: PORTRAIT });

    await desk.open(0);
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: SQUARE });
    await desk.create(PORTRAIT);
    expect(await desk.place("uhd.mp4")).toEqual({ asked: 0, told: null, now: PORTRAIT });
    await desk.create(PORTRAIT, "Auto");
    expect(await desk.place("land.jpg")).toEqual({ asked: 0, told: null, now: PORTRAIT });
  });

  it("with Change to Match: nobody is asked any more, the project is changed, and the person is told what to", async () => {
    await desk.create(SQUARE);
    await desk.create(PORTRAIT);
    desk.answer = { change: true, remember: true };
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: WIDE });

    const told = "Project changed to 1920x1080 at 24 fps to match the clip.";
    await desk.open(0);
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told, now: WIDE });
    await desk.create(PORTRAIT);
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told, now: WIDE });
    // Also in a project that was asked before, and for pictures, which have no frame rate of their own.
    await desk.clear();
    expect(await desk.place("tall.mp4")).toEqual({
      asked: 0,
      told: "Project changed to 1080x1920 at 30 fps to match the clip.",
      now: PORTRAIT,
    });
    for (const [pictures, match] of [
      [["land.jpg"], "picture"],
      [["land.jpg", "land.jpg"], "pictures"],
    ] as const) {
      await desk.create(PORTRAIT, "Auto");
      expect(await desk.place(...pictures)).toEqual({
        asked: 0,
        told: `Project changed to 1920x1080 at 30 fps to match the ${match}.`,
        now: { ...WIDE, fps: 30 },
      });
    }
  });

  it("with either: an Auto project follows its first clip, silently, as before", async () => {
    for (const choice of ["change", "keep"] as const) {
      pick(choice);
      await desk.create(PORTRAIT, "Auto");
      expect(await desk.place("wide.mp4"), choice).toEqual({ asked: 0, told: null, now: WIDE });
    }
  });
});

describe("the setting in the Inspector", () => {
  it("'Ask me' brings the question back in every project, the ones already asked included, once each", async () => {
    for (let i = 0; i < 2; i++) {
      await desk.create(PORTRAIT);
      await desk.place("wide.mp4");
      await desk.clear();
    }
    pick("ask"); // it says "Ask me" already: picked again, it still means every project
    for (const at of [0, 1]) {
      await desk.open(at);
      expect(await desk.place("wide.mp4")).toMatchObject({ asked: 1 });
      await desk.clear();
      expect(await desk.place("wide.mp4")).toMatchObject({ asked: 0 });
      await desk.clear();
    }
    pick("keep");
    expect(await desk.place("wide.mp4")).toMatchObject({ asked: 0 });
    await desk.clear();
    pick("ask");
    expect(await desk.place("wide.mp4")).toMatchObject({ asked: 1 });
  });
});

describe("a project that is not as it was when the question is answered", () => {
  it("closed: the question goes with it, nothing is changed or placed, and it counts as not asked", async () => {
    await desk.create(PORTRAIT);
    desk.answersByItself = false;
    const box = mountCanvasQuestionBox();
    const dropped = desk.person.addClip("wide.mp4", "v1", 0);
    await vi.waitFor(() => expect(useCanvasQuestion.getState().open).not.toBeNull());
    const second = desk.person.addClip("uhd.mp4", "v1", 0); // waits for the first one's answer
    const closing = desk.close();
    const late = desk.person.addClip("uhd.mp4", "v1", 0);
    await vi.waitFor(() => expect(useCanvasQuestion.getState().open).toBeNull());
    await Promise.all([dropped, second, late, closing]);
    box();
    expect(useCanvasQuestion.getState().open).toBeNull();

    desk.answersByItself = true;
    desk.answer = CHANGE;
    await desk.open(0);
    expect(await desk.look()).toEqual({ canvas: PORTRAIT, auto: false, clips: 0 });
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: WIDE });
  });

  it.each(["ask", "change"] as const)(
    "closed while the clip was still being measured, with the setting at '%s': nothing is asked, said, changed or placed",
    async (choice) => {
      pick(choice);
      await desk.create(PORTRAIT);
      const box = mountCanvasQuestionBox();
      const asked = vi.fn();
      const off = useCanvasQuestion.subscribe(asked);
      let closing: Promise<void> | undefined;
      desk.runner = {
        run: async (program, args) => {
          closing ??= desk.close();
          return runner.run(program, args);
        },
      };
      await desk.person.addClips(["wide.mp4"], "v1", 0);
      await closing;
      off();
      box();
      expect(asked).not.toHaveBeenCalled();
      expect(useProjectNotice.getState()).toMatchObject({ message: null, passing: null });

      desk.runner = runner;
      await desk.open(0);
      expect(await desk.look()).toEqual({ canvas: PORTRAIT, auto: false, clips: 0 });
      expect(await desk.saved()).not.toHaveProperty("canvas_question");
    },
  );

  it("given a clip by the assistant meanwhile: it keeps its shape, and it was asked", async () => {
    await desk.create(PORTRAIT);
    desk.answersByItself = false;
    const box = mountCanvasQuestionBox();
    const dropped = desk.person.addClip("wide.mp4", "v1", 600);
    await vi.waitFor(() => expect(useCanvasQuestion.getState().open).not.toBeNull());
    await desk.agentPlaces("tall.mp4");
    answerCanvasQuestion(useCanvasQuestion.getState().open!.id, true, false);
    await dropped;
    box();
    expect(await desk.look()).toEqual({ canvas: PORTRAIT, auto: false, clips: 2 });
    desk.answersByItself = true;
    await desk.clear();
    expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: PORTRAIT });
  });
});

describe("a project that was closed before a drop on it was finished", () => {
  // What the drop was about to do, the project, the setting, what is dropped, the answer, and the moment the project is closed in:
  // the first such moment of the drop, or the first one after the answer.
  it.each<[string, "chosen" | "Auto", CanvasChoice, string, Answer | null, Moment]>([
    ["change it, as the setting says", "chosen", "change", "wide.mp4", null, "the size"],
    ["change it for a picture", "Auto", "change", "land.jpg", null, "the size"],
    ["give it its first video's shape", "Auto", "ask", "wide.mp4", null, "the size"],
    ["end Auto for a video that fits", "Auto", "ask", "tall.mp4", null, "the size"],
    ["change it after a yes", "chosen", "ask", "wide.mp4", CHANGE, "timeline.json"],
    ["save the shape a yes gave it", "chosen", "ask", "wide.mp4", CHANGE, "project.json"],
    ["note that it was asked", "chosen", "ask", "wide.mp4", KEEP, "project.json"],
  ])("does not %s when it is open again", async (_what, how, choice, source, answer, moment) => {
    pick(choice);
    await desk.create(PORTRAIT, how);
    desk.answersByItself = false;
    const removeBox = mountCanvasQuestionBox();
    let held = answer ? null : desk.hold(moment);
    const dropped = desk.person.addClips([source], "v1", 0);
    if (answer) {
      const { id } = await questionUp();
      held = desk.hold(moment);
      answerCanvasQuestion(id, answer.change, false);
    }
    await held!.there;
    await desk.reopen();
    await expectNothing("open again", async () => {
      held!.go();
      await dropped;
    });
    removeBox();
  });

  it.each(DOORS)("does not get the clip when it is open again: %s", async (_door, drop) => {
    await desk.create(PORTRAIT);
    await desk.place("tall.mp4");
    const held = desk.hold("the length");
    const dropped = drop(["uhd.mp4"], "v1");
    await held.there;
    await desk.reopen();
    await expectNothing("open again", async () => {
      held.go();
      await dropped;
    });
  });

  it.each<[string, "chosen" | "Auto", CanvasChoice]>([
    ["does not change", "chosen", "change"],
    ["does not take its first video's shape", "Auto", "ask"],
  ])(
    "%s either when it could not be saved and the person keeps editing it",
    async (_what, how, choice) => {
      pick(choice);
      await desk.create(PORTRAIT, how);
      const held = desk.hold("the size");
      const dropped = desk.person.addClip("wide.mp4", "v1", 0);
      await held.there;
      await desk.failToClose();
      await expectNothing("still open", async () => {
        held.go();
        await dropped;
      });
    },
  );

  it("and is not written to when it stays closed", async () => {
    await desk.create(PORTRAIT);
    desk.answersByItself = false;
    const removeBox = mountCanvasQuestionBox();
    const dropped = desk.person.addClip("wide.mp4", "v1", 0);
    const { id } = await questionUp();
    const held = desk.hold("project.json");
    answerCanvasQuestion(id, false, false);
    await held.there;
    await desk.close();
    const closed = await desk.savedText();
    held.go();
    await dropped;
    removeBox();
    expect(await desk.savedText()).toBe(closed);
  });
});

describe("a clip that cannot land", () => {
  const LANES = [
    ["an audio lane", "a1"],
    ["a locked lane", "v1"],
  ];
  it.each(
    DOORS.flatMap(([door, drop]) => LANES.map(([name, id]) => [door, name, id, drop] as const)),
  )(
    "%s, onto %s: nothing is asked, changed, noted or said, whatever the setting and the project",
    async (_door, _lane, lane, drop) => {
      for (const choice of ["ask", "change", "keep"] as const)
        for (const [how, source] of [
          ["chosen", "wide.mp4"],
          ["Auto", "wide.mp4"],
          ["Auto", "tall.mp4"],
          ["Auto", "land.jpg"],
        ] as const) {
          pick(choice);
          await desk.create(PORTRAIT, how);
          if (lane === "v1") await desk.person.setTrack("v1", { locked: true });
          desk.answer = CHANGE;
          await expectNothing(`${choice}, ${how}, ${source}`, () => drop([source], lane));
        }
    },
  );

  it("one file in a drop that has no place there is enough: none lands, and only its own refusal is said", async () => {
    await desk.create(PORTRAIT);
    await expectNothing("a song", () => desk.person.addClips(["wide.mp4", "song.mp3"], "v1", 0));
    await expectNothing(
      "a file that is gone",
      () => desk.person.addClips(["wide.mp4", "gone.mp4"], "v1", 0),
      expect.stringMatching(/^Couldn't add those 2 files to the timeline: .*gone\.mp4/),
    );
  });

  it.each([
    ["clip", "chosen", "wide.mp4"],
    ["picture", "Auto", "land.jpg"],
  ] as const)(
    "a lane that is locked while the %s is being measured is a locked lane",
    async (_what, how, source) => {
      await desk.create(PORTRAIT, how);
      const held = desk.hold("the size");
      const dropped = desk.person.addClip(source, "v1", 0);
      await held.there;
      await desk.person.setTrack("v1", { locked: true });
      await expectNothing("locked", async () => {
        held.go();
        await dropped;
      });
    },
  );

  it("nor after a yes, when the assistant locked the lane meanwhile; the next clip that can land asks again", async () => {
    await desk.create(PORTRAIT);
    desk.answersByItself = false;
    const removeBox = mountCanvasQuestionBox();
    const dropped = desk.person.addClip("wide.mp4", "v1", 0);
    const { id } = await questionUp();
    await desk.person.setTrack("v1", { locked: true });
    await expectNothing("locked", async () => {
      answerCanvasQuestion(id, true, false);
      await dropped;
    });
    removeBox();
    await desk.person.setTrack("v1", { locked: false });
    desk.answersByItself = true;
    desk.answer = CHANGE;
    expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: WIDE });
  });
});

describe("a project that changes while the files of a drop are still being read", () => {
  type Place = (sources: string[], lane: string) => Promise<unknown>;
  const byAssistant: Place = async (sources) => {
    const entries = sources.map((media_ref) => ({ media_ref, timeline_in: 900 }));
    return (await addClipsTool({ entries }, desk.assistant)).canvas_note;
  };
  const MEANWHILE: Array<[string, () => Promise<unknown>]> = [
    [
      "the person picks a size",
      () => desk.person.setCanvas({ width: 1440, height: 1080, fps: 60 }),
    ],
    ["the lane is locked", () => desk.person.setTrack("v1", { locked: true })],
    ["the lane is unlocked", () => desk.person.setTrack("v1", { locked: false })],
    ["the assistant places a clip", () => byAssistant(["tall.mp4"], "v1")],
    // Unlike a video it leaves an Auto project Auto.
    ["the assistant places a picture", () => byAssistant(["land.jpg"], "v1")],
  ];
  /** The project, the setting, the person's answer, and what is dropped. */
  type Drop = ["chosen" | "Auto", CanvasChoice, Answer, string[]];
  const DROPS: Drop[] = [
    ["Auto", "ask", KEEP, ["wide.mp4", "uhd.mp4"]],
    ["Auto", "change", KEEP, ["tall.mp4", "wide.mp4"]],
    ["Auto", "ask", CHANGE, ["land.jpg"]],
    ["chosen", "change", KEEP, ["wide.mp4", "uhd.mp4"]],
    ["chosen", "ask", CHANGE, ["wide.mp4"]],
    ["chosen", "ask", KEEP, ["wide.mp4"]],
  ];

  /** What `drop` leaves in a new project and with the person when `what` happens once the app comes to `at`, or before the drop when
   *  there is no `at`. Null when the app never came to it. */
  async function outcome(
    place: Place,
    [how, choice, answer, sources]: Drop,
    [name, what]: (typeof MEANWHILE)[number],
    at?: Moment | number,
  ) {
    await desk.leave();
    desk = fresh();
    forgetFiles();
    useCanvasSetting.setState({ setting: { choice, since: 0 } });
    desk.answer = answer;
    await desk.create(PORTRAIT, how);
    if (name === "the lane is unlocked") await desk.person.setTrack("v1", { locked: true });
    const asked: string[] = [];
    const off = useCanvasQuestion.subscribe(({ open }) => open && asked.push(open.message));
    const removeBox = mountCanvasQuestionBox();
    if (!at) await what();
    const held = at ? desk.hold(at) : null;
    const placed = place(sources, "v1");
    const came =
      held && (await Promise.race([held.there.then(() => true), placed.then(() => false)]));
    if (came) await what();
    held?.go();
    const note = await placed;
    removeBox();
    off();
    if (held && !came) return null;
    const { canvas, canvas_auto, tracks } = await loadTimeline(desk.store);
    const { settings, canvas_question } = await desk.saved();
    const { message, passing } = useProjectNotice.getState();
    return {
      told: { asked, note, message, passing },
      project: { canvas, canvas_auto, settings, canvas_question },
      clips: tracks.flatMap((t) =>
        (t.clips ?? []).map((c) => [t.id, c.timeline_in, c.timeline_out]),
      ),
    };
  }

  it.each(
    DOORS.flatMap(([door, drop]) => MEANWHILE.map((what) => [door, what[0], drop, what] as const)),
  )(
    "%s: %s, and the drop goes as if that had come first, whichever reading it comes in",
    async (door, name, drop, what) => {
      for (const one of DROPS) {
        const first = await outcome(drop, one, what);
        const own = door === "dropped as files" ? one[3].length : 1;
        const others = name.startsWith("the assistant places") ? 1 : 0;
        expect(first!.clips, JSON.stringify(one)).toHaveLength(
          name === "the lane is locked" ? 0 : own + others,
        );
        let readings = 0;
        for (;;) {
          const now = await outcome(drop, one, what, readings + 1);
          if (!now) break;
          readings++;
          expect.soft(now, `${JSON.stringify(one)}: reading ${readings}`).toEqual(first);
        }
        expect(readings).toBeGreaterThan(0);
      }
    },
  );

  it("the assistant's own clip: the person picks a size, which stays, and the assistant is told so", async () => {
    for (const [source, seconds] of [
      ["wide.mp4", 10],
      ["tall.mp4", 10],
      ["land.jpg", 5],
    ] as const) {
      const one: Drop = ["Auto", "ask", KEEP, [source]];
      const first = await outcome(byAssistant, one, MEANWHILE[0]);
      expect(first, source).toMatchObject({
        project: { canvas: { width: 1440, height: 1080, fps: 60 } },
        clips: [["v1", 900, 900 + 60 * seconds]],
      });
      expect.soft(await outcome(byAssistant, one, MEANWHILE[0], "the size"), source).toEqual(first);
    }
  });
});

describe("a project whose project.json cannot be read", () => {
  it("is asked as if it never was, once until it closes, and the file is left as it is", async () => {
    await desk.create(PORTRAIT);
    const damaged = '{"id": "proj_1", "name": "Hol';
    await desk.damage(damaged);
    for (let i = 0; i < 2; i++) {
      expect(await desk.place("wide.mp4")).toEqual({ asked: 1, told: null, now: PORTRAIT });
      await desk.clear();
      expect(await desk.place("wide.mp4")).toEqual({ asked: 0, told: null, now: PORTRAIT });
      await desk.clear();
      await desk.reopen();
    }
    expect(await desk.savedText()).toBe(damaged);
  });
});

describe("the assistant", () => {
  it("does the same and says the same whatever the person's setting is and whether they were asked", async () => {
    const seen = new Map<string, unknown>();
    for (const choice of ["ask", "keep", "change"] as const)
      for (const asked of [false, true])
        for (const how of ["chosen", "Auto"] as const)
          for (const source of ["wide.mp4", "land.jpg"]) {
            pick("ask");
            await desk.create(PORTRAIT, how);
            if (asked) {
              // Asked about pictures in an Auto project and about a clip in the other; kept both times.
              expect(await desk.place(how === "Auto" ? "square.jpg" : "uhd.mp4")).toMatchObject({
                asked: 1,
              });
              await desk.clear();
            }
            pick(choice);
            if (choice === "ask" && asked)
              useCanvasSetting.setState({ setting: { choice, since: 0 } });
            const mark = (await desk.saved()).canvas_question;
            const out = await desk.agentPlaces(source);
            expect(out).toMatchObject({ asked: 0, told: null });
            expect((await desk.saved()).canvas_question).toEqual(mark);
            const kind = `${how} ${source}`;
            if (!seen.has(kind)) seen.set(kind, out);
            expect(out, `${choice}, asked ${asked}: ${kind}`).toEqual(seen.get(kind));
          }
    // And it is still the assistant of before: told about a shape somebody chose, which it never changes.
    expect(seen.get("chosen wide.mp4")).toMatchObject({
      now: PORTRAIT,
      note: expect.stringContaining("1080x1920"),
    });
    expect(seen.get("Auto wide.mp4")).toMatchObject({ now: { ...WIDE, fps: 30 } });
  });
});

// --- any order of anything ---------------------------------------------------------------------------

const answers = fc.oneof(
  { weight: 6, arbitrary: fc.record({ change: fc.boolean(), remember: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant(null) },
);
const steps = fc.array(
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        do: fc.constant("place" as const),
        sources: fc.array(fc.constantFrom(...Object.keys(FILES)), { minLength: 1, maxLength: 2 }),
        answer: answers,
      }),
    },
    { weight: 4, arbitrary: fc.record({ do: fc.constant("clear" as const) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("undo" as const) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("redo" as const) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("reopen" as const) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("switch" as const), to: fc.nat(9) }) },
    {
      weight: 2,
      arbitrary: fc.record({
        do: fc.constant("create" as const),
        canvas: fc.constantFrom(PORTRAIT, WIDE, SQUARE),
        how: fc.constantFrom("chosen" as const, "Auto" as const),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        do: fc.constant("agent" as const),
        source: fc.constantFrom(...Object.keys(FILES)),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        do: fc.constant("pick" as const),
        choice: fc.constantFrom<CanvasChoice>("ask", "change", "keep"),
      }),
    },
  ),
  { minLength: 1, maxLength: 16 },
);

const shapeOf = (w: number, h: number) => (w > h ? "wide" : w < h ? "tall" : "square");

/** What a batch wants of a project: its first video's size and rate, or its pictures' shape when they agree on one. */
function wanted(sources: readonly string[], now: Canvas): { video: boolean; canvas: Canvas } {
  const video = sources.map((s) => FILES[s]).find((f) => f.kind === "video");
  if (video) return { video: true, canvas: { width: video.w, height: video.h, fps: video.fps } };
  const shapes = new Set(sources.map((s) => shapeOf(FILES[s].w, FILES[s].h)));
  const shape = shapes.size === 1 ? [...shapes][0] : shapeOf(now.width, now.height);
  if (shape === shapeOf(now.width, now.height)) return { video: false, canvas: now };
  const size = { wide: [1920, 1080], tall: [1080, 1920], square: [1080, 1080] }[shape];
  return { video: false, canvas: { width: size[0], height: size[1], fps: now.fps } };
}

describe("whatever a person does, in any order", () => {
  it("property: asked once per project and never while the setting answers; kept means kept; every clip lands", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (run) => {
        await desk.leave();
        desk = fresh();
        await desk.create(PORTRAIT);
        let choice: CanvasChoice = "ask";
        const answered = new Set<string>();
        for (const step of run) {
          const label = JSON.stringify(step);
          if (step.do === "create") await desk.create(step.canvas, step.how);
          else if (step.do === "switch") await desk.open(step.to % desk.projects);
          else if (step.do === "pick") {
            pick(step.choice);
            choice = step.choice;
            if (choice === "ask") answered.clear();
          } else if (step.do === "agent") {
            const before = await desk.look();
            const want = wanted([step.source], before.canvas);
            const out = await desk.agentPlaces(step.source);
            const follows = before.auto && before.clips === 0 && want.video;
            expect(out, label).toMatchObject({
              asked: 0,
              told: null,
              now: follows ? { ...want.canvas, fps: before.canvas.fps } : before.canvas,
            });
          } else if (step.do === "place") {
            const before = await desk.look();
            const want = wanted(step.sources, before.canvas);
            const fits = JSON.stringify(want.canvas) === JSON.stringify(before.canvas);
            // When the app asked before this rule: an empty timeline, and a clip that differs from a chosen shape or pictures
            // that differ from a shape nobody chose.
            const due = before.clips === 0 && !fits && before.auto !== want.video;
            const follows = before.clips === 0 && before.auto && want.video;
            const settled = answered.has(desk.id);

            desk.answer = step.answer;
            const out = await desk.place(...step.sources);

            const asked = due && choice === "ask" && !settled && step.answer !== null;
            const changed =
              (asked && step.answer?.change === true) || (due && choice === "change") || follows;
            expect(out, label).toEqual({
              asked: asked ? 1 : 0,
              told:
                due && choice === "change" ? expect.stringMatching(/^Project changed to /) : null,
              now: changed ? want.canvas : before.canvas,
            });
            if (asked) {
              answered.add(desk.id);
              if (step.answer?.remember) choice = step.answer.change ? "change" : "keep";
            }
          } else await desk[step.do]();
        }
        // The projects are whole: a question never costs one its name or its id.
        for (let at = 0; at < desk.projects; at++) {
          await desk.open(at);
          expect(await desk.saved()).toMatchObject({
            id: desk.id,
            name: `Project ${desk.id}`,
            schemaVersion: 1,
          });
        }
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
