// Every wording pattern in src/eval reads a reply written with the curly apostrophe (’) as it reads the same reply
// written with the straight one ('). On 2 Dec 2026 every apostrophe in the replies of the eval batch was ’, and checks
// spelt with ' (n't, didn'?t, couldn'?t) failed replies that said the right thing (art-daddy/backlog#361).
//
// The checks and the friction signals read the agent's words through oracle.ts asReadByChecks, which makes every ’ a ',
// so a pattern spelt with ' reads both: oracle.test.ts holds the checks to that, and scenarios.reference.test.ts replays
// every case's correct run written with ’. What can still miss the curly form is a pattern that names ’ where it does
// not take ' as well: no reply reaches it with a ’ any more, so it matches neither form. This walks every regular
// expression in src/eval's code, as TypeScript parses it, and fails on a new one that does.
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
  /** What the regular expression engine is given. */
  source: string;
  /** The pattern is what `.replace(pattern, "'")` turns into the straight apostrophe. */
  straightens: boolean;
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
    const add = (node: ts.Node, source: string) =>
      out.push({
        at: `${relative(ROOT, file).split("\\").join("/")}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`,
        key: `${name}: ${node.getText(sf)}`,
        source,
        straightens: straightens(node),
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
        const arg = node.arguments[0];
        if (ts.isStringLiteralLike(arg)) add(node, arg.text);
        else if (ts.isTemplateExpression(arg))
          add(node, [arg.head.text, ...arg.templateSpans.map((s) => s.literal.text)].join(""));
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
    "prose() takes a ‘…’ quote out of the words it judges. It also reads the words of subtitles the agent wrote " +
    "(writtenIn on a clip's text), which keep their ’. In a reply that ’ is ' by the time prose() reads it, so a ‘…’ " +
    "quote in a reply stays in; no reply of 2 Dec 2026 has a ‘.",
};

const ALL = patterns();
const withApostrophe = ALL.filter((p) =>
  /['\u2018\u2019\u02bc]|\\u2019|\\x27|\\u0027/i.test(p.source),
);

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

  it("names in READS_UNREAD_TEXT only patterns that still exist and still name ’ alone", () => {
    for (const key of Object.keys(READS_UNREAD_TEXT)) {
      const p = ALL.find((x) => x.key === key);
      expect(p, `${key} is not in src/eval any more`).toBeDefined();
      expect(curlyOnly(p!.source), key).not.toEqual([]);
    }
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
