// The stage's preview, when it cannot run, says so to the person in the reply's normal white letters (backlog#922);
// the error the preview gave keeps its small amber after them. The check reads the style the words are drawn in, with
// the app's real stylesheet (test/renderedStyle.ts).
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";

const preview = vi.hoisted(() => ({ fail: "throw" as "throw" | "report" }));
vi.mock("../preview/previewClient", () => ({
  createPreviewClient: (_canvas: HTMLCanvasElement, opts: { onError: (m: string) => void }) => {
    if (preview.fail === "throw") throw new Error("WebGL2 is not available");
    opts.onError("the graphics driver stopped responding");
    return { render: vi.fn(), setStore: vi.fn(), capture: vi.fn(), dispose: vi.fn() };
  },
}));

import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import type { Timeline } from "../timeline/model";
import PreviewCanvas from "./PreviewCanvas";

const timeline = {
  canvas: { width: 1080, height: 1920, fps: 30 },
  tracks: [],
} as unknown as Timeline;

afterEach(cleanup);

describe("the stage's preview when it cannot run", () => {
  it.each(["throw", "report"] as const)(
    "says it is unavailable like the reply, with the preview's own error small after it (%s)",
    async (fail) => {
      preview.fail = fail;
      await act(async () => {
        render(<PreviewCanvas timeline={timeline} />);
      });
      await applyAppStyles();
      expectNormalWhite(screen.getByText(/^Preview unavailable:/));
      expectSmallGrey(
        screen.getByText(/WebGL2 is not available|the graphics driver stopped responding/),
      );
    },
  );
});
