// Every surface that shows the words of a refusal for credits read now renders again as the billing state arrives
// (art-daddy/backlog#1082). A saved refusal is worded for the billing state when it is read (wordedNow, src/api/usage.ts;
// art-daddy/backlog#1001), and that state arrives in parts after a screen is drawn: whether paid plans are open, then where
// the subscription stands. A component that reads one but listens to neither keeps the words of the moment it was drawn.
//
// The source, read as code: every function of the app's screens (src/components, src/lib) that reads a refusal through
// wordedNow, directly or through another that does, is a reader; every component or hook among them calls
// useRefusalWording, or a hook that does, and keeps no reader's words in a memo the wording does not key. A new screen that
// reads a refusal fails here until it listens. useRefusalWording.test.tsx shows the outcome on screen.
//
// And the out-of-credits offer (DiscordCreditsCta) is handed the refusal it is shown beside, or null where it is shown for
// the balance: before the server says whether paid plans are open, a refusal made while they were keeps the way to get
// more it named, and the offer then names no second way beside it. A place that draws the offer and hands it nothing
// fails here. DiscordCreditsCta.test.tsx shows the outcome on screen.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "..");
/** Where the screens a person reads are written. */
const SCREENS = ["components", "lib"];
/** What words a refusal for credits as it is read now: every reader calls it in the end. */
const WORDED_NOW = "wordedNow";
/** What renders its caller again as the words of a refusal read now change. */
const HOOK = "useRefusalWording";
/** The out-of-credits offer, by the module that draws it, and what it is handed: the refusal it is shown beside. */
const OFFER_MODULE = /\/DiscordCreditsCta$/;
const OFFER_PROP = "refusal";

/** The screens' own source: no test and no fixture. */
function sources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["test", "__fixtures__"].includes(entry.name)) files.push(...sources(full));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(?:test|spec|e2e|smoke)\.|\.d\.ts$/.test(entry.name)
    ) {
      files.push(full);
    }
  }
  return files;
}

/** A function, component or hook the source declares at the top of a file. */
interface Declared {
  name: string;
  /** Where, as `components/x.tsx:12`. */
  at: string;
  /** The names its body reads as values: a call, or a function handed on. A component it draws (JSX) is not one: that
   *  component renders, and listens, on its own. */
  reads: Set<string>;
  /** Each memo in its body whose callback reads a name, with the names its keys read. */
  memos: Array<{ at: string; reads: Set<string>; keys: Set<string> }>;
  /** The names it binds to what useRefusalWording gives. */
  wordings: Set<string>;
}

const isJsxTag = (node: ts.Identifier): boolean =>
  (ts.isJsxOpeningElement(node.parent) ||
    ts.isJsxSelfClosingElement(node.parent) ||
    ts.isJsxClosingElement(node.parent)) &&
  node.parent.tagName === node;

/** The names `node` reads as values, never a property's own name, a key, a type or a component it draws. */
function valuesRead(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    if (
      ts.isIdentifier(n) &&
      !isJsxTag(n) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) &&
      !(ts.isJsxAttribute(n.parent) && n.parent.name === n)
    )
      names.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

/** Every top-level declaration of the screens. It gives the test worker a turn after each file, so a busy machine's
 *  worker still answers vitest while it reads (src/lib/creditsOnePlace.conformance.test.ts). */
async function declared(): Promise<Declared[]> {
  const all: Declared[] = [];
  for (const screen of SCREENS)
    for (const file of sources(path.join(SRC, screen))) {
      const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
        kind,
      );
      const where = (node: ts.Node) =>
        `${path.relative(SRC, file).split(path.sep).join("/")}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      const named: Array<[string, ts.Node]> = [];
      for (const statement of sf.statements) {
        if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name
        )
          named.push([statement.name.text, statement]);
        if (ts.isVariableStatement(statement))
          for (const d of statement.declarationList.declarations)
            if (ts.isIdentifier(d.name) && d.initializer) named.push([d.name.text, d.initializer]);
      }
      for (const [name, node] of named) {
        const memos: Declared["memos"] = [];
        const wordings = new Set<string>();
        const visit = (n: ts.Node): void => {
          if (ts.isCallExpression(n)) {
            // `useMemo(...)` or `React.useMemo(...)`.
            const callee = ts.isIdentifier(n.expression)
              ? n.expression.text
              : ts.isPropertyAccessExpression(n.expression)
                ? n.expression.name.text
                : "";
            if (callee === "useMemo" && n.arguments.length > 0)
              memos.push({
                at: where(n),
                reads: valuesRead(n.arguments[0]),
                keys: n.arguments[1] ? valuesRead(n.arguments[1]) : new Set(),
              });
            if (
              callee === HOOK &&
              ts.isVariableDeclaration(n.parent) &&
              ts.isIdentifier(n.parent.name)
            )
              wordings.add(n.parent.name.text);
          }
          ts.forEachChild(n, visit);
        };
        visit(node);
        all.push({ name, at: where(node), reads: valuesRead(node), memos, wordings });
      }
      await nextTurn();
    }
  return all;
}

/** Every name in `start`, and each of `among` that reads one of them, directly or through another, by name. */
function closure(among: Declared[], start: Iterable<string>): Set<string> {
  const names = new Set(start);
  let grew: boolean;
  do {
    grew = false;
    for (const d of among)
      if (!names.has(d.name) && [...d.reads].some((name) => names.has(name))) {
        names.add(d.name);
        grew = true;
      }
  } while (grew);
  return names;
}

/** A component (`ToolCalls`) or a hook (`useNotEnoughCreditsOffer`): what React renders, so what can listen. */
const rendered = (name: string): boolean => /^[A-Z][a-z]/.test(name) || /^use[A-Z]/.test(name);

/** Every place the screens draw the out-of-credits offer, by whatever name its file imports it under, with whether it is
 *  handed the refusal it is shown beside (an explicit null counts: the offer is then shown for the balance). */
async function offers(): Promise<Array<{ at: string; handed: boolean }>> {
  const found: Array<{ at: string; handed: boolean }> = [];
  for (const screen of SCREENS)
    for (const file of sources(path.join(SRC, screen))) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("DiscordCreditsCta")) continue;
      const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
      const names = new Set<string>();
      for (const statement of sf.statements)
        if (
          ts.isImportDeclaration(statement) &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          OFFER_MODULE.test(statement.moduleSpecifier.text) &&
          statement.importClause?.name
        )
          names.add(statement.importClause.name.text);
      const visit = (n: ts.Node): void => {
        if (
          (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
          ts.isIdentifier(n.tagName) &&
          names.has(n.tagName.text)
        )
          found.push({
            at: `${path.relative(SRC, file).split(path.sep).join("/")}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`,
            handed: n.attributes.properties.some(
              (p) => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === OFFER_PROP,
            ),
          });
        ts.forEachChild(n, visit);
      };
      visit(sf);
      await nextTurn();
    }
  return found;
}

describe("every screen that shows a refusal for credits read now follows the billing state as it arrives", () => {
  it("each component or hook that reads one listens for its wording, and memoizes none of its words", async () => {
    const all = await declared();
    const readers = closure(all, [WORDED_NOW]);
    // Not a vacuous pass: the readers the app has today are found, and the components that show them.
    expect([...readers]).toEqual(
      expect.arrayContaining([
        "forThePerson",
        "creditRefusal",
        "wordsForThePerson",
        "jobNoteSummary",
        "saysNotEnoughCredits",
      ]),
    );
    const showing = all.filter((d) => rendered(d.name) && readers.has(d.name));
    expect(showing.map((d) => d.name)).toEqual(
      expect.arrayContaining([
        "CreditRefusedClip",
        "TimelineEditor",
        "ToolCalls",
        "ChatView",
        "NotEnoughCreditsLink",
        "useNotEnoughCreditsOffer",
        "DiscordCreditsCta",
      ]),
    );

    // A hook listens through another hook it calls: only hooks hand it on, as only they can call one.
    const listening = closure(
      all.filter((d) => /^use[A-Z]/.test(d.name)),
      [HOOK],
    );
    const deaf = showing
      .filter((d) => d.name !== HOOK && ![...d.reads].some((name) => listening.has(name)))
      .map((d) => `${d.name} (${d.at})`);
    expect(deaf, `call ${HOOK}() in each`).toEqual([]);

    const kept = showing.flatMap((d) =>
      d.memos
        .filter(
          (m) =>
            [...m.reads].some((name) => readers.has(name)) &&
            ![...m.keys].some((name) => d.wordings.has(name)),
        )
        .map((m) => `${d.name}: the memo at ${m.at}`),
    );
    expect(kept, `key each by what ${HOOK}() gives, or read the refusal outside it`).toEqual([]);
  });

  it("each place that draws the out-of-credits offer hands it the refusal it is shown beside, or null", async () => {
    const found = await offers();
    // Not a vacuous pass: the places the app draws the offer today are found.
    expect([...new Set(found.map(({ at }) => at.replace(/:\d+$/, "")))]).toEqual(
      expect.arrayContaining([
        "components/ChatView.tsx",
        "components/MessagePart.tsx",
        "components/ProfilePage.tsx",
        "components/ToolCalls.tsx",
      ]),
    );
    expect(
      found.filter(({ handed }) => !handed).map(({ at }) => at),
      `hand each ${OFFER_PROP}={the refusal}, or ${OFFER_PROP}={null} where it is shown for the balance`,
    ).toEqual([]);
  });
});
