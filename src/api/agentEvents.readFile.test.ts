// The usage record of a read_file call, from both doors a call comes in by: the in-app agent's turn
// (agent/loop.ts runCall -> the chat's tool host -> the registry) and a program over MCP (mcp/bridge.ts ->
// the tool host -> the registry). Each reads a real document on an in-memory disk (a text file, one page of a
// PDF, one section of a Word file) and looks at the tool_call record the app buffers to send to our service,
// where it is kept with the account: it holds the facts of the read and none of the document's words. What
// the model or the program is given is not cut: it still reads every word. Only Tauri's file system and the
// project list are stand-ins, as in mcp/bridge.numberText.test.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PendingCall, RoundResultDTO } from "../agent/types";
import { makeDocx } from "../test/docxWriter";
import { makePdf } from "../test/pdfWriter";
import { ReadDisk } from "../test/readDisk";
import type { FsLike } from "../tools/store";
import {
  __bufferedAgentEvents,
  __resetAgentEvents,
  agentEventContext,
  type AgentEvent,
} from "./agentEvents";

const h = vi.hoisted(() => ({ fs: null as unknown }));

vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: { localTools: true, fileSystem: true }, apiBaseUrl: "" },
}));
vi.mock("../observability/sentry", () => ({ captureError: () => undefined }));
vi.mock("./appEvents", () => ({ reportMcpEvent: () => undefined }));
vi.mock("../update/compatibility", async (original) => ({
  ...(await original<typeof import("../update/compatibility")>()),
  compatibilityAllowsWork: () => true,
  assertCompatibleClient: () => undefined,
}));
vi.mock("../store/projects", () => ({
  useProjects: {
    getState: () => ({
      activeId: "proj_active",
      active: { id: "proj_active", name: "Active" },
      projects: [{ id: "proj_active", name: "Active" }],
      refresh: async () => undefined,
    }),
  },
}));
vi.mock("../tools/dataRoot", async (original) => ({
  ...(await original<typeof import("../tools/dataRoot")>()),
  projectDirFor: async () => "C:/appdata/ArtDaddy/projects/proj_active",
  projectsRoot: async () => "C:/appdata/ArtDaddy/projects",
  registryPath: async () => "C:/appdata/ArtDaddy/projects.json",
}));
vi.mock("../tools/tauri", async () => {
  const { ProjectStoreAccess } = await import("../tools/store");
  const { makeRunner } = await import("../test/timelineKit");
  return {
    makeTauriContext: async (dir: string) => ({
      store: new ProjectStoreAccess(dir, h.fs as FsLike),
      runner: makeRunner(),
    }),
  };
});

const DATA = "C:/appdata/ArtDaddy";
const ACTIVE = `${DATA}/projects/proj_active`;

/** The documents' own words: none is in a path the calls name. */
const WORDS = [
  "Quillfeather",
  "Brambleton",
  "48151623",
  "Marlowcrest",
  "Vantablue",
  "90210417",
  "Thistledown",
  "27182818",
  "Oxbridgeworth",
  "77345120",
  "Hallowmere",
];

function freshDisk(): ReadDisk {
  const disk = new ReadDisk();
  disk.put(
    `${ACTIVE}/internals/project.json`,
    JSON.stringify({
      id: "proj_active",
      name: "Active",
      settings: { canvas: { width: 1080, height: 1920, fps: 30 } },
    }),
  );
  disk.put(
    `${ACTIVE}/internals/timeline.json`,
    JSON.stringify({
      units: "frames",
      canvas: { width: 1080, height: 1920, fps: 30 },
      tracks: [{ id: "v1", kind: "video", z: 1, clips: [] }],
    }),
  );
  disk.put(
    `${DATA}/projects.json`,
    JSON.stringify({
      version: 1,
      activeProjectId: "proj_active",
      projects: [
        { id: "proj_active", name: "Active", path: ACTIVE, lastOpenedAt: "2026-12-11T00:00:00Z" },
      ],
    }),
  );
  disk.put(
    "D:/Docs/brief.txt",
    "Dear team,\nQuillfeather met Brambleton.\nThe figure is 48151623.\n",
  );
  disk.put(
    "D:/Docs/report.pdf",
    makePdf({
      pages: Array.from({ length: 12 }, (_, i) =>
        i === 6 ? ["Marlowcrest and Vantablue", "90210417"] : [`filler page ${i + 1}`],
      ),
    }),
  );
  disk.put(
    "D:/Docs/script.docx",
    makeDocx([
      { heading: 1, text: "Opening Hallowmere" },
      { p: ["the first words"] },
      { heading: 1, text: "Thistledown 27182818 closing" },
      { p: ["Oxbridgeworth signs 77345120."] },
    ]),
  );
  return disk;
}

/** What one call left: what the model or the program was given, and the tool_call records buffered. */
interface Seen {
  given: string;
  records: AgentEvent[];
}

/** A program over MCP: a tools/call through the bridge Rust forwards to. */
async function overMcp(args: Record<string, unknown>): Promise<Seen> {
  const { dispatch } = await import("../mcp/bridge");
  const res = (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name: "read_file", arguments: args },
  } as never)) as { content: Array<{ text: string }> };
  return {
    given: res.content[0].text,
    records: __bufferedAgentEvents().filter((e) => e.kind === "tool_call"),
  };
}

const round = (pending: PendingCall[], text = ""): RoundResultDTO => ({
  kind: pending.length ? "tool_calls" : "text",
  pending_calls: pending,
  final_text: text,
  error: "",
  finish_reason: pending.length ? "tool_calls" : "stop",
  usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 },
  provider_snapshot: {},
});

/** The in-app agent: a turn whose model asks for one read_file call, run through the chat's tool host as
 *  store/chat.ts runs it. The records are read when the result goes back to the model, before the turn's
 *  end sends them. */
async function inApp(args: Record<string, unknown>): Promise<Seen> {
  const [{ ClientTurnRunner }, { openToolHost }] = await Promise.all([
    import("../agent/loop"),
    import("../tools/host"),
  ]);
  const seen: Seen = { given: "", records: [] };
  const runner = new ClientTurnRunner({
    eventContext: () => ({
      ...agentEventContext(),
      surface: "app",
      project_id: "proj_active",
      model: "test-model",
      transcript_id: "chat_1",
    }),
    infer: async (input) => {
      if (input.user_text) return round([{ call_id: "c1", name: "read_file", arguments: args }]);
      seen.given = JSON.stringify(input.tool_results ?? []);
      seen.records = __bufferedAgentEvents().filter((e) => e.kind === "tool_call");
      return round([], "done");
    },
    runTool: (name, a, trace) =>
      openToolHost("proj_active").run(name, a, {
        surface: "app",
        signal: new AbortController().signal,
        trace,
        work: undefined,
      }),
    emit: () => undefined,
    mode: () => "autopilot",
    stopped: () => false,
    onUsage: () => undefined,
    session: () => ({ ok: true }),
  });
  await runner.start("read the document");
  return seen;
}

beforeAll(async () => {
  // The first call imports every tool the registry holds: paid once, here.
  await Promise.all([
    import("../mcp/bridge"),
    import("../agent/loop"),
    import("../tools/host"),
    import("../tools"),
    import("../test/timelineKit"),
  ]);
}, 180_000);

beforeEach(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 })),
  );
  __resetAgentEvents();
  const { useAuth } = await import("../store/auth");
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  window.history.replaceState({}, "", "/p/proj_active");
  h.fs = freshDisk();
  const { registerTestDocument } = await import("../test/timelineKit");
  const { closeToolHost } = await import("../tools/host");
  closeToolHost();
  registerTestDocument(ACTIVE);
});

afterEach(async () => {
  const { resetTestDocuments } = await import("../test/timelineKit");
  const { closeToolHost } = await import("../tools/host");
  await resetTestDocuments();
  closeToolHost();
  __resetAgentEvents();
});

describe.each([
  ["from the in-app agent", inApp],
  ["over MCP", overMcp],
] as const)("the record of a read_file call %s", (_door, call) => {
  it.each([
    [
      "a text file",
      { path: "D:/Docs/brief.txt" },
      { kind: "text", source: "path", shown: "the whole file (3 lines)", total_lines: 3 },
    ],
    [
      "one page of a PDF",
      { path: "D:/Docs/report.pdf", pages: "7" },
      { kind: "pdf", source: "path", shown: "page 7 of 12", total_pages: 12 },
    ],
    [
      "one section of a Word file, named by its heading's words",
      { path: "D:/Docs/script.docx", section: "Thistledown" },
      {
        kind: "docx",
        source: "path",
        shown: expect.stringMatching(/^section 2 … \(/),
        total_sections: 2,
      },
    ],
  ] as const)("reading %s keeps the facts and none of its words", async (_what, args, facts) => {
    const seen = await call(args);
    // The model, or the program, was given the document's words.
    expect(WORDS.some((w) => seen.given.includes(w))).toBe(true);
    expect(seen.records).toHaveLength(1);
    const [record] = seen.records;
    expect(record).toMatchObject({ kind: "tool_call", name: "read_file", ok: true });
    const sent = JSON.stringify(record).toLowerCase();
    for (const word of WORDS) expect(sent, word).not.toContain(word.toLowerCase());
    const kept = JSON.parse(record.result ?? "");
    expect(kept).toMatchObject({ ok: true, ...facts });
    expect(kept.chars).toBeGreaterThan(0);
    expect(kept.tokens).toBeGreaterThan(0);
    // The path stays: the privacy documents name paths in these records.
    expect(JSON.parse(record.args ?? "").path).toBe(args.path);
  });
});
