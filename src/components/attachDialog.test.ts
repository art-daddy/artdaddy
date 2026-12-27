// The paperclip's OS dialog (art-daddy/backlog#229): media and subtitles always, and the documents a reader takes once
// the read_file change provides one; on the web there is no dialog, and the caller clicks its file input instead.
import { beforeEach, describe, expect, it, vi } from "vitest";

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialog.open }));
let platformName = "tauri";
vi.mock("../platform", () => ({
  get platform() {
    return { name: platformName };
  },
}));

import { __resetDocumentReader, provideDocumentReader } from "../store/documentReader";
import { ATTACH_DIALOG_TITLE, pickAttachPaths } from "./attachDialog";

/** The extensions the dialog let the person pick from, in its one filter. */
const offered = (): string[] => {
  const opts = dialog.open.mock.calls.at(-1)?.[0] as { filters: { extensions: string[] }[] };
  return opts.filters.flatMap((f) => f.extensions);
};

beforeEach(() => {
  platformName = "tauri";
  dialog.open.mockReset().mockResolvedValue(["C:\\clips\\a.mp4"]);
  __resetDocumentReader();
});

describe("the paperclip's dialog", () => {
  it("offers media and subtitles, and no document while nothing can read one", async () => {
    expect(await pickAttachPaths()).toEqual(["C:\\clips\\a.mp4"]);
    expect(dialog.open).toHaveBeenCalledWith(
      expect.objectContaining({ multiple: true, title: ATTACH_DIALOG_TITLE }),
    );
    expect(offered()).toEqual(expect.arrayContaining(["mp4", "mov", "png", "mp3", "srt", "vtt"]));
    expect(offered()).not.toContain("pdf");
    expect(offered()).not.toContain("docx");
  });

  it("offers the documents the reader takes once one is provided, under the same title", async () => {
    provideDocumentReader({
      extensions: ["pdf", "docx", "txt", "md", "csv", "json", "log"],
      attach: async () => ({ ok: false, reason: "" }),
    });
    await pickAttachPaths();
    expect(dialog.open).toHaveBeenCalledWith(
      expect.objectContaining({ title: ATTACH_DIALOG_TITLE }),
    );
    expect(offered()).toEqual(
      expect.arrayContaining([
        "mp4",
        "srt",
        "vtt",
        "pdf",
        "docx",
        "txt",
        "md",
        "csv",
        "json",
        "log",
      ]),
    );
  });

  it("hands back one file as a list, and nothing at all for a dialog closed without a pick", async () => {
    dialog.open.mockResolvedValueOnce("C:\\docs\\brief.pdf");
    expect(await pickAttachPaths()).toEqual(["C:\\docs\\brief.pdf"]);
    dialog.open.mockResolvedValueOnce(null);
    expect(await pickAttachPaths()).toEqual([]);
  });

  it("opens no dialog on the web, where the caller falls back to its file input", async () => {
    platformName = "web";
    expect(await pickAttachPaths()).toBeNull();
    expect(dialog.open).not.toHaveBeenCalled();
  });
});
