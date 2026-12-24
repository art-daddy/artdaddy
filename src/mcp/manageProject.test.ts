// `manage_project` over MCP — the door answers it itself, and it is the first thing an external
// session calls.
//
// Found by a QA sweep of 0.12.0: on a COLD start `current` answered `name: null` for a project
// that has a perfectly good name. `activeId` is restored from the persisted preference while the
// project LIST is still empty, and `current` looked the name up in that empty list — `list`
// refreshes first for exactly this reason and `current` did not. The agent's opening question,
// "what am I working on?", was answered "nothing you can name".
import { beforeEach, describe, expect, it, vi } from "vitest";

type Project = { id: string; name: string };

let projects: Project[] = [];
let activeId: string | null = null;
let opened: Project | null = null;
let refreshes = 0;

// The real store's shape: a refresh reads the list and the active id, and never sets `active`, which is the project
// last OPENED: on a cold start it is null even after a refresh. A stand-in that derived it from the list passed here
// while the app itself still answered `name: null`.
const state = () => ({
  projects,
  activeId,
  active: opened,
  refresh: async () => {
    refreshes += 1;
    projects = [{ id: "restored_1", name: "Holiday Cut" }];
  },
  create: async (name: string) => ({ id: "made_1", name }),
});

vi.mock("../store/projects", () => ({
  useProjects: { getState: () => state() },
}));
vi.mock("../project/openDocuments", () => ({
  openDocumentById: async () => ({ ok: true }),
}));
vi.mock("../tools/host", () => ({ openToolHost: async () => ({ ready: Promise.resolve() }) }));

async function dispatched(name: string, args: Record<string, unknown>) {
  const { dispatch } = await import("./bridge");
  const res = (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  } as never)) as { isError?: boolean; content?: Array<{ text?: string }> };
  return {
    isError: res.isError,
    body: JSON.parse(res.content?.[0]?.text ?? "{}") as Record<string, unknown>,
  };
}

async function call(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await dispatched("manage_project", args)).body;
}

describe("manage_project current", () => {
  beforeEach(() => {
    vi.resetModules();
    projects = [];
    activeId = null;
    opened = null;
    refreshes = 0;
  });

  it("names the project restored at startup, before anything has been opened", async () => {
    // The cold-start shape: an active id with a list nobody has loaded yet.
    activeId = "restored_1";
    expect(await call({ action: "current" })).toEqual({
      active_id: "restored_1",
      name: "Holiday Cut",
    });
  });

  it.each(["the project list", "the project last opened"])(
    "does not pay for a refresh when %s already has the name",
    async (holder) => {
      // The failure direction of the fix: refreshing unconditionally would put a project-list
      // reload in front of every call an agent makes.
      const project = { id: "restored_1", name: "Holiday Cut" };
      if (holder === "the project list") projects = [project];
      else opened = project;
      activeId = "restored_1";
      expect(await call({ action: "current" })).toEqual({
        active_id: "restored_1",
        name: "Holiday Cut",
      });
      expect(refreshes).toBe(0);
    },
  );

  it("still says plainly when nothing is open", async () => {
    const out = await call({ action: "current" });
    expect(out.active_id).toBeNull();
    expect(String(out.hint)).toMatch(/no project open/);
  });
});

// art-daddy/backlog#369: outside agents asked which models there are before they had opened a project, and were told to
// open one first. The app's own tool answers here, with the real registry and the real list.
describe("list_models with no project open", () => {
  beforeEach(() => {
    vi.resetModules();
    projects = [];
    activeId = null;
  });

  it("lists every model with the default of each kind, and no project's shape", async () => {
    const { DEFAULTS, IMAGE_IDS, VIDEO_IDS } = await import("../tools/genModels");
    const { isError, body } = await dispatched("list_models", {});
    expect(isError).toBe(false);
    const models = body.models as Array<{ id: string; default?: boolean }>;
    expect(models.map((m) => m.id)).toEqual(expect.arrayContaining([...IMAGE_IDS, ...VIDEO_IDS]));
    expect(models.filter((m) => m.default).map((m) => m.id)).toEqual([
      DEFAULTS.image,
      DEFAULTS.video,
      DEFAULTS.tts,
      DEFAULTS.music,
    ]);
    expect(body).not.toHaveProperty("project_aspect_ratio");
  }, 60_000);

  it("refuses an argument it does not declare, as it does with a project open", async () => {
    const { isError, body } = await dispatched("list_models", { kind: "video" });
    expect(isError).toBe(true);
    expect(String(body.error)).toMatch(/unknown param\(s\) kind/);
  }, 60_000);
});
