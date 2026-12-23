// Quitting the app while an export prepares, before the queue holds it (review round 1 of art-daddy/artdaddy#295, art-daddy/backlog#750). From the moment an
// export is asked for until it ends, a Quit asks first, and a Quit the person confirms stops it as it stops a queued export: it never starts and leaves no file.
// An export pressed before the chip's first test has answered waits up to 20 s for that test; the queue's own check of the PC is the older, shorter gap.
// The real App and its close guard, the real `export` tool and queue (the app process played by FakeJobs), and the real chip lookup over a scripted ffmpeg
// whose test is held until the test lets it finish. The menu bar's own hold from the Save As on is MenuBar.test.tsx's. Nothing runs ffmpeg, reaches a vendor
// or uses the network.
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import App from "../App";
import { __setHeldOffByBuild } from "../api/exportFlags";
import {
  processorName,
  resolveExportResources,
  runCapabilityProbe,
  type ExportResources,
} from "../platform/host";
import { projectDocuments } from "../project/documentRegistry";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { DEST } from "../test/chipExportKit";
import { amd, harness } from "../test/chipHarness";
import {
  after,
  commandOf,
  resetAfter,
  resetBefore,
  world,
  type Any,
  type Canvas,
} from "../test/fastDialogKit";
import { agentToolContext } from "../tools/agentStore";
import { __resetChipTests, findChip, type ChipDeps } from "./chipTest";
import * as exportAsk from "./exportAsk";
import { exportToolCall } from "./exportItems";
import { exportsInFlight, listExports, whenExportEnds } from "./exportQueue";

// What the queue sends the server for each settled export is dropped here; it is never sent.
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
// The real lookup of the graphics chip, on this test's PC (`pc.deps`).
const pc = vi.hoisted(() => ({
  findChip: null as null | typeof import("./chipTest").findChip,
  deps: undefined as undefined | import("./chipTest").ChipDeps,
}));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  pc.findChip = real.findChip;
  return {
    ...real,
    findChip: vi.fn(async () => ({ chip: null, events: [] })),
    chipStatusOf: vi.fn((sizeClass: Parameters<typeof real.chipStatusOf>[0], given?: ChipDeps) =>
      real.chipStatusOf(sizeClass, given ?? pc.deps),
    ),
    markChipSuspect: vi.fn(),
  };
});
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: async () => null }));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  runCapabilityProbe: vi.fn(),
  resolveExportResources: vi.fn(),
  processorName: vi.fn(),
}));
vi.mock("../lib/attention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/attention")>()),
  askForAttention: vi.fn(async () => undefined),
}));

// The desktop window. Its close runs the app's own close guard (App.tsx); the question the guard asks is answered by the test.
const native = vi.hoisted(() => ({
  desktop: false,
  closed: false,
  asked: vi.fn(async (_text: string) => false),
  listener: null as null | ((event: { preventDefault: () => void }) => Promise<void>),
  close: async () => {
    let prevented = false;
    await native.listener?.({ preventDefault: () => (prevented = true) });
    if (!prevented) native.closed = true;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    close: native.close,
    onCloseRequested: async (listener: NonNullable<typeof native.listener>) => {
      native.listener = listener;
      return () => (native.listener = null);
    },
  }),
}));
vi.mock("../platform", async (importOriginal) => {
  const real = await importOriginal<typeof import("../platform")>();
  return {
    ...real,
    platform: {
      ...real.platform,
      get name() {
        return native.desktop ? "tauri" : real.platform.name;
      },
    },
  };
});
vi.mock("../lib/confirm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/confirm")>()),
  confirmDestructive: (text: string) => native.asked(text),
}));
// The rest of the window is not under test.
vi.mock("../components/AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../components/Shell", () => ({ default: () => null }));
vi.mock("../components/MenuBar", () => ({ default: () => null }));
vi.mock("../components/CompatibilityGate", () => ({ default: () => null }));
vi.mock("../components/ProfilePage", () => ({ default: () => null }));
vi.mock("../components/SettingsPage", () => ({ default: () => null }));
vi.mock("../components/StatusBar", () => ({ default: () => null }));
vi.mock("../components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("../billing/BillingNavigator", () => ({ default: () => null }));
vi.mock("../billing/BillingPage", () => ({ default: () => null }));
vi.mock("../components/CloseFailedDialog", () => ({ default: () => null }));
vi.mock("../components/ExportQuestionDialog", () => ({ default: () => null }));
vi.mock("../mcp/service", () => ({ initMcp: async () => undefined }));
vi.mock("../tools/modelPrefetch", () => ({ startSpeechModelPrefetch: async () => undefined }));

const RESOURCES: ExportResources = {
  total_memory_bytes: null,
  available_memory_bytes: null,
  scratch_free_bytes: null,
  destination_free_bytes: null,
  budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
  adapters: [amd],
};

/** This PC: one AMD chip, never tested here, whose first test is held until `open()`. */
function chipUnderTest() {
  const h = harness([amd]);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  const probe: ChipDeps["probe"] = async (args, options) => {
    if (options.kind === "chip-test-encode") {
      held += 1;
      await gate;
    }
    return h.deps.probe(args, options);
  };
  pc.deps = { ...h.deps, probe };
  vi.mocked(findChip).mockImplementation((sizeClass, options, given) =>
    pc.findChip!(sizeClass, options, given ?? pc.deps),
  );
  vi.mocked(runCapabilityProbe).mockReset();
  vi.mocked(runCapabilityProbe).mockImplementation((args, options) => probe(args, options));
  vi.mocked(resolveExportResources).mockReset();
  vi.mocked(resolveExportResources).mockResolvedValue(RESOURCES);
  vi.mocked(processorName).mockReset();
  vi.mocked(processorName).mockResolvedValue(null);
  return {
    open: () => release(),
    /** The chip's test has started and is held. */
    running: () => held > 0,
  };
}

type World = Awaited<ReturnType<typeof world>>;
const HD30: Canvas = { w: 1920, h: 1080, fps: 30 };
const LONG = { timeout: 15_000, interval: 20 };
const QUESTION = "An export is still running. Quit and stop it?";
/** The export's call as the registry makes it (ops.ts): from the Export menu through the tool host, or from an outside assistant over MCP. */
const exportFrom = (t: World, surface: "app" | "mcp", args: Record<string, unknown> = {}) =>
  exportToolCall(
    args,
    agentToolContext({ ...t.base, surface }, new AbortController().signal),
  ) as Promise<Any>;
/** What is in the folder the exports go to: a finished file, or the partial one an export writes first (render.ts `stagingPathFor`). */
const outputs = (t: World) =>
  [...t.fs.files.keys()].filter((path) => path.startsWith("C:/Users/test/Downloads/"));

let closeProject: MockInstance | null = null;
/** The app's window, open on a project with nothing unsaved. */
async function openApp(): Promise<void> {
  native.desktop = true;
  native.closed = false;
  native.asked.mockReset();
  native.asked.mockResolvedValue(false);
  useEditor.setState({ projectId: "quit-project", dirty: false });
  closeProject = vi.spyOn(projectDocuments, "close").mockResolvedValue({ ok: true } as Any);
  render(
    <MemoryRouter>
      <App />
    </MemoryRouter>,
  );
  await vi.waitFor(() => expect(native.listener).toBeTypeOf("function"), LONG);
}
/** The person closes the window and, if the app asks, answers: Quit (true) or keep exporting (false). Resolves once the app's close guard has. */
async function quit(answer: boolean): Promise<void> {
  native.asked.mockResolvedValue(answer);
  await act(native.close);
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("offline", { status: 503 })),
  );
  resetBefore();
  __setHeldOffByBuild(true);
  localStorage.clear();
  __resetChipTests();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
});
afterEach(async () => {
  cleanup();
  closeProject?.mockRestore();
  closeProject = null;
  native.desktop = false;
  native.listener = null;
  exportAsk.__resetExportAsk();
  useEditor.setState({ timeline: null, projectId: null });
  useExportJob.getState().reset();
  await resetAfter();
  pc.deps = undefined;
  vi.unstubAllGlobals();
});

describe("quitting while an export prepares, before the queue holds it (review round 1 of art-daddy/artdaddy#295)", () => {
  it("while the export waits for the chip's first test, Quit asks first; keeping it, the export runs on and really finishes, and a later Quit asks nothing", async () => {
    const t = await world(HD30);
    const chip = chipUnderTest();
    await openApp();
    const reply = exportFrom(t, "app");
    try {
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      expect(listExports()).toHaveLength(0); // the queue does not hold it yet
      await quit(false);
      expect(native.asked.mock.calls).toEqual([[QUESTION]]);
      expect(native.closed).toBe(false);
      expect(t.jobs.submitted).toHaveLength(0);
      // Keep exporting: the export goes on as if nothing had been asked.
      await act(async () => chip.open());
      const kept = await reply;
      expect(kept.ok, JSON.stringify(kept)).toBe(true);
      const spec = await t.handedOver(kept.job_id);
      expect(after(commandOf(spec), "-c:v")).toBe("h264_amf");
      t.jobs.exit(kept.job_id, 0);
      expect(await whenExportEnds(kept.job_id)).toMatchObject({ state: "done" });
      expect(outputs(t)).toEqual([DEST]);
      // With nothing exporting, a Quit is an ordinary one.
      native.asked.mockClear();
      await quit(true);
      await vi.waitFor(() => expect(native.closed).toBe(true), LONG);
      expect(native.asked).not.toHaveBeenCalled();
    } finally {
      chip.open();
      await reply.catch(() => undefined);
    }
  }, 60_000);

  it("while the export waits for the chip's first test, a confirmed Quit stops it: the window closes once it has, nothing is handed over and no file is left", async () => {
    const t = await world(HD30);
    const chip = chipUnderTest();
    await openApp();
    const reply = exportFrom(t, "app");
    try {
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      const quitAt = Date.now();
      await quit(true);
      // The close waited for the export to stop, not for the guard's 10 s cap on a stuck one.
      expect(Date.now() - quitAt).toBeLessThan(9_000);
      expect(native.asked.mock.calls).toEqual([[QUESTION]]);
      expect(exportsInFlight()).toBe(false);
      await vi.waitFor(() => expect(native.closed).toBe(true), LONG);
      const stopped = await reply;
      expect(stopped.ok, JSON.stringify(stopped)).toBe(false);
      expect(stopped.job_id).toBeUndefined();
      // The chip's test answering after the Quit starts nothing: the export was stopped, not merely left behind.
      await act(async () => chip.open());
      await act(async () => undefined);
      expect(t.jobs.submitted).toHaveLength(0);
      expect(listExports()).toHaveLength(0);
      expect(outputs(t)).toEqual([]);
    } finally {
      chip.open();
      await reply.catch(() => undefined);
    }
  }, 60_000);

  it("while the queue checks the PC for it (the gap before the chip wait existed), Quit asks first, and a confirmed Quit stops it", async () => {
    const t = await world(HD30);
    const chip = chipUnderTest();
    chip.open(); // the chip answers at once: no chip wait
    let letGo: () => void = () => undefined;
    const checked = new Promise<void>((resolve) => (letGo = resolve));
    // The PC's check (memory, room on the disks) takes its time, and ends at once on the request's Cancel.
    vi.mocked(resolveExportResources).mockImplementation(
      (_dest, signal) =>
        new Promise<ExportResources>((resolve) => {
          void checked.then(() => resolve(RESOURCES));
          signal?.addEventListener("abort", () => resolve(RESOURCES), { once: true });
        }),
    );
    await openApp();
    const reply = exportFrom(t, "app");
    try {
      await vi.waitFor(() => expect(resolveExportResources).toHaveBeenCalled(), LONG);
      expect(listExports()).toHaveLength(0); // the queue does not hold it yet
      await quit(true);
      expect(native.asked.mock.calls).toEqual([[QUESTION]]);
      await vi.waitFor(() => expect(native.closed).toBe(true), LONG);
      const stopped = await reply;
      expect(stopped.ok, JSON.stringify(stopped)).toBe(false);
      letGo();
      await act(async () => undefined);
      expect(t.jobs.submitted).toHaveLength(0);
      expect(listExports()).toHaveLength(0);
      expect(outputs(t)).toEqual([]);
    } finally {
      letGo();
      await reply.catch(() => undefined);
    }
  }, 60_000);

  it("two exports pressed close together, from the menu and from an outside assistant: one question, and Quit stops both", async () => {
    const t = await world(HD30);
    const chip = chipUnderTest();
    await openApp();
    const fromMenu = exportFrom(t, "app");
    const fromAssistant = exportFrom(t, "mcp", { name: "second" });
    try {
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      await act(async () => undefined);
      await quit(true);
      expect(native.asked.mock.calls).toEqual([[QUESTION]]);
      await vi.waitFor(() => expect(native.closed).toBe(true), LONG);
      const [menu, assistant] = await Promise.all([fromMenu, fromAssistant]);
      expect(menu.ok, JSON.stringify(menu)).toBe(false);
      expect(assistant.ok, JSON.stringify(assistant)).toBe(false);
      await act(async () => chip.open());
      await act(async () => undefined);
      expect(t.jobs.submitted).toHaveLength(0);
      expect(listExports()).toHaveLength(0);
      expect(exportsInFlight()).toBe(false);
      expect(outputs(t)).toEqual([]);
    } finally {
      chip.open();
      await Promise.allSettled([fromMenu, fromAssistant]);
    }
  }, 60_000);

  it("with no export, Quit asks nothing and the window closes", async () => {
    await openApp();
    await quit(true);
    await vi.waitFor(() => expect(native.closed).toBe(true), LONG);
    expect(native.asked).not.toHaveBeenCalled();
  }, 60_000);
});
