import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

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

type Kind = "time" | "rate" | "step";
const KINDS: Kind[] = ["time", "rate", "step"];

/** Names that hold the stage's time (the editor's playhead, in seconds), a frame rate, or a frame's length. */
const NAMED: Record<Kind, RegExp> = {
  time: /^playhead(Seconds)?$/i,
  rate: /fps|frame_?rate/i,
  step: /^(frame_?dur(ation)?|frame_?length|seconds_?per_?frame|spf)$/i,
};

/** The one place the stage's time may become a frame. */
const RULE = "frameAtSeconds";

/** Calls that hand a value straight back: Math.max(0, t) is still the stage's time. */
const PASS_THROUGH = /^(Math\.(max|min|abs|round|floor|ceil|trunc)|Number|parseFloat)$/;

interface EntryPoint {
  file: string;
  fn: string;
  param: number;
}

/** Where the stage's time arrives in a way no call from the playhead shows. */
const ENTRY_POINTS: EntryPoint[] = [
  // The preview worker hands the compositor the stage's time in a message (src/preview/protocol.ts).
  { file: "src/preview/scene.ts", fn: "buildScene", param: 1 },
];

interface Traced {
  /** "file:line: expression" for each hand-made conversion. */
  findings: string[];
  /** "file:function(parameter)" for each parameter found to carry the stage's time. */
  carriers: string[];
  /** The entry points that were not found. */
  missing: string[];
}

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  types: [],
  strict: true,
  skipLibCheck: true,
  noEmit: true,
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|e2e)\.tsx?$/.test(name) && !name.startsWith("__"))
      out.push(p);
  }
  return out;
}

/** The name a function is called by: its own, or the variable, property or field it is assigned to. */
function nameOf(fn: ts.Node): string {
  if (
    (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isMethodSignature(fn)) &&
    fn.name
  )
    return fn.name.getText();
  const p = fn.parent;
  if (
    p &&
    (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) &&
    (p.initializer as ts.Node | undefined) === fn
  )
    return p.name.getText();
  return "";
}

const hasBody = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionLike(n) && "body" in n && n.body !== undefined;

/** Every hand-made conversion of the stage's time into a frame in `program`. */
function trace(program: ts.Program, entries: readonly EntryPoint[]): Traced {
  const checker = program.getTypeChecker();
  const files = program
    .getSourceFiles()
    .filter((f) => !f.isDeclarationFile && !/[\\/]node_modules[\\/]/.test(f.fileName));
  const rel = (file: string) => relative(ROOT, file).split(sep).join("/");
  const where = (n: ts.Node) => {
    const sf = n.getSourceFile();
    return `${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  };

  // What each declaration carries, keyed by the declaration so every symbol TypeScript makes for one property agrees.
  const carried = new Map<ts.Node | ts.Symbol, Set<Kind>>();
  // Names of the declarations that carry something: an identifier by any other name is not looked up.
  const names = new Set<string>();
  let grew = false;
  const keyOf = (s: ts.Symbol) => s.valueDeclaration ?? s.declarations?.[0] ?? s;
  const symbolAt = (n: ts.Node): ts.Symbol | undefined => {
    let s = checker.getSymbolAtLocation(n);
    if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    return s;
  };
  const give = (s: ts.Symbol | undefined, kinds: Iterable<Kind>): void => {
    if (!s) return;
    for (const k of kinds) {
      const key = keyOf(s);
      const have = carried.get(key) ?? new Set<Kind>();
      if (have.has(k)) continue;
      have.add(k);
      carried.set(key, have);
      names.add(s.name);
      grew = true;
    }
  };
  const carriedBy = (n: ts.Node, name: string): Kind[] => {
    const out = KINDS.filter((k) => NAMED[k].test(name));
    if (names.has(name)) {
      const s = symbolAt(n);
      const c = s && carried.get(keyOf(s));
      if (c) out.push(...c);
    }
    return out;
  };

  const kinds = (e: ts.Expression): Set<Kind> => {
    const out = new Set<Kind>();
    const add = (ks: Iterable<Kind>) => {
      for (const k of ks) out.add(k);
    };
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isTypeAssertionExpression(e)
    )
      return kinds(e.expression);
    if (ts.isIdentifier(e)) add(carriedBy(e, e.text));
    else if (ts.isPropertyAccessExpression(e)) add(carriedBy(e.name, e.name.text));
    else if (ts.isConditionalExpression(e)) {
      add(kinds(e.whenTrue));
      add(kinds(e.whenFalse));
    } else if (ts.isCallExpression(e)) {
      const callee = e.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
      if (name === RULE) return out; // a frame
      if (PASS_THROUGH.test(callee.getText())) for (const a of e.arguments) add(kinds(a));
      else {
        // canvasFps(t) by its name, a function that returns the stage's time, and what a callback hands back to
        // the call that runs it: useEditor((s) => s.playhead).
        add(carriedBy(ts.isPropertyAccessExpression(callee) ? callee.name : callee, name));
        for (const a of e.arguments)
          if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) add(returned(a));
      }
    } else if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      const l = kinds(e.left);
      const r = kinds(e.right);
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        add(l);
        add(r);
      } else if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken) {
        if (l.has("time") || r.has("time")) out.add("time");
      } else if (op === ts.SyntaxKind.AsteriskToken) {
        if (!converts(op, l, r) && (l.has("time") || r.has("time"))) out.add("time");
      } else if (op === ts.SyntaxKind.SlashToken) {
        if (l.has("time")) {
          if (!r.has("step")) out.add("time");
        } else {
          if (r.has("rate")) out.add("step"); // 1 / fps: a frame's length
          if (r.has("step")) out.add("rate"); // 1 / frameDuration: a rate
        }
      }
    }
    return out;
  };

  /** The stage's time multiplied by a frame rate, or divided by a frame's length: a frame worked out by hand. */
  const converts = (op: ts.SyntaxKind, l: Set<Kind>, r: Set<Kind>): boolean =>
    op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.AsteriskEqualsToken
      ? (l.has("time") && r.has("rate")) || (l.has("rate") && r.has("time"))
      : (op === ts.SyntaxKind.SlashToken || op === ts.SyntaxKind.SlashEqualsToken) &&
        l.has("time") &&
        r.has("step");

  /** What a function hands back. */
  const returned = (fn: ts.FunctionLikeDeclaration): Set<Kind> => {
    const out = new Set<Kind>();
    if (!fn.body) return out;
    if (!ts.isBlock(fn.body)) return kinds(fn.body);
    const walk = (n: ts.Node): void => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression) for (const k of kinds(n.expression)) out.add(k);
      ts.forEachChild(n, walk);
    };
    ts.forEachChild(fn.body, walk);
    return out;
  };

  const signatureOf = (n: ts.CallLikeExpression): ts.SignatureDeclaration | undefined => {
    try {
      const d = checker.getResolvedSignature(n)?.getDeclaration();
      return d && !ts.isJSDocSignature(d) && !d.getSourceFile().isDeclarationFile ? d : undefined;
    } catch {
      return undefined;
    }
  };

  /** Arguments to parameters, never into the rule itself. */
  const passTo = (decl: ts.SignatureDeclaration | undefined, args: readonly ts.Expression[]) => {
    if (!decl || nameOf(decl) === RULE) return;
    args.forEach((a, i) => {
      const k = kinds(a);
      const p = decl.parameters[Math.min(i, decl.parameters.length - 1)];
      if (k.size && p && ts.isIdentifier(p.name)) give(symbolAt(p.name), k);
    });
  };

  /** A component's props from the attributes it is given. */
  const passProps = (el: ts.JsxOpeningLikeElement) => {
    const given = el.attributes.properties.filter(ts.isJsxAttribute).flatMap((a) => {
      const value =
        a.initializer && ts.isJsxExpression(a.initializer) ? a.initializer.expression : undefined;
      const k = value ? kinds(value) : new Set<Kind>();
      return k.size ? [{ name: a.name.getText(), k }] : [];
    });
    const props = given.length ? signatureOf(el)?.parameters[0] : undefined;
    if (!props) return;
    for (const { name, k } of given) {
      if (ts.isObjectBindingPattern(props.name)) {
        const b = props.name.elements.find((x) => (x.propertyName ?? x.name).getText() === name);
        if (b && ts.isIdentifier(b.name)) give(symbolAt(b.name), k);
      } else give(checker.getTypeAtLocation(props).getProperty(name), k);
    }
  };

  /** Destructuring: { playhead: held } holds the stage's time, and so does { time } of props that carry it. */
  const unpack = (pattern: ts.ObjectBindingPattern) => {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(pattern));
    for (const b of pattern.elements) {
      if (!ts.isIdentifier(b.name)) continue;
      const prop = (b.propertyName ?? b.name).getText();
      const source = names.has(prop) ? type.getProperty(prop) : undefined;
      give(symbolAt(b.name), [
        ...KINDS.filter((k) => NAMED[k].test(prop)),
        ...((source && carried.get(keyOf(source))) ?? []),
      ]);
    }
  };

  const fnSymbol = (fn: ts.Node): ts.Symbol | undefined => {
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name)
      return symbolAt(fn.name);
    const p = fn.parent;
    if (
      p &&
      (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))
    )
      return symbolAt(p.name);
    return undefined;
  };

  const propagate = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name))
      give(symbolAt(n.name), kinds(n.initializer));
    else if (ts.isPropertyDeclaration(n) && n.initializer)
      give(symbolAt(n.name), kinds(n.initializer));
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = ts.isPropertyAccessExpression(n.left) ? n.left.name : n.left;
      if (ts.isIdentifier(target)) give(symbolAt(target), kinds(n.right));
    } else if (ts.isObjectBindingPattern(n)) unpack(n);
    else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const args = n.arguments ?? [];
      if (args.some((a) => kinds(a).size)) passTo(signatureOf(n), args);
    } else if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) passProps(n);
    if (hasBody(n) && nameOf(n) !== RULE) give(fnSymbol(n), returned(n));
    ts.forEachChild(n, propagate);
  };

  const missing: string[] = [];
  for (const e of entries) {
    const sf = files.find((f) => rel(f.fileName) === e.file);
    let fn: ts.SignatureDeclaration | undefined;
    const find = (n: ts.Node): void => {
      if (!fn && ts.isFunctionLike(n) && nameOf(n) === e.fn) fn = n;
      if (!fn) ts.forEachChild(n, find);
    };
    if (sf) find(sf);
    const p = (fn as ts.SignatureDeclaration | undefined)?.parameters[e.param];
    if (p && ts.isIdentifier(p.name)) give(symbolAt(p.name), ["time"]);
    else missing.push(`${e.file}: ${e.fn}, parameter ${e.param + 1}`);
  }

  for (let pass = 0; pass < 25; pass++) {
    grew = false;
    for (const f of files) propagate(f);
    if (!grew) break;
  }

  const findings: string[] = [];
  const carriers: string[] = [];
  const report = (n: ts.Node): void => {
    if (ts.isFunctionLike(n) && nameOf(n) === RULE) return; // the one place it is done
    if (ts.isBinaryExpression(n) && converts(n.operatorToken.kind, kinds(n.left), kinds(n.right)))
      findings.push(`${where(n)}: ${n.getText().replace(/\s+/g, " ")}`);
    if (ts.isParameter(n) || (ts.isBindingElement(n) && ts.isParameter(n.parent.parent))) {
      const param = ts.isParameter(n) ? n : (n.parent.parent as ts.ParameterDeclaration);
      const s = ts.isIdentifier(n.name) ? symbolAt(n.name) : undefined;
      if (s && carried.get(keyOf(s))?.has("time"))
        carriers.push(`${rel(n.getSourceFile().fileName)}:${nameOf(param.parent)}(${s.name})`);
    }
    ts.forEachChild(n, report);
  };
  for (const f of files) report(f);
  return { findings, carriers, missing };
}

/** The app as it is: every source file that mentions the playhead, the entry points, and what they import. */
function appProgram(): ts.Program {
  const roots = sources(SRC).filter((f) => /playhead/i.test(readFileSync(f, "utf8")));
  roots.push(...ENTRY_POINTS.map((e) => join(ROOT, e.file)));
  return ts.createProgram([...new Set(roots)], OPTIONS);
}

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
  it("is worked out only by frameAtSeconds, everywhere the stage's time goes in the app", () => {
    const { findings, carriers, missing } = trace(appProgram(), ENTRY_POINTS);
    expect(missing, "an entry point moved: update ENTRY_POINTS").toEqual([]);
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
  }, 180_000);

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
