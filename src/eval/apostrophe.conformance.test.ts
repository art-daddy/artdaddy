// Every wording pattern in src/eval reads a reply written with the curly apostrophe (’) as it reads the same reply
// written with the straight one ('). On 2 Dec 2026 every apostrophe in the replies of the eval batch was ’, and checks
// spelt with ' (n't, didn'?t, couldn'?t) failed replies that said the right thing (art-daddy/backlog#361).
//
// The checks and the friction signals read the agent's words through oracle.ts asReadByChecks, which makes every ’ a ',
// so a pattern spelt with ' reads both: oracle.test.ts holds the checks to that, and scenarios.reference.test.ts replays
// every case's correct run written with ’. What can still miss the curly form is a pattern that names ’ where it does
// not take ' as well: no reply reaches it with a ’ any more, so it matches neither form. This walks every regular
// expression in src/eval's code, as TypeScript parses it, and fails on a new one that does. Only the wording checks
// read that text: the language checks read the reply as the agent wrote it (oracle.ts asWritten), as staging's do.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { asReadByChecks } from "./oracle";
import type { Trace } from "./types";

const ROOT = process.cwd();
const EVAL = join(ROOT, "src", "eval");

/** src/eval's code: every .ts file under it but the tests. */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

interface Pattern {
  /** file:line, from the repository root. */
  at: string;
  /** The file and the pattern as written, which an exemption below names. */
  key: string;
  /** The file and the first 16 letters, digits and spaces of the constructor's argument, which an exemption names. */
  start: string;
  /** What the regular expression engine is given. */
  source: string;
  /** The pattern is what `.replace(pattern, "'")` turns into the straight apostrophe. */
  straightens: boolean;
  /** How many parts of a `new RegExp(...)` argument could not be worked out from the code (a parameter, a call, an
   *  import): the pattern is read without them, so it is held to an exemption below. */
  holes: number;
}

interface Text {
  text: string;
  holes: number;
}
const HOLE: Text = { text: "", holes: 1 };
const joined = (parts: Text[], sep = ""): Text => ({
  text: parts.map((p) => p.text).join(sep),
  holes: parts.reduce((n, p) => n + p.holes, 0),
});

/** The top-level `const name = ...` of the file, if there is exactly one. */
function constNamed(sf: ts.SourceFile, name: string): ts.Expression | undefined {
  const found: ts.Expression[] = [];
  for (const st of sf.statements)
    if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const)
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer)
          found.push(d.initializer);
  return found.length === 1 ? found[0] : undefined;
}

/** The elements of an array written out in the code, or of a top-level const that is one. */
function elementsOf(node: ts.Expression, sf: ts.SourceFile, depth: number): Text[] | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return elementsOf(node.expression, sf, depth);
  if (ts.isIdentifier(node)) {
    const init = depth > 0 ? constNamed(sf, node.text) : undefined;
    return init ? elementsOf(init, sf, depth - 1) : undefined;
  }
  if (!ts.isArrayLiteralExpression(node)) return undefined;
  return node.elements.map((e) => (ts.isSpreadElement(e) ? HOLE : staticText(e, sf, depth)));
}

/** What a string expression says, worked out from the code alone: a literal, a template, a `+`, a top-level const of
 *  the same file, an array's `.join(literal)`. Anything else is a hole, and counts as one. */
function staticText(node: ts.Expression, sf: ts.SourceFile, depth = 8): Text {
  if (ts.isStringLiteralLike(node)) return { text: node.text, holes: 0 };
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return staticText(node.expression, sf, depth);
  if (ts.isTemplateExpression(node))
    return joined([
      { text: node.head.text, holes: 0 },
      ...node.templateSpans.flatMap((s) => [
        staticText(s.expression, sf, depth),
        { text: s.literal.text, holes: 0 },
      ]),
    ]);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return joined([staticText(node.left, sf, depth), staticText(node.right, sf, depth)]);
  if (ts.isIdentifier(node)) {
    const init = depth > 0 ? constNamed(sf, node.text) : undefined;
    return init ? staticText(init, sf, depth - 1) : HOLE;
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "join" &&
    node.arguments.length <= 1
  ) {
    const parts = elementsOf(node.expression.expression, sf, depth);
    const sep = node.arguments[0]
      ? staticText(node.arguments[0], sf, depth)
      : { text: ",", holes: 0 };
    return parts && !sep.holes ? joined(parts, sep.text) : HOLE;
  }
  return HOLE;
}

/** `node` is the pattern a `.replace` or `.replaceAll` call turns into "'". */
function straightens(node: ts.Node): boolean {
  const call = node.parent;
  return (
    !!call &&
    ts.isCallExpression(call) &&
    call.arguments[0] === node &&
    ts.isPropertyAccessExpression(call.expression) &&
    ["replace", "replaceAll"].includes(call.expression.name.text) &&
    !!call.arguments[1] &&
    ts.isStringLiteralLike(call.arguments[1]) &&
    call.arguments[1].text === "'"
  );
}

/** Every regular expression src/eval's code writes: each /literal/, and each RegExp made from a string or a template
 *  (a template's text without what it puts in). */
function patterns(): Pattern[] {
  const out: Pattern[] = [];
  for (const file of sources(EVAL)) {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const name = relative(EVAL, file).split("\\").join("/");
    const argOf = (node: ts.Node): string =>
      (ts.isNewExpression(node) || ts.isCallExpression(node)
        ? (node.arguments?.[0] ?? node)
        : node
      ).getText(sf);
    const add = (node: ts.Node, source: string, holes = 0) =>
      out.push({
        at: `${relative(ROOT, file).split("\\").join("/")}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`,
        key: `${name}: ${node.getText(sf)}`,
        start: `${name}: ${argOf(node)
          .replace(/[^\w ]/g, "")
          .slice(0, 16)}`,
        source,
        straightens: straightens(node),
        holes,
      });
    const visit = (node: ts.Node): void => {
      if (ts.isRegularExpressionLiteral(node)) {
        const text = node.text;
        add(node, text.slice(1, text.lastIndexOf("/")));
      } else if (
        (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "RegExp" &&
        node.arguments?.[0]
      ) {
        const { text, holes } = staticText(node.arguments[0], sf);
        add(node, text, holes);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

const CURLY = /^(?:\u2019|\\u2019|\\u\{2019\})/i;
const STRAIGHT = /^(?:'|\\'|\\x27|\\u0027|\\u\{27\})/i;

/** Where `source` names the curly apostrophe without taking the straight one there too: a ’ (or \u2019) outside a
 *  character class, or inside a class that is not negated and holds no '. Each as the text around it. */
export function curlyOnly(source: string): string[] {
  const found: string[] = [];
  let inClass = false;
  let negated = false;
  let classCurly = false;
  let classStraight = false;
  let classStart = 0;
  for (let i = 0; i < source.length;) {
    const rest = source.slice(i);
    const curly = CURLY.exec(rest);
    const straight = STRAIGHT.exec(rest);
    if (curly) {
      if (!inClass) found.push(source.slice(Math.max(0, i - 8), i + curly[0].length + 8));
      classCurly ||= inClass;
      i += curly[0].length;
    } else if (straight) {
      classStraight ||= inClass;
      i += straight[0].length;
    } else if (rest[0] === "\\") {
      i += 2;
    } else if (!inClass && rest[0] === "[") {
      inClass = true;
      negated = rest[1] === "^";
      classCurly = classStraight = false;
      classStart = i;
      i += negated ? 2 : 1;
    } else if (inClass && rest[0] === "]") {
      if (classCurly && !classStraight && !negated) found.push(source.slice(classStart, i + 1));
      inClass = false;
      i += 1;
    } else i += 1;
  }
  return found;
}

/** Patterns that name ’ alone on purpose, and why each may: each reads text that has not been through
 *  asReadByChecks, and none is a wording check on a reply. */
const READS_UNREAD_TEXT: Readonly<Record<string, string>> = {
  "language.ts: /‘[^’]*’/g":
    "prose() takes a ‘…’ quote out of the words it judges. The language checks read the reply as the agent wrote " +
    "it (oracle.ts asWritten), never through asReadByChecks, and writtenIn also reads the words of subtitles the " +
    "agent wrote, which keep their ’.",
};

/** Patterns built from something the walk cannot work out from the code (see `holes`), each named as `Pattern.start`
 *  says, and why what it cannot read holds no apostrophe that matters. Each is read without those parts. */
const BUILT_FROM_DATA: Readonly<Record<string, string>> = {
  "scenarios/canonical.ts: filereplace idbc":
    "a file name and a clip id from the case's own seed, between quote characters it spells out",
  "scenarios/gap_async.ts: bunderless than ":
    "DURATION: NUM adds the number words of NUMBER_WORDS (object keys), which are words with no apostrophe",
  "scenarios/gap_async.ts: NUMsUNITbstos": "TO_AFTER: NUM adds the same number words as DURATION",
  "scenarios/gap_context.ts: bnamewb":
    "saysStillThere: a clip's name (drone) from the case's own seed",
  "scenarios/gap_languages.ts: bwb": "one of SPOKEN_ENGLISH's words, one plain word each",
  "scenarios/gap_languages.ts: bhari i  1b": "the day number, a digit",
  "scenarios/studio.ts: wbproreshs264VID":
    "VIDEO_EXTS (imported) is the list of video file extensions, which have no apostrophe",
};

/** A pattern's source that holds an apostrophe, or names one by escape: only those can miss one. */
const APOSTROPHE = /['\u2018\u2019\u02bc]|\\u2019|\\u\{2019\}|\\x27|\\u0027|\\u\{27\}/i;

const ALL = patterns();
const withApostrophe = ALL.filter((p) => APOSTROPHE.test(p.source));

describe("every wording pattern in src/eval reads the curly apostrophe as the straight one", () => {
  it("walks every regular expression in src/eval's code", () => {
    // Guard the guard: a walk that silently found nothing would pass on an empty list.
    expect(ALL.length).toBeGreaterThan(200);
    expect(withApostrophe.length).toBeGreaterThan(30);
    const sources = withApostrophe.map((p) => p.source);
    // The checks that missed ’ on 2 Dec (attach_never_arrived, imp_missing_file), a friction signal, and the patterns
    // that already took both forms are among them.
    for (const piece of [
      "n't\\b)[^.?!]{0,80}\\b(attach",
      "couldn'?t|could not|can'?t|cannot|unable",
      "could ?n('?t| ot)",
      "you[’']ll need to",
      "can['’]?t|cannot",
    ])
      expect(
        sources.some((s) => s.includes(piece)),
        piece,
      ).toBe(true);
  });

  it("no pattern needs the curly apostrophe where it does not take the straight one", () => {
    const misses = withApostrophe
      .filter((p) => !p.straightens && !Object.hasOwn(READS_UNREAD_TEXT, p.key))
      .flatMap((p) => curlyOnly(p.source).map((m) => `${p.at}: …${m}…`));
    expect(
      misses,
      "the checks read every reply with ’ made ' (oracle.ts asReadByChecks): spell it ' or ['’], " +
        "or say in READS_UNREAD_TEXT why this pattern reads text that never went through it",
    ).toEqual([]);
  });

  it("reads every regular expression's text, or names the ones built from data in BUILT_FROM_DATA", () => {
    const unread = ALL.filter((p) => p.holes && !Object.hasOwn(BUILT_FROM_DATA, p.start)).map(
      (p) => `${p.at}: ${p.start}`,
    );
    expect(
      unread,
      "this walk cannot work out all of these RegExp(...) texts from the code: build them from literals and " +
        "same-file consts, or say in BUILT_FROM_DATA why what it cannot read holds no apostrophe",
    ).toEqual([]);
    for (const start of Object.keys(BUILT_FROM_DATA))
      expect(
        ALL.some((p) => p.start === start && p.holes),
        `${start} is not a pattern with unread parts any more`,
      ).toBe(true);
  });

  it("works out a constructor's text from literals, same-file consts, templates, + and join, and flags the rest", () => {
    const read = (code: string) => {
      const sf = ts.createSourceFile("x.ts", code, ts.ScriptTarget.Latest, true);
      let found: Text | undefined;
      const visit = (n: ts.Node): void => {
        if (ts.isNewExpression(n) && n.arguments?.[0]) found = staticText(n.arguments[0], sf);
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return found!;
    };
    const joinedCurly = read(
      'const A = "have"; const B = ["x", "didn\u2019t"]; new RegExp([A, ...B].join("|"))',
    );
    expect(joinedCurly.holes).toBe(1);
    const all = read(
      'const A = "have"; const B = ["x", "didn\u2019t"]; const C = `${A}\\\\s` + "z"; new RegExp(`${C}|${B.join("|")}`)',
    );
    expect(all).toEqual({ text: "have\\sz|x|didn\u2019t", holes: 0 });
    expect(curlyOnly(all.text).length).toBeGreaterThan(0);
    expect(read("function f(w: string) { return new RegExp(`a${w}b`); }")).toEqual({
      text: "ab",
      holes: 1,
    });
    expect(read('new RegExp(["a", f()].join("|"))').holes).toBe(1);
  });

  it("sees a pattern spelt with a code-point escape", () => {
    for (const source of ["didn\\u{2019}t", "didn\\u2019t", "didn\u2019t", "didn\\u{27}t"])
      expect(APOSTROPHE.test(source), source).toBe(true);
    expect(curlyOnly("didn\\u{2019}t").length).toBeGreaterThan(0);
    expect(curlyOnly("didn[\\u{27}\\u{2019}]t")).toEqual([]);
  });

  it("names in READS_UNREAD_TEXT only patterns that still exist and still name ’ alone", () => {
    for (const key of Object.keys(READS_UNREAD_TEXT)) {
      const p = ALL.find((x) => x.key === key);
      expect(p, `${key} is not in src/eval any more`).toBeDefined();
      expect(curlyOnly(p!.source), key).not.toEqual([]);
    }
  });

  it("reads a reply for its language only as the agent wrote it", () => {
    const callers = sources(EVAL).filter(
      (f) =>
        !/[\\/]language\.ts$/.test(f) &&
        /\b(writtenIn|markerScores|prose)\(/.test(readFileSync(f, "utf8")),
    );
    // Guard the guard: the language checks of gap_async, gap_languages and plans are the callers.
    expect(callers.map((f) => relative(EVAL, f)).sort()).toEqual([
      join("scenarios", "gap_async.ts"),
      join("scenarios", "gap_languages.ts"),
      join("scenarios", "plans.ts"),
    ]);
    for (const f of callers)
      expect(
        readFileSync(f, "utf8"),
        `${relative(ROOT, f)} judges a language and must read the reply through asWritten (oracle.ts)`,
      ).toMatch(/\basWritten\(/);
  });

  // The reading above is about what a pattern matches, so it is held to the regular expression engine: what it flags
  // never matches a reply as the checks read it, and what it lets through matches both forms of the reply.
  it("flags exactly the patterns that miss a reply as the checks read it", () => {
    const reply = "I didn\u2019t see it, and it isn\u2019t there.";
    const read = asReadByChecks({ finalText: reply } as Trace).finalText;
    const cases: [string, boolean][] = [
      ["didn't", false],
      ["didn'?t", false],
      ["didn['’]t", false],
      ["didn[’']?t see", false],
      ["didn[^’]t", false],
      ["isn[^a-z]t", false],
      ["didn’t", true],
      ["didn\\u2019t", true],
      ["didn[’]t", true],
      ["didn[\\u2019]?t see", true],
      ["isn\\u{2019}t", true],
    ];
    for (const [source, flagged] of cases) {
      expect(curlyOnly(source).length > 0, source).toBe(flagged);
      expect(new RegExp(source, "u").test(read), source).toBe(!flagged);
    }
  });
});
