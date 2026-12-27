// An Export pressed in the Export dialog while the saved sign-in is still being checked (art-daddy/backlog#1143): it waits for the check, the dialog
// says so, and Cancel render ends it with nothing handed to the app process. The real dialog, `export` tool, queue (the app process played by
// FakeJobs) and auth store; the server's check is held until the test answers it. The menu bar's part (MenuBar.tsx `exportVideo`) is played by
// `menuBar` below. Nothing runs ffmpeg, reaches a vendor or uses the network.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchExportPolicy, setClerkTokenProvider, verifyAccess } from "../api/auth";
import { apiBase } from "../api/config";
import { identityChanged, identityEpoch } from "../api/identity";
import {
  __testing as gate,
  holdUntilVerified,
  openedForAccount,
  sessionConfirmed,
  workNow,
} from "../api/sessionGate";
import ExportDialog, { type ExportSettings } from "../components/ExportDialog";
import { useAuth } from "../store/auth";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { callOf, resetAfter, resetBefore, world, type Any } from "../test/fastDialogKit";
import { tokenFor } from "../test/signInKit";
import { agentToolContext } from "../tools/agentStore";
import { exportTool } from "./exportItems";
import { emptyTimeline } from "./model";

vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  chipStatusOf: vi.fn(async () => ({
    found: false,
    flagsOn: false,
    pref: "auto" as const,
    setAside: false,
    verdict: "unknown" as const,
    adapters: [],
  })),
}));
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: async () => null }));
vi.mock("../lib/attention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/attention")>()),
  askForAttention: vi.fn(async () => undefined),
}));
vi.mock("../api/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/auth")>()),
  verifyAccess: vi.fn(),
  fetchProfile: vi.fn(async () => null),
  fetchExportPolicy: vi.fn(async () => null),
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  refreshUsage: vi.fn(async () => undefined),
  clearUsage: vi.fn(),
}));

const HD30 = { w: 1920, h: 1080, fps: 30 };
const CHECKING = "Checking your sign-in…";
const status = () => screen.getByTestId("export-status").textContent;
const SOON = { timeout: 5_000, interval: 20 };

/** The saved sign-in of an editor that opened before the server confirmed it; `answer` is the server's yes. */
function signInBeingChecked() {
  let answer: () => void = () => undefined;
  vi.mocked(verifyAccess).mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        answer = () => {
          sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account: "paid" });
          resolve(true);
        };
      }),
  );
  holdUntilVerified();
  identityChanged();
  openedForAccount("paid");
  setClerkTokenProvider(async () => tokenFor("paid"));
  useAuth.setState({ early: true, status: "checking", account: null, profile: null });
  void useAuth.getState().verify();
  return { answer: () => act(async () => answer()) };
}

/** The menu bar's part: the dialog's job begins with a Cancel, the `export` tool is called for whoever pressed, and the job follows the export. */
function menuBar(t: Awaited<ReturnType<typeof world>>) {
  const replies: Promise<Any>[] = [];
  const onStart = (settings: ExportSettings) => {
    const controller = new AbortController();
    useExportJob.getState().begin(() => controller.abort());
    const { args } = callOf(settings);
    const ctx = agentToolContext({ ...t.base, surface: "app", work: workNow() }, controller.signal);
    replies.push(
      (exportTool(args, ctx) as Promise<Any>).then((reply) => {
        if (controller.signal.aborted) useExportJob.getState().finish({ phase: "cancelled" });
        else useExportJob.getState().attach(reply.job_id);
        return reply;
      }),
    );
  };
  return { replies, onStart };
}

async function pressExport() {
  const t = await world(HD30);
  const menu = menuBar(t);
  useEditor.setState({
    timeline: { ...emptyTimeline(), canvas: { width: HD30.w, height: HD30.h, fps: HD30.fps } },
  });
  render(<ExportDialog open onCancel={() => undefined} onStart={menu.onStart} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Export" }));
  return { ...t, menu, user };
}

beforeEach(() => {
  resetBefore();
  localStorage.clear();
  useExportJob.getState().reset();
});
afterEach(async () => {
  cleanup();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
  await resetAfter();
  gate.reset();
  setClerkTokenProvider(null);
  vi.mocked(fetchExportPolicy).mockClear();
  useAuth.setState({ early: false, status: "checking", account: null, profileAsked: null });
});

describe("an Export pressed while the saved sign-in is still being checked (art-daddy/backlog#1143)", () => {
  it("waits for the check and says so, then asks what the account's export carries and hands the export over", async () => {
    const check = signInBeingChecked();
    const t = await pressExport();
    await vi.waitFor(() => expect(status()).toBe(CHECKING), SOON);
    expect(t.jobs.submitted).toHaveLength(0);
    await check.answer();
    const reply = await t.menu.replies[0];
    await t.handedOver(reply.job_id);
    expect(vi.mocked(fetchExportPolicy).mock.calls.map(([account]) => account)).toEqual(["paid"]);
    expect(status()).not.toBe(CHECKING);
  });

  it("ends on Cancel render with nothing handed to the app process", async () => {
    signInBeingChecked();
    const t = await pressExport();
    await vi.waitFor(() => expect(status()).toBe(CHECKING), SOON);
    await t.user.click(screen.getByRole("button", { name: "Cancel render" }));
    await t.menu.replies[0];
    await vi.waitFor(() => expect(status()).toBe("Cancelled"), SOON);
    expect(t.jobs.submitted).toHaveLength(0);
    expect(fetchExportPolicy).not.toHaveBeenCalled();
  });
});
