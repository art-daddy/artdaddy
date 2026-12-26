// The credits screens' sentences for the person are drawn in the reply's normal white letters (backlog#922): the export
// branding section of a paid plan, and the question asked before a downgrade. Each check reads the style the words are
// drawn in, with the app's real stylesheet (test/renderedStyle.ts). The plan page and the profile are changed by an
// open pull request and are not here yet.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

import type { ExportPolicy } from "../api/auth";
import { refreshUsage } from "../api/usage";
import DowngradeDialog from "../billing/DowngradeDialog";
import type { PlanInfo } from "../billing/types";
import { useAuth } from "../store/auth";
import { useBrandingSwitches } from "../store/brandingSwitches";
import { applyAppStyles, expectNormalWhite } from "../test/renderedStyle";
import { BrandingSection } from "./BrandingSwitches";

const server = vi.hoisted(() => ({
  fetchExportPolicy: vi.fn(),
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

const CREATOR: PlanInfo = {
  key: "creator",
  label: "Creator",
  rank: 1,
  monthly_credits: 2000,
  price_cents: 1500,
  launch_price_cents: null,
  includes: [{ id: "no-watermark", text: "Exports without the watermark" }],
};

beforeEach(async () => {
  localStorage.clear();
  useBrandingSwitches.setState({ saved: {} });
  useAuth.setState({
    profile: { user_id: "user_a", email: "", display_name: "", image_url: "", metered: true },
  });
  server.usage = {
    metered: true,
    used: 0,
    limit: 100,
    remaining: 100,
    over: false,
    billing: "live",
  };
  await act(async () => {
    await refreshUsage();
  });
});
afterEach(() => {
  cleanup();
  useAuth.setState({ profile: null });
});

describe("the credits screens: a sentence for the person is drawn like the reply", () => {
  it("the export branding section of a paid plan", async () => {
    const given = Promise.resolve(PAID);
    server.fetchExportPolicy.mockReturnValue(given);
    render(<BrandingSection />);
    await act(async () => {
      await given;
    });
    await applyAppStyles();
    expectNormalWhite(
      screen.getByText(/^What your exported videos carry while your plan is active\./),
    );
  });

  it("the question before a downgrade: what is lost and what happens next", async () => {
    render(
      <DowngradeDialog
        from={CREATOR}
        fromLabel="Creator"
        to={null}
        free={{ label: "Free", includes: [] }}
        startsAt={null}
        replaces={null}
        busy={false}
        onKeep={vi.fn()}
        onDowngrade={vi.fn()}
      />,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Exports without the watermark"));
    const body = screen.getByRole("dialog");
    const sentences = [...body.querySelectorAll("p")].filter(
      (p) => (p.textContent ?? "").trim().split(/\s+/).length > 3,
    );
    for (const sentence of sentences) expectNormalWhite(sentence);
  });
});
