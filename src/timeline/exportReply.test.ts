// What the export tool tells the agent about the file it will deliver. The watermark and the end
// card are added to every export, so the file runs longer than the timeline; an agent that is not
// told reads that as a broken export (QA 2026-10-06: "11 s for a 9 s timeline ... a discrepancy").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/res/${r}` }));

import { ExportMemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { __setHeldOffByBuild } from "../api/exportFlags";
import { ensureTimeline } from "./engine";
import { __resetExportQueue, listExportRecords, whenExportsSettle } from "./exportQueue";
import { FEW_EXPORTS } from "./exportOptions";
import { describeExpected } from "./exportWords";
import { addClipsTool } from "./placement";
import { exportTimelineTool } from "./render";
import { ProjectStoreAccess } from "../tools/store";
import { setClerkTokenProvider } from "../api/auth";
import { useAuth } from "../store/auth";
import { useBrandingSwitches } from "../store/brandingSwitches";
import { useExportJob } from "../store/exportJob";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

afterEach(async () => {
  await whenExportsSettle();
  __resetExportQueue();
  await resetTestDocuments();
  setClerkTokenProvider(null);
  useAuth.setState({ status: "checking", profile: null });
  vi.unstubAllGlobals();
});

/** How long an export that is to be an earlier one takes, in real time (many times a millisecond); see `takesMs` of `exportNineSeconds`. */
const EARLIER_EXPORT_TAKES_MS = 30;

/** Exports a 9 s timeline (270 frames at 30 fps); the end card measures 2.033 s. `door` is who asks: the Export menu (no origin), the in-app chat (a turn's origin) or an
 *  outside assistant over MCP. `takesMs` holds the encode for that long in real time: an export that settles in the same millisecond it was admitted has no time to measure, and
 *  the app keeps no measurement of it (`calibration()` in src/store/exportJob.ts drops an `elapsedSeconds` of 0), so an export that is to be an earlier one takes some. */
async function exportNineSeconds(o: {
  brandAssets: boolean;
  /** False: the file carries no end card (the person turned it off on a paid plan). */
  card?: boolean;
  outputPath?: string;
  door?: "menu" | "chat" | "mcp";
  takesMs?: number;
}): Promise<Any> {
  const fs = new ExportMemFs();
  await fs.writeTextFile("C:/proj/a.mp4", "source video");
  if (o.brandAssets)
    for (const r of ["16x9", "1x1", "9x16"])
      for (const f of [`watermark-${r}.png`, `endcard-${r}.mp4`])
        await fs.writeTextFile(`C:/res/resources/brand/${f}`, "asset");
  if (o.outputPath) await fs.writeTextFile("D:/Videos/keep.txt", "x");
  const store = new ProjectStoreAccess("C:/proj", fs);
  registerTestDocument("C:/proj");
  await ensureTimeline(store);
  const runner = {
    run: async (program: string, args: string[]) => {
      if (
        program === "ffprobe" &&
        args.includes("-select_streams") &&
        !args.includes("-count_packets")
      )
        return {
          code: 0,
          stdout: args[args.indexOf("-select_streams") + 1] === "v" ? "1" : "",
          stderr: "",
        };
      if (program === "ffprobe" && args.includes("format=duration"))
        // The end card measures 2.033 s; a.mp4 is long enough for its 9 s clip (a clip is never
        // placed longer than its media).
        return {
          code: 0,
          stdout: /endcard-/.test(args[args.length - 1]) ? "2.033\n" : "60\n",
          stderr: "",
        };
      if (program === "ffprobe") {
        const frames = o.brandAssets && o.card !== false ? 331 : 270;
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: 1080,
                height: 1920,
                avg_frame_rate: "30/1",
                nb_read_frames: frames,
                nb_read_packets: frames,
                duration: String(frames / 30),
              },
            ],
            format: { duration: String(frames / 30) },
          }),
          stderr: "",
        };
      }
      if (program === "ffmpeg") {
        if (o.takesMs) await new Promise((resolve) => setTimeout(resolve, o.takesMs));
        await fs.writeTextFile(args[args.length - 1], "video");
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const ctx = { store, runner };
  await addClipsTool({ entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 270 }] }, ctx);
  const asked =
    o.door === "chat"
      ? { ...ctx, origin: { chatSessionId: "t1", branchId: 0, executionId: 1 } }
      : o.door === "mcp"
        ? { ...ctx, surface: "mcp" as const }
        : ctx;
  return exportTimelineTool(o.outputPath ? { output_path: o.outputPath } : {}, asked);
}

describe("the export reply", () => {
  it("reports an account exemption without removing the end-card duration", async () => {
    setClerkTokenProvider(async () => "account-token");
    useAuth.setState({
      status: "unlocked",
      profile: {
        user_id: "user_exempt",
        email: "",
        display_name: "",
        image_url: "",
        metered: true,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              user_id: "user_exempt",
              watermark: false,
              end_card: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const reply = await exportNineSeconds({ brandAssets: true });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.duration_s).toBeCloseTo(11.033, 3);
    expect(reply.branding).toEqual({ watermark: false, end_card_s: 2.033, timeline_s: 9 });
    expect(String(reply.note)).toContain("corner watermark is disabled for this account");
    expect(String(reply.note)).toContain("2.0 s end card");
  });

  it("says the watermark and end card are always added, and what that does to the length", async () => {
    const r = await exportNineSeconds({ brandAssets: true });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.duration_s).toBeCloseTo(11.033, 3);
    expect(r.branding).toEqual({ watermark: true, end_card_s: 2.033, timeline_s: 9 });
    const note = String(r.note);
    expect(note).toMatch(/watermark and end card are added/i);
    expect(note).toContain("11.0 s");
    expect(note).toContain("9.0 s of timeline");
    expect(note).toContain("2.0 s end card");
    expect(note).toContain("Downloads"); // the destination note survives alongside it
  });

  it("says it for an export to a path the caller chose as well", async () => {
    const r = await exportNineSeconds({ brandAssets: true, outputPath: "D:/Videos/cut.mp4" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(String(r.note)).toMatch(/watermark and end card are added/i);
    expect(String(r.note)).not.toContain("Downloads");
  });

  // The failure direction: when the brand assets are unavailable the export goes out unbranded,
  // and a reply claiming a watermark and end card would be false.
  it("claims nothing about branding for an export that went out without it", async () => {
    const r = await exportNineSeconds({ brandAssets: false });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.branding).toBeUndefined();
    expect(String(r.note ?? "")).not.toMatch(/end card|watermark/i);
    expect((r.warnings as string[]).join(" ")).toMatch(/unbranded/);
    expect(r.duration_s).toBeCloseTo(9, 3);
  });

  // A paid plan (art-daddy/backlog#12): the person may turn the watermark or the end card off. The reply says what the file carries and
  // how long it runs, and never claims a part that is not in it.
  describe("on a paid plan", () => {
    beforeEach(() => {
      setClerkTokenProvider(async () => "account-token");
      useAuth.setState({
        status: "unlocked",
        profile: {
          user_id: "user_paid",
          email: "",
          display_name: "",
          image_url: "",
          metered: true,
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                user_id: "user_paid",
                watermark: true,
                end_card: true,
                watermark_scale: 0.5,
                watermark_optional: true,
                end_card_optional: true,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
    });
    afterEach(() => useBrandingSwitches.setState({ saved: {} }));

    it("says the watermark and end card are added while both switches are on", async () => {
      const r = await exportNineSeconds({ brandAssets: true });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.branding).toEqual({ watermark: true, end_card_s: 2.033, timeline_s: 9 });
      expect(String(r.note)).toMatch(/watermark and end card are added/i);
    });

    it("says the end card is off and the file runs the timeline's length, with the end card turned off", async () => {
      useBrandingSwitches.getState().set("user_paid", { endCard: false });
      const r = await exportNineSeconds({ brandAssets: true, card: false });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.duration_s).toBeCloseTo(9, 3);
      expect(r.branding).toEqual({ watermark: true, end_card_s: 0, timeline_s: 9 });
      const note = String(r.note);
      expect(note).toContain(
        "The ArtDaddy watermark is added; the end card is disabled for this account",
      );
      expect(note).toContain("9.0 s");
      expect(note).not.toMatch(/s end card|end card (is|are) added/);
      expect((r.warnings as string[]).join(" ")).not.toMatch(/unbranded/);
    });

    it("says the watermark is off, with the watermark turned off", async () => {
      useBrandingSwitches.getState().set("user_paid", { watermark: false });
      const r = await exportNineSeconds({ brandAssets: true });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.branding).toEqual({ watermark: false, end_card_s: 2.033, timeline_s: 9 });
      expect(String(r.note)).toContain("corner watermark is disabled for this account");
    });

    it("claims no branding and warns of nothing, with both turned off", async () => {
      useBrandingSwitches.getState().set("user_paid", { watermark: false, endCard: false });
      const r = await exportNineSeconds({ brandAssets: true, card: false });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.duration_s).toBeCloseTo(9, 3);
      expect(r).not.toHaveProperty("branding");
      expect(String(r.note ?? "")).not.toMatch(/end card|watermark/i);
      expect((r.warnings as string[]).join(" ")).not.toMatch(/unbranded|brand/i);
    });
  });

  // An assistant that started an export used to be told nothing about how long it would take, so it could not tell
  // the person: the estimate was shown only to someone using the Export menu. It is told what the chat card shows: a time
  // worked out from this PC's own earlier exports, and nothing for a guess from the size of the export (said aloud, a guess
  // reads as a promise). Whichever door asked, the same function builds the reply. The build's state is the shipped one.
  describe("how long it is expected to take", () => {
    const DOORS = ["menu", "chat", "mcp"] as const;
    /** What this PC measured of the earlier export, made one that needs no heads-up (inside twice the video's length), as FEW_EXPORTS such
     *  exports: enough of its kind for a sure time (exportOptions.ts, art-daddy/backlog#366). One alone is a rough guess, which is not said. */
    const measuredAsSure = () =>
      useExportJob.setState((state) => ({
        calibrations: state.calibrations.flatMap((c) =>
          Array.from({ length: FEW_EXPORTS }, () => ({ ...c, elapsedSeconds: 12 })),
        ),
      }));
    // Every export that ends adds to what this PC has measured: start each of these knowing nothing, so the
    // estimate is a guess until a test exports the project once.
    beforeEach(() => {
      __setHeldOffByBuild(true);
      useExportJob.setState({ calibrations: [] });
    });
    afterEach(() => {
      __setHeldOffByBuild(null);
      useExportJob.setState({ calibrations: [] });
    });

    it.each(DOORS)(
      "is not said while it is a guess, and nothing else the reply says is lost to it (%s)",
      async (door) => {
        const r = await exportNineSeconds({ brandAssets: true, door });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        // The premise: the export was admitted with an expectation, and it is a guess. It is the reply that leaves it out.
        const record = listExportRecords().find((row) => row.job_id === r.job_id);
        expect(record?.expected).toMatchObject({ guessed: true });
        expect(JSON.stringify(r)).not.toMatch(/Expected|rough guess|nothing like this/i);
        expect(String(r.note)).toContain("Downloads");
        expect(String(r.note)).toMatch(/watermark and end card are added/i);
      },
    );

    it("is no note at all for an export to a path the caller chose, which has nothing else to say", async () => {
      const r = await exportNineSeconds({ brandAssets: false, outputPath: "D:/Videos/cut.mp4" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r).not.toHaveProperty("note");
    });

    it.each(DOORS)(
      "is said in the card's words once this PC has exported the same project, next to what else the reply says (%s)",
      async (door) => {
        const first = await exportNineSeconds({
          brandAssets: true,
          door,
          takesMs: EARLIER_EXPORT_TAKES_MS,
        });
        expect(first.ok, JSON.stringify(first)).toBe(true);
        await whenExportsSettle();
        // The earlier export is this PC's own measurement. Its time is made one that needs no heads-up (inside twice the video's length).
        expect(
          useExportJob.getState().calibrations.length,
          "the earlier export left a measurement",
        ).toBeGreaterThan(0);
        measuredAsSure();
        const r = await exportNineSeconds({ brandAssets: true, door });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const record = listExportRecords().find((row) => row.job_id === r.job_id);
        expect(record?.expected).toMatchObject({ guessed: false });
        expect(String(r.note)).toContain(describeExpected(record!.expected));
        expect(String(r.note)).toMatch(
          /Expected: under a minute, a file of about \d+ MB, from earlier exports on this PC\./,
        );
        expect(String(r.note)).not.toMatch(/rough guess/);
        // Nothing it said before was lost to make room for it.
        expect(String(r.note)).toContain("Downloads");
        expect(String(r.note)).toMatch(/watermark and end card are added/i);
      },
    );

    it("is said for an export to a path the caller chose, which has no destination note to put it after", async () => {
      await exportNineSeconds({
        brandAssets: false,
        outputPath: "D:/Videos/first.mp4",
        takesMs: EARLIER_EXPORT_TAKES_MS,
      });
      await whenExportsSettle();
      expect(
        useExportJob.getState().calibrations.length,
        "the earlier export left a measurement",
      ).toBeGreaterThan(0);
      measuredAsSure();
      const r = await exportNineSeconds({ brandAssets: false, outputPath: "D:/Videos/cut.mp4" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(String(r.note)).toMatch(/^Expected: /);
      expect(String(r.note)).not.toContain("Downloads");
    });
  });
});
