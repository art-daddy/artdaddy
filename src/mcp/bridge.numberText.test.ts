// A number written as text, and the canvas size written as JSON text, through the whole path a tool
// call takes (art-daddy/backlog#209).
//
// Some models over MCP write a number as a JSON string: "1920" where the schema says integer. Before
// the dispatch boundary read it, set_project_settings took the text as "no size given", kept the
// canvas and still answered ok, and a keyframe stored the text. Both callers reach a tool through the
// same door (the MCP bridge -> the tool host -> the registry; the in-app agent -> the tool host -> the
// registry), so both are driven here, against the REAL tools on an in-memory project. Only Tauri's
// file system and the project list are stand-ins. "The same result" is judged on what the person
// would see: the reply and the saved project.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FsLike } from "../tools/store";

const h = vi.hoisted(() => ({ fs: null as unknown }));

vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: { localTools: true, fileSystem: true }, apiBaseUrl: "" },
}));
vi.mock("../observability/sentry", () => ({ captureError: () => undefined }));
vi.mock("../api/appEvents", () => ({ reportMcpEvent: () => undefined }));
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
  // Where the desktop app keeps its projects and their list, so the project's own copy of the
  // canvas is saved as it is on a real disk.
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
const TIMELINE = `${ACTIVE}/internals/timeline.json`;
const PROJECT = `${ACTIVE}/internals/project.json`;

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
const parentOf = (p: string): string => norm(p).slice(0, Math.max(0, norm(p).lastIndexOf("/")));

/** An in-memory disk that knows its folders, as the project registry needs. */
class DiskWithFolders implements FsLike {
  files = new Map<string, string>();
  dirs = new Set<string>();
  async exists(p: string): Promise<boolean> {
    return this.files.has(norm(p)) || this.dirs.has(norm(p));
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(norm(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(norm(p), c);
    await this.mkdir(parentOf(p));
  }
  async mkdir(p: string): Promise<void> {
    for (let cur = norm(p); cur && !this.dirs.has(cur); cur = parentOf(cur)) this.dirs.add(cur);
  }
}

const CLIP = { id: "a", media_ref: "a.mp4", timeline_in: 0, timeline_out: 90 };

/** A fresh project: 1080x1920 at 30 fps, one video clip. */
async function freshProject(): Promise<DiskWithFolders> {
  const fs = new DiskWithFolders();
  await fs.writeTextFile(
    PROJECT,
    JSON.stringify({
      id: "proj_active",
      name: "Active",
      settings: { canvas: { width: 1080, height: 1920, fps: 30 } },
    }),
  );
  await fs.writeTextFile(
    TIMELINE,
    JSON.stringify({
      units: "frames",
      canvas: { width: 1080, height: 1920, fps: 30 },
      tracks: [{ id: "v1", kind: "video", z: 1, clips: [CLIP] }],
    }),
  );
  await fs.writeTextFile(
    `${DATA}/projects.json`,
    JSON.stringify({
      version: 1,
      activeProjectId: "proj_active",
      projects: [
        { id: "proj_active", name: "Active", path: ACTIVE, lastOpenedAt: "2026-11-29T00:00:00Z" },
      ],
    }),
  );
  return fs;
}

type Caller = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** An outside agent over MCP: a `tools/call` through the bridge Rust forwards to; the reply's text. */
const overMcp: Caller = async (name, args) => {
  const { dispatch } = await import("./bridge");
  const res = (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  } as never)) as { content: Array<{ text: string }> };
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
};

/** The in-app agent: the tool host the chat runs every tool through (store/chat.ts runTool). */
const inApp: Caller = async (name, args) => {
  const { openToolHost } = await import("../tools/host");
  return (await openToolHost("proj_active").run(name, args, {
    surface: "app",
    signal: new AbortController().signal,
    work: undefined,
  })) as Record<string, unknown>;
};

/** Run one call on a fresh project; the reply, and the project as saved afterwards. */
async function outcome(caller: Caller, name: string, args: Record<string, unknown>) {
  const fs = await freshProject();
  h.fs = fs;
  const { registerTestDocument, flushTestDocuments } = await import("../test/timelineKit");
  const { closeToolHost } = await import("../tools/host");
  closeToolHost();
  registerTestDocument(ACTIVE);
  const reply = await caller(name, args);
  await flushTestDocuments();
  const timeline = JSON.parse(await fs.readTextFile(TIMELINE)) as Record<string, unknown>;
  const project = JSON.parse(await fs.readTextFile(PROJECT)) as Record<string, unknown>;
  return { reply, timeline, project };
}

const canvasOf = (o: { timeline: Record<string, unknown> }) => o.timeline.canvas;
const clipOf = (o: { timeline: Record<string, unknown> }) =>
  (o.timeline.tracks as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0];

beforeAll(async () => {
  // The first call imports every tool the registry holds. On a busy machine that alone has taken
  // longer than a test's 30 s, so it is paid here, once.
  await Promise.all([
    import("./bridge"),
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
  const { useAuth } = await import("../store/auth");
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  window.history.replaceState({}, "", "/p/proj_active");
});
afterEach(async () => {
  const { resetTestDocuments } = await import("../test/timelineKit");
  const { closeToolHost } = await import("../tools/host");
  await resetTestDocuments();
  closeToolHost();
});

describe.each([
  ["over MCP", overMcp],
  ["from the in-app agent", inApp],
] as const)("a number written as text, %s", (_who, caller) => {
  it('"1920" for the canvas size resizes the canvas exactly as 1920 does', async () => {
    const asNumber = await outcome(caller, "set_project_settings", {
      size: { width: 1920, height: 1080 },
    });
    const asText = await outcome(caller, "set_project_settings", {
      size: { width: "1920", height: "1080" },
    });
    expect(asNumber.reply).toMatchObject({ ok: true, resolution: "1920x1080" });
    expect(canvasOf(asNumber)).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(asNumber.project.settings).toEqual({ canvas: { width: 1920, height: 1080, fps: 30 } });
    // The reply, the timeline and the project's own copy of the canvas: all the same.
    expect(asText.reply).toEqual(asNumber.reply);
    expect(asText.timeline).toEqual(asNumber.timeline);
    expect(asText.project.settings).toEqual(asNumber.project.settings);
  });

  it('"24" for the frame rate changes it, and rescales the clip, exactly as 24 does', async () => {
    const asNumber = await outcome(caller, "set_project_settings", { fps: 24 });
    const asText = await outcome(caller, "set_project_settings", { fps: "24" });
    expect(canvasOf(asNumber)).toEqual({ width: 1080, height: 1920, fps: 24 });
    expect(clipOf(asNumber)).toMatchObject({ timeline_in: 0, timeline_out: 72 });
    expect(asNumber.project.settings).toEqual({ canvas: { width: 1080, height: 1920, fps: 24 } });
    expect(asText.reply).toEqual(asNumber.reply);
    expect(asText.timeline).toEqual(asNumber.timeline);
    expect(asText.project.settings).toEqual(asNumber.project.settings);
  });

  it("keyframes written as text are saved as the numbers they are", async () => {
    const keyframes = (t1: unknown, v0: unknown, v1: unknown) => ({
      clip_id: "a",
      property: "opacity",
      keyframes: [
        { t: 0, v: v0 },
        { t: t1, v: v1 },
      ],
    });
    const asNumber = await outcome(caller, "set_keyframes", keyframes(30, 1, 0.25));
    const asText = await outcome(caller, "set_keyframes", keyframes("30", "1", "0.25"));
    expect(clipOf(asNumber).opacity).toEqual([
      { t: 0, v: 1 },
      { t: 30, v: 0.25 },
    ]);
    expect(asText.reply).toEqual(asNumber.reply);
    expect(asText.timeline).toEqual(asNumber.timeline);
  });

  it("text that is not a plain number is answered as before: nothing read, nothing changed", async () => {
    // "1920px" is not a number the rule reads, so the canvas resolver gets the text, as it always
    // did, and takes it as "no size given". The canvas must not move.
    const units = await outcome(caller, "set_project_settings", {
      size: { width: "1920px", height: "1080px" },
    });
    expect(canvasOf(units)).toEqual({ width: 1080, height: 1920, fps: 30 });
    // Out of range as text is not clamped into range: 999 as a NUMBER would be clamped to 120.
    const outOfRange = await outcome(caller, "set_project_settings", { fps: "999" });
    expect(canvasOf(outOfRange)).toEqual({ width: 1080, height: 1920, fps: 30 });
  });
});

// The canvas size itself written as text: `size` takes an object or "WIDTHxHEIGHT", and a model
// over MCP sent the object as its JSON text, with null as the text "null". These are the exact
// arguments it sent (the fps "null" too), which the tool used to refuse.
describe.each([
  ["over MCP", overMcp],
  ["from the in-app agent", inApp],
] as const)("the canvas size written as JSON text, %s", (_who, caller) => {
  it("the size object's JSON text resizes the canvas exactly as the retry the agent fell back on", async () => {
    const sent = await outcome(caller, "set_project_settings", {
      size: '{"width": 1920, "height": 1080}',
      fps: "null",
    });
    const retry = await outcome(caller, "set_project_settings", {
      fps: "null",
      size: "1920x1080",
    });
    expect(retry.reply).toMatchObject({ ok: true, resolution: "1920x1080" });
    expect(sent.reply).toEqual(retry.reply);
    expect(sent.timeline).toEqual(retry.timeline);
    expect(sent.project.settings).toEqual(retry.project.settings);
  });

  it('size "null" on a frame-rate change leaves the canvas and changes the frame rate', async () => {
    const sent = await outcome(caller, "set_project_settings", { fps: 24, size: "null" });
    const asNull = await outcome(caller, "set_project_settings", { fps: 24, size: null });
    expect(asNull.reply).toMatchObject({ ok: true, resolution: "1080x1920", fps: 24 });
    expect(sent.reply).toEqual(asNull.reply);
    expect(sent.timeline).toEqual(asNull.timeline);
  });
});
