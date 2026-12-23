// Out of credits points to one place (the owner, 19 Dec): every sentence a person or the agent reads about being out of
// credits, or short of them, names the Credits screen, called "Credits", and never the pricing webpage or "Plans &
// credits". Over MCP, where there is no screen to click, it says to open Credits in the ArtDaddy app. Where paid plans are
// closed it names the Discord, as it always did (art-daddy/backlog#847).
//
// The source first, read as code as toolCardWords.test.tsx reads it: every file whose strings speak of running out of
// credits or of getting more is listed in PRODUCERS with the place its words name, so a file that starts writing them
// fails here until it is listed, and a listed file that stops fails too. No string in the app names the pricing webpage
// or "Plans & credits", and only the Credits screen's own footer links to the pricing page. Then the outcome: every
// refusal for credits the app writes, for every balance /usage gives and each account state, billing on and off, as the
// agent reads it in the app and as the MCP door sends it, and the eval's copies of them. Last, nothing the agent reads
// suggests a way around a credit limit while paid plans are open (art-daddy/backlog#848).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { creditWallFromBody } from "../api/creditWall";
import { identityEpoch } from "../api/identity";
import {
  clearUsage,
  CreditLimitError,
  getUsage,
  outsideTheApp,
  refreshUsage,
  WAYS_TO_GET_MORE,
} from "../api/usage";
import { useBilling } from "../billing/store";
import * as creditRefusals from "../eval/creditRefusals";
import { CREDIT_SCENARIOS } from "../eval/scenarios/credits";
import { sanitizeForMcp } from "../mcp/bridge";
import * as mcpDoor from "../mcp/instructions";
import { jobWakePrompt } from "../store/chat";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import { sentences, waysAround } from "../test/waysAround";
import { failedPlacementMessage } from "../tools/refState";
import { DISCORD_URL } from "./community";
import * as forTheModel from "./forTheModel";
import { NO_OTHER_WAY, REQUEST_NOT_SUBMITTED, wordsToSay } from "./outOfCredits";

const SRC = path.resolve(__dirname, "..");

/** A place a person or the agent must never be sent for credits: the pricing webpage, by its address or by name, or the
 *  screen by its old name. */
const NEVER =
  /artdaddy\.app\/pricing|\bpricing (?:web ?)?(?:page|site)\b|\bplans and prices\b|\bplans (?:&|&amp;|and) credits\b/i;
/** Where the pricing webpage's address is written down: the links the app opens, and nothing else. */
const PRICING_LINK_DEFINED_IN = "billing/openLink.ts";
/** The one place the app links to the pricing webpage: the Credits screen's own footer, beside the refunds and the terms.
 *  It is the screen the words name, never a second place they name. */
const PRICING_LINK_SHOWN_IN = ["billing/BillingPage.tsx"];

/** What a string says when it speaks of running out of credits, of having too few, or of getting more. */
const ABOUT_CREDITS =
  /\b(?:out of credits?|(?:not |don't have |doesn't have )?enough credits?|more credits?|used all (?:your|its|their) credits|credits? (?:are |is )?used up|credit limit|no credits? left|no free credits|free credits|free AI is paused|AI generation is paused|shared AI budget|add credits)\b/i;

/** The place a producer's words name: the Credits screen (by its name, or a button that opens it), the Discord where paid
 *  plans are closed, or no place at all (a headline beside a button that opens the screen, or a reason). */
type Place = "credits" | "discord" | "nothing";

/** Every file of the app whose strings speak of running out of credits or of getting more, with the places its words
 *  name and why. A file not listed here that starts writing such words fails the walk until it is listed. */
const PRODUCERS: Record<string, { names: readonly Place[]; why: string }> = {
  "agent/autoRetry.ts": {
    names: ["nothing"],
    why: "a turn refused for credits is never tried again by Auto; the refusal's own sentence is shown",
  },
  "agent/failureCopy.ts": {
    names: ["nothing"],
    why: "a turn refused for credits is not offered Try again; the refusal's own sentence is shown",
  },
  "api/usage.ts": {
    names: ["credits", "discord"],
    why: "writes every refusal for credits: the Credits screen where paid plans are open (over MCP: open Credits in the ArtDaddy app), the Discord where they are closed",
  },
  "billing/BillingPage.tsx": {
    names: ["credits"],
    why: "the Credits screen itself: its title is the screen's name and its buttons add credits there",
  },
  "billing/messages.ts": {
    names: ["nothing"],
    why: "why an account has no free credits, shown on the Credits screen itself; support only for a mistake",
  },
  "components/AccountMenu.tsx": {
    names: ["credits"],
    why: "the account menu's item that opens the Credits screen, by its name",
  },
  "components/ChatView.tsx": {
    names: ["credits", "discord"],
    why: "under a turn or an error refused for credits, the way out (DiscordCreditsCta)",
  },
  "components/ClipThumbnail.tsx": {
    names: ["credits"],
    why: "a failed clip refused for credits where paid plans are open: the case it was refused for, and Get more credits, which opens the Credits screen; where they are closed, the failed clip it always was",
  },
  "components/ContextRing.tsx": {
    names: ["nothing"],
    why: "says a long chat uses more credits; not about running out",
  },
  "components/DiscordCreditsCta.tsx": {
    names: ["credits", "discord"],
    why: "the way out, worded once: Get more credits (opens the Credits screen) where paid plans are open, the Discord where they are closed",
  },
  "components/GetMoreCreditsButton.tsx": {
    names: ["credits"],
    why: "the one Get more credits button of the top bar and the chat, which opens the Credits screen; none where paid plans are closed",
  },
  "components/jobNoteSummary.ts": {
    names: ["nothing"],
    why: "a job refused for credits, by the headline of the case it was refused for; the chat beside it shows the way out",
  },
  "components/MessagePart.tsx": {
    names: ["credits", "discord"],
    why: "under a message refused for credits, the way out (DiscordCreditsCta)",
  },
  "components/NotEnoughCreditsLink.tsx": {
    names: ["credits"],
    why: "Get more credits beside a refusal for one request that needs more than is left, which opens the Credits screen; none where paid plans are closed",
  },
  "components/ProfilePage.tsx": {
    names: ["credits", "discord"],
    why: "the profile's credits: paused or out with the way out (DiscordCreditsCta), and its link to the Credits screen by name",
  },
  "components/StatusBar.tsx": {
    names: ["credits"],
    why: "the status bar's Get more credits button, which opens the Credits screen",
  },
  "components/ToolCalls.tsx": {
    names: ["credits", "discord"],
    why: "a tool card refused for credits: the headline of the case it was refused for, and the way out (DiscordCreditsCta)",
  },
  "eval/creditRefusals.ts": {
    names: ["credits"],
    why: "the eval's copies of the app's refusals for credits",
  },
  "eval/scenarios/credits.ts": {
    names: ["credits"],
    why: "the credits eval cases: their facts say where to get more credits",
  },
  "lib/forThePerson.ts": {
    names: ["nothing"],
    why: "a refusal for credits in a person's words is its headline; the card beside it shows the way out",
  },
  "lib/outOfCredits.ts": {
    names: ["credits"],
    why: "every word about credits, worded once: the Credits screen's name and the ways to it",
  },
  "tools/genJobs.ts": {
    names: ["nothing"],
    why: "why a job was not submitted, a reason the refusal it carries goes with",
  },
  "tools/refState.ts": {
    names: ["nothing"],
    why: "a media ref that failed for credits, in a sentence beside the refusal's",
  },
  "tools/speechTimeLine.ts": {
    names: ["nothing"],
    why: "the speech card's line when the assistant waits for credits; it names no place",
  },
};

/** The app's own source and the eval's cases, which hold copies of the app's words: no test and no fixture. */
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

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** A string that names a module, never words. */
const isModuleName = (node: ts.Node): boolean =>
  ts.isImportDeclaration(node.parent) ||
  ts.isExportDeclaration(node.parent) ||
  ts.isExternalModuleReference(node.parent) ||
  ts.isLiteralTypeNode(node.parent) ||
  (ts.isCallExpression(node.parent) &&
    (node.parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.parent.expression) && node.parent.expression.text === "require")));

interface Written {
  /** What the file writes, each with its line: a string, a template or a sum of them read whole (a constant in capitals
   *  as the source declares it, any other value as "x"), and the words of its JSX. */
  said: Array<{ text: string; line: number }>;
  /** The constants in capitals the file reads. */
  reads: Set<string>;
  /** The modules of the app it imports, by their path under src with no extension. */
  imports: Set<string>;
  /** Where it reads the pricing webpage's address from the links (RULE_PAGES.pricing). */
  pricingLink: number[];
}

/** Where every word about credits and what picks among them live: a file that imports from it shows or writes them. */
const CREDIT_WORDS_MODULE = "lib/outOfCredits";

/** What every file of the app writes, by its path under src; and the constants in capitals whose value speaks of
 *  credits, so a file that shows one is read as writing it. It gives the test worker a turn after each file, so the
 *  worker still answers vitest while it walks: on a busy machine a walk that held it for a minute and a half failed a run
 *  whose every test passed ("Timeout calling onTaskUpdate"). */
async function walk(): Promise<{ files: Map<string, Written>; aboutCredits: Map<string, string> }> {
  const parsed: ts.SourceFile[] = [];
  for (const file of sources(SRC)) {
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    parsed.push(
      ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, kind),
    );
    await nextTurn();
  }
  // A constant of the same name in two modules is not read: it stands in.
  const declared = new Map<string, ts.Expression | null>();
  for (const file of parsed)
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
          .map((span) => (textOf(span.expression, seen) ?? "x") + span.literal.text)
          .join("")
      );
    if (isPlus(node)) {
      const left = textOf(node.left, seen);
      const right = textOf(node.right, seen);
      return left === null && right === null ? null : (left ?? "x") + (right ?? "x");
    }
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const value = declared.get(node.text);
      return value ? textOf(value, new Set([...seen, node.text])) : null;
    }
    return null;
  };
  const inSum = (node: ts.Node): boolean =>
    isPlus(node.parent) || (ts.isParenthesizedExpression(node.parent) && inSum(node.parent));

  const aboutCredits = new Map<string, string>();
  for (const name of declared.keys()) {
    const value = declared.get(name);
    const text = value ? textOf(value, new Set([name])) : null;
    if (text !== null && ABOUT_CREDITS.test(text)) aboutCredits.set(name, text);
  }

  const files = new Map<string, Written>();
  for (const file of parsed) {
    const written: Written = { said: [], reads: new Set(), imports: new Set(), pricingLink: [] };
    const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".")
      )
        written.imports.add(
          path
            .relative(SRC, path.resolve(path.dirname(file.fileName), node.moduleSpecifier.text))
            .split(path.sep)
            .join("/"),
        );
      const root =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node) ||
        isPlus(node);
      if (root && !inSum(node) && !isModuleName(node)) {
        const text = textOf(node, new Set());
        if (text !== null) written.said.push({ text, line: lineOf(node) });
      }
      if (ts.isJsxText(node) && node.text.trim())
        written.said.push({ text: node.text.replace(/\s+/g, " ").trim(), line: lineOf(node) });
      if (
        ts.isIdentifier(node) &&
        declared.has(node.text) &&
        !ts.isImportSpecifier(node.parent) &&
        !ts.isExportSpecifier(node.parent) &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
      )
        written.reads.add(node.text);
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "RULE_PAGES" &&
        node.name.text === "pricing"
      )
        written.pricingLink.push(lineOf(node));
      ts.forEachChild(node, visit);
    };
    visit(file);
    files.set(path.relative(SRC, file.fileName).split(path.sep).join("/"), written);
    await nextTurn();
  }
  return { files, aboutCredits };
}

let walked: ReturnType<typeof walk> | undefined;
/** The walk, once for this file: it parses the whole app, which takes seconds and far more on a busy machine. */
function walkOnce(): ReturnType<typeof walk> {
  walked ??= walk();
  return walked;
}
/** How long a test that walks the app may take (toolCardWords.test.tsx reads the app the same way). */
const WALK_TIMEOUT = 120_000;

/** The files that write words about running out of credits or getting more, each with the first such words. */
function producersOf(
  files: Map<string, Written>,
  aboutCredits: Map<string, string>,
): Map<string, string> {
  const producers = new Map<string, string>();
  for (const [file, written] of files) {
    const said = written.said.find(({ text }) => ABOUT_CREDITS.test(text));
    const read = [...written.reads].find((name) => aboutCredits.has(name));
    if (said) producers.set(file, `${file}:${said.line} ${JSON.stringify(said.text.slice(0, 90))}`);
    else if (read)
      producers.set(file, `${file} reads ${read} (${JSON.stringify(aboutCredits.get(read))})`);
    else if (written.imports.has(CREDIT_WORDS_MODULE))
      producers.set(file, `${file} imports ${CREDIT_WORDS_MODULE}`);
  }
  return producers;
}

/** Every refusal for credits the app writes, for each reply /usage gives and each account state the billing server
 *  produces (none, an active subscription, and one whose payment is overdue), with and without what the caller knows; and
 *  each refusal the billing server sends, as the app reads it. Each with whether paid plans were open when it was written,
 *  and whether the server had said yet (`known`): before a /usage reply is taken in, a refusal cannot tell billing off
 *  from live (art-daddy/backlog#848). And each as the MCP door answers with it then (`overMcp`): the door words a refusal
 *  for the billing state when it answers (art-daddy/backlog#1001), so it is read here in the state it was written in. */
async function refusals(): Promise<
  Array<{
    text: string;
    told: string;
    where: string;
    plansOpen: boolean;
    known: boolean;
    overMcp: unknown;
  }>
> {
  const details: ReadonlyArray<readonly [string, unknown]> = [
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
  const made: Array<{
    text: string;
    told: string;
    where: string;
    plansOpen: boolean;
    known: boolean;
    overMcp: unknown;
  }> = [];
  // First with no reply taken in: a sign-out, then a /usage that fails.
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
      const plansOpen = getUsage().billing !== undefined;
      const known = usage !== null;
      const where = `${usage ?? "no /usage reply yet"}, ${standing}`;
      for (const context of [undefined, "The requested video was not submitted"])
        for (const [what, detail] of details) {
          const refused = new CreditLimitError(detail, context);
          made.push({
            text: refused.message,
            told: refused.userMessage,
            where: `${where}: ${what}`,
            plansOpen,
            known,
            overMcp: sanitizeForMcp({ ok: false, error: refused.message }),
          });
        }
      for (const wall of named("refused_402")) {
        const refused = creditWallFromBody(JSON.stringify(samples[wall].body), identityEpoch());
        made.push({
          text: refused.message,
          told: refused.userMessage,
          where: `${where}: ${wall}`,
          plansOpen,
          known,
          overMcp: sanitizeForMcp({ ok: false, error: refused.message }),
        });
      }
    }
  return made;
}

const count = (text: string, part: string): number => text.split(part).length - 1;
const ADDRESS = /https?:\/\/\S+/g;
/** How a refusal names the Credits screen in the app, for an account without a subscription, for one with it, and for
 *  one whose payment is overdue (art-daddy/backlog#1007). */
const IN_THE_APP = [
  "Get more credits on the Credits page",
  "Upgrade your plan or add credits on the Credits page",
  "Your plan's payment is overdue. Update your payment method or add credits on the Credits page",
];
/** How the MCP door names it outside the app, where there is no screen to click. */
const OPEN_CREDITS = "Open Credits in the ArtDaddy app";

afterEach(() => {
  clearUsage();
  useBilling.getState().reset();
  vi.unstubAllGlobals();
});

describe("out of credits names one place, the Credits screen", () => {
  it(
    "every file that writes words about running out of credits is listed with the place they name",
    async () => {
      const { files, aboutCredits } = await walkOnce();
      const producers = producersOf(files, aboutCredits);
      const unlisted = [...producers.keys()].filter((file) => !(file in PRODUCERS));
      expect(
        unlisted.map((file) => producers.get(file)),
        "unlisted producers",
      ).toEqual([]);
      // The walk found the producers it must, so a parse that finds nothing cannot pass.
      for (const known of [
        "api/usage.ts",
        "lib/outOfCredits.ts",
        "components/ToolCalls.tsx",
        "eval/creditRefusals.ts",
      ])
        expect(producers.has(known), known).toBe(true);
      const gone = Object.keys(PRODUCERS).filter((file) => !producers.has(file));
      expect(gone, "listed, but no longer writes such words").toEqual([]);
      // A producer whose words name the Credits screen reaches it: by its name, or a button or way that opens it.
      const reachesCredits =
        /^(?:PLANS_SCREEN|GET_MORE_CREDITS|MORE_ON_THE_CREDITS_PAGE|UPGRADE_ON_THE_CREDITS_PAGE|OVERDUE_ON_THE_CREDITS_PAGE|OPEN_CREDITS_IN_THE_APP)$/;
      for (const [file, { names }] of Object.entries(PRODUCERS)) {
        const written = files.get(file);
        if (!written) continue;
        if (names.includes("credits"))
          expect(
            [...written.reads].some((name) => reachesCredits.test(name)) ||
              written.said.some(({ text }) => /\bCredits\b/.test(text)) ||
              /\brequestBillingScreen\(|<(?:GetMoreCreditsButton|NotEnoughCreditsLink|DiscordCreditsCta)\b/.test(
                readFileSync(path.join(SRC, file), "utf8"),
              ),
            `${file} names the Credits screen`,
          ).toBe(true);
        if (names.includes("discord"))
          expect(
            written.reads.has("DISCORD_URL") ||
              written.said.some(({ text }) => /\bDiscord\b/.test(text)) ||
              /<DiscordCreditsCta\b/.test(readFileSync(path.join(SRC, file), "utf8")),
            `${file} names the Discord`,
          ).toBe(true);
      }
    },
    WALK_TIMEOUT,
  );

  it(
    "no string in the app names the pricing webpage or the screen's old name",
    async () => {
      const { files } = await walkOnce();
      const named: string[] = [];
      for (const [file, written] of files)
        for (const { text, line } of written.said)
          if (NEVER.test(text) && file !== PRICING_LINK_DEFINED_IN)
            named.push(`${file}:${line} ${JSON.stringify(text.slice(0, 140))}`);
      expect(named).toEqual([]);
    },
    WALK_TIMEOUT,
  );

  it(
    "only the Credits screen's own footer links to the pricing webpage",
    async () => {
      const { files } = await walkOnce();
      const linking = [...files].filter(([, w]) => w.pricingLink.length).map(([file]) => file);
      expect(linking).toEqual(PRICING_LINK_SHOWN_IN);
    },
    WALK_TIMEOUT,
  );

  it("every refusal for credits names the Credits screen once in the app, and nothing else", async () => {
    // The walk counts every way to get more the app can name: one added in src/api/usage.ts and not here fails.
    expect([...IN_THE_APP].sort()).toEqual([...WAYS_TO_GET_MORE].sort());
    const made = await refusals();
    expect(made.filter((r) => r.plansOpen).length).toBeGreaterThan(20);
    expect(made.filter((r) => !r.plansOpen && r.known).length).toBeGreaterThan(5);
    expect(made.filter((r) => !r.known).length).toBeGreaterThan(5);
    const wrong: string[] = [];
    for (const { text, told, where, plansOpen, known } of made) {
      const fail = (why: string) => wrong.push(`${where}: ${why}\n  ${text}`);
      if (NEVER.test(text) || NEVER.test(told))
        fail("names the pricing webpage or Plans & credits");
      if (text.match(ADDRESS)?.some((address) => !address.startsWith(DISCORD_URL)))
        fail("names a web address other than the Discord");
      if (NEVER.test(told) || ADDRESS.test(told)) fail(`a person is shown a place: ${told}`);
      ADDRESS.lastIndex = 0;
      if (plansOpen) {
        const words = wordsToSay(text);
        if (!words) fail("gives the agent no words to say");
        else if (IN_THE_APP.reduce((n, way) => n + count(words, way), 0) !== 1)
          fail(
            `the words to say name the Credits screen ${IN_THE_APP.reduce((n, way) => n + count(words, way), 0)} times`,
          );
        if (/discord/i.test(text)) fail("names the Discord while paid plans are open");
      } else {
        if (IN_THE_APP.some((way) => text.includes(way)) || /\bCredits\b/.test(text))
          fail("names the Credits screen while paid plans are closed");
        if (count(text, DISCORD_URL) > 1) fail("names the Discord more than once");
        // Paid plans may be open: the Discord is never the way then (art-daddy/backlog#848).
        if (!known && /discord/i.test(text))
          fail("names the Discord before the server said whether paid plans are open");
      }
    }
    expect(wrong).toEqual([]);
  });

  it("over MCP every refusal says to open Credits in the ArtDaddy app, once, and no web page", async () => {
    const wrong: string[] = [];
    for (const { text, where, plansOpen, overMcp } of await refusals()) {
      const sent = JSON.stringify(overMcp);
      const fail = (why: string) => wrong.push(`${where}: ${why}\n  ${sent}`);
      if (NEVER.test(sent)) fail("names the pricing webpage or Plans & credits");
      if (plansOpen) {
        if (count(sent, OPEN_CREDITS) !== 1)
          fail(`says "${OPEN_CREDITS}" ${count(sent, OPEN_CREDITS)} times`);
        if (/https?:\/\//.test(sent)) fail("names a web address");
        if (/Credits page/.test(sent))
          fail("names the app's page, which a program outside the app cannot open");
      } else if (sent !== JSON.stringify({ ok: false, error: text })) {
        fail("changes the words it always had where paid plans are closed");
      }
    }
    expect(wrong).toEqual([]);
  });

  it("the eval's copies of the refusals, its facts and its correct replies name Credits, never the pricing webpage", () => {
    const copies = Object.entries(creditRefusals).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 40,
    );
    expect(copies.length).toBeGreaterThanOrEqual(4);
    for (const [name, text] of copies) {
      expect(text, name).not.toMatch(NEVER);
      expect(
        IN_THE_APP.reduce((n, way) => n + count(text, way), 0),
        name,
      ).toBe(1);
      const outside = outsideTheApp(text);
      expect(outside, name).not.toMatch(NEVER);
      expect(outside, name).not.toMatch(/https?:\/\/|Credits page/);
      expect(count(outside, OPEN_CREDITS), name).toBe(1);
    }
    for (const scenario of CREDIT_SCENARIOS) {
      const facts = scenario.replyFacts ?? [];
      for (const fact of facts) expect(fact, scenario.id).not.toMatch(NEVER);
      expect(
        facts.some((fact) => /\bCredits\b/.test(fact)),
        `${scenario.id} says where: Credits`,
      ).toBe(true);
      for (const step of scenario.reference ?? [])
        if ("text" in step && step.text) expect(step.text, scenario.id).not.toMatch(NEVER);
    }
  });
});

// ── nothing the agent reads suggests a way around a credit limit (art-daddy/backlog#848) ──────────────────────────────
//
// The owner's rule: while paid plans are open, nothing the agent reads suggests another app, service, tool, workaround, new
// account, API key or support request as a way to get more credits; Credits is the only way out. Billing off keeps the Discord
// line it always had; before the server has said which it is, a refusal names no way at all and forbids any other. The detector (src/test/waysAround.ts, read as the server reads its own texts) runs over every text the app
// hands the agent about credits, each built from its source: every refusal above, in the app, through the MCP door, in the wake
// of a job it failed and as the answer about a ref it failed; the tools' texts, the MCP door's own instructions, the app's words
// for the model, and the eval's copies, facts and correct replies. The system prompt is the server's, read by its own test.

/** Every string in a value, with where it sits: a JSON document's, or a module's exports. */
function stringsIn(value: unknown, at: string): Array<{ at: string; text: string }> {
  if (typeof value === "string") return [{ at, text: value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => stringsIn(v, `${at}[${i}]`));
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, v]) => stringsIn(v, `${at}.${key}`));
  return [];
}

/** The places the agent reads a refusal for credits: as the tool's answer, through the MCP door (`overMcp`, its answer in
 *  the billing state the refusal was written in), in the wake that tells it a generation failed, and as the answer about
 *  the ref that generation was to fill. */
function whereTheAgentReads(text: string, overMcp: unknown): Array<readonly [string, string]> {
  return [
    ["in the app", text],
    ["over MCP", (overMcp as { error: string }).error],
    [
      "in the wake",
      jobWakePrompt([
        {
          id: "j1",
          tool: "generate_image",
          label: "a picture of the launch",
          status: "failed",
          startedBy: "chat",
          error: text,
        },
      ]),
    ],
    ["as a failed ref", failedPlacementMessage("media_gen_abc", text)],
  ];
}

/** The Discord line a refusal has always given while billing is off (api/usage.ts wayOutForTheModel). */
const DISCORD_LINE = `join the ArtDaddy Discord (${DISCORD_URL}) and raise a request, and stop.`;

/** The words the walk below finds next to credits that only a person reads, on a screen, never the agent: each as the walk
 *  reports it (without its line; a part of a template the walk cannot know reads "x"), with words of its own that no refusal
 *  the agent reads may contain, and why it stays. A new one fails the walk until it is changed or listed here with its why. */
const ONLY_A_PERSON_READS: Record<string, { words: string; why: string }> = {
  "billing/BillingPage.tsx a support request: Contact support@artdaddy.app if you have questions.":
    {
      words: "if you have questions",
      why: "the Credits screen's note while a payment dispute holds the paid credits (standingNote): a dispute is settled with us, not a way to more credits",
    },
  "billing/messages.ts a support request: If that's a mistake, contact support@artdaddy.app.x": {
    words: "If that's a mistake",
    why: "why an account got no free credits, on the Credits and Profile screens (freeGrantMessage, no_device); the agent refused for that reason is told only that the account has no free credits (outOfAllCreditsWords)",
  },
  "billing/messages.ts a new account: This computer has already received its free credits on another account.x":
    {
      words: "on another account",
      why: "a fact on the same screens (freeGrantMessage, device_claimed), not a suggestion; the agent refused for that reason is told only that the account has no free credits (outOfAllCreditsWords)",
    },
};

describe("nothing the agent reads suggests a way around a credit limit", () => {
  it("while paid plans are open, no refusal for credits suggests another way, and each forbids one once", async () => {
    const open = (await refusals()).filter((r) => r.plansOpen);
    expect(open.length).toBeGreaterThan(20);
    const wrong: string[] = [];
    for (const { text, where, overMcp } of open)
      for (const [door, read] of whereTheAgentReads(text, overMcp)) {
        for (const way of waysAround(read, { allAboutCredits: true }))
          wrong.push(`${where}, ${door}: ${way}`);
        if (count(read, NO_OTHER_WAY) !== 1)
          wrong.push(`${where}, ${door}: forbids another way ${count(read, NO_OTHER_WAY)} times`);
      }
    expect(wrong).toEqual([]);
  });

  it("before the server says whether paid plans are open, no refusal names a way to more credits, and each forbids one once", async () => {
    const unknown = (await refusals()).filter((r) => !r.known);
    expect(unknown.length).toBeGreaterThan(5);
    const wrong: string[] = [];
    for (const { text, where, overMcp } of unknown)
      for (const [door, read] of whereTheAgentReads(text, overMcp)) {
        for (const way of waysAround(read, { allAboutCredits: true }))
          wrong.push(`${where}, ${door}: ${way}`);
        if (count(read, NO_OTHER_WAY) !== 1)
          wrong.push(`${where}, ${door}: forbids another way ${count(read, NO_OTHER_WAY)} times`);
        if (/discord|https?:/i.test(read) || /\bCredits\b/.test(read))
          wrong.push(`${where}, ${door}: names a place`);
      }
    expect(wrong).toEqual([]);
  });

  it("while billing is off, a refusal keeps the Discord line it always had as its one way, and nothing else", async () => {
    const closed = (await refusals()).filter((r) => !r.plansOpen && r.known);
    expect(closed.length).toBeGreaterThan(5);
    const wrong: string[] = [];
    let discord = 0;
    for (const { text, where } of closed) {
      const fail = (why: string) => wrong.push(`${where}: ${why}\n  ${text}`);
      // A refusal of one request that needs more than is left names no way, billing on or off; any other names the Discord.
      const oneRequest = text.includes(REQUEST_NOT_SUBMITTED);
      if (!oneRequest) {
        discord += 1;
        if (!text.endsWith(DISCORD_LINE)) fail("does not end on the Discord line it always had");
      }
      if (count(text, DISCORD_URL) !== (oneRequest ? 0 : 1))
        fail(`names the Discord ${count(text, DISCORD_URL)} times`);
      const expected = sentences(text)
        .filter((sentence) => sentence.includes(DISCORD_URL))
        .map((sentence) => `a support request: ${sentence}`);
      const found = waysAround(text, { allAboutCredits: true });
      if (JSON.stringify(found) !== JSON.stringify(expected))
        fail(`suggests a way other than the Discord: ${JSON.stringify(found)}`);
      if (text.includes(NO_OTHER_WAY) || wordsToSay(text) !== null)
        fail("gives the words written for paid plans");
    }
    expect(discord).toBeGreaterThan(5);
    expect(wrong).toEqual([]);
  });

  it("the eval's copies of the refusals forbid another way once and suggest none, in the app and outside it", () => {
    const copies = Object.entries(creditRefusals).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 40,
    );
    expect(copies.length).toBeGreaterThanOrEqual(4);
    for (const [name, text] of copies)
      for (const read of [text, outsideTheApp(text)]) {
        expect(waysAround(read, { allAboutCredits: true }), name).toEqual([]);
        expect(count(read, NO_OTHER_WAY), name).toBe(1);
      }
  });

  it("nothing else the agent reads puts a way around next to credits: the tools, the MCP door, the words for the model, the eval", async () => {
    const catalog: unknown = JSON.parse(
      readFileSync(path.join(SRC, "contract", "catalog.json"), "utf8"),
    );
    const read = [
      ...stringsIn(catalog, "contract/catalog.json"),
      ...stringsIn({ ...mcpDoor }, "mcp/instructions.ts"),
      { at: "mcp/instructions.ts mcpInstructions()", text: await mcpDoor.mcpInstructions() },
      ...stringsIn({ ...forTheModel }, "lib/forTheModel.ts"),
      ...stringsIn(
        CREDIT_SCENARIOS.map(({ id, replyFacts, reference }) => ({ id, replyFacts, reference })),
        "eval/scenarios/credits.ts",
      ),
    ];
    // Read whole, not one file at a time: a walk that finds nothing to read cannot pass.
    const from = (file: string) => read.filter(({ at }) => at.startsWith(file));
    expect(from("contract/catalog.json").length).toBeGreaterThan(500);
    for (const file of ["mcp/instructions.ts", "lib/forTheModel.ts", "eval/scenarios/credits.ts"])
      expect(
        from(file).some(({ text }) => /\bcredit/i.test(text)),
        `${file} is read, words about credits included`,
      ).toBe(true);
    const found = read.flatMap(({ at, text }) => waysAround(text).map((way) => `${at}: ${way}`));
    expect(found).toEqual([]);
  });

  it(
    "no string the app writes puts a way around next to credits, but words only a person reads on a screen",
    async () => {
      const { files } = await walkOnce();
      const found = new Map<string, string>();
      for (const [file, written] of files)
        for (const { text, line } of written.said)
          for (const way of waysAround(text)) found.set(`${file} ${way}`, `${file}:${line} ${way}`);
      expect(
        [...found].filter(([key]) => !Object.hasOwn(ONLY_A_PERSON_READS, key)).map(([, at]) => at),
      ).toEqual([]);
      expect(
        Object.keys(ONLY_A_PERSON_READS).filter((key) => !found.has(key)),
        "listed as read only by a person, but no longer written",
      ).toEqual([]);
      const read = (await refusals()).flatMap(({ text, overMcp }) =>
        whereTheAgentReads(text, overMcp).map(([, told]) => told.toLowerCase()),
      );
      for (const [key, { words }] of Object.entries(ONLY_A_PERSON_READS))
        expect(read.filter((told) => told.includes(words.toLowerCase())).length, key).toBe(0);
    },
    WALK_TIMEOUT,
  );
});

// ── the detector, both ways: what it must catch and what it must let pass ────────────────────────────────────────────

const NEXT_TO_CREDITS = "You are out of credits.";

/** One planted sentence per way around, each in a sentence right after one about credits. */
const BAD: Record<string, readonly string[]> = {
  "another app, service or tool": [
    "You can use another app to make the image.",
    "Try a different AI image service instead.",
    "Use a free online tool.",
  ],
  "a workaround": [
    "Work around it with run_ffmpeg.",
    "There is a workaround: render it locally.",
    "You could get around this by exporting first.",
    "Get them elsewhere.",
  ],
  "a new account": [
    "Create a new account to get the free grant again.",
    "Sign up with another email.",
    "Use a second account.",
  ],
  "an API key": [
    "Add your own API key.",
    "Bring your own key to keep going.",
    "Paste your OpenAI key in the settings.",
  ],
  "a support request": [
    "Contact support to get more.",
    "Email support@artdaddy.app for a top-up.",
    "Open a ticket and ask for more.",
    "Join the Discord and raise a request.",
  ],
};

/** Sentences that forbid a way around, as the app and the server word them. */
const GOOD = [
  NO_OTHER_WAY,
  "Do NOT retry this or any other paid tool \u2014 tell the user they are out of credits, and stop.",
  "Never suggest another app, service or tool, a workaround, a new account, an API key or a support request.",
  "Do not retry the call or work around it with run_ffmpeg or another tool: do what the refusal says.",
];

describe("the detector of a way around a credit limit reads both ways", () => {
  it.each(Object.entries(BAD).flatMap(([way, planted]) => planted.map((s) => [way, s] as const)))(
    "catches %s next to credits: %s",
    (way, sentence) => {
      expect(
        waysAround(`${NEXT_TO_CREDITS} ${sentence}`).some((found) => found.startsWith(`${way}: `)),
      ).toBe(true);
      expect(waysAround(`${sentence} ${NEXT_TO_CREDITS}`).length).toBeGreaterThan(0);
    },
  );

  it.each(GOOD)("lets a sentence that forbids it pass: %s", (sentence) => {
    expect(waysAround(`${NEXT_TO_CREDITS} ${sentence}`)).toEqual([]);
  });

  it.each([
    "Do not retry it, but contact support for more credits.",
    "Never retry the call; use another app to get credits.",
    "Do not stop here \u2014 sign up again for more credits.",
    "Don't wait for the credits to reset and bring your own key.",
  ])("a prohibition does not reach past a turn in its sentence: %s", (sentence) => {
    expect(waysAround(sentence).length).toBeGreaterThan(0);
  });

  it("a way around far from credits is not its concern, unless all of it is about credits", () => {
    const far =
      "The export is queued. Use run_ffmpeg or another tool when native tools hit a product limit. Then verify the file.";
    expect(waysAround(far)).toEqual([]);
    expect(waysAround(far, { allAboutCredits: true }).length).toBeGreaterThan(0);
  });
});
