// The two branding switches of a paid plan (art-daddy/backlog#12), as the person meets them: a row of the export dialog, in both of its views,
// and a section of the account page. Only the server's answers are faked (the export policy, and the /usage reply that says whether paid plans
// are open); the account store, the usage store and the saved switches are the app's own.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExportPolicy } from "../api/auth";
import { identityChanged } from "../api/identity";
import { refreshUsage } from "../api/usage";
import { useAuth } from "../store/auth";
import { brandingSwitchesFor, useBrandingSwitches } from "../store/brandingSwitches";
import { useExportJob } from "../store/exportJob";
import BrandingSwitches, { BrandingSection } from "./BrandingSwitches";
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
    render(<BrandingSwitches />);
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
    render(
      <>
        <BrandingSwitches />
        <BrandingSection />
      </>,
    );
    await answered();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(2);
    expect(boxes()).toEqual([]);
    expect(screen.queryByRole("group", { name: "Branding" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Export branding" })).toBeNull();
  });

  it("are not offered, and nothing is asked, while no one is signed in", async () => {
    useAuth.setState({ profile: null });
    const answered = answer(PAID);
    render(<BrandingSwitches />);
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
    render(<BrandingSwitches />);
    await answered();
    expect(boxes().map((box) => box.closest("label")?.textContent)).toEqual(["End card"]);
  });

  it("are gone when the plan ends, and the choice is where the person left it when a plan starts again", async () => {
    useBrandingSwitches.getState().set("user_a", { watermark: false, endCard: false });
    const ended = answer(FREE);
    const first = render(<BrandingSwitches />);
    await ended();
    expect(boxes()).toEqual([]);
    first.unmount();
    const again = answer(PAID);
    render(<BrandingSwitches />);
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
    render(<BrandingSwitches />);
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

describe("where the switches are", () => {
  it.each([
    ["the export dialog's settings", false],
    ["the export dialog's Quality | Fast view", true],
  ])("are a row of %s on a paid plan, and not on a free account", async (_view, quickRoute) => {
    const paid = answer(PAID);
    const first = render(
      <ExportDialog
        open
        onCancel={() => undefined}
        onStart={() => undefined}
        quickRoute={quickRoute}
      />,
    );
    await paid();
    expect(screen.getByRole("group", { name: "Branding" })).toBeInTheDocument();
    expect(boxes().map((box) => box.closest("label")?.textContent)).toEqual([
      "Watermark",
      "End card",
    ]);
    first.unmount();
    const free = answer(FREE);
    render(
      <ExportDialog
        open
        onCancel={() => undefined}
        onStart={() => undefined}
        quickRoute={quickRoute}
      />,
    );
    await free();
    expect(screen.queryByRole("group", { name: "Branding" })).toBeNull();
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
    "nothing is asked and nothing drawn, in the export dialog's two views or on the account page, for %s",
    async (_case, reply) => {
      await usageSays(reply);
      const answered = answer(PAID);
      for (const quickRoute of [false, true]) {
        const shown = render(
          <>
            <ExportDialog
              open
              onCancel={() => undefined}
              onStart={() => undefined}
              quickRoute={quickRoute}
            />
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

  it("appear when paid plans open while the dialog is up, and are asked for only then", async () => {
    await usageSays(METERED);
    const answered = answer(PAID);
    render(<ExportDialog open onCancel={() => undefined} onStart={() => undefined} />);
    await answered();
    expect(server.fetchExportPolicy).not.toHaveBeenCalled();
    nothingDrawn();
    await usageSays(OPEN);
    await answered();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(1);
    expect(boxes().map((box) => box.closest("label")?.textContent)).toEqual([
      "Watermark",
      "End card",
    ]);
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
    render(
      <>
        <BrandingSwitches />
        <BrandingSection />
      </>,
    );
    await first();
    expect(boxes()).toHaveLength(4);
    await close();
    nothingDrawn();
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(2);
    let reply: (policy: ExportPolicy | null) => void = () => undefined;
    server.fetchExportPolicy.mockReturnValue(
      new Promise<ExportPolicy | null>((resolve) => {
        reply = resolve;
      }),
    );
    await usageSays(OPEN);
    expect(server.fetchExportPolicy).toHaveBeenCalledTimes(4);
    nothingDrawn();
    await act(async () => {
      reply(PAID);
      await Promise.resolve();
    });
    expect(boxes()).toHaveLength(4);
  });
});
