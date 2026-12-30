// A failed or refused tool's card shows the person only what its reply says for them, folded or opened, never what the
// reply tells the model (art-daddy/backlog#886): "Do NOT retry", "tell the user ...", the words the agent is given to say
// in their instructions, a tool to call next. This test reads the app's source as code and walks every string in it that
// speaks to the model, rather than a list, so a reply written tomorrow is checked the day it is written. Each is shown as a
// tool's failure, as the tool returned it and as the registry words a thrown one, and the card must say nothing of it to
// the person. With them: the speech model's waits as the study's wording made them (a golden), every refusal for credits
// that the billing server's replies and the account's states make, billing on or off, the eval's copies of those, and a
// refusal an earlier build saved. ToolCalls.test.tsx holds what the card says for each kind, and that the reply keeps
// every word for the model and for a program over MCP.
//
// What speaks to the model is read here as a person would spot it, not as lib/forThePerson.ts finds it. Not caught here:
// a reply put together at run time from pieces no string of the source holds (a provider's own words), and a value in a
// template that is not a constant of the source, which stands in as "x". The directions the card stops at
// (lib/forTheModel.ts) are held to the same source: each is words the app writes, never a word or two that what a person
// named or wrote could hold, and none starts inside what the app's own words quote, where the card passes over a name.
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { fireEvent, render, screen } from "@testing-library/react";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { creditWallFromBody } from "../api/creditWall";
import { identityEpoch } from "../api/identity";
import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { useBilling } from "../billing/store";
import * as creditRefusals from "../eval/creditRefusals";
import { DISCORD_URL } from "../lib/community";
import { directionPattern, firstDirection, FOR_THE_MODEL, SHOUTED_FACTS } from "../lib/forTheModel";
import {
  MORE_ON_THE_CREDITS_PAGE,
  OVERDUE_ON_THE_CREDITS_PAGE,
  UPGRADE_ON_THE_CREDITS_PAGE,
} from "../lib/outOfCredits";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import { SAVED_NO_GRANT_REFUSAL } from "../test/savedRefusals";
import golden from "../tools/__fixtures__/notReadyWording.json";
import ToolCalls from "./ToolCalls";
import { summarizeCall, type SummaryContext, type ToolCallView } from "./toolSummary";

const SRC = path.resolve(__dirname, "..");
const ctx: SummaryContext = { trackLabel: (id) => id };
const TOOL = "generate_image";
/** What a value in a template that is not a constant of the source stands in as. */
const STAND_IN = "x";

/** What speaks to the model, as a person reading the card would spot it. */
const TO_THE_MODEL: ReadonlyArray<readonly [string, RegExp]> = [
  ["a shouted NOT", /\bNOT\b/],
  ["an order to tell or ask the person", /\b(?:tell|ask) (?:the user|the person|them)\b/i],
  ["the words it is given to say", /\bin these words\b/i],
  [
    "a prohibition",
    /\b(?:do not|don't|never) (?:retry|repeat|re-?generate|guess|suggest|start|cancel|call|export|combine|import|poll)\b/i,
  ],
  ["the model's name for a piece of media", /\bthe ref\b/i],
  ["the instruction beside the words to say", /\bany other way to get credits\b/i],
  // An order ends there ("..., and stop." or "and stop asking."); "Quit and stop it?" asks the person.
  ["an order to stop", /\band stop(?: [a-z]+ing)?(?:[.!]|$)/i],
  ["a tool to call", /\bcall(?:ing)? [a-z]+(?:_[a-z0-9]+)+/i],
  // A setting's own name, as a generation tool's refusal writes it ("leave quality out", "use fewer reference_images").
  [
    "a setting or a model to change",
    /\bleave \w+ (?:out|on)|\buse fewer [a-z]+_[a-z]+|\buse a model that\b/i,
  ],
];
const spokenToTheModel = (text: string): string[] =>
  TO_THE_MODEL.filter(([, said]) => said.test(text)).map(([what]) => what);

/** The app's own source: no test, no fixture, no eval scenario and no generated contract, which no tool replies with. */
function sources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["test", "__fixtures__", "eval", "contract"].includes(entry.name))
        files.push(...sources(full));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(?:test|spec|e2e|smoke)\.|\.d\.ts$/.test(entry.name)
    ) {
      files.push(full);
    }
  }
  return files;
}

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The app's source, read and parsed once for every test here: parsing it in each took most of each test's time. The files are
 *  read side by side, as the first read of one on a busy Windows PC waits for a virus scan. */
const PARSED: readonly ts.SourceFile[] = await Promise.all(
  sources(SRC).map(async (file) => {
    const code = await readFile(file, "utf8");
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  }),
);

/** Every string in the source, each with where it is written: a literal, a template or a sum of them, a constant
 *  written in capitals (UPPER_CASE) read as the source declares it. `except` leaves files out, by their path in src. */
function sourceStrings(except: readonly string[] = []): Map<string, string> {
  const files = PARSED.filter(
    (file) => !except.includes(path.relative(SRC, file.fileName).split(path.sep).join("/")),
  );
  // A constant of the same name in two modules is not read: it stands in.
  const declared = new Map<string, ts.Expression | null>();
  for (const file of files)
    for (const statement of file.statements)
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const)
        for (const d of statement.declarationList.declarations)
          if (ts.isIdentifier(d.name) && /^[A-Z][A-Z0-9_]*$/.test(d.name.text) && d.initializer)
            declared.set(d.name.text, declared.has(d.name.text) ? null : d.initializer);

  const textOf = (node: ts.Node, seen: ReadonlySet<string>): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return textOf(node.expression, seen);
    if (ts.isTemplateExpression(node))
      return (
        node.head.text +
        node.templateSpans
          .map((span) => (textOf(span.expression, seen) ?? STAND_IN) + span.literal.text)
          .join("")
      );
    if (isPlus(node)) {
      const left = textOf(node.left, seen);
      const right = textOf(node.right, seen);
      return left === null && right === null ? null : (left ?? STAND_IN) + (right ?? STAND_IN);
    }
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const value = declared.get(node.text);
      return value ? textOf(value, new Set([...seen, node.text])) : null;
    }
    return null;
  };
  const inSum = (node: ts.Node): boolean =>
    isPlus(node.parent) || (ts.isParenthesizedExpression(node.parent) && inSum(node.parent));

  const strings = new Map<string, string>();
  for (const file of files) {
    const visit = (node: ts.Node): void => {
      const root =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node) ||
        isPlus(node);
      if (root && !inSum(node)) {
        const text = textOf(node, new Set());
        if (text !== null && !strings.has(text)) {
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          strings.set(
            text,
            `${path.relative(SRC, file.fileName).split(path.sep).join("/")}:${line + 1}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return strings;
}

/** Every string in the source that speaks to the model, with where it is written. */
const sourceReplies = (): Map<string, string> =>
  new Map([...sourceStrings()].filter(([text]) => spokenToTheModel(text).length));

/** The replies the source does not hold whole: the eval's refusals for credits, the ones earlier builds saved, and the
 *  speech model's waits as the study's wording made them. */
function heldReplies(): Array<readonly [string, string]> {
  const held: Array<readonly [string, string]> = [];
  for (const [name, text] of Object.entries(creditRefusals))
    if (typeof text === "string") held.push([text, `eval/creditRefusals.ts ${name}`]);
  held.push([SAVED_NO_GRANT_REFUSAL, "test/savedRefusals.ts"]);
  // 0.32.x refused an export whose name a running one held; saved chats keep that reply.
  held.push([
    "an export to clip.mp4 is already queued or running; wait for it, or check it with manage_exports.",
    "an earlier build's export refusal",
  ]);
  for (const kind of ["words", "download", "too_long"] as const)
    for (const row of golden[kind])
      held.push([String(row[row.length - 1]), `tools/__fixtures__/notReadyWording.json ${kind}`]);
  return held;
}

/** Every refusal for credits as the app writes it, for each reply /usage gives and each account state the billing server
 *  produces (none, an active subscription, and one whose payment is overdue), with and without what the caller knows,
 *  and before any reply says whether billing is on (art-daddy/backlog#848); and each refusal the billing server sends, as
 *  the app reads it. */
async function creditReplies(): Promise<Map<string, string>> {
  const refusals: ReadonlyArray<readonly [string, unknown]> = [
    ["used up", { used: 500, limit: 500 }],
    ["paused for everyone", { scope: "global", used: 9000, limit: 9000 }],
    ["one request needs more", { used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" }],
    ["out at a limit of 0", { scope: "user", used: 0, limit: 0 }],
  ];
  const states = [
    ["no subscription", null],
    ["subscribed", STATE_SUBSCRIBED],
    ["payment overdue", stateOf("state_past_due")],
  ] as const;
  const named = (prefix: string) => Object.keys(samples).filter((name) => name.startsWith(prefix));
  const replies = new Map<string, string>();
  const add = (text: string, where: string) => void (replies.has(text) || replies.set(text, where));
  clearUsage();
  for (const usage of [null, ...named("usage_")])
    for (const [standing, state] of states) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          usage === null
            ? new Response("", { status: 503 })
            : new Response(JSON.stringify(samples[usage]), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
        ),
      );
      await refreshUsage();
      useBilling.setState({ state });
      const where = `${usage ?? "no /usage reply yet"}, ${standing}`;
      for (const context of [undefined, "The requested video was not submitted"])
        for (const [what, detail] of refusals)
          add(new CreditLimitError(detail, context).message, `${where}: ${what}`);
      for (const wall of named("refused_402"))
        add(
          creditWallFromBody(JSON.stringify(samples[wall].body), identityEpoch()).message,
          `${where}: ${wall}`,
        );
    }
  return replies;
}

/** What the card says to the person, folded and then opened, for a tool that failed with `error`. */
function card(error: string): [string, string] {
  const result = { ok: false, error };
  const view: ToolCallView = {
    name: TOOL,
    args: {},
    result,
    ...summarizeCall(TOOL, {}, result, ctx),
  };
  const { container, unmount } = render(<ToolCalls calls={[view]} ctx={ctx} />);
  const folded = container.textContent ?? "";
  fireEvent.click(screen.getByRole("button", { expanded: false }));
  const opened = container.textContent ?? "";
  unmount();
  return [folded, opened];
}

afterEach(() => {
  clearUsage();
  useBilling.getState().reset();
  vi.unstubAllGlobals();
});

describe("a failed tool's card", () => {
  it("says nothing the reply tells the model, for every reply the app can write", async () => {
    const replies = sourceReplies();
    // The walk found the replies it must, so a parse that finds nothing cannot pass.
    for (const known of [
      "is offline: its file was moved or deleted",
      "is still being imported",
      "the session has expired and the user has been asked to sign in again",
      "Captions were NOT added",
      "Nothing was exported. Don't retry that folder",
      "has no choice of quality",
    ])
      expect(
        [...replies.keys()].some((text) => text.includes(known)),
        known,
      ).toBe(true);

    for (const [text, where] of await creditReplies())
      if (!replies.has(text)) replies.set(text, where);
    // Refusals for credits that speak to the model were built for each way out they name: the Discord with billing off,
    // and with billing on, more credits for an account without a subscription, an upgrade for one with it, and the overdue
    // payment for one whose payment is overdue (art-daddy/backlog#1007).
    for (const way of [
      DISCORD_URL,
      MORE_ON_THE_CREDITS_PAGE,
      UPGRADE_ON_THE_CREDITS_PAGE,
      OVERDUE_ON_THE_CREDITS_PAGE,
    ])
      expect(
        [...replies.keys()].some((text) => text.includes(way) && spokenToTheModel(text).length),
        way,
      ).toBe(true);
    for (const [text, where] of heldReplies()) replies.set(text, where);
    expect(replies.size).toBeGreaterThan(50);

    const said: string[] = [];
    for (const [text, where] of replies)
      for (const error of [text, `${TOOL}: ${text}`])
        card(error).forEach((shown, opened) => {
          const spoken = spokenToTheModel(shown);
          if (spoken.length)
            said.push(`${where}, ${opened ? "opened" : "folded"} (${spoken.join(", ")}): ${shown}`);
        });
    expect(said).toEqual([]);
  }, 120_000);
});

describe("the directions a card stops at (lib/forTheModel.ts)", () => {
  it("are each words the app writes, and more than a word or two of them", () => {
    const written = [...sourceStrings(["lib/forTheModel.ts"]).keys()].concat(
      heldReplies().map(([text]) => text),
    );
    const unwritten: string[] = [];
    const vague: string[] = [];
    for (const entry of [...FOR_THE_MODEL, ...SHOUTED_FACTS]) {
      const direction = new RegExp(directionPattern(entry));
      if (!written.some((text) => direction.test(text))) unwritten.push(entry);
      // What a direction opens with is what tells it from what a person named or wrote.
      const opening = entry.split("{}")[0].split(/\s+/);
      if (opening.filter((word) => /\p{L}/u.test(word)).length < 2) vague.push(entry);
    }
    expect(FOR_THE_MODEL.length).toBeGreaterThan(100);
    expect(unwritten).toEqual([]);
    expect(vague).toEqual([]);
  }, 60_000);

  // The card passes over what a reply quotes, a name or a prompt (review r2 of art-daddy/artdaddy#242), so a direction the
  // app's own words quote would no longer be where the card stops.
  it("each start outside what the app's own words quote, so only what a person named or wrote is passed over", () => {
    const anywhere = new RegExp(FOR_THE_MODEL.map(directionPattern).join("|"));
    const written: Array<readonly [string, string]> = [
      ...sourceStrings(["lib/forTheModel.ts"]),
      ...heldReplies(),
    ];
    const passedOver = written
      .filter(([text]) => firstDirection(text) !== (anywhere.exec(text)?.index ?? -1))
      .map(([text, where]) => `${where}: ${text}`);
    expect(passedOver).toEqual([]);
  }, 60_000);
});
