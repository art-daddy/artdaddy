import { beforeEach, describe, expect, it, vi } from "vitest";

import { joinPath, ProjectStoreAccess, type FsLike } from "../tools/store";
import { MemFs } from "../test/timelineKit";
import { serializePackIndex } from "../media/stillFrames";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly, hevcRefused } from "./hevcSupport";
import { announceMediaDerived } from "./mediaDerived";
import {
  _resetAssetAccess,
  clearSourceUrlCache,
  projectThumbnailUrl,
  resolvePosterUrl,
  resolvePreviewUrl,
  resolveSourceUrl,
  resolveStillAnimation,
  setAssetAccessGrant,
  setAssetUrlConverter,
} from "./resolve";
import {
  animIndexRel,
  animPackRel,
  imageProxyRel,
  posterRel,
  proxyKey,
  proxyRel,
  webNoRel,
  webOkRel,
} from "./proxyPaths";
import { shortHash } from "../tools/media";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));

/** The store's own containment and library rules, over an empty disk (these fakes mock resolveRef). */
const NO_DISK = { exists: async () => false } as unknown as FsLike;
const REAL = new ProjectStoreAccess("/proj", NO_DISK);
const rules = {
  resolveWritable: (p: string) => REAL.resolveWritable(p),
  linksFile: (p: string) => REAL.linksFile(p),
};

function storeWith(fn: (ref: string) => Promise<string | null>) {
  const resolveRef = vi.fn(fn);
  const store = { projectDir: "/proj", resolveRef, ...rules } as unknown as ProjectStoreAccess;
  return { store, resolveRef };
}

let grants: Array<[string, boolean]> = [];
beforeEach(() => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(true);
  // As on the lab PC: the web view refuses HEVC outright.
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(false);
  vi.mocked(hevcRefused).mockResolvedValue(true);
  clearSourceUrlCache();
  _resetAssetAccess();
  grants = [];
  setAssetAccessGrant(async (path, directory) => {
    grants.push([path, directory]);
  });
  setAssetUrlConverter((p) => `asset://${p}`);
});

describe("resolveSourceUrl", () => {
  it("returns null for an empty/blank source", async () => {
    const { store } = storeWith(async () => "/abs");
    expect(await resolveSourceUrl(store, "")).toBeNull();
    expect(await resolveSourceUrl(store, "   ")).toBeNull();
  });

  it("passes through already-fetchable URLs untouched", async () => {
    const { store, resolveRef } = storeWith(async () => "/abs");
    for (const u of ["https://x/y.mp4", "blob:abc", "data:xyz", "asset://z", "tauri://w"]) {
      expect(await resolveSourceUrl(store, u)).toBe(u);
    }
    expect(resolveRef).not.toHaveBeenCalled();
  });

  it("resolves a ref to an absolute path then to an asset URL", async () => {
    const { store } = storeWith(async (ref) => (ref === "media_1" ? "/proj/library/a.mp4" : null));
    expect(await resolveSourceUrl(store, "media_1")).toBe("asset:///proj/library/a.mp4");
  });

  it("returns null when the ref does not resolve", async () => {
    const { store } = storeWith(async () => null);
    expect(await resolveSourceUrl(store, "missing.mp4")).toBeNull();
  });

  it("retries a missing catalog lookup that finishes after a relink", async () => {
    let releaseMissing!: (value: null) => void;
    const missing = new Promise<null>((resolve) => {
      releaseMissing = resolve;
    });
    const { store, resolveRef } = storeWith(async () => "/proj/library/relinked.mp4");
    resolveRef.mockImplementationOnce(() => missing);
    const pending = resolveSourceUrl(store, "media_recording");
    clearSourceUrlCache();
    expect(await resolveSourceUrl(store, "media_recording")).toBe(
      "asset:///proj/library/relinked.mp4",
    );
    releaseMissing(null);
    expect(await pending).toBe("asset:///proj/library/relinked.mp4");
  });

  it("caches the resolution (resolveRef called once per source)", async () => {
    const { store, resolveRef } = storeWith(async () => "/proj/x.mp4");
    await resolveSourceUrl(store, "x.mp4");
    await resolveSourceUrl(store, "x.mp4");
    expect(resolveRef).toHaveBeenCalledTimes(1);
  });

  it("clearSourceUrlCache forces re-resolution", async () => {
    const { store, resolveRef } = storeWith(async () => "/proj/x.mp4");
    await resolveSourceUrl(store, "x.mp4");
    clearSourceUrlCache();
    await resolveSourceUrl(store, "x.mp4");
    expect(resolveRef).toHaveBeenCalledTimes(2);
  });
});

function previewStore(existsFn: (p: string) => boolean, refFn: (ref: string) => string | null) {
  const exists = vi.fn(async (p: string) => existsFn(p));
  const resolveRef = vi.fn(async (ref: string) => refFn(ref));
  const store = {
    projectDir: "/proj",
    exists,
    resolveRef,
    ...rules,
  } as unknown as ProjectStoreAccess;
  return { store, exists, resolveRef };
}

/** A video's preview copy, and nothing else in its folder (no marker approving the original over it). */
const isCopy = (p: string): boolean => /\/cache\/proxies\/[^/]+\.r\d+\.mp4$/.test(p);

describe("proxyPaths", () => {
  it("derives stable, distinct proxy + poster paths from the source", () => {
    const h = shortHash("inputs/uploads/a.mp4");
    expect(proxyRel("inputs/uploads/a.mp4")).toMatch(
      new RegExp(`^internals/cache/proxies/${h}\\.r\\d+\\.mp4$`),
    );
    expect(posterRel("inputs/uploads/a.mp4")).toMatch(
      new RegExp(`^internals/cache/posters/${h}\\.r\\d+\\.jpg$`),
    );
  });
});

describe("every media resolution cache respects invalidation", () => {
  const resolvers = {
    source: resolveSourceUrl,
    preview: resolvePreviewUrl,
    poster: resolvePosterUrl,
    animation: resolveStillAnimation,
  };

  for (const [name, resolve] of Object.entries(resolvers)) {
    for (const ordering of ["old-first", "ready-first"] as const) {
      it(`${name}: ${ordering} cannot return or retain a pre-arrival answer`, async () => {
        vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
        const fs = new MemFs();
        const source = name === "animation" ? "library/take.gif" : "library/take.mp4";
        const nextSource = "library/relinked.mp4";
        const catalog = "/proj/internals/library.json";
        await fs.writeTextFile(`/proj/${source}`, "original bytes");
        await fs.writeTextFile(
          catalog,
          JSON.stringify({ clips: [{ id: "media_take", kind: "video", path: source }] }),
        );
        const store = new ProjectStoreAccess("/proj", fs);
        let release!: () => void;
        let reached!: () => void;
        const blocked = new Promise<void>((finish) => {
          release = finish;
        });
        const entered = new Promise<void>((finish) => {
          reached = finish;
        });
        if (name === "source") {
          setAssetUrlConverter(async (path) => {
            if (path === `/proj/${source}`) {
              reached();
              await blocked;
            }
            return `asset://${path}`;
          });
        } else {
          vi.spyOn(store, "exists").mockImplementationOnce(async () => {
            reached();
            await blocked;
            return false;
          });
        }
        const pending = resolve(store, "media_take");
        await entered;
        const timing = { den: 30, pts: [0, 30], period: 60, passes: Infinity };
        let ready: string | { url: string; timing: typeof timing };
        if (name === "source") {
          await fs.writeTextFile(`/proj/${nextSource}`, "replacement bytes");
          await fs.writeTextFile(
            catalog,
            JSON.stringify({ clips: [{ id: "media_take", kind: "video", path: nextSource }] }),
          );
          ready = `asset:///proj/${nextSource}`;
        } else if (name === "animation") {
          await fs.writeTextFile(
            `/proj/${animIndexRel(source)}`,
            serializePackIndex({ timing, w: 16, h: 16 }),
          );
          await fs.writeTextFile(`/proj/${animPackRel(source)}`, "frame pack");
          ready = { url: `asset:///proj/${animPackRel(source)}`, timing };
        } else {
          const artifact = name === "preview" ? proxyRel(source) : posterRel(source);
          await fs.writeTextFile(`/proj/${artifact}`, "derived bytes");
          ready = `asset:///proj/${artifact}`;
        }
        announceMediaDerived(source);
        if (ordering === "ready-first") expect(await resolve(store, "media_take")).toEqual(ready);
        release();
        expect(await pending).toEqual(ready);
        expect(await resolve(store, "media_take")).toEqual(ready);
        expect(await fs.readTextFile(`/proj/${source}`)).toBe("original bytes");
      });
    }
  }

  // A picture or a copy that was made says nothing about any other film, and each answer asked for again reads the whole
  // library file: with some hundred films on screen that was most of a big import's time (art-daddy/backlog#740).
  describe.each(Object.entries(resolvers))("%s, at news of another film", (name, resolve) => {
    async function project() {
      const source = name === "animation" ? "library/take.gif" : "library/take.mp4";
      const fs = new MemFs();
      await fs.writeTextFile(`/proj/${source}`, "original bytes");
      await fs.writeTextFile(
        "/proj/internals/library.json",
        JSON.stringify({ clips: [{ id: "media_take", path: source }] }),
      );
      const asked = [vi.spyOn(fs, "exists"), vi.spyOn(fs, "readTextFile")];
      return {
        store: new ProjectStoreAccess("/proj", fs),
        questions: () => asked.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
      };
    }

    it("asks nothing again of an answer it keeps", async () => {
      const { store, questions } = await project();
      const kept = await resolve(store, "media_take");
      const before = questions();
      announceMediaDerived("library/other.mp4");
      expect(await resolve(store, "media_take")).toEqual(kept);
      expect(questions()).toBe(before);
    });

    it("does not begin a look-up under way again", async () => {
      const undisturbed = await project();
      await resolve(undisturbed.store, "media_take");
      clearSourceUrlCache();
      const { store, questions } = await project();
      const pending = resolve(store, "media_take");
      announceMediaDerived("library/other.mp4");
      await pending;
      expect(questions()).toBe(undisturbed.questions());
    });
  });

  describe("a film whose row in the library names another file now", () => {
    const [before, after] = ["library/take.mp4", "library/relinked.mp4"];
    const picture = (path: string) => `asset:///proj/${posterRel(path)}`;
    const toldById = () => announceMediaDerived(after, ["media_take"]);

    async function project() {
      const fs = new MemFs();
      const library = (path: string) =>
        fs.writeTextFile(
          "/proj/internals/library.json",
          JSON.stringify({ clips: [{ id: "media_take", path }] }),
        );
      for (const path of [before, after]) {
        await fs.writeTextFile(`/proj/${path}`, "film");
        await fs.writeTextFile(`/proj/${posterRel(path)}`, "picture");
      }
      await library(before);
      return { store: new ProjectStoreAccess("/proj", fs), relink: () => library(after) };
    }

    it("news that names it by its library id forgets the answer about the file it had", async () => {
      const { store, relink } = await project();
      expect(await resolvePosterUrl(store, "media_take")).toBe(picture(before));
      await relink();
      toldById();
      expect(await resolvePosterUrl(store, "media_take")).toBe(picture(after));
    });

    it.each([
      ["news that names it by its library id", toldById],
      ["forgetting everything", () => clearSourceUrlCache()],
    ])("%s makes a look-up under way begin again", async (_name, tell) => {
      const { store, relink } = await project();
      vi.spyOn(store, "exists").mockImplementationOnce(async () => {
        await relink();
        tell();
        return true;
      });
      expect(await resolvePosterUrl(store, "media_take")).toBe(picture(after));
    });
  });
});

describe("resolvePreviewUrl", () => {
  it("does not let a lookup started before proxy arrival replace the ready URL", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "/proj/library/recording.mp4";
    const proxy = `/proj/${proxyRel(source)}`;
    const files = new Set<string>();
    let finishOldCheck!: (found: boolean) => void;
    const oldCheck = new Promise<boolean>((resolve) => {
      finishOldCheck = resolve;
    });
    const { store, exists } = previewStore(
      (path) => files.has(path),
      (ref) => ref,
    );
    exists.mockImplementationOnce(() => oldCheck);
    const pending = resolvePreviewUrl(store, source);
    await vi.waitFor(() => expect(exists).toHaveBeenCalledOnce());

    files.add(proxy);
    announceMediaDerived(source);
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${proxy}`);
    finishOldCheck(false);
    expect(await pending).toBe(`asset://${proxy}`);

    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${proxy}`);
  });

  it("prefers a video's preview copy when one exists and its original is not approved this session", async () => {
    const { store, exists } = previewStore(isCopy, (r) => r);
    const url = await resolvePreviewUrl(store, "inputs/uploads/a.mp4");
    expect(url).toBe(`asset:///proj/${proxyRel("inputs/uploads/a.mp4")}`);
    // Whether a copy exists, then whether this session approved the original over it.
    expect(exists).toHaveBeenCalledTimes(2);
  });

  // art-daddy/backlog#294: every release build failed the H.264 check, so H.264 videos got copies. Once the original
  // is approved under this session's answers, the copy made under the failing ones stops being used.
  it("plays the original over a copy made under other answers, once this session approved it", async () => {
    const source = "/proj/library/a.mp4";
    const { store } = previewStore(
      (p) => isCopy(p) || p === `/proj/${webOkRel(source, { h264: true, hevc: false })}`,
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${source}`);
  });

  it("...and keeps the copy where only another session's answers approved the original", async () => {
    const source = "/proj/library/a.mp4";
    const { store } = previewStore(
      (p) => isCopy(p) || p === `/proj/${webOkRel(source, { h264: false, hevc: false })}`,
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBe(`asset:///proj/${proxyRel(source)}`);
  });

  // A marker written under an older, wider rule approves nothing under the narrower one, so the copy stays in use until
  // the file is looked at again (mediaProxy.ts). 6bebf115 approved any H.264 under a passing check, a 10-bit one included,
  // and named its marker without the rule's revision; m2 (#101 in staging, and earlier heads of #104) approved a
  // fragmented MP4, whose picture stopped after the fragments the reader had read.
  it.each([
    ["6bebf115", "r4.h264-1.webok", { h264: true, hevc: false }],
    ["#101 in staging (m2)", "r4.m2.h264-1.webok", { h264: true, hevc: false }],
    [
      "an earlier head of #104 (m2), both checks passing",
      "r4.m2.h264-1.hevc-1.webok",
      { h264: true, hevc: true },
    ],
  ] as const)(
    "...and keeps the copy where only a marker written under an older, wider rule approved the original: %s",
    async (_name, marker, answers) => {
      vi.mocked(hevcDecodesCorrectly).mockResolvedValue(answers.hevc);
      vi.mocked(hevcRefused).mockResolvedValue(!answers.hevc);
      const source = "/proj/library/fragmented.mp4";
      const { store } = previewStore(
        (p) => isCopy(p) || p === `/proj/internals/cache/proxies/${proxyKey(source)}.${marker}`,
        (ref) => ref,
      );
      expect(await resolvePreviewUrl(store, source)).toBe(`asset:///proj/${proxyRel(source)}`);
    },
  );

  // The HEVC check: an HEVC copied where it failed plays from its original in a session where it passes, as an H.264
  // copied while the H.264 check failed does; a session where it fails keeps the copy.
  it("plays an HEVC from its original over its copy where this session's HEVC check approved it, and not elsewhere", async () => {
    const source = "/proj/library/phone.mov";
    const approved = `/proj/${webOkRel(source, { h264: true, hevc: true })}`;
    const { store } = previewStore(
      (p) => isCopy(p) || p === approved,
      (ref) => ref,
    );
    vi.mocked(hevcDecodesCorrectly).mockResolvedValue(true);
    vi.mocked(hevcRefused).mockResolvedValue(false);
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${source}`);
    clearSourceUrlCache();
    vi.mocked(hevcDecodesCorrectly).mockResolvedValue(false);
    vi.mocked(hevcRefused).mockResolvedValue(true);
    expect(await resolvePreviewUrl(store, source)).toBe(`asset:///proj/${proxyRel(source)}`);
  });

  // A video not looked at yet is tried as it is unless a check failed in a way that could show a wrong picture. A web
  // view that refuses HEVC outright (the lab PC) cannot; one that decodes HEVC in the wrong colours can.
  it("tries a video not looked at yet where the web view refuses HEVC outright, and withholds it where HEVC decodes wrongly", async () => {
    const source = "/proj/library/new.mp4";
    const { store } = previewStore(
      () => false,
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${source}`);
    clearSourceUrlCache();
    vi.mocked(hevcRefused).mockResolvedValue(false);
    expect(await resolvePreviewUrl(store, source)).toBeNull();
  });

  // A video looked at and found to need a copy is not tried from its original while the copy is made: the preview
  // could only fail to decode it (and kept re-reading it to try), so the poster stands in until the copy lands.
  it("withholds a video whose copy is decided but not made yet, then plays the copy", async () => {
    const source = "/proj/library/phone.mp4";
    const files = new Set([`/proj/${webNoRel(source, { h264: true, hevc: false })}`]);
    const { store } = previewStore(
      (p) => files.has(p),
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBeNull();
    files.add(`/proj/${proxyRel(source)}`);
    announceMediaDerived(source);
    expect(await resolvePreviewUrl(store, source)).toBe(`asset:///proj/${proxyRel(source)}`);
  });

  it("falls back to the original when no proxy exists", async () => {
    const { store } = previewStore(
      () => false,
      (r) => (r === "inputs/uploads/a.mp4" ? "/proj/inputs/uploads/a.mp4" : null),
    );
    expect(await resolvePreviewUrl(store, "inputs/uploads/a.mp4")).toBe(
      "asset:///proj/inputs/uploads/a.mp4",
    );
  });

  // The preview hub's known mismatch 8 (art-daddy/backlog#83): a source the webview cannot decode
  // faithfully (HEVC, ProRes, WebM, Matroska) is previewed from its copy, at most 720 px high, while
  // the export reads the original. Goes red the day the preview plays such a source itself.
  it.fails(
    "row 8: a source with a preview copy previews the original the export reads (it plays the copy)",
    async () => {
      const { store } = previewStore(isCopy, (r) =>
        r === "inputs/uploads/phone.mov" ? "/proj/inputs/uploads/phone.mov" : null,
      );
      expect(await resolvePreviewUrl(store, "inputs/uploads/phone.mov")).toBe(
        "asset:///proj/inputs/uploads/phone.mov",
      );
    },
  );

  it("does not present an unverified original or an obsolete proxy on a failing runtime", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "/proj/library/a.mp4";
    const files = new Set([
      `/proj/internals/cache/proxies/${proxyKey(source)}.webok`,
      `/proj/internals/cache/proxies/${proxyKey(source)}.r3.mp4`,
      `/proj/${webOkRel(source, { h264: true, hevc: false })}`,
    ]);
    const { store } = previewStore(
      (p) => files.has(p),
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBeNull();
    files.add(`/proj/${proxyRel(source)}`);
    announceMediaDerived(source);
    expect(await resolvePreviewUrl(store, source)).toBe(`asset:///proj/${proxyRel(source)}`);
  });

  it("permits an original approved for this runtime, not just any cached approval", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "/proj/library/a.mp4";
    const { store } = previewStore(
      (p) => p === `/proj/${webOkRel(source, { h264: false, hevc: false })}`,
      (ref) => ref,
    );
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${source}`);
  });

  // An SVG is drawn into a PNG at import (media/stillPicture.ts, art-daddy/backlog#338): the preview draws that, the
  // picture the export renders, and never the SVG itself.
  it("previews an SVG from the PNG drawn from it, the one the export renders", async () => {
    const source = "/proj/library/media_ab12cd34ef56.svg";
    const png = `/proj/${imageProxyRel(source)}`;
    const { store } = previewStore(
      (p) => p === png,
      (r) => r,
    );
    expect(await resolvePreviewUrl(store, source)).toBe(`asset://${png}`);
  });

  // The first look-up of a session waits for what the checks decode. The app's own log tells that wait
  // apart from the disk's (firstPictureLog.ts, art-daddy/backlog#277).
  it("says when it begins to wait for the session's decode checks, and when it no longer does", async () => {
    let answer!: (right: boolean) => void;
    vi.mocked(highH264DecodesCorrectly).mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    const { store } = previewStore(
      () => false,
      (ref) => ref,
    );
    const told: boolean[] = [];
    const look = () => resolvePreviewUrl(store, "/proj/library/a.mp4", (w) => told.push(w));
    const url = look();
    await vi.waitFor(() => expect(told).toEqual([true]));
    answer(true);
    expect(await url).toBe("asset:///proj/library/a.mp4");
    expect(told).toEqual([true, false]);
    await look(); // remembered: nothing waits
    expect(told).toEqual([true, false]);
  });

  it("skips the proxy check for non-video and passthrough sources", async () => {
    const { store, exists } = previewStore(
      () => true,
      () => "/proj/x",
    );
    await resolvePreviewUrl(store, "inputs/uploads/pic.png"); // not a video
    expect(await resolvePreviewUrl(store, "https://x/a.mp4")).toBe("https://x/a.mp4"); // passthrough
    expect(exists).not.toHaveBeenCalled();
  });

  // The preview client re-resolves EVERY source whenever the timeline object changes, and an edit
  // or a single pointermove of a drag yields a new object. Each unmemoised resolve is a resolveRef
  // plus an `exists` over Tauri IPC, and the worker cannot draw the new timeline until they all
  // return. Counting the round-trips is the point: the URL comes back correct either way, so an
  // assertion on the URL alone cannot see the cost.
  it("asks the filesystem once per source, not once per render", async () => {
    const { store, exists, resolveRef } = previewStore(isCopy, (r) => r);
    for (let i = 0; i < 20; i++) await resolvePreviewUrl(store, "inputs/uploads/a.mp4");
    // Two: whether a copy exists, then whether this session approved the original over it.
    expect(exists).toHaveBeenCalledTimes(2);
    // Two: the source, then the proxy path it swapped in. Constant, not per render.
    expect(resolveRef).toHaveBeenCalledTimes(2);
  });

  it("re-checks after the cache is cleared, so a proxy written later is picked up", async () => {
    // Proxies are transcoded in the background AFTER import, so a "no proxy" answer must not be
    // permanent — indexCoordinator clears this once a transcode lands.
    let transcoded = false;
    const { store } = previewStore(
      (p) => transcoded && isCopy(p),
      (r) => r,
    );
    const src = "inputs/uploads/a.mp4";
    expect(await resolvePreviewUrl(store, src)).toBe(`asset://${src}`);

    transcoded = true;
    expect(await resolvePreviewUrl(store, src)).toBe(`asset://${src}`); // still memoised
    clearSourceUrlCache();
    expect(await resolvePreviewUrl(store, src)).toBe(`asset:///proj/${proxyRel(src)}`);
  });

  it("keys the memo per project, so a switch does not serve another project's proxy", async () => {
    const exists = vi.fn(async (p: string) => p.startsWith("/a/") && isCopy(p));
    const resolveRef = vi.fn(async (r: string) => r);
    const mk = (dir: string) =>
      Object.assign(new ProjectStoreAccess(dir, NO_DISK), { exists, resolveRef });
    const src = "inputs/uploads/a.mp4";

    expect(await resolvePreviewUrl(mk("/a"), src)).toBe(`asset:///a/${proxyRel(src)}`);
    expect(await resolvePreviewUrl(mk("/b"), src)).toBe(`asset://${src}`);
  });
});

// A cold video layer has no texture, so the compositor draws its black base — which is what
// pressing play on a freshly-opened project looked like for the first few seconds. The poster
// already exists on disk for the timeline thumbnail; these pin that the preview can find it.
describe("resolvePosterUrl", () => {
  const src = "inputs/uploads/a.mp4";

  it("finds the generated poster for a source", async () => {
    const { store } = previewStore(
      (p) => p.includes("cache/posters/"),
      (r) => r,
    );
    expect(await resolvePosterUrl(store, src)).toBe(`asset:///proj/${posterRel(src)}`);
  });

  it("answers null when none has been generated, rather than a broken URL", async () => {
    const { store } = previewStore(
      () => false,
      (r) => r,
    );
    expect(await resolvePosterUrl(store, src)).toBeNull();
  });

  it("does not go to disk for a passthrough URL", async () => {
    const { store, exists } = previewStore(
      () => true,
      (r) => r,
    );
    expect(await resolvePosterUrl(store, "https://x/a.mp4")).toBeNull();
    expect(exists).not.toHaveBeenCalled();
  });

  it("asks once per source, like the other resolutions", async () => {
    const { store, exists } = previewStore(
      (p) => p.includes("cache/posters/"),
      (r) => r,
    );
    for (let i = 0; i < 10; i++) await resolvePosterUrl(store, src);
    expect(exists).toHaveBeenCalledTimes(1);
  });

  it("does not collide with the proxy memo for the same source", async () => {
    // Both memos share one map; keying them the same would serve a poster as the video.
    const { store } = previewStore(
      (p) => !p.endsWith(".webok"), // a copy and a poster, and no approval of the original over the copy
      (r) => r,
    );
    expect(await resolvePreviewUrl(store, src)).toBe(`asset:///proj/${proxyRel(src)}`);
    expect(await resolvePosterUrl(store, src)).toBe(`asset:///proj/${posterRel(src)}`);
  });
});

// The asset protocol serves only the app's data folder and the home folder by itself. Footage on a
// second drive or a camera card - or a project kept there - was readable only on the run it was
// picked in a dialog, black after every restart, and never for the agent's imports (UJ-027).
describe("preview file access: the library is the gate (UJ-027)", () => {
  const DIR = "D:/Projects/birthday_1a2b3c"; // kept on a second drive, as New Project allows
  const CARD = "E:/DCIM/100CANON/MVI_0001.MP4";
  const STRANGER = "E:/DCIM/100CANON/MVI_0002.MP4"; // same card, never imported

  class Disk implements FsLike {
    files = new Map<string, string>();
    put(p: string, s = ""): void {
      this.files.set(joinPath(p), s);
    }
    async exists(p: string): Promise<boolean> {
      return this.files.has(joinPath(p));
    }
    async readTextFile(p: string): Promise<string> {
      const v = this.files.get(joinPath(p));
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    }
    async writeTextFile(p: string, s: string): Promise<void> {
      this.put(p, s);
    }
    async mkdir(): Promise<void> {}
  }

  function project(dir = DIR): { store: ProjectStoreAccess; disk: Disk } {
    const disk = new Disk();
    disk.put(
      joinPath(dir, "internals", "library.json"),
      JSON.stringify({
        clips: [
          { id: "media_card", path: CARD, external: true, filename: "MVI_0001.MP4", kind: "video" },
          { id: "media_copy", path: "library/media_copy.mp4", kind: "video" },
        ],
      }),
    );
    for (const p of [CARD, STRANGER, joinPath(dir, "library/media_copy.mp4")]) disk.put(p);
    disk.put(joinPath(dir, posterRel("library/media_copy.mp4")));
    disk.put(`${dir}/../elsewhere/x.mp4`);
    return { store: new ProjectStoreAccess(dir, disk), disk };
  }

  it("opens a linked library file BEFORE its URL is handed out", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setAssetAccessGrant(async (path, directory) => {
      grants.push([path, directory]);
      await gate;
    });
    let url: string | null | undefined;
    const pending = resolveSourceUrl(project().store, "media_card").then((u) => (url = u));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(grants).toEqual([[CARD, false]]);
    expect(url, "a URL went out before the file was opened to the preview").toBeUndefined();
    release();
    await pending;
    expect(url).toBe(`asset://${CARD}`);
  });

  it("opens the project's own folder once for every file in it", async () => {
    const { store } = project();
    await resolveSourceUrl(store, "media_copy");
    await resolveSourceUrl(store, posterRel("library/media_copy.mp4"));
    await resolveSourceUrl(store, joinPath(DIR, "library/media_copy.mp4"));
    expect(grants).toEqual([[DIR, true]]);
  });

  it("opens nothing for a file the library does not link, even next to one it does", async () => {
    const { store } = project();
    // Today's answer stands for such a file: a URL, which the static scope then judges.
    expect(await resolveSourceUrl(store, STRANGER)).toBe(`asset://${STRANGER}`);
    // A `..` out of the project is not the project's folder.
    expect(await resolveSourceUrl(store, `${DIR}/../elsewhere/x.mp4`)).not.toBeNull();
    expect(grants).toEqual([]);
  });

  it("asks again after a grant fails, still hands out the URL, and asks once per run after", async () => {
    let calls = 0;
    setAssetAccessGrant(async () => {
      calls += 1;
      if (calls === 1) throw new Error("IPC down");
    });
    const { store } = project();
    expect(await resolveSourceUrl(store, "media_card")).toBe(`asset://${CARD}`);
    clearSourceUrlCache();
    await resolveSourceUrl(store, "media_card");
    expect(calls).toBe(2);
    clearSourceUrlCache();
    await resolveSourceUrl(store, "media_card");
    expect(calls, "a file already opened is not asked for again in the same run").toBe(2);
  });

  it("gives another project its own folder", async () => {
    await resolveSourceUrl(project().store, "media_copy");
    await resolveSourceUrl(project("F:/Work/promo_9f8e7d").store, "media_copy");
    expect(grants).toEqual([
      [DIR, true],
      ["F:/Work/promo_9f8e7d", true],
    ]);
  });

  it("serves a linked file's preview proxy from the project's folder", async () => {
    const { store, disk } = project();
    const proxy = joinPath(DIR, proxyRel(CARD));
    disk.put(proxy);
    expect(await resolvePreviewUrl(store, "media_card")).toBe(`asset://${proxy}`);
    expect(grants).toEqual([[DIR, true]]);
  });

  it("opens a listed project's folder for its thumbnail in the project picker", async () => {
    expect(await projectThumbnailUrl(DIR)).toBe(`asset://${DIR}/internals/thumbnail.jpg`);
    expect(grants).toEqual([[DIR, true]]);
  });
});
