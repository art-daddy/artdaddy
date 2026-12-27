// The PLAN a branded export produces. The pixels are proved separately, by
// `branding.smoke.e2e.ts` against real ffmpeg output — a filtergraph that merely mentions
// `overlay` is the exact assertion that passed while captions composited nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { brandRatio, endcardFile, watermarkFile, type Branding } from "./branding";
import { MARK_CORNER, type BrandingSwitches } from "./brandingChoice";
import type { ExportOptions } from "./exportOptions";
import { MAKE_DEADLINE_MS, READ_DEADLINE_MS } from "./exportReads";
import type { Timeline } from "./model";
import { buildRenderCommand, exportBranding } from "./render";
import { recoverBrandAsset } from "./brandRecovery";
import {
  fetchExportPolicy,
  fetchProfile,
  setClerkTokenProvider,
  verifyAccess,
  type ExportPolicy,
} from "../api/auth";
import { apiBase } from "../api/config";
import { identityChanged, identityEpoch } from "../api/identity";
import {
  __testing as gate,
  holdUntilVerified,
  openedForAccount,
  sessionConfirmed,
  sessionHeld,
  workNow,
  type Work,
} from "../api/sessionGate";
import { useAuth } from "../store/auth";
import { useBrandingSwitches } from "../store/brandingSwitches";
import { signInAs, tokenFor } from "../test/signInKit";

vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "/res/brand" }));
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: vi.fn(async () => null) }));
vi.mock("../api/auth", async (original) => ({
  ...(await original<typeof import("../api/auth")>()),
  fetchExportPolicy: vi.fn(async () => null),
  fetchProfile: vi.fn(async () => null),
  verifyAccess: vi.fn(async () => true),
}));
vi.mock("../api/usage", async (original) => ({
  ...(await original<typeof import("../api/usage")>()),
  refreshUsage: vi.fn(async () => undefined),
  clearUsage: vi.fn(),
}));
afterEach(() => {
  vi.mocked(recoverBrandAsset).mockReset().mockResolvedValue(null);
  vi.mocked(fetchExportPolicy).mockReset().mockResolvedValue(null);
  useAuth.setState({
    status: "checking",
    account: null,
    profile: null,
    profileAsked: null,
    hasStoredSession: false,
  });
});

const BRAND = {
  watermark: "/res/brand/watermark-16x9.png",
  endcard: "/res/brand/endcard-16x9.mp4",
  endcardDuration: 2,
};

function timeline(canvas = { width: 1920, height: 1080, fps: 30 }, withAudio = false): Timeline {
  return {
    canvas,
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
      ...(withAudio
        ? [
            {
              id: "a0",
              kind: "audio",
              z: 1,
              clips: [
                {
                  id: "b",
                  // The CLIP carries the kind the builder reads; a track marked audio with an
                  // unmarked clip inside it compiled as a silent video overlay, and the first
                  // version of this fixture proved nothing at all.
                  kind: "audio",
                  media_ref: "/m/b.mp3",
                  source_in: 0,
                  source_out: 2,
                  timeline_in: 0,
                  timeline_out: 2,
                },
              ],
            },
          ]
        : []),
    ],
  } as unknown as Timeline;
}

describe("brandRatio", () => {
  // A conformance walk rather than one hand-picked canvas: the map drives which asset every
  // export gets, and checking 1920x1080 alone says nothing about the vertical cut.
  it.each([
    [1920, 1080, "16x9"],
    [3840, 2160, "16x9"],
    [1280, 720, "16x9"],
    [1080, 1080, "1x1"],
    [512, 512, "1x1"],
    [1080, 1920, "9x16"],
    [720, 1280, "9x16"],
  ])("%ix%i takes the %s assets", (w, h, want) => {
    expect(brandRatio(w, h)).toBe(want);
  });

  it("takes the nearer of two ratios rather than the first that fits", () => {
    expect(brandRatio(1400, 1000)).toBe("16x9"); // 1.40 — nearer 1.78 than 1.00 in log-aspect
    expect(brandRatio(1200, 1000)).toBe("1x1"); // 1.20 — nearer 1.00
  });

  it("breaks an exact tie the same way every time", () => {
    // 4:3 is the geometric mean of 1:1 and 16:9. Left to float rounding this flipped to the
    // square bug, which would stretch across a landscape project on some machines and not
    // others — the worst kind of bug to reproduce.
    expect(brandRatio(1024, 768)).toBe("16x9");
    expect(brandRatio(800, 600)).toBe("16x9");
  });

  it("never returns an asset name for a ratio it did not choose", () => {
    expect(watermarkFile(brandRatio(1080, 1920))).toBe("watermark-9x16.png");
    expect(endcardFile(brandRatio(1080, 1920))).toBe("endcard-9x16.mp4");
  });

  it("falls back rather than throwing on a degenerate canvas", () => {
    expect(brandRatio(0, 0)).toBe("16x9");
  });
});

describe("missing branding recovery", () => {
  it("uses verified backend replacements before planning a branded export", async () => {
    vi.mocked(recoverBrandAsset).mockImplementation(async (name) => `/verified/${name}`);
    const result = await exportBranding(
      { exists: async () => false },
      {
        run: async () => ({ code: 0, stdout: "2", stderr: "" }),
      },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result.branding).toEqual({
      watermark: "/verified/watermark-16x9.png",
      endcard: "/verified/endcard-16x9.mp4",
      endcardDuration: 2,
    });
    expect(result.warning).toBeUndefined();
    expect(vi.mocked(recoverBrandAsset).mock.calls.map(([name]) => name)).toEqual([
      "endcard-16x9.mp4",
      "watermark-16x9.png",
    ]);
  });

  it("continues unbranded with a warning when recovery is unavailable", async () => {
    const result = await exportBranding(
      { exists: async () => false },
      {
        run: async () => ({ code: 0, stdout: "2", stderr: "" }),
      },
      { width: 1080, height: 1920 },
      undefined,
    );
    expect(result.branding).toBeNull();
    expect(result.warning).toContain("exported unbranded");
    expect(recoverBrandAsset).toHaveBeenCalledWith("endcard-9x16.mp4");
  });

  it("retains the end card without recovering a verified exempt account's missing watermark", async () => {
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "exempt", email: "", display_name: "", image_url: "", metered: true },
    });
    vi.mocked(fetchExportPolicy).mockResolvedValue({
      user_id: "exempt",
      watermark: false,
      end_card: true,
    });
    const result = await exportBranding(
      { exists: async (file) => file.endsWith(".mp4") },
      {
        run: async () => ({ code: 0, stdout: "2", stderr: "" }),
      },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result.branding).toEqual({
      watermark: null,
      endcard: "/res/brand/endcard-16x9.mp4",
      endcardDuration: 2,
    });
    expect(result.warning).toBeUndefined();
    expect(recoverBrandAsset).not.toHaveBeenCalled();
  });

  it("recovers a bundled end card that cannot be measured before falling back", async () => {
    vi.mocked(recoverBrandAsset).mockImplementation(async (name) => `/verified/${name}`);
    const result = await exportBranding(
      { exists: async () => true },
      {
        run: async (_program, args) =>
          args.at(-1)?.startsWith("/verified/")
            ? { code: 0, stdout: "2", stderr: "" }
            : { code: 1, stdout: "", stderr: "corrupt asset" },
      },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result.branding?.endcard).toBe("/verified/endcard-16x9.mp4");
    expect(result.warning).toBeUndefined();
  });

  it("recovers only the required end card for a verified exempt account", async () => {
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "exempt", email: "", display_name: "", image_url: "", metered: true },
    });
    vi.mocked(fetchExportPolicy).mockResolvedValue({
      user_id: "exempt",
      watermark: false,
      end_card: true,
    });
    vi.mocked(recoverBrandAsset).mockImplementation(async (name) =>
      name === "endcard-16x9.mp4" ? `/verified/${name}` : null,
    );
    const result = await exportBranding(
      { exists: async () => false },
      {
        run: async () => ({ code: 0, stdout: "2", stderr: "" }),
      },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result.branding).toEqual({
      watermark: null,
      endcard: "/verified/endcard-16x9.mp4",
      endcardDuration: 2,
    });
    expect(result.warning).toBeUndefined();
    expect(vi.mocked(recoverBrandAsset).mock.calls.map(([name]) => name)).toEqual([
      "endcard-16x9.mp4",
    ]);
  });

  it("does not reuse an old account exemption after recovery changes accounts", async () => {
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "exempt", email: "", display_name: "", image_url: "", metered: true },
    });
    vi.mocked(fetchExportPolicy).mockImplementation(async () => {
      useAuth.setState({
        profile: {
          user_id: "different",
          email: "",
          display_name: "",
          image_url: "",
          metered: true,
        },
      });
      return { user_id: "exempt", watermark: false, end_card: true };
    });
    vi.mocked(recoverBrandAsset).mockImplementation(async (name) =>
      name === "endcard-16x9.mp4" ? `/verified/${name}` : null,
    );
    const result = await exportBranding(
      { exists: async () => false },
      {
        run: async () => ({ code: 0, stdout: "2", stderr: "" }),
      },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result.branding).toBeNull();
    expect(result.warning).toContain("exported unbranded");
    expect(vi.mocked(recoverBrandAsset).mock.calls.map(([name]) => name)).toEqual([
      "endcard-16x9.mp4",
      "watermark-16x9.png",
    ]);
  });
});

// A paid plan (art-daddy/backlog#12): the server's policy draws the mark at half its size and lets the person's two switches leave the
// watermark or the end card out. An export looks only for what it carries, and every doubt is the full branding every export has had.
describe("a paid plan's branding", () => {
  const PAID: ExportPolicy = {
    user_id: "paid",
    watermark: true,
    end_card: true,
    watermark_scale: 0.5,
    watermark_optional: true,
    end_card_optional: true,
  };
  const HALF = { scale: 0.5, corner: MARK_CORNER["16x9"] };
  const signIn = (user_id: string) =>
    useAuth.setState({
      status: "unlocked",
      profile: { user_id, email: "", display_name: "", image_url: "", metered: true },
    });
  afterEach(() => {
    useBrandingSwitches.setState({ saved: {} });
    localStorage.removeItem("artdaddy:export-branding");
  });
  /** One export's preparation for the account "paid" with `policy` and its switches, and the brand files it looked at and measured. */
  async function prepare(
    policy: ExportPolicy | null,
    switches: Partial<BrandingSwitches> = {},
    canvas = { width: 1920, height: 1080 },
  ) {
    signIn("paid");
    useBrandingSwitches.setState({ saved: {} });
    useBrandingSwitches.getState().set("paid", switches);
    vi.mocked(fetchExportPolicy).mockResolvedValue(policy);
    const looked: string[] = [];
    const measured: string[] = [];
    const result = await exportBranding(
      { exists: async (file) => (looked.push(file), true) },
      {
        run: async (_program, args) => (
          measured.push(args.at(-1)!),
          { code: 0, stdout: "2", stderr: "" }
        ),
      },
      canvas,
      undefined,
    );
    return { result, looked, measured };
  }

  it("draws the mark at the plan's size in the corner of the canvas's own mark, with the end card, while both switches are on", async () => {
    for (const [width, height, ratio] of [
      [1920, 1080, "16x9"],
      [1080, 1080, "1x1"],
      [1080, 1920, "9x16"],
    ] as const) {
      const { result } = await prepare(PAID, {}, { width, height });
      expect(result, ratio).toStrictEqual({
        branding: {
          watermark: `/res/brand/watermark-${ratio}.png`,
          endcard: `/res/brand/endcard-${ratio}.mp4`,
          endcardDuration: 2,
          watermarkSize: { scale: 0.5, corner: MARK_CORNER[ratio] },
        },
      });
    }
    // Another account's switches are that account's own.
    useBrandingSwitches.getState().set("other", { watermark: false, endCard: false });
    signIn("paid");
    expect(
      await exportBranding(
        { exists: async () => true },
        { run: async () => ({ code: 0, stdout: "2", stderr: "" }) },
        { width: 1920, height: 1080 },
        undefined,
      ),
    ).toStrictEqual({ branding: { ...BRAND, watermarkSize: HALF } });
  });

  it.each([
    {
      off: { watermark: false },
      branding: { watermark: null, endcard: BRAND.endcard, endcardDuration: 2 },
      looked: [BRAND.endcard],
      measured: [BRAND.endcard],
    },
    {
      off: { endCard: false },
      branding: {
        watermark: BRAND.watermark,
        endcard: null,
        endcardDuration: 0,
        watermarkSize: HALF,
      },
      looked: [BRAND.watermark],
      measured: [],
    },
    { off: { watermark: false, endCard: false }, branding: null, looked: [], measured: [] },
  ])(
    "leaves out what the person turned off, and never looks for it or warns of it: $off",
    async ({ off, branding, looked, measured }) => {
      const prepared = await prepare(PAID, off);
      expect(prepared.result).toStrictEqual({ branding });
      expect(prepared.looked).toEqual(looked);
      expect(prepared.measured).toEqual(measured);
      expect(recoverBrandAsset).not.toHaveBeenCalled();
    },
  );

  it.each<[string, ExportPolicy | null]>([
    [
      "the plan has ended",
      { ...PAID, watermark_scale: 1, watermark_optional: false, end_card_optional: false },
    ],
    ["the account has no plan", { user_id: "paid", watermark: true, end_card: true }],
    ["the server does not answer", null],
  ])(
    "draws the full mark and the end card when %s, whatever the switches say",
    async (_, policy) => {
      const { result } = await prepare(policy, { watermark: false, endCard: false });
      expect(result).toStrictEqual({ branding: BRAND });
    },
  );

  it("draws the mark full size at a size the app does not draw", async () => {
    for (const watermark_scale of [0.1, 0, -0.5, 1.5, 1])
      expect(
        (await prepare({ ...PAID, watermark_scale })).result,
        String(watermark_scale),
      ).toStrictEqual({ branding: BRAND });
  });

  it("keeps an exempt account's mark off whatever its switch says, and lets it leave the end card out", async () => {
    const exempt: ExportPolicy = { ...PAID, watermark: false, watermark_optional: false };
    const card = { watermark: null, endcard: BRAND.endcard, endcardDuration: 2 };
    expect((await prepare(exempt)).result).toStrictEqual({ branding: card });
    expect((await prepare(exempt, { watermark: true })).result).toStrictEqual({ branding: card });
    expect((await prepare(exempt, { endCard: false })).result).toStrictEqual({ branding: null });
  });

  it("draws the full branding when the account changes while its policy is asked for", async () => {
    useBrandingSwitches.getState().set("paid", { watermark: false, endCard: false });
    useBrandingSwitches.getState().set("other", { watermark: false, endCard: false });
    signIn("paid");
    vi.mocked(fetchExportPolicy).mockImplementation(async () => {
      signIn("other");
      return PAID;
    });
    const result = await exportBranding(
      { exists: async () => true },
      { run: async () => ({ code: 0, stdout: "2", stderr: "" }) },
      { width: 1920, height: 1080 },
      undefined,
    );
    expect(result).toStrictEqual({ branding: BRAND });
  });

  // An export can wait in the queue while someone else signs in (art-daddy/backlog#224): what it carries is up to the plan and the switches
  // of the account it was asked for.
  describe("for an export that was asked for before another account signed in", () => {
    afterEach(() => {
      gate.reset();
      setClerkTokenProvider(null);
    });
    /** "paid" asks for an export, "other" signs in, and then `now`; the branding the export is made with. */
    async function brandedOnce(now: "paid" | "other") {
      await signInAs("paid");
      const work = workNow();
      await signInAs("other");
      if (now === "paid") await signInAs("paid", 2);
      signIn(now);
      useBrandingSwitches.getState().set(now, { watermark: false });
      vi.mocked(fetchExportPolicy).mockResolvedValue({ ...PAID, user_id: now });
      return exportBranding(
        { exists: async () => true },
        { run: async () => ({ code: 0, stdout: "2", stderr: "" }) },
        { width: 1920, height: 1080 },
        undefined,
        work,
      );
    }

    it("draws the full branding, and asks nothing about the account that is signed in by then", async () => {
      expect(await brandedOnce("other")).toStrictEqual({ branding: BRAND });
      expect(fetchExportPolicy).not.toHaveBeenCalled();
    });

    it("keeps what its own person turned off once they are the one signed in again", async () => {
      expect(await brandedOnce("paid")).toStrictEqual({
        branding: { watermark: null, endcard: BRAND.endcard, endcardDuration: 2 },
      });
      const [[account, work]] = vi.mocked(fetchExportPolicy).mock.calls;
      expect(account).toBe("paid");
      expect(sessionHeld(work), "it is asked under their new sign-in").toBe(false);
    });
  });

  // An editor opened before its saved sign-in was confirmed (art-daddy/backlog#224) does not know whose export it is until
  // the check answers: what the person chose for the branding is waited for, briefly, not guessed.
  describe("from an editor opened before its sign-in was confirmed", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      useBrandingSwitches.getState().set("paid", { watermark: false });
      vi.mocked(fetchExportPolicy).mockResolvedValue(PAID);
      useAuth.setState({ early: true, status: "checking", profile: null });
    });
    afterEach(() => {
      vi.useRealTimers();
      useAuth.setState({ early: false });
    });
    /** An export's preparation started now; what it came to, once it has. */
    function exportNow(cancel?: AbortSignal, work?: Work) {
      let prepared: Awaited<ReturnType<typeof exportBranding>> | undefined;
      void exportBranding(
        { exists: async () => true },
        { run: async () => ({ code: 0, stdout: "2", stderr: "" }) },
        { width: 1920, height: 1080 },
        cancel,
        work,
      ).then((result) => (prepared = result));
      return () => prepared;
    }

    it("keeps what the person turned off once the check names the account", async () => {
      const prepared = exportNow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prepared()).toBeUndefined();
      signIn("paid");
      await vi.advanceTimersByTimeAsync(0);
      expect(prepared()).toStrictEqual({
        branding: { watermark: null, endcard: BRAND.endcard, endcardDuration: 2 },
      });
    });

    it("goes on with the full branding when the account is not known in time", async () => {
      const prepared = exportNow();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(prepared()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(prepared()).toStrictEqual({ branding: BRAND });
    });

    it("ends at once, unbranded, when the export is cancelled while it waits", async () => {
      const cancel = new AbortController();
      const prepared = exportNow(cancel.signal);
      cancel.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(prepared()).toStrictEqual({ branding: null });
    });

    it.each([
      ["offline", () => useAuth.getState().markOffline()],
      ["signed out", () => useAuth.getState().markLocked()],
    ])("goes on at once when the app is %s and no check is out", async (_, settle) => {
      useAuth.getState().setStoredSession(true);
      settle();
      const prepared = exportNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(prepared()).toStrictEqual({ branding: BRAND });
    });

    // A check can take longer than any fixed wait, up to 90 s of a server that is waking, and the app shows Offline after 15 s with it
    // still out. A paying person's export must not take the free plan's branding meanwhile (art-daddy/backlog#1143).
    describe("while the check of the saved sign-in is out", () => {
      const PAID_BRANDING = {
        branding: { watermark: null, endcard: BRAND.endcard, endcardDuration: 2 },
      };
      const out: Array<(ok: boolean) => void> = [];
      const never = () => new Promise<never>(() => undefined);
      /** The next check the app makes is answered when the test says. */
      function holdCheck() {
        vi.mocked(verifyAccess).mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) =>
              out.push((ok) => {
                if (ok)
                  sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account: "paid" });
                resolve(ok);
              }),
            ),
        );
        void useAuth.getState().verify();
      }
      const answer = (ok = true) => out.splice(0).forEach((settle) => settle(ok));

      beforeEach(() => {
        holdUntilVerified();
        identityChanged();
        openedForAccount("paid");
        setClerkTokenProvider(async () => tokenFor("paid"));
        useAuth.getState().setStoredSession(true);
        holdCheck();
      });
      afterEach(async () => {
        answer(false);
        await vi.advanceTimersByTimeAsync(0);
        gate.reset();
        setClerkTokenProvider(null);
        vi.mocked(fetchProfile).mockReset().mockResolvedValue(null);
      });

      it.each([
        ["shows the check", () => undefined],
        ["shows Offline, the check still out", () => useAuth.getState().markOffline()],
      ])(
        "waits for its answer while the app %s, and keeps the person's choice",
        async (_, meanwhile) => {
          meanwhile();
          const prepared = exportNow(undefined, workNow());
          await vi.advanceTimersByTimeAsync(60_000);
          expect(prepared()).toBeUndefined();
          answer();
          await vi.advanceTimersByTimeAsync(0);
          expect(prepared()).toStrictEqual(PAID_BRANDING);
        },
      );

      it("ends unbranded when the export is cancelled during a long wait", async () => {
        const cancel = new AbortController();
        const prepared = exportNow(cancel.signal, workNow());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(prepared()).toBeUndefined();
        cancel.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(prepared()).toStrictEqual({ branding: null });
      });

      it("goes on with the full branding once the check says nobody is signed in", async () => {
        const prepared = exportNow(undefined, workNow());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(prepared()).toBeUndefined();
        answer(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(prepared()).toStrictEqual({ branding: BRAND });
      });

      it("needs no more than the check's yes: a /me and a later check that are still out hold nothing", async () => {
        vi.mocked(fetchProfile).mockImplementationOnce(never);
        answer();
        await vi.advanceTimersByTimeAsync(0);
        holdCheck();
        const prepared = exportNow(undefined, workNow());
        await vi.advanceTimersByTimeAsync(0);
        expect(prepared()).toStrictEqual(PAID_BRANDING);
      });
    });
  });
});

// The review of fix 4, round 3 (art-daddy/backlog#474): every look at the brand's files is a read of the export's preparation (exportReads.ts):
// the check of the install's own file, the fetch of one the install lost, and the end card's measure end at their deadlines or at the export's
// Cancel. Before, a check or a fetch that never answered held the export's start for ever, and a Cancel did not reach it.
describe("the brand's files are reads of the export's preparation", () => {
  afterEach(() => vi.useRealTimers());
  const canvas = { width: 1920, height: 1080 };
  const measured = { run: async () => ({ code: 0, stdout: "2", stderr: "" }) };
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const soon = (ms: number) =>
    new Promise<"still waiting">((resolve) => setTimeout(resolve, ms, "still waiting"));
  type Branded = Awaited<ReturnType<typeof exportBranding>>;

  it("counts an install's file as there when the check of it never answers, from its deadline on, as when the platform will not say", async () => {
    vi.useFakeTimers();
    let result: Branded | undefined;
    void exportBranding({ exists: () => never<boolean>() }, measured, canvas, undefined).then(
      (value) => (result = value),
    );
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(result, "the watermark's check has a deadline of its own").toBeUndefined();
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(result).toEqual({ branding: BRAND });
    expect(recoverBrandAsset).not.toHaveBeenCalled();
  });

  it("goes unbranded with its warning when the fetch of a lost file never answers, at its deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(recoverBrandAsset).mockImplementation(() => never<string | null>());
    let result: Branded | undefined;
    void exportBranding({ exists: async () => false }, measured, canvas, undefined).then(
      (value) => (result = value),
    );
    await vi.advanceTimersByTimeAsync(MAKE_DEADLINE_MS);
    expect(result).toEqual({
      branding: null,
      warning:
        "brand asset unavailable after backend recovery (endcard-16x9.mp4) — exported unbranded",
    });
  });

  it("leaves out a lost file fetched after its deadline: the export goes unbranded at the deadline, with its warning", async () => {
    vi.useFakeTimers();
    vi.mocked(recoverBrandAsset).mockImplementation(
      (name) =>
        new Promise((resolve) => setTimeout(resolve, MAKE_DEADLINE_MS + 1000, `/verified/${name}`)),
    );
    let result: Branded | undefined;
    void exportBranding({ exists: async () => false }, measured, canvas, undefined).then(
      (value) => (result = value),
    );
    await vi.advanceTimersByTimeAsync(MAKE_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(2000);
    expect(result?.branding, "the file fetched a second late was not taken").toBeNull();
    expect(result?.warning).toContain("exported unbranded");
  });

  it("ends at once, unbranded, at the export's Cancel while its end card is measured, tells the probe to stop, and fetches nothing", async () => {
    const given: (AbortSignal | undefined)[] = [];
    const stop = new AbortController();
    const asked = exportBranding(
      { exists: async () => true },
      {
        run: (_program, _args, signal) => {
          given.push(signal);
          return never();
        },
      },
      canvas,
      stop.signal,
    );
    await vi.waitFor(() => expect(given).toHaveLength(1));
    stop.abort();
    expect(await Promise.race([asked, soon(1000)])).toEqual({ branding: null });
    expect(given[0]?.aborted, "the probe was told to stop").toBe(true);
    expect(recoverBrandAsset).not.toHaveBeenCalled();
  });

  it("ends at once at the export's Cancel while a lost file is fetched, and fetches nothing more", async () => {
    vi.mocked(recoverBrandAsset).mockImplementation(() => never<string | null>());
    const stop = new AbortController();
    const asked = exportBranding({ exists: async () => false }, measured, canvas, stop.signal);
    await vi.waitFor(() => expect(recoverBrandAsset).toHaveBeenCalledTimes(1));
    stop.abort();
    const result = await Promise.race([asked, soon(1000)]);
    expect(result, "ended at the Cancel").not.toBe("still waiting");
    expect((result as Branded).branding).toBeNull();
    expect(vi.mocked(recoverBrandAsset).mock.calls.map(([name]) => name)).toEqual([
      "endcard-16x9.mp4",
    ]);
  });

  it("ends at once, unbranded, at the export's Cancel while the account's policy is asked for, and looks for nothing (art-daddy/backlog#12)", async () => {
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "paid", email: "", display_name: "", image_url: "", metered: true },
    });
    vi.mocked(fetchExportPolicy).mockImplementation(() => never());
    const looked: string[] = [];
    const stop = new AbortController();
    const asked = exportBranding(
      { exists: async (file) => (looked.push(file), true) },
      measured,
      canvas,
      stop.signal,
    );
    await vi.waitFor(() => expect(fetchExportPolicy).toHaveBeenCalledTimes(1));
    stop.abort();
    expect(await Promise.race([asked, soon(1000)])).toStrictEqual({ branding: null });
    expect(looked).toEqual([]);
    expect(recoverBrandAsset).not.toHaveBeenCalled();
  });
});

describe("branded render plan", () => {
  it("omits only the corner watermark while retaining the end card and audio span", () => {
    const plan = buildRenderCommand(timeline(undefined, true), "/o.mp4", {
      branding: { ...BRAND, watermark: null },
    });
    const inputs = plan.args.filter((_, index) => plan.args[index - 1] === "-i");
    expect(inputs).toEqual(["/m/a.mp4", "/m/b.mp3", BRAND.endcard]);
    expect(plan.duration).toBe(4);
    expect(plan.audioMustSpanVideo).toBe(true);
    expect(plan.args[plan.args.indexOf("-map") + 1]).toBe("[outv]");
  });

  it("adds both assets as inputs without disturbing the clips' input indices", () => {
    const plain = buildRenderCommand(timeline(), "/o.mp4");
    const branded = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND });
    const inputsOf = (a: string[]) => a.filter((_, i) => a[i - 1] === "-i");
    expect(inputsOf(plain.args)).toEqual(["/m/a.mp4"]);
    // The clip stays input 0 — an asset inserted first would silently renumber every
    // `[N:v]` label in the graph.
    expect(inputsOf(branded.args)).toEqual(["/m/a.mp4", BRAND.watermark, BRAND.endcard]);
    expect(branded.filterComplex).toContain("[0:v]");
  });

  it("composites the watermark over the delivery-sized picture, not the canvas", () => {
    const branded = buildRenderCommand(timeline(), "/o.mp4", {
      branding: BRAND,
      resolution: "720p",
    });
    // The bug is inset for the frame it was authored at, so it must be scaled to whatever the
    // export actually delivers. Overlaying a 1920-wide asset onto a 1280-wide frame would push
    // the bug off the right edge — invisible, and the string assertion would still pass.
    expect(branded.filterComplex).toMatch(
      /\[1:v]scale=1280:720:out_range=tv,format=yuva420p[,[][^;]*\[wm]/,
    );
    expect(branded.filterComplex).toContain("[scaled]scale=out_range=tv,format=yuv420p[tv]");
    expect(branded.filterComplex).toContain(
      "[tv][wm]overlay=0:0:format=yuv420:eof_action=pass[branded]",
    );
  });

  // The mark's own input options (between the `-i` before it and its `-i`) and its chain in the graph.
  const markOf = (plan: { args: string[]; filterComplex: string }, mark = BRAND.watermark) => {
    const at = plan.args.indexOf(mark);
    const previous = plan.args.lastIndexOf("-i", at - 2);
    const index = plan.args.filter((arg, i) => arg === "-i" && i < at).length - 1;
    const chain = plan.filterComplex.split(";").find((c) => c.startsWith(`[${index}:v]`)) ?? "";
    return { input: plan.args.slice(previous + 2, at - 1), chain };
  };
  /** Every way a watermarked export is built: the rates, deliveries and engines a person can pick, a clip exported on its own (the mark, no
   *  end card), and the rebuilds the app makes of an export on its way (a gentler rung, the processor after a chip failure, a memory ceiling). */
  const MARKED: { label: string; options: ExportOptions }[] = [
    { label: "one pass", options: {} },
    { label: "720p", options: { resolution: "720p" } },
    { label: "streamed", options: { engine: "partition-pipes-v1" } },
    {
      label: "streamed on the chip",
      options: { engine: "partition-pipes-v1", mode: "fast", chip: "amd" },
    },
    { label: "one pass on the chip", options: { mode: "fast", chip: "amd" } },
    { label: "a range", options: { range: { from: 6, to: 30 } } },
    {
      label: "the mark alone",
      options: { branding: { ...BRAND, endcard: null, endcardDuration: 0 } },
    },
    { label: "a gentler rung", options: { rung: 2 } },
    { label: "x264's faster setting", options: { faster: true } },
    {
      label: "a memory ceiling",
      options: { mode: "fast", chip: "amd", memoryCeiling: 8 * 2 ** 30 },
    },
  ];

  it("ends the watermarked picture with the video, never with the mark (art-daddy/backlog#484)", () => {
    // The overlay's default let the input that ended last set the end of the branded picture: when that was the mark, the end card's
    // fps dropped the video's last frame, from run to run (endCardJoin.smoke.e2e.ts shows it on real files). The mark lasts one frame
    // longer than the picture, so it still covers the video's last frame, and the overlay passes the video through once the mark ends, so
    // the video alone decides the end. At every rate, delivery and engine, for a clip exported on its own (the mark, no end card), and in
    // the frugal build, which reads the mark for every frame (`-t`) where every other build repeats its one frame (`trim=duration`).
    for (const fps of [24, 25, 30, 60])
      for (const { label, options } of MARKED)
        for (const frugal of [false, true]) {
          const what = `${fps} fps, ${label}${frugal ? ", frugal" : ""}`;
          const plan = buildRenderCommand(timeline({ width: 1920, height: 1080, fps }), "/o.mp4", {
            branding: BRAND,
            ...options,
            ...(frugal ? { frugal: true } : {}),
          });
          const { input, chain } = markOf(plan);
          const length = Number(
            frugal
              ? input[input.indexOf("-t") + 1]
              : /trim=duration=([\d.]+)\[wm]$/.exec(chain)?.[1],
          );
          // The video runs 2 s (the timeline), or the span's frames for a range.
          const video = options.range ? (options.range.to - options.range.from) / fps : 2;
          expect(length - video, what).toBeCloseTo(1 / fps, 5);
          const overlays = plan.filterComplex.match(/\[wm\]overlay=[^[;]*/g) ?? [];
          expect(overlays, what).toEqual(["[wm]overlay=0:0:format=yuv420:eof_action=pass"]);
        }
  });

  it("reads, decodes and scales the watermark once per export and repeats that one frame, on every path that draws it; a frugal build reads it for every frame, as staging 0a8cffaf did (art-daddy/backlog#474)", () => {
    // Read for every frame (`-loop 1`), the mark was decoded and scaled to the delivered size again for each of a 4K export's 1,200
    // frames: about 34 processor-seconds for the same pixels. Read without `-loop`, the picture decoder gets one frame; the scale runs on
    // it before the repeat, so it scales once; the repeat holds that frame (size=1) on the project's clock, cut at the length the read for
    // every frame had: the same frames (b474-watermark: 924 lengths and rates, frame for frame, on the shipped ffmpeg).
    for (const fps of [24, 25, 30, 60])
      for (const { label, options } of MARKED) {
        const what = `${fps} fps, ${label}`;
        const plan = buildRenderCommand(timeline({ width: 1920, height: 1080, fps }), "/o.mp4", {
          branding: BRAND,
          ...options,
        });
        const final = [plan, ...(plan.steps ?? [])].filter((one) =>
          one.args.includes(BRAND.watermark),
        );
        expect(final.length, `${what}: one command draws the mark`).toBe(1);
        const { input, chain } = markOf({
          args: final[0].args,
          filterComplex: plan.filterComplex,
        });
        expect(input, `${what}: read once`).toEqual([
          "-framerate",
          String(fps),
          ...(input.includes("-threads:v") ? ["-threads:v", "1"] : []),
        ]);
        const filters = chain
          .replace(/^\[\d+:v]/, "")
          .replace(/\[wm]$/, "")
          .split(",");
        expect(filters.slice(0, 2), `${what}: scaled once, before the repeat`).toEqual([
          expect.stringMatching(/^scale=\d+:\d+:out_range=tv$/),
          "format=yuva420p",
        ]);
        expect(filters.slice(2, 6), `${what}: one frame repeated on the project's clock`).toEqual([
          "loop=loop=-1:size=1:start=0",
          `settb=1/${fps}`,
          "setpts=N",
          expect.stringMatching(/^trim=duration=[\d.]+$/),
        ]);
        expect(filters, what).toHaveLength(6);
        // The frugal build is the same export with the mark read for every frame, as staging 0a8cffaf built it, and nothing else of it moves.
        const frugal = buildRenderCommand(timeline({ width: 1920, height: 1080, fps }), "/o.mp4", {
          branding: BRAND,
          ...options,
          frugal: true,
        });
        const old = markOf({
          args: [frugal, ...(frugal.steps ?? [])].find((one) => one.args.includes(BRAND.watermark))!
            .args,
          filterComplex: frugal.filterComplex,
        });
        expect(old.input.slice(0, 6), `${what}: frugal`).toEqual([
          "-loop",
          "1",
          "-framerate",
          String(fps),
          "-t",
          /trim=duration=([\d.]+)$/.exec(filters[5])![1],
        ]);
        expect(old.chain, `${what}: frugal`).toMatch(
          /^\[\d+:v]scale=\d+:\d+:out_range=tv,format=yuva420p\[wm]$/,
        );
      }
  });

  it("draws a paid plan's smaller mark in the full mark's corner, in even pixels inside the picture, on every path that draws it, and moves nothing else (art-daddy/backlog#12)", () => {
    const corner = MARK_CORNER["16x9"];
    for (const fps of [24, 30])
      for (const { label, options } of MARKED)
        for (const frugal of [false, true]) {
          const what = `${fps} fps, ${label}${frugal ? ", frugal" : ""}`;
          const build = (branding: Branding) =>
            buildRenderCommand(timeline({ width: 1920, height: 1080, fps }), "/o.mp4", {
              ...options,
              branding,
              ...(frugal ? { frugal: true } : {}),
            });
          const brand = options.branding ?? BRAND;
          const full = build(brand);
          const small = build({ ...brand, watermarkSize: { scale: 0.5, corner } });
          const [ow, oh] = options.resolution === "720p" ? [1280, 720] : [1920, 1080];
          const size = /^\[\d+:v]scale=(\d+):(\d+):out_range=tv,format=yuva420p/.exec(
            markOf(small).chain,
          );
          const at = /\[wm]overlay=(\d+):(\d+):format=yuv420:eof_action=pass\[branded]/.exec(
            small.filterComplex,
          );
          expect(size && at, `${what}: ${small.filterComplex}`).toBeTruthy();
          const [w, h, x, y] = [size![1], size![2], at![1], at![2]].map(Number);
          // Half the delivered picture, in whole even pixels (the picture is 4:2:0).
          expect(
            [w, h, x, y].map((n) => n % 2),
            what,
          ).toEqual([0, 0, 0, 0]);
          expect(Math.abs(w - ow / 2), what).toBeLessThanOrEqual(1);
          expect(Math.abs(h - oh / 2), what).toBeLessThanOrEqual(1);
          // The bug's right and bottom edges where the full mark has them, to a pixel or two, and the whole mark inside the picture.
          expect(Math.abs(x + corner.x * w - corner.x * ow), what).toBeLessThanOrEqual(2);
          expect(Math.abs(y + corner.y * h - corner.y * oh), what).toBeLessThanOrEqual(2);
          expect(x + w <= ow && y + h <= oh, what).toBe(true);
          // Put back at full size, it is the full mark's export to the byte.
          const back = (arg: string) =>
            arg
              .replace(
                `]scale=${w}:${h}:out_range=tv,format=yuva420p`,
                `]scale=${ow}:${oh}:out_range=tv,format=yuva420p`,
              )
              .replace(`[wm]overlay=${x}:${y}:`, "[wm]overlay=0:0:");
          expect(back(small.filterComplex), what).toBe(full.filterComplex);
          expect(
            [small, ...(small.steps ?? [])].map((one) => one.args.map(back)),
            what,
          ).toEqual([full, ...(full.steps ?? [])].map((one) => one.args));
          // A size the app does not draw smaller is the full mark.
          for (const scale of [1, 2, 0, Number.NaN])
            expect(
              build({ ...brand, watermarkSize: { scale, corner } }).args,
              `${what}: ${scale}`,
            ).toEqual(full.args);
        }
  });

  it("concatenates the end card after the watermarked picture, not before", () => {
    const fc = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND }).filterComplex;
    expect(fc).toContain("[mainv][ecv]concat=n=2:v=1:a=0[brandjoined]");
    expect(fc).not.toContain("[ecv][mainv]concat");
  });

  it("normalises BOTH concat branches, not only the card", () => {
    const fc = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND }).filterComplex;
    // concat refuses inputs that disagree on size/format/SAR. Normalising only the card is the
    // version that works on the project you tested and dies on the next one.
    expect(fc).toContain("[branded]fps=30,format=yuv420p,setsar=1,setpts=PTS-STARTPTS[mainv]");
    expect(fc).toMatch(
      /\[2:v]scale=1920:1080:flags=lanczos,fps=30,format=yuv420p,setsar=1,setpts=PTS-STARTPTS\[ecv]/,
    );
  });

  it("ends a branded render on its planned video-frame budget", () => {
    const branded = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND });
    const plain = buildRenderCommand(timeline(), "/o.mp4");
    expect(plain.args.slice(-3)).toEqual(["-t", "2.000000", "/o.mp4"]);
    const frames = Number(branded.args[branded.args.indexOf("-frames:v") + 1]);
    expect(frames).toBeGreaterThan(0);
    expect(frames).toBeCloseTo(branded.duration * branded.output.fps, 9);
    expect(branded.args).not.toContain("-shortest");
  });

  it("pads the audio so the card is not silent-by-truncation", () => {
    const fc = buildRenderCommand(timeline(undefined, true), "/o.mp4", {
      branding: BRAND,
    }).filterComplex;
    expect(fc, "the fixture produced no audio branch at all").toMatch(/\[\d+:a]/);
    expect(fc).toMatch(
      /asetpts=N\/SR\/TB,apad=whole_dur=4\.000000000,atrim=duration=4\.000000000\[abrand]/,
    );
  });

  it("maps the branded video, never the pre-branding label", () => {
    const args = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND }).args;
    const mapped = args[args.indexOf("-map") + 1];
    // The failure this catches emits the whole branding chain and then maps around it: every
    // filter present, zero branding in the file.
    expect(mapped).toBe("[outv]");
  });

  it("reports a longer duration so the progress bar is not stuck at 100%", () => {
    const plain = buildRenderCommand(timeline(), "/o.mp4");
    const branded = buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND });
    expect(branded.duration).toBeGreaterThan(plain.duration);
  });

  it("leaves an unbranded plan byte-identical", () => {
    // The working render and the model's preview frames go through the same builder.
    const a = buildRenderCommand(timeline(), "/o.mp4");
    const b = buildRenderCommand(timeline(), "/o.mp4", { branding: undefined });
    expect(b.args).toEqual(a.args);
    expect(a.filterComplex).not.toContain("overlay=0:0");
    expect(a.args).toContain("-t");
    expect(a.args).not.toContain("-shortest");
  });

  it("checks the audio length only where it is padded: branded, with audio", () => {
    // An unbranded export pads nothing, so sound that ends early is the timeline, not a fault.
    expect(buildRenderCommand(timeline(undefined, true), "/o.mp4").audioMustSpanVideo).toBe(false);
    expect(
      buildRenderCommand(timeline(undefined, true), "/o.mp4", { branding: BRAND })
        .audioMustSpanVideo,
    ).toBe(true);
    expect(buildRenderCommand(timeline(), "/o.mp4", { branding: BRAND }).audioMustSpanVideo).toBe(
      false,
    );
  });
});
