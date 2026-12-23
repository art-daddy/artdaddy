import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import ts from "typescript";

// Where the stage's time goes in the app, followed with the type checker: the trace behind
// src/timeline/frames.conformance.test.ts, which says what it guards and how. A module of its own so that the app's
// trace can run on a thread of its own (src/test/tsOffThread.mjs), which is why it imports nothing but node's modules
// and typescript. Its name starts with __ so that sources() below does not take it for a file of the app.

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

export interface EntryPoint {
  file: string;
  fn: string;
  param: number;
}

/** Where the stage's time arrives in a way no call from the playhead shows. */
const ENTRY_POINTS: EntryPoint[] = [
  // The preview worker hands the compositor the stage's time in a message (src/preview/protocol.ts).
  { file: "src/preview/scene.ts", fn: "buildScene", param: 1 },
];

export interface Traced {
  /** "file:line: expression" for each hand-made conversion. */
  findings: string[];
  /** "file:function(parameter)" for each parameter found to carry the stage's time. */
  carriers: string[];
  /** The entry points that were not found. */
  missing: string[];
}

export const ROOT = process.cwd();
const SRC = join(ROOT, "src");

export const OPTIONS: ts.CompilerOptions = {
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
export function trace(program: ts.Program, entries: readonly EntryPoint[]): Traced {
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

/** The app's trace, as frames.conformance.test.ts checks it. */
export function traceApp(): Traced {
  return trace(appProgram(), ENTRY_POINTS);
}
