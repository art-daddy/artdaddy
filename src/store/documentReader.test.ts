// Documents in the message box (art-daddy/backlog#229): the read_file change provides the reader, and the composer
// attaches only what the reader gives back as a document reference, never a path on this computer
// (art-daddy/backlog#80). Without a reader, no document is taken at all.
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetDocumentReader,
  attachDocument,
  documentExtensions,
  isDocumentPath,
  provideDocumentReader,
  type AttachedDocument,
} from "./documentReader";

const REF = { path: "doc_0123456789ab", kind: "document", caption: "brief.pdf" };
const reads = (answer: AttachedDocument | (() => Promise<AttachedDocument>)) =>
  vi.fn(typeof answer === "function" ? answer : async () => answer);

beforeEach(() => __resetDocumentReader());

describe("before a reader is provided", () => {
  it("takes no document: none is offered, none goes to a reader, and one handed over anyway is not attached", async () => {
    expect(documentExtensions()).toEqual([]);
    expect(isDocumentPath("C:\\docs\\brief.pdf")).toBe(false);
    const got = await attachDocument("C:\\docs\\brief.pdf", "p1");
    expect(got).toEqual({
      ok: false,
      reason: "brief.pdf can't be attached: this version can't read documents.",
    });
  });
});

describe("with a reader", () => {
  it("takes the files it reads by their extension, in any case, with or without the dot, and nothing else", () => {
    provideDocumentReader({
      extensions: [".PDF", "docx", "txt"],
      attach: reads({ ok: true, attachment: REF }),
    });
    expect(documentExtensions()).toEqual(["pdf", "docx", "txt"]);
    expect(isDocumentPath("D:\\Shoot\\Brief.Pdf")).toBe(true);
    expect(isDocumentPath("/mnt/shoot/notes.TXT")).toBe(true);
    expect(isDocumentPath("report.docx")).toBe(true);
    expect(isDocumentPath("clip.mp4")).toBe(false);
    expect(isDocumentPath("captions.srt")).toBe(false);
    expect(isDocumentPath("pdf")).toBe(false);
    expect(isDocumentPath("C:\\docs.pdf\\clip")).toBe(false);
  });

  it("hands the reader the file's path and the project, and attaches the reference it gives back", async () => {
    const attach = reads({ ok: true, attachment: REF });
    provideDocumentReader({ extensions: ["pdf"], attach });
    expect(await attachDocument("C:\\docs\\brief.pdf", "p1")).toEqual({
      ok: true,
      attachment: REF,
    });
    expect(attach).toHaveBeenCalledWith("C:\\docs\\brief.pdf", { projectId: "p1" });
  });

  it("names a reference the reader left unnamed by the file's own name, never its folder", async () => {
    provideDocumentReader({
      extensions: ["pdf"],
      attach: reads({ ok: true, attachment: { path: REF.path, kind: "document" } }),
    });
    expect(await attachDocument("D:\\Shoot\\docs\\brief.pdf", null)).toEqual({
      ok: true,
      attachment: { path: REF.path, kind: "document", caption: "brief.pdf" },
    });
  });

  it("never attaches a path on this computer, whatever the reader gives back", async () => {
    const pathLike = fc.oneof(
      fc
        .tuple(fc.string(), fc.constantFrom("/", "\\", ":", ".."), fc.string())
        .map((p) => p.join("")),
      fc.constant(""),
    );
    await fc.assert(
      fc.asyncProperty(pathLike, async (path) => {
        provideDocumentReader({
          extensions: ["pdf"],
          attach: reads({ ok: true, attachment: { path, kind: "document", caption: "brief.pdf" } }),
        });
        const got = await attachDocument("C:\\docs\\brief.pdf", "p1");
        expect(got).toEqual({ ok: false, reason: "brief.pdf can't be attached." });
      }),
    );
  });

  it("attaches nothing but a document from the reader", async () => {
    provideDocumentReader({
      extensions: ["pdf"],
      attach: reads({ ok: true, attachment: { ...REF, kind: "image" } }),
    });
    expect((await attachDocument("brief.pdf", "p1")).ok).toBe(false);
  });

  it("passes on the reader's reason, and says one of its own when the reader gives none or fails", async () => {
    provideDocumentReader({
      extensions: ["pdf"],
      attach: reads({ ok: false, reason: "brief.pdf is locked with a password." }),
    });
    expect(await attachDocument("C:\\docs\\brief.pdf", "p1")).toEqual({
      ok: false,
      reason: "brief.pdf is locked with a password.",
    });

    provideDocumentReader({ extensions: ["pdf"], attach: reads({ ok: false, reason: "" }) });
    const silent = await attachDocument("C:\\docs\\brief.pdf", "p1");
    expect(silent.ok ? "" : silent.reason).toContain("brief.pdf");

    provideDocumentReader({
      extensions: ["pdf"],
      attach: reads(async () => {
        throw new Error("the disk went away");
      }),
    });
    const failed = await attachDocument("C:\\docs\\brief.pdf", "p1");
    expect(failed).toEqual({
      ok: false,
      reason: "brief.pdf can't be attached: the disk went away",
    });
  });

  it("is not unwired by an older reader taken back after a newer one was provided", async () => {
    const older = reads({ ok: true, attachment: REF });
    const newer = reads({ ok: true, attachment: { ...REF, caption: "newer.pdf" } });
    const takeBackOlder = provideDocumentReader({ extensions: ["pdf"], attach: older });
    const takeBackNewer = provideDocumentReader({ extensions: ["docx"], attach: newer });
    takeBackOlder();
    expect(documentExtensions()).toEqual(["docx"]);
    expect(await attachDocument("a.docx", "p1")).toEqual({
      ok: true,
      attachment: { ...REF, caption: "newer.pdf" },
    });
    expect(older).not.toHaveBeenCalled();
    takeBackNewer();
    expect(documentExtensions()).toEqual([]);
    expect(isDocumentPath("a.docx")).toBe(false);
  });
});
