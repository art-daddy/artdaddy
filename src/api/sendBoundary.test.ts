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
  "api/sessionGate.ts": { calls: 1, why: "accountFetch itself" },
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

/** How often `text` takes the platform's own `fetch`, to call it or to hand it on. A type and another object's method of
 *  that name do not count. */
function fetchesIn(file: string, text: string): number {
  let calls = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "fetch") {
      const { parent } = node;
      const member = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const platforms =
        !member || /^(?:globalThis|window|self)$/.test(parent.expression.getText());
      if (platforms && !ts.isTypeQueryNode(parent) && !ts.isTypeElement(parent)) calls += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return calls;
}

describe("the way out for a request of an account", () => {
  it(
    "is accountFetch alone: every other request of the app is listed here with the reason",
    async () => {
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
      const found: Record<string, number> = {};
      for (const file of files) {
        const rel = file.slice(src.length + 1).replace(/\\/g, "/");
        // Test helpers, the scripted eval and the preview's own probes are in no build a person gets.
        if (/^(?:test|eval)\/|\/__/.test(rel)) continue;
        const text = read(file);
        const ways =
          (OTHER_WAYS_OUT.test(text) ? 1 : 0) +
          (/\bfetch\b/.test(text) ? fetchesIn(file, text) : 0);
        if (ways) found[rel] = ways;
      }
      const listed = Object.fromEntries(
        Object.entries(NOT_FOR_AN_ACCOUNT).map(([file, { calls }]) => [file, calls]),
      );
      expect(found).toEqual(listed);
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
