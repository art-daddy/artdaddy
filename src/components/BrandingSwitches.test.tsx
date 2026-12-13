// The two branding switches of a paid plan (art-daddy/backlog#12), as the person meets them: a row of the export dialog, in both of its views,
// and a section of the account page. Only the server's answer is faked; the account store and the saved switches are the app's own.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExportPolicy } from "../api/auth";
import { useAuth } from "../store/auth";
import { brandingSwitchesFor, useBrandingSwitches } from "../store/brandingSwitches";
import { useExportJob } from "../store/exportJob";
import BrandingSwitches, { BrandingSection } from "./BrandingSwitches";
import ExportDialog from "./ExportDialog";

const server = vi.hoisted(() => ({ fetchExportPolicy: vi.fn() }));
vi.mock("../api/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/auth")>()),
  fetchExportPolicy: server.fetchExportPolicy,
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

beforeEach(() => {
  localStorage.clear();
  useBrandingSwitches.setState({ saved: {} });
  useAuth.setState({ profile: profile("user_a") });
  server.fetchExportPolicy.mockReset();
  useExportJob.getState().reset();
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
