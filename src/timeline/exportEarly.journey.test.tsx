// An Export pressed in the Export dialog before the dialog's own look at the graphics chip has answered (the chip's first test on this PC is still running): the export waits for
// that test, the dialog says so, and it runs on the chip, as an export pressed after the answer does. How early the person pressed never decides the encoder (art-daddy/backlog#750).
// The real dialog in both its views, the real `export` tool and queue (the app process played by FakeJobs), and the real chip lookup over a scripted ffmpeg whose test is held until
// the test lets it finish. The menu bar's part (MenuBar.tsx `exportVideo`) is played by `menuBar` below, mapped as MenuBar.fastWire.test.tsx holds it. Nothing runs ffmpeg,
// reaches a vendor or uses the network.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExportDialog, { type ExportSettings } from "../components/ExportDialog";
import { processorName, resolveExportResources, runCapabilityProbe } from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { amd, harness } from "../test/chipHarness";
import { agentToolContext } from "../tools/agentStore";
import {
  after,
  callOf,
  commandOf,
  resetAfter,
  resetBefore,
  world,
  type Any,
  type Canvas,
} from "../test/fastDialogKit";
import { __resetChipTests, findChip, type ChipDeps } from "./chipTest";
import * as exportAsk from "./exportAsk";
import { exportTool } from "./exportItems";
import { retryExport, whenExportEnds } from "./exportQueue";
import { emptyTimeline } from "./model";
import type { RenderWorkload } from "./renderPlan";

// What the queue sends the server for each settled export is dropped here; it is never sent.
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
// The real lookup of the graphics chip, on this test's PC (`pc.deps`) wherever the app reads the chip: the dialog's look, its chip row and the export.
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
// No brand asset is fetched: the exports here are the unbranded ones.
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

/** This PC: one AMD chip, never tested here, whose test (the first one, which the dialog's look starts) is held until `open()`. */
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
  vi.mocked(resolveExportResources).mockResolvedValue({
    total_memory_bytes: null,
    available_memory_bytes: null,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [amd],
  });
  vi.mocked(processorName).mockReset();
  vi.mocked(processorName).mockResolvedValue(null);
  return {
    open: () => release(),
    /** The chip's test has started and is held. */
    running: () => held > 0,
    tests: () => h.calls.filter((call) => call.kind === "chip-test-encode").length,
  };
}

/** The menu bar's part (MenuBar.tsx `exportVideo`): the dialog's job begins, the `export` tool is called with the dialog's pick as `exportMode` (nothing picked, none), and the
 *  job follows the export once the queue has given it an id. */
function menuBar(t: Awaited<ReturnType<typeof world>>) {
  const sent: ExportSettings[] = [];
  const replies: Promise<Any>[] = [];
  const onStart = (settings: ExportSettings) => {
    sent.push(settings);
    useExportJob.getState().begin(() => undefined);
    const { args, slot, mode } = callOf(settings);
    replies.push(
      t
        .call(args, slot, { surface: "app", ...(mode ? { exportMode: mode } : {}) })
        .then((reply) => {
          useExportJob.getState().attach(reply.job_id);
          return reply;
        }),
    );
  };
  return { sent, replies, onStart };
}

const HD30: Canvas = { w: 1920, h: 1080, fps: 30 };
const setCanvas = (canvas: Canvas) =>
  useEditor.setState({
    timeline: {
      ...emptyTimeline(),
      canvas: { width: canvas.w, height: canvas.h, fps: canvas.fps },
    },
  });
/** What the dialog snapshotted when it opened. */
const workloadOf = (canvas: Canvas): RenderWorkload => ({
  width: canvas.w,
  height: canvas.h,
  fps: canvas.fps,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
});
/** A failure that says nothing about the chip: Try again keeps the way the export went. */
const GRAPH_REFUSED = "native render failed: ffmpeg: Error initializing filters\n";
const LONG = { timeout: 15_000, interval: 20 };
/** What the dialog says while its own export waits for the chip's test (the chip row's own words for that test). */
const CHECKING = "Checking this PC's graphics chip…";
const status = () => screen.getByTestId("export-status").textContent;

type World = Awaited<ReturnType<typeof world>>;
/** The other doors an export comes in by, each with its context made as the tool host makes it (tools/host.ts `viewCtx`). */
const DOORS: Array<{ door: string; ask: (t: World) => Promise<Any> }> = [
  { door: "an outside assistant over MCP", ask: (t) => t.call({}, undefined, { surface: "mcp" }) },
  {
    door: "the in-app chat",
    // The chat's turn is the context's origin, given beside its base, not in it.
    ask: async (t) =>
      (await exportTool(
        {},
        agentToolContext({ ...t.base, surface: "app" }, new AbortController().signal, {
          chatSessionId: "c",
          branchId: 0,
          executionId: 1,
        }),
      )) as Any,
  },
];

beforeEach(() => {
  resetBefore();
  localStorage.clear();
  __resetChipTests();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
});
afterEach(async () => {
  cleanup();
  exportAsk.__resetExportAsk();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
  await resetAfter();
  pc.deps = undefined;
});

describe("an Export pressed before the dialog's look at the graphics chip has answered (art-daddy/backlog#750)", () => {
  it.each([
    { view: "the Quality view, as shipped", quickRoute: true },
    { view: "the 0.28.0 view", quickRoute: false },
  ])(
    "in $view: it waits for that test, says so, runs on the chip and is tried again on it",
    async ({ quickRoute }) => {
      const t = await world(HD30);
      const chip = chipUnderTest();
      const menu = menuBar(t);
      setCanvas(HD30);
      const user = userEvent.setup();
      render(
        <ExportDialog
          open
          onCancel={() => undefined}
          onStart={menu.onStart}
          workload={workloadOf(HD30)}
          quickRoute={quickRoute}
        />,
      );
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      await user.click(screen.getByRole("button", { name: "Export" }));
      expect(menu.sent).toHaveLength(1);
      expect(menu.sent[0].mode).toBeNull(); // the person picked nothing: the app's own rule decides
      // The export waits for the test the look started; the dialog says what it waits for, and nothing is handed to the app process yet.
      await vi.waitFor(() => expect(status()).toBe(CHECKING), LONG);
      expect(t.jobs.submitted).toHaveLength(0);
      await act(async () => chip.open());
      const reply = await menu.replies[0];
      const first = commandOf(await t.handedOver(reply.job_id));
      expect(after(first, "-c:v")).toBe("h264_amf");
      expect(chip.tests()).toBe(1); // the look's own test, not one of its own
      expect(useExportJob.getState().checkingChip).toBe(false);
      await vi.waitFor(() => expect(status()).not.toBe(CHECKING), LONG);
      // Try again starts it as it was asked: no Quality was baked into it at the click.
      t.jobs.exit(reply.job_id, -1, GRAPH_REFUSED);
      expect(await whenExportEnds(reply.job_id)).toMatchObject({ state: "failed" });
      await retryExport(reply.job_id);
      await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2), LONG);
      expect(after(commandOf(t.jobs.submitted[1]), "-c:v")).toBe("h264_amf");
      expect(chip.tests()).toBe(1);
    },
    60_000,
  );

  it.each(DOORS)(
    "an export $door starts waits for the chip's first test and takes the chip, and the dialog, whose own export is preparing, does not say it checks the chip",
    async ({ ask }) => {
      const t = await world(HD30);
      const chip = chipUnderTest();
      // The dialog's own export is preparing and does not wait for the chip (one at a size the chip is never tested at, say): only its own wait may say so.
      useExportJob.getState().begin(() => undefined);
      render(<ExportDialog open onCancel={() => undefined} onStart={() => undefined} />);
      expect(status()).toBe("Preparing…");
      const agent = ask(t);
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      await act(async () => undefined);
      expect(useExportJob.getState().checkingChip).toBe(false);
      expect(status()).toBe("Preparing…");
      expect(t.jobs.submitted).toHaveLength(0);
      chip.open();
      const reply = await agent;
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(after(commandOf(await t.handedOver(reply.job_id)), "-c:v")).toBe("h264_amf");
      expect(useExportJob.getState().checkingChip).toBe(false);
      expect(chip.tests()).toBe(1);
    },
    60_000,
  );

  // A Try again (or the app's own restart) runs on a context that reads as the menu's, but it is another export: its wait neither sets nor clears the words of
  // the dialog's own export (review round 1 of art-daddy/artdaddy#295).
  it("a Try again that waits for the chip's first test does not say so in the dialog, whose own export is preparing", async () => {
    const t = await world(HD30);
    // No chip found yet: the first attempt runs on the processor.
    vi.mocked(resolveExportResources).mockResolvedValue({
      total_memory_bytes: null,
      available_memory_bytes: null,
      scratch_free_bytes: null,
      destination_free_bytes: null,
      budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
      adapters: [],
    });
    vi.mocked(processorName).mockResolvedValue(null);
    const first = await t.call({}, undefined, { surface: "app" });
    expect(after(commandOf(await t.handedOver(first.job_id)), "-c:v")).toBe("libx264");
    t.jobs.exit(first.job_id, -1, GRAPH_REFUSED);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
    const chip = chipUnderTest();
    useExportJob.getState().begin(() => undefined);
    render(<ExportDialog open onCancel={() => undefined} onStart={() => undefined} />);
    expect(status()).toBe("Preparing…");
    const again = retryExport(first.job_id);
    try {
      await vi.waitFor(() => expect(chip.running()).toBe(true), LONG);
      await act(async () => undefined);
      expect(useExportJob.getState().checkingChip).toBe(false);
      expect(status()).toBe("Preparing…");
      expect(t.jobs.submitted).toHaveLength(1);
    } finally {
      await act(async () => chip.open());
      await again;
    }
    // It did wait for that test: it takes the chip.
    await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2), LONG);
    expect(after(commandOf(t.jobs.submitted[1]), "-c:v")).toBe("h264_amf");
    expect(status()).toBe("Preparing…");
  }, 60_000);
});
