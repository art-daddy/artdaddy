import { join } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { HANG_TIMEOUT_MS, offThread } from "../test/busyPc";
import { OPTIONS, ROOT, trace, type EntryPoint, type Traced } from "../test/__framesTrace";

// The frame under the playhead has one rule, frameAtSeconds (./frames.ts): the frame the stage shows. Everything that
// turns the stage's time into a frame (the picture, the timeline's playhead line, the readout, the offline notice, the
// preview copy built first, an edit made at the playhead) must go through it. Before art-daddy/backlog#341 each
// rounded by hand, some with Math.floor, so a Pause between two frames could leave them naming different frames.
//
// The stage's time is followed with the type checker, not by the names one line happens to use: from the editor's
// playhead into variables and fields, renamed destructuring, a function's parameters and what it returns, and a
// component's props. A frame rate is followed the same way (canvasFps(...), a variable holding one, one over a frame's
// length). The stage's time multiplied by a frame rate, or divided by a frame's length, is reported anywhere but inside
// frameAtSeconds.
//
// ENTRY_POINTS names what the checker cannot follow: the preview worker receives the stage's time in a message, so the
// compositor's time parameter is named, and the test fails if it moves. Not followed either: React state set from the
// playhead, and a frame rate written as a bare number (t * 30).
//
// The trace, ENTRY_POINTS with it, is src/test/__framesTrace.ts. The app's runs on a thread of its own: building and
// checking a program of the whole app is one block of work that cannot wait in between, 16 to 84 s in the release
// lanes of 0.30.0 to 0.32.1 (234 s in one of 0.31.0's), and on the test's own thread a block of over a minute can fail
// the whole run (src/test/busyPc.ts says why).

/** The module the app's trace runs from. */
const TRACE = join(ROOT, "src", "test", "__framesTrace.ts");

/** A program of files that exist only here. They sit beside the app's sources, so they resolve its packages. */
function scratchProgram(files: Record<string, string>): ts.Program {
  const norm = (f: string) => {
    const p = f.split("\\").join("/");
    return ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase();
  };
  const byPath = new Map(
    Object.entries(files).map(([name, text]) => [norm(join(ROOT, name)), text]),
  );
  const host = ts.createCompilerHost(OPTIONS, true);
  const { getSourceFile, fileExists, readFile, directoryExists } = host;
  host.getSourceFile = (name, version, ...rest) => {
    const text = byPath.get(norm(name));
    return text === undefined
      ? getSourceFile.call(host, name, version, ...rest)
      : ts.createSourceFile(name, text, version, true);
  };
  host.fileExists = (name) => byPath.has(norm(name)) || fileExists.call(host, name);
  host.readFile = (name) => byPath.get(norm(name)) ?? readFile.call(host, name);
  // Module resolution looks for the folder before the file, and this one is not on disk.
  host.directoryExists = (dir) =>
    [...byPath.keys()].some((p) => p.startsWith(`${norm(dir)}/`)) ||
    (directoryExists?.call(host, dir) ?? true);
  return ts.createProgram(
    Object.keys(files).map((name) => join(ROOT, name)),
    OPTIONS,
    host,
  );
}

const DIR = "src/__guard__";

/** What the cases below import: the rule, canvasFps, and an editor store with a playhead. */
const STUBS: Record<string, string> = {
  [`${DIR}/frames.ts`]: `
export function canvasFps(timeline: { canvas?: { fps?: number } } | null | undefined): number {
  const fps = Number(timeline?.canvas?.fps);
  return fps > 0 ? fps : 30;
}
export function frameAtSeconds(seconds: number, fps: number): number {
  return Math.round(Math.max(0, seconds) * fps);
}
`,
  [`${DIR}/store.ts`]: `
export interface Timeline { canvas?: { fps?: number } }
export interface EditorState {
  playhead: number;
  timeline: Timeline | null;
  selection: string | null;
  splitClip(id: string, at: number): Promise<void>;
}
declare const state: EditorState;
export const useEditor = Object.assign(<T>(pick: (s: EditorState) => T): T => pick(state), {
  getState: (): EditorState => state,
});
`,
};

/** The hand-made conversions found in files that exist only here, by file: each conversion's expression. */
function conversionsIn(
  files: Record<string, string>,
  entries: readonly EntryPoint[] = [],
): Record<string, string[]> {
  const program = scratchProgram({ ...STUBS, ...files });
  // Guard the guard: a case that does not compile (an import not found, a wrong type) would be followed wrongly.
  const errors = program
    .getSourceFiles()
    .filter((f) => f.fileName.includes(`/${DIR}/`))
    .flatMap((f) => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)])
    .map((d) => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
  if (errors.length) throw new Error(`the cases do not compile:\n${errors.join("\n")}`);
  const out: Record<string, string[]> = {};
  for (const f of trace(program, entries).findings) {
    const [file, , ...rest] = f.split(":");
    (out[file] ??= []).push(rest.join(":").trim());
  }
  return out;
}

// Each conversion art-daddy/artdaddy#96 replaced, written exactly as it was before, with just enough around it for the
// time to arrive the way it did in the app.
const BEFORE: Record<string, { text: string; expected: string[] }> = {
  [`${DIR}/scene.ts`]: {
    text: `
import { canvasFps } from "./frames";
import type { Timeline } from "./store";
export function buildScene(timeline: Timeline, tSeconds: number): number {
  const fps = canvasFps(timeline);
  const tFrame = Math.round(tSeconds * fps);
  return tFrame;
}
`,
    expected: ["tSeconds * fps"],
  },
  [`${DIR}/proxyOrder.ts`]: {
    text: `
import { canvasFps } from "./frames";
import type { Timeline } from "./store";
/** The playhead (seconds) as the frame the timeline's own clock counts. */
export const frameAt = (timeline: Timeline | null | undefined, seconds: number): number =>
  Math.floor(Math.max(0, seconds) * (timeline ? canvasFps(timeline) : 30));
`,
    expected: ["Math.max(0, seconds) * (timeline ? canvasFps(timeline) : 30)"],
  },
  [`${DIR}/indexCoordinator.ts`]: {
    text: `
import { frameAt } from "./proxyOrder";
import type { Timeline } from "./store";
export class IndexCoordinator {
  focused = -1;
  focus(timeline: Timeline | null | undefined, playheadSeconds: number): void {
    this.focused = frameAt(timeline, playheadSeconds);
  }
}
`,
    expected: [],
  },
  [`${DIR}/StagePanel.tsx`]: {
    text: `
import { useEditor } from "./store";
declare function offlineUnderPlayhead(timeline: unknown, frame: number, offline: readonly string[]): string[];
function PreparingPill({ frame }: { frame: number }) {
  return <i>{frame}</i>;
}
export function StagePanel({ mediaOffline }: { mediaOffline: string[] }) {
  const timeline = useEditor((s) => s.timeline);
  const playhead = useEditor((s) => s.playhead);
  const fps = Number(timeline?.canvas?.fps) || 30;
  const offlineHere = offlineUnderPlayhead(timeline, Math.floor(playhead * fps), mediaOffline);
  return (
    <div title={offlineHere.join(", ")}>
      <PreparingPill frame={Math.floor(playhead * fps)} />
    </div>
  );
}
`,
    expected: ["playhead * fps", "playhead * fps"],
  },
  [`${DIR}/TimelineEditor.tsx`]: {
    text: `
import { useEditor } from "./store";
export function TimelineEditor({ splitClip }: { splitClip: (id: string, at: number) => void }) {
  const playhead = useEditor((s) => s.playhead);
  const fps = Number(useEditor((s) => s.timeline)?.canvas?.fps) || 30;
  const playheadFrame = Math.round(playhead * fps);
  const onSplit = (sel: string) => {
    const st = useEditor.getState();
    void splitClip(sel, Math.round(st.playhead * fps));
  };
  return <div data-frame={playheadFrame} onClick={() => onSplit("c1")} />;
}
`,
    expected: ["playhead * fps", "st.playhead * fps"],
  },
  [`${DIR}/StageOverlay.ts`]: {
    text: `
import { useEditor } from "./store";
export function stageFrame(): number {
  const playhead = useEditor((s) => s.playhead);
  const fps = Number(useEditor((s) => s.timeline)?.canvas?.fps) || 30;
  const frame = Math.round(playhead * fps);
  return frame;
}
`,
    expected: ["playhead * fps"],
  },
  [`${DIR}/Inspector.ts`]: {
    text: `
import { useEditor } from "./store";
export function relFrameOf(canvas: { fps?: number }, clip: { timeline_in?: number; timeline_out?: number }): number {
  const playhead = useEditor((s) => s.playhead);
  const fps = Number(canvas.fps) || 30;
  const tin = Number(clip.timeline_in) || 0;
  const dur = Math.max(0, (Number(clip.timeline_out) || 0) - tin);
  const relFrame = Math.min(Math.max(0, Math.round(playhead * fps) - tin), dur);
  return relFrame;
}
`,
    expected: ["playhead * fps"],
  },
  [`${DIR}/MenuBar.ts`]: {
    text: `
import { useEditor } from "./store";
export const splitAtPlayhead = () => {
  const s = useEditor.getState();
  if (!s.selection) return;
  const fps = Number(s.timeline?.canvas?.fps) || 30;
  void s.splitClip(s.selection, Math.round(s.playhead * fps));
};
`,
    expected: ["s.playhead * fps"],
  },
  [`${DIR}/editorCommands.ts`]: {
    text: `
import { useEditor } from "./store";
export function trimAt(): number {
  const { timeline, playhead } = useEditor.getState();
  const fps = Number(timeline?.canvas?.fps) || 30;
  const at = Math.round(playhead * fps);
  return at;
}
export function pasteAt(atFrame?: number): number {
  const { timeline, playhead } = useEditor.getState();
  const fps = Number(timeline?.canvas?.fps) || 30;
  const at = atFrame ?? Math.round(playhead * fps);
  return at;
}
`,
    expected: ["playhead * fps", "playhead * fps"],
  },
  [`${DIR}/editor.ts`]: {
    text: `
import { canvasFps } from "./frames";
import type { EditorState } from "./store";
export function pushEditorSnapshot(s: EditorState): { playheadFrame: number | null } {
  const fps = s.timeline ? canvasFps(s.timeline) : 30;
  return {
    playheadFrame: s.timeline ? Math.max(0, Math.round(s.playhead * fps)) : null,
  };
}
`,
    expected: ["s.playhead * fps"],
  },
  [`${DIR}/ChatView.ts`]: {
    text: `
import { useEditor } from "./store";
export const openPicker = () => {
  const ed = useEditor.getState();
  const fps = Number(ed.timeline?.canvas?.fps) || 30;
  return {
    playheadFrame: ed.timeline ? Math.max(0, Math.round(ed.playhead * fps)) : null,
  };
};
`,
    expected: ["ed.playhead * fps"],
  },
};

// The same mistake by other roads: the stage's time or the frame rate under another name, a frame's length, a
// helper's parameters, a field, a getter, a component's props.
const OTHER_ROADS: Record<string, { text: string; expected: string[] }> = {
  [`${DIR}/aliases.ts`]: {
    text: `
import { canvasFps } from "./frames";
import { useEditor } from "./store";

const toFrame = (sec: number, perSecond: number): number => Math.round(sec * perSecond);

export class Clock {
  private at = 0;
  hold(time: number): void {
    this.at = time;
  }
  frame(fps: number): number {
    return Math.round(this.at * fps);
  }
}

function playheadNow(): number {
  return useEditor.getState().playhead;
}

export function aliases(clock: Clock): number[] {
  const t = useEditor.getState().playhead;
  const { playhead: held } = useEditor.getState();
  const picked = useEditor((s) => s.playhead);
  const timeline = useEditor.getState().timeline;
  const rate = canvasFps(timeline);
  const frameDuration = 1 / rate;
  clock.hold(t);
  return [
    Math.round(t * rate),
    Math.floor(held * canvasFps(timeline)),
    Math.round(picked / frameDuration),
    Math.round(playheadNow() / (1 / rate)),
    toFrame(t, rate),
  ];
}
`,
    expected: [
      "sec * perSecond",
      "this.at * fps",
      "t * rate",
      "held * canvasFps(timeline)",
      "picked / frameDuration",
      "playheadNow() / (1 / rate)",
    ],
  },
  [`${DIR}/Readout.tsx`]: {
    text: `
import { useEditor } from "./store";
function Readout({ time, rate }: { time: number; rate: number }) {
  return <span>{Math.floor(time * rate)}</span>;
}
function Label(props: { at: number; fps: number }) {
  return <b>{Math.round(props.at * props.fps)}</b>;
}
export function Stage() {
  const playhead = useEditor((s) => s.playhead);
  const fps = 30;
  return (
    <>
      <Readout time={playhead} rate={fps} />
      <Label at={playhead} fps={fps} />
    </>
  );
}
`,
    expected: ["time * rate", "props.at * props.fps"],
  },
};

// The right way, and the conversions that are not of the stage's time: none of these is reported.
const RIGHT_WAY = `
import { frameAtSeconds } from "./frames";
import { useEditor } from "./store";
export function rightWay(fps: number, clipSeconds: number, timelineIn: number): number[] {
  const playhead = useEditor.getState().playhead;
  const frame = frameAtSeconds(playhead, fps);
  const playheadFrame = frameAtSeconds(useEditor.getState().playhead, fps);
  return [
    frame,
    frame / fps,
    playheadFrame / fps,
    Math.round(clipSeconds * fps),
    (timelineIn + 3) / fps,
    Math.round(playhead * 2),
    frameAtSeconds(playhead + 1 / fps, fps),
  ];
}
`;

const texts = (cases: Record<string, { text: string }>) =>
  Object.fromEntries(Object.entries(cases).map(([file, c]) => [file, c.text]));
const expected = (cases: Record<string, { expected: string[] }>) =>
  Object.fromEntries(
    Object.entries(cases)
      .filter(([, c]) => c.expected.length)
      .map(([file, c]) => [file, c.expected]),
  );

describe("the frame under the playhead", () => {
  it(
    "is worked out only by frameAtSeconds, everywhere the stage's time goes in the app",
    async () => {
      const { findings, carriers, missing } = await offThread<Traced>(TRACE, "traceApp");
      expect(
        missing,
        "an entry point moved: update ENTRY_POINTS (src/test/__framesTrace.ts)",
      ).toEqual([]);
      // Guard the guard: the stage's time must be followed to the places that turn it into frames, or an empty list
      // below would prove nothing.
      expect(carriers).toEqual(
        expect.arrayContaining([
          "src/preview/scene.ts:buildScene(tSeconds)",
          "src/store/proxyOrder.ts:frameAt(seconds)",
          "src/components/PreviewCanvas.tsx:PreviewCanvas(time)",
        ]),
      );
      expect(findings, "take the frame from frameAtSeconds (src/timeline/frames.ts)").toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );

  it("finds each conversion art-daddy/artdaddy#96 replaced, written as it was before", () => {
    const found = conversionsIn(texts(BEFORE), [
      { file: `${DIR}/scene.ts`, fn: "buildScene", param: 1 },
    ]);
    expect(found).toEqual(expected(BEFORE));
  }, 120_000);

  it("finds the same mistake by other roads: aliases, a helper, a field, a getter, props, a frame's length", () => {
    expect(conversionsIn(texts(OTHER_ROADS))).toEqual(expected(OTHER_ROADS));
  }, 120_000);

  it("does not report the right way, or a conversion of anything but the stage's time", () => {
    expect(conversionsIn({ [`${DIR}/rightWay.ts`]: RIGHT_WAY })).toEqual({});
  }, 120_000);
});
