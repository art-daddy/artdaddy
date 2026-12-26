// The other half of the rule in ./sessionGate.ts. Its own test follows a request through the one place that sends for an
// account; this one keeps that the only place, and keeps what is held back to be sent later whoever's it was.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../platform/host", () => ({
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
  resolveHostInfo: async () => undefined,
}));

import { useAuth } from "../store/auth";
import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";
import { __resetAgentEvents, flushAgentEvents, recordToolCall } from "./agentEvents";
import { __resetAppEvents, reportAppEvent } from "./appEvents";
import { setClerkTokenProvider, verifyAccess } from "./auth";
import { __resetEditorEvents, flushEditorEvents, recordEdit } from "./editorEvents";
import { identityChanged } from "./identity";
import { __testing, holdUntilVerified, sessionSettled } from "./sessionGate";

/** Every `fetch` of the app that is not `accountFetch`: how many the file has, and why nothing of an account is in it. */
const NOT_FOR_AN_ACCOUNT: Record<string, { calls: number; why: string }> = {
  "api/sessionGate.ts": {
    calls: 2,
    why: "accountFetch itself, and the build question that may go before the yes (below)",
  },
  "api/auth.ts": { calls: 1, why: "the check of the session, which everything else waits for" },
  "api/desktopAuth.ts": {
    calls: 2,
    why: "a sign-in's code, a session's renewal and its end: what makes and unmakes a session",
  },
  "api/authEvents.ts": { calls: 1, why: "a step of a sign-in, under a random number" },
  "api/sse.ts": { calls: 1, why: "nothing but its own test calls it" },
  "tools/import.ts": { calls: 1, why: "a public link the person gave" },
  "tools/transcribe.ts": { calls: 1, why: "the speech model, a public download" },
  "components/ClipWaveform.tsx": { calls: 1, why: "a media file on this PC" },
  "preview/audioEngine.ts": { calls: 1, why: "a media file on this PC" },
  "preview/loader.ts": { calls: 1, why: "a media file on this PC" },
  "preview/rangeRead.ts": { calls: 2, why: "a media file on this PC" },
  "preview/stillAnimation.ts": { calls: 1, why: "a media file on this PC" },
  "preview/wavChunks.ts": { calls: 1, why: "a media file on this PC" },
};

const OTHER_WAYS_OUT =
  /\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b|\bsendBeacon\s*\(|@tauri-apps\/plugin-http/;

/** Every `workNow()` of the app: how many the file has, and why asking as whoever is signed in at that moment is right
 *  there. Work that waited first goes on as it was asked for (a tool's ctx.work, a record's owner, resumedWork). */
const ASKED_NOW: Record<string, { calls: number; why: string }> = {
  "api/agentEvents.ts": { calls: 1, why: "a turn's trace, stamped as the turn starts" },
  "api/ai.ts": { calls: 1, why: "a paid call whose caller has no work of its own, at the call" },
  "api/appEvents.ts": { calls: 1, why: "an app event, stamped as it happens" },
  "api/auth.ts": { calls: 2, why: "an unmarked request at its send, and the check of the session" },
  "api/editorEvents.ts": { calls: 1, why: "the first edit of a batch held to be sent later" },
  "api/exportEvents.ts": { calls: 1, why: "a report without an owner, before its first wait" },
  "api/orders.ts": { calls: 6, why: "the default, which no caller of the app leaves in place" },
  "api/sessionGate.ts": { calls: 3, why: "its own answers about now" },
  "api/uploads.ts": { calls: 2, why: "the default, which no caller of the app leaves in place" },
  "components/MenuBar.tsx": { calls: 1, why: "the press of Export, before the save dialog" },
  "mcp/bridge.ts": { calls: 1, why: "the first line of an outside agent's call" },
  "observability/sentry.ts": { calls: 1, why: "an error report, as it is made" },
  "store/chat.ts": { calls: 3, why: "a press: a prompt, Compact, feedback" },
  "timeline/render.ts": {
    calls: 1,
    why: "an export a person starts; a restart of it keeps theirs",
  },
  "update/compatibility.ts": {
    calls: 1,
    why: "the build question sent beside a sign-in, as it is asked",
  },
};

/** The one question that leaves before the server's yes (./sessionGate.ts), and every file with a hand in it. */
const BEFORE_THE_YES: Record<string, string> = {
  "api/sessionGate.ts":
    "lets it out: only the build check of the app's server, with a token, while that sign-in's check is out",
  "api/auth.ts": "puts the token on it, and does nothing about its answer, a 401 included",
  "update/compatibility.ts":
    "asks it: nothing is spent or uploaded, and the answer is used only after the yes",
};

/** The functions that take "now" when the work is left out, and where the work goes: the argument's place, or a field
 *  of the second argument. */
const TAKES_WORK: Record<string, number | "field"> = {
  getOrder: 2,
  orderKnownToServer: 2,
  waitForOrder: "field",
  downloadOrderResult: 2,
  ackOrder: 1,
  acknowledgeAcceptedOrder: 1,
  uploadClip: 2,
  discardUploads: 1,
  sessionHeld: 0,
  whenSessionVerified: 1,
};

/** Every source file a person's build has, by its path under src. */
async function appSources(): Promise<[string, string][]> {
  const src = join(__dirname, "..");
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(name)) out.push(p);
    }
    return out;
  };
  const files = walk(src);
  const read = await readAhead(files);
  return (
    files
      .map((file): [string, string] => [file.slice(src.length + 1).replace(/\\/g, "/"), read(file)])
      // Test helpers, the scripted eval and the preview's own probes are in no build a person gets.
      .filter(([rel]) => !/^(?:test|eval)\/|\/__/.test(rel))
  );
}

/** How often `text` takes the platform's own `fetch`, to call it or to hand it on. A type and another object's method of
 *  that name do not count. */
function fetchesIn(file: string, text: string): number {
  let calls = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "fetch") {
      const { parent } = node;
      const member = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const platforms = !member || /^(?:globalThis|window|self)$/.test(parent.expression.getText());
      if (platforms && !ts.isTypeQueryNode(parent) && !ts.isTypeElement(parent)) calls += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return calls;
}

/** The calls of a plain name in `text`. */
function callsIn(file: string, text: string): { name: string; args: readonly ts.Expression[] }[] {
  const calls: { name: string; args: readonly ts.Expression[] }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression))
      calls.push({ name: node.expression.text, args: node.arguments });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return calls;
}

describe("the way out for a request of an account", () => {
  it(
    "is accountFetch alone: every other request of the app is listed here with the reason",
    async () => {
      const found: Record<string, number> = {};
      for (const [rel, text] of await appSources()) {
        const ways =
          (OTHER_WAYS_OUT.test(text) ? 1 : 0) + (/\bfetch\b/.test(text) ? fetchesIn(rel, text) : 0);
        if (ways) found[rel] = ways;
      }
      const listed = Object.fromEntries(
        Object.entries(NOT_FOR_AN_ACCOUNT).map(([file, { calls }]) => [file, calls]),
      );
      expect(found).toEqual(listed);
    },
    HANG_TIMEOUT_MS,
  );

  it(
    "lets one question out before the server's yes, the build check beside a sign-in: its files are listed here",
    async () => {
      const found = (await appSources())
        .filter(([, text]) => /\b(?:buildCheckFetch|fetchBesideSignIn)\b/.test(text))
        .map(([file]) => file);
      expect(found.sort()).toEqual(Object.keys(BEFORE_THE_YES).sort());
    },
    HANG_TIMEOUT_MS,
  );

  it(
    "is asked for as whoever is signed in now only where listed, and every later send names whose work it is",
    async () => {
      const names = ["workNow", "transferFetch", ...Object.keys(TAKES_WORK)];
      const anyOfThem = new RegExp(`\\b(?:${names.join("|")})\\b`);
      const now: Record<string, number> = {};
      const transfers: string[] = [];
      const unnamed: string[] = [];
      for (const [rel, text] of await appSources()) {
        if (!anyOfThem.test(text)) continue;
        for (const { name, args } of callsIn(rel, text)) {
          if (name === "workNow") now[rel] = (now[rel] ?? 0) + 1;
          if (name === "transferFetch") {
            transfers.push(rel);
            if (!args[1]?.getText().startsWith("owned(")) unnamed.push(`${rel}: ${name}`);
          }
          const place = Object.hasOwn(TAKES_WORK, name) ? TAKES_WORK[name] : undefined;
          if (place === undefined) continue;
          const named =
            place === "field"
              ? args[1] !== undefined &&
                ts.isObjectLiteralExpression(args[1]) &&
                args[1].properties.some((p) => p.name?.getText() === "work")
              : args.length > place;
          if (!named) unnamed.push(`${rel}: ${name}`);
        }
      }
      expect(now).toEqual(
        Object.fromEntries(Object.entries(ASKED_NOW).map(([file, { calls }]) => [file, calls])),
      );
      expect(transfers.sort()).toEqual(["api/orders.ts", "api/uploads.ts"]);
      expect(unnamed).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );
});

describe("what is held back to be sent later", () => {
  const session = { token: "" };

  /** `account` signs in, over whoever is there, and the server confirms it. */
  async function signIn(account: string): Promise<void> {
    identityChanged();
    session.token = `h.${Buffer.from(JSON.stringify({ sub: account })).toString("base64url")}.s`;
    await verifyAccess();
    sessionSettled("verified");
  }

  afterEach(() => {
    __resetEditorEvents();
    __resetAgentEvents();
    __resetAppEvents();
    __testing.reset();
    setClerkTokenProvider(null);
    useAuth.setState({ status: "checking", profile: null, hasStoredSession: false });
  });

  // The account's name is read a moment after its sign-in, so nothing here has it yet: that moment is the one tested.
  it.each([
    {
      what: "a hand edit",
      record: (project: string) => recordEdit("move", project),
      send: () => flushEditorEvents(),
    },
    {
      what: "a tool call of the assistant",
      record: (tool: string) => recordToolCall({ name: tool, ok: true, ms: 1 }),
      send: () => flushAgentEvents(),
    },
    {
      what: "a project opened while the session was being checked",
      record: (project: string) => {
        useAuth.setState({ status: "checking" });
        void reportAppEvent("project_opened", { projectId: project });
      },
      send: async () => useAuth.setState({ status: "unlocked" }),
    },
  ])("$what is reported for whoever did it, never for the next one to sign in", async (kind) => {
    const server = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}'));
    vi.stubGlobal("fetch", server);
    setClerkTokenProvider(async () => session.token);
    useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
    holdUntilVerified();
    await signIn("user_a");
    kind.record("of-a");
    await signIn("user_b");
    kind.record("of-b");
    await kind.send();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reported = server.mock.calls.flatMap(([, init]) =>
      typeof init?.body === "string" ? (init.body.match(/of-[ab]/g) ?? []) : [],
    );
    expect(reported).toEqual(["of-b"]);
  });
});
