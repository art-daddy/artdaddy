// The two branding switches of a paid plan (art-daddy/backlog#12), as the person meets them: a section of the account page, and nowhere in
// the export window (art-daddy/backlog#910). An export reads the saved choice when it starts, so what the account page says is what an
// export carries. Only the server's answers are faked (the export policy, and the /usage reply that says whether paid plans are open); the
// account store, the usage store and the saved switches are the app's own.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExportPolicy } from "../api/auth";
import { identityChanged } from "../api/identity";
import { refreshUsage } from "../api/usage";
import { useAuth } from "../store/auth";
import { brandingSwitchesFor, useBrandingSwitches } from "../store/brandingSwitches";
import { useExportJob } from "../store/exportJob";
import type { Timeline } from "../timeline/model";
import { buildRenderCommand, exportBranding } from "../timeline/render";
import { BrandingSection } from "./BrandingSwitches";
import ExportDialog from "./ExportDialog";

const server = vi.hoisted(() => ({
  fetchExportPolicy: vi.fn(),
  /** The body of the server's /usage reply. */
  usage: {} as Record<string, unknown>,
}));
vi.mock("../api/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/auth")>()),
  fetchExportPolicy: server.fetchExportPolicy,
  authedFetch: async (url: string) =>
    url.endsWith("/usage")
      ? new Response(JSON.stringify(server.usage), { status: 200 })
      : new Response(null, { status: 404 }),
}));
// Where the installed app keeps its brand files; the files themselves are the export's own reads, faked below.
vi.mock("@tauri-apps/api/path", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/path")>()),
  resolveResource: async () => "/res/brand",
}));

const PAID: ExportPolicy = {
  user_id: "user_a",
  watermark: true,
  end_card: true,
  watermark_scale: 0.5,
  watermark_optional: true,
  end_card_optional: true,
};
const FREE: ExportPolicy = {
  user_id: "user_a",
  watermark: true,
  end_card: true,
  watermark_scale: 1,
  watermark_optional: false,
  end_card_optional: false,
};
const profile = (user_id: string) => ({
  user_id,
  email: "",
  display_name: "",
  image_url: "",
  metered: true,
});
/** A metered account's /usage reply from a server that says nothing of paid plans. */
const METERED = { metered: true, used: 0, limit: 100, remaining: 100, over: false };
const OPEN = { ...METERED, billing: "live" };

/** The server's /usage reply is `reply`, and the app has read it (src/api/usage.ts). */
async function usageSays(reply: Record<string, unknown>): Promise<void> {
  server.usage = reply;
  await act(async () => {
    await refreshUsage();
  });
}

/** The server answers `policy`; resolves once every view that asked has drawn the answer. */
function answer(policy: ExportPolicy | null): () => Promise<void> {
  const given = Promise.resolve(policy);
  server.fetchExportPolicy.mockReturnValue(given);
  return () =>
    act(async () => {
      await given;
    });
}

const boxes = () => screen.queryAllByRole("checkbox") as HTMLInputElement[];
const named = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const nothingDrawn = () => {
  expect(boxes()).toEqual([]);
  expect(screen.queryByRole("group", { name: "Branding" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Export branding" })).toBeNull();
};
const exportWindow = (quickRoute = false) => (
  <ExportDialog open onCancel={() => undefined} onStart={() => undefined} quickRoute={quickRoute} />
);

beforeEach(async () => {
  localStorage.clear();
  useBrandingSwitches.setState({ saved: {} });
  useAuth.setState({ profile: profile("user_a") });
  server.fetchExportPolicy.mockReset();
  useExportJob.getState().reset();
  await usageSays(OPEN);
});
afterEach(() => {
  cleanup();
  useAuth.setState({ profile: null });
  useExportJob.getState().reset();
});

describe("a paid plan's branding switches", () => {
  it("are offered, both on, and one turned off is kept for that account alone", async () => {
    const answered = answer(PAID);
    const user = userEvent.setup();
    render(<BrandingSection />);
    await answered();
    expect(server.fetchExportPolicy).toHaveBeenCalledWith("user_a");
    expect(boxes().map((box) => [box.closest("label")?.textContent, box.checked])).toEqual([
      ["Watermark", true],
      ["End card", true],
    ]);
    await user.click(named("Watermark"));
    expect(named("Watermark").checked).toBe(false);
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: false, endCard: true });
    expect(brandingSwitchesFor("user_b")).toEqual({ watermark: true, endCard: true });
    await user.click(named("End card"));
    await user.click(named("Watermark"));
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: true, endCard: false });
  });

  it.each<[string, ExportPolicy | null]>([
    ["a free account", FREE],
    ["no answer from the server", null],
    [
      "an older server's answer, which names no switch",
      { user_id: "user_a", watermark: true, end_card: true },
    ],
  ])("are not offered for %s", async (_case, policy) => {
    const answered = answer(policy);
    render(<BrandingSection />);
    await answered();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(1);
    nothingDrawn();
  });

  it("are not offered, and nothing is asked, while no one is signed in", async () => {
    useAuth.setState({ profile: null });
    const answered = answer(PAID);
    render(<BrandingSection />);
    await answered();
    expect(server.fetchExportPolicy).not.toHaveBeenCalled();
    expect(boxes()).toEqual([]);
  });

  it("offer only the end card to an account exempted from the watermark", async () => {
    const answered = answer({
      ...PAID,
      watermark: false,
      watermark_scale: 1,
      watermark_optional: false,
    });
    render(<BrandingSection />);
    await answered();
    expect(boxes().map((box) => box.closest("label")?.textContent)).toEqual(["End card"]);
  });

  it("are gone when the plan ends, and the choice is where the person left it when a plan starts again", async () => {
    useBrandingSwitches.getState().set("user_a", { watermark: false, endCard: false });
    const ended = answer(FREE);
    const first = render(<BrandingSection />);
    await ended();
    expect(boxes()).toEqual([]);
    first.unmount();
    const again = answer(PAID);
    render(<BrandingSection />);
    await again();
    expect(boxes().map((box) => box.checked)).toEqual([false, false]);
  });

  it("never draws an answer that came for the account signed in before", async () => {
    let answerA: (policy: ExportPolicy | null) => void = () => undefined;
    server.fetchExportPolicy.mockImplementation((userId: string) =>
      userId === "user_a"
        ? new Promise<ExportPolicy | null>((resolve) => {
            answerA = resolve;
          })
        : Promise.resolve({ ...FREE, user_id: userId }),
    );
    render(<BrandingSection />);
    act(() => useAuth.setState({ profile: profile("user_b") }));
    await act(async () => {
      answerA(PAID);
      await Promise.resolve();
    });
    expect(server.fetchExportPolicy.mock.calls.map(([userId]) => userId)).toEqual([
      "user_a",
      "user_b",
    ]);
    expect(boxes()).toEqual([]);
  });
});

// The switches are the account page's alone (art-daddy/backlog#910): the export window offers no way to turn the watermark or the end card
// off, in either of its views, and adds nothing in their place.
describe("where the switches are", () => {
  /** No control in `where` turns the watermark or the end card off, and no Branding row is there. */
  const noSwitchIn = (where: HTMLElement) => {
    for (const role of ["checkbox", "switch", "button"] as const)
      expect(
        within(where).queryAllByRole(role, { name: /watermark|end card/i }),
        `a ${role} for the watermark or the end card in the export window`,
      ).toEqual([]);
    expect(within(where).queryByRole("group", { name: "Branding" })).toBeNull();
  };

  it.each<[string, boolean]>([
    ["the export window's settings", false],
    ["the export window's Quality | Fast view", true],
  ])(
    "are not in %s for a paid account, whose account page has them, and the window asks nothing of them",
    async (_view, quickRoute) => {
      const answered = answer(PAID);
      const alone = render(exportWindow(quickRoute));
      await answered();
      noSwitchIn(screen.getByRole("dialog", { name: "export video" }));
      expect(server.fetchExportPolicy).not.toHaveBeenCalled();
      alone.unmount();
      render(
        <>
          {exportWindow(quickRoute)}
          <BrandingSection />
        </>,
      );
      await answered();
      noSwitchIn(screen.getByRole("dialog", { name: "export video" }));
      const page = screen.getByRole("region", { name: "Export branding" });
      expect(
        within(page)
          .getAllByRole("checkbox")
          .map((box) => box.closest("label")?.textContent),
      ).toEqual(["Watermark", "End card"]);
      expect(server.fetchExportPolicy).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, boolean]>([
    ["the export window's settings", false],
    ["the export window's Quality | Fast view", true],
  ])("are in neither %s nor the account page for a free account", async (_view, quickRoute) => {
    const answered = answer(FREE);
    render(
      <>
        {exportWindow(quickRoute)}
        <BrandingSection />
      </>,
    );
    await answered();
    expect(screen.getByRole("dialog", { name: "export video" })).toBeInTheDocument();
    nothingDrawn();
  });
});

// What an export carries is what the account page says: the export reads the saved choice and the account's policy when it starts. Checked
// on the render the export builds, as src/timeline/branding.test.ts does; the pixels are proved by src/timeline/branding.smoke.e2e.ts.
describe("what an export carries", () => {
  const CLIP = {
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "v0",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "a",
            media_ref: "/m/a.mp4",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
          },
        ],
      },
    ],
  } as unknown as Timeline;
  const WATERMARK = "/res/brand/watermark-16x9.png";
  const END_CARD = "/res/brand/endcard-16x9.mp4";

  /** One export's preparation and the render it builds: what it carries of the brand, and the files the render reads, in order. */
  async function exportNow() {
    const { branding } = await exportBranding(
      { exists: async () => true },
      { run: async () => ({ code: 0, stdout: "2", stderr: "" }) },
      CLIP.canvas,
      undefined,
    );
    const plan = buildRenderCommand(CLIP, "/o.mp4", branding ? { branding } : {});
    return { branding, reads: plan.args.filter((_, index) => plan.args[index - 1] === "-i") };
  }

  it("leaves out the watermark a paid account turned off on its account page, and keeps the end card", async () => {
    const answered = answer(PAID);
    const user = userEvent.setup();
    expect((await exportNow()).reads).toEqual(["/m/a.mp4", WATERMARK, END_CARD]);
    render(<BrandingSection />);
    await answered();
    await user.click(named("Watermark"));
    cleanup();
    const exported = await exportNow();
    expect(exported.reads).toEqual(["/m/a.mp4", END_CARD]);
    expect(exported.branding?.watermark).toBeNull();
  });

  it("keeps the full watermark and the end card on a free account, whatever was saved while it had a plan", async () => {
    useBrandingSwitches.getState().set("user_a", { watermark: false, endCard: false });
    const answered = answer(FREE);
    render(<BrandingSection />);
    await answered();
    nothingDrawn();
    cleanup();
    const exported = await exportNow();
    expect(exported.reads).toEqual(["/m/a.mp4", WATERMARK, END_CARD]);
    expect(exported.branding).toStrictEqual({
      watermark: WATERMARK,
      endcard: END_CARD,
      endcardDuration: 2,
    });
  });
});

// With billing off the app is what it was before billing existed (src/billing/billingOff.test.tsx): no paid plan is offered, so the
// switches ask nothing and draw nothing, wherever they would be.
describe("only while paid plans are open", () => {
  it.each<[string, Record<string, unknown>]>([
    ["a server whose reply says nothing of paid plans", METERED],
    [
      "an account that is not metered, whatever the reply says of them",
      { ...OPEN, metered: false },
    ],
  ])(
    "nothing is asked and nothing drawn, in the export window's two views or on the account page, for %s",
    async (_case, reply) => {
      await usageSays(reply);
      const answered = answer(PAID);
      for (const quickRoute of [false, true]) {
        const shown = render(
          <>
            {exportWindow(quickRoute)}
            <BrandingSection />
          </>,
        );
        await answered();
        expect(screen.getByRole("dialog", { name: "export video" })).toBeInTheDocument();
        nothingDrawn();
        shown.unmount();
      }
      expect(server.fetchExportPolicy).not.toHaveBeenCalled();
    },
  );

  it("appear on the account page, and never in the export window, when paid plans open while both are up, and are asked for only then", async () => {
    await usageSays(METERED);
    const answered = answer(PAID);
    render(
      <>
        {exportWindow()}
        <BrandingSection />
      </>,
    );
    await answered();
    expect(server.fetchExportPolicy).not.toHaveBeenCalled();
    nothingDrawn();
    await usageSays(OPEN);
    await answered();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(1);
    const page = screen.getByRole("region", { name: "Export branding" });
    expect(
      within(page)
        .getAllByRole("checkbox")
        .map((box) => box.closest("label")?.textContent),
    ).toEqual(["Watermark", "End card"]);
    expect(
      within(screen.getByRole("dialog", { name: "export video" })).queryAllByRole("checkbox"),
    ).toEqual([]);
  });

  it.each<[string, () => Promise<void>]>([
    ["the server says paid plans are closed", () => usageSays(METERED)],
    [
      "the account or the server changes (a sign-out, a sign-in, another server)",
      async () => {
        act(() => identityChanged());
      },
    ],
  ])("are gone at once when %s, and come back only from a new answer", async (_case, close) => {
    const first = answer(PAID);
    render(<BrandingSection />);
    await first();
    expect(boxes()).toHaveLength(2);
    await close();
    nothingDrawn();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(1);
    let reply: (policy: ExportPolicy | null) => void = () => undefined;
    server.fetchExportPolicy.mockReturnValue(
      new Promise<ExportPolicy | null>((resolve) => {
        reply = resolve;
      }),
    );
    await usageSays(OPEN);
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(2);
    nothingDrawn();
    await act(async () => {
      reply(PAID);
      await Promise.resolve();
    });
    expect(boxes()).toHaveLength(2);
  });
});
