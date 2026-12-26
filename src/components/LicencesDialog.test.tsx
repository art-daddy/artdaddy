import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("@tauri-apps/api/path", () => ({
  // Windows hands back a verbatim path; the reader must not pass it on.
  resolveResource: async (path: string) => `\\\\?\\C:\\app\\${path}`,
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readTextFile: async (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`no ${path}`);
    return text;
  },
}));

import { LicencesDialog } from "./LicencesDialog";

const at = (file: string) => `C:\\app\\resources/licences/${file}`;
const source = "https://github.com/FFmpeg/FFmpeg/tree/e0c94b2d1c";

beforeEach(() => {
  files.clear();
  files.set(
    at("index.json"),
    JSON.stringify({
      components: [
        {
          name: "FFmpeg (ffmpeg and ffprobe)",
          version: "N-1",
          licence: "GPL-3.0-or-later",
          source,
          texts: [{ title: "LICENSE", file: "texts/a.txt" }],
        },
      ],
    }),
  );
  files.set(at("texts/a.txt"), "GNU GENERAL PUBLIC LICENSE");
});

describe("Open-source licenses", () => {
  it("lists what the installer carries, shows a licence's text and where its source is, and goes back", async () => {
    render(<LicencesDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /FFmpeg/ }));
    const text = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: /License of FFmpeg/,
    });
    expect(text.value).toContain("GNU GENERAL PUBLIC LICENSE");
    expect(screen.getByText(new RegExp(source))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: /FFmpeg/ })).toBeTruthy();
  });

  it("goes back to the same place in the list", async () => {
    render(<LicencesDialog onClose={() => {}} />);
    const entry = await screen.findByRole("button", { name: /FFmpeg/ });
    screen.getByRole("list").scrollTop = 5434;
    fireEvent.click(entry);
    await screen.findByRole("textbox", { name: /License of FFmpeg/ });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("list").scrollTop).toBe(5434);
  });

  it("says so when the list is not there, and Close still works", async () => {
    files.clear();
    const onClose = vi.fn();
    render(<LicencesDialog onClose={onClose} />);
    expect(await screen.findByText(/license list could not be read/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });
});
