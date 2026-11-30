// A damaged library.json must never lead the app to delete media the person owns.
//
// The close-time sweep (mediaGc.ts) deletes owned files in library/ that nothing persisted names, and
// it is built to fail closed: a catalog that is there but cannot be read stops it. But the open sets a
// damaged catalog aside first (readJsonOrRecover, when the opened project's catalog is checked), so by
// the close there was no catalog at all, which the sweep read as "nothing in the library": media the
// person imported or generated and had not placed on the timeline was only named by the catalog that
// was set aside, and went (art-daddy/backlog#26). A damaged copy kept aside now stops every cleanup
// that judges what the project names, until it is gone.
//
// The project is today's golden (__fixtures__/goldenProjects/0.29.1, written by 0.29.1's own code), with
// one more file imported through the app's own door and not placed. The open and the close run the
// steps project/documentRegistry.ts runs on a project's files, in its order.
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ensureStarterTimeline } from "../timeline/engine";
import { ProjectDisk } from "../test/projectDisk";
import { reconcilePendingMedia, registerLibraryClip } from "./import";
import { sweepArtifactCache, sweepOwnedMedia } from "./mediaGc";
import { sweepProjectTemps } from "./projectTemps";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess, readJsonOrRecover } from "./store";

const GOLDEN = join(__dirname, "__fixtures__", "goldenProjects", "0.29.1");
const golden = JSON.parse(readFileSync(join(GOLDEN, "golden.json"), "utf8")) as {
  dataFolder: string;
  linkedOutsideProject: string;
  media: Record<string, { id: string }>;
  projects: Array<{ id: string }>;
};
const DATA_ROOT = `C:/Users/golden/AppData/Roaming/${golden.dataFolder}`;
const DIR = `${DATA_ROOT}/projects/${golden.projects[0].id}`;
const CATALOG = joinPath(DIR, INTERNAL_DIR, "library.json");

async function projectWithUnplacedMedia() {
  const d = new ProjectDisk();
  d.mount(join(GOLDEN, "appdata", golden.dataFolder), DATA_ROOT);
  d.put(golden.linkedOutsideProject, "linked footage, not media");
  const store = new ProjectStoreAccess(DIR, d);
  // Imported and not on the timeline yet: a take kept for later, or a generation that landed.
  const entry = await registerLibraryClip(
    store,
    new TextEncoder().encode("the only copy of a clip, not media"),
    "take-2.mp4",
    "video",
  );
  const placed = ["interview.mp4", "broll.mov", "music.mp3", "logo.png"].map((name) =>
    joinPath(DIR, "library", `${golden.media[name].id}${name.slice(name.lastIndexOf("."))}`),
  );
  // Its thumbnail: kept by the cache sweep for as long as the catalog lists the clip.
  const thumbnail = joinPath(DIR, INTERNAL_DIR, "cache", "thumbnails", `${entry.id}.jpg`);
  d.put(thumbnail, "a thumbnail, not an image");
  return { d, store, unplaced: joinPath(DIR, entry.path), placed, thumbnail };
}

/** Open, then close: the editor reads the timeline; the opened project's catalog is checked for
 *  generations that finished while it was closed (recoverGeneratedMedia); at close, owned media no
 *  persisted reference names is collected, then the cache and the temps (the document's dispose).
 *  Returns what each close-time sweep removed. */
async function openThenCloseAll(store: ProjectStoreAccess) {
  await ensureStarterTimeline(store);
  try {
    await reconcilePendingMedia(store);
  } catch {
    /* the app shows a notice and goes on */
  }
  const media = (await sweepOwnedMedia(store)).removed;
  const cache = (await sweepArtifactCache(store)).removed;
  const temps = (await sweepProjectTemps(store)).removed;
  return { media, cache, temps };
}

const openThenClose = async (store: ProjectStoreAccess): Promise<string[]> =>
  (await openThenCloseAll(store)).media;

const cutShort = (b: Uint8Array) => b.slice(0, Math.floor(b.length / 2));
const keptAside = (d: ProjectDisk, path: string) =>
  [...d.files].filter(([k]) => k.startsWith(`${ProjectDisk.key(path)}.corrupt-`));

describe("closing a project after opening it", () => {
  it("keeps media that only the library names, while library.json is intact", async () => {
    const { d, store, unplaced, placed } = await projectWithUnplacedMedia();
    expect(await openThenClose(store)).toEqual([]);
    expect(d.bytes(unplaced)).toBeDefined();
    for (const p of placed) expect(d.bytes(p)).toBeDefined();
  });

  it("removes nothing when a damaged library.json is still where it was: the sweep fails closed", async () => {
    const { d, store, unplaced } = await projectWithUnplacedMedia();
    d.put(CATALOG, cutShort(d.bytes(CATALOG)!));
    expect((await sweepOwnedMedia(store)).removed).toEqual([]);
    expect(d.bytes(unplaced)).toBeDefined();
  });

  it("with library.json damaged, still keeps every file the timeline uses, and sets the catalog aside whole", async () => {
    const { d, store, placed } = await projectWithUnplacedMedia();
    const damaged = cutShort(d.bytes(CATALOG)!);
    d.put(CATALOG, damaged);
    await openThenClose(store);
    for (const p of placed) expect(d.bytes(p), p).toBeDefined();
    expect(d.bytes(CATALOG)).toBeUndefined();
    expect(keptAside(d, CATALOG).map(([, v]) => [...v])).toEqual([[...damaged]]);
  });

  it("with library.json damaged, does not delete media only the library named, nor its thumbnail (art-daddy/backlog#26)", async () => {
    const { d, store, unplaced, thumbnail } = await projectWithUnplacedMedia();
    d.put(CATALOG, cutShort(d.bytes(CATALOG)!));
    const removed = await openThenCloseAll(store);
    expect(removed).toEqual({ media: [], cache: [], temps: [] });
    expect(d.bytes(unplaced)).toBeDefined();
    expect(d.bytes(thumbnail)).toBeDefined();
    expect(keptAside(d, CATALOG)).toHaveLength(1);
  });

  it("still deletes nothing after an import wrote a new library.json beside the damaged copy", async () => {
    const { d, store, unplaced } = await projectWithUnplacedMedia();
    d.put(CATALOG, cutShort(d.bytes(CATALOG)!));
    await ensureStarterTimeline(store);
    await reconcilePendingMedia(store); // the open sets the damaged catalog aside
    const later = await registerLibraryClip(
      store,
      new TextEncoder().encode("a new take"),
      "take-3.mp4",
      "video",
    );
    expect(JSON.parse(new TextDecoder().decode(d.bytes(CATALOG)!)).clips).toHaveLength(1);
    expect(await openThenClose(store)).toEqual([]);
    expect(d.bytes(unplaced)).toBeDefined();
    expect(d.bytes(joinPath(DIR, later.path))).toBeDefined();
  });

  it("once the catalog is readable again and no damaged copy is kept, the close removes exactly what it always did", async () => {
    const orphan = joinPath(DIR, "library", "media_0123456789ab.mp4"); // nothing names it
    const undamaged = await projectWithUnplacedMedia();
    undamaged.d.put(orphan, "nothing names this");
    const expected = await openThenCloseAll(undamaged.store);
    expect(expected.media).toEqual(["media_0123456789ab.mp4"]);

    const { d, store, unplaced } = await projectWithUnplacedMedia();
    d.put(orphan, "nothing names this");
    const intact = d.bytes(CATALOG)!;
    d.put(CATALOG, cutShort(intact));
    expect(await openThenClose(store)).toEqual([]);
    expect(d.bytes(orphan)).toBeDefined();
    // The person puts the intact catalog back (a backup, a repaired copy) and the damaged one goes.
    d.put(CATALOG, intact);
    for (const [k] of keptAside(d, CATALOG)) await d.remove(k);
    expect(await openThenCloseAll(store)).toEqual(expected);
    expect(d.bytes(orphan)).toBeUndefined();
    expect(d.bytes(unplaced)).toBeDefined();
  });
});

// ── the rule, over any mix of damaged and readable sources ──────────────────────────────────────

const P = "C:/Users/prop/AppData/Roaming/ArtDaddy/projects/prop";
const IDS = [
  "media_00000000000a",
  "media_00000000000b",
  "media_00000000000c",
  "media_00000000000d",
];
const mediaPath = (id: string) => joinPath(P, "library", `${id}.mp4`);
const thumbPath = (id: string) => joinPath(P, INTERNAL_DIR, "cache", "thumbnails", `${id}.jpg`);
const clipsOn = (ids: string[], ref: (id: string) => string) => ({
  tracks: [{ clips: ids.map((id) => ({ media_ref: ref(id) })) }],
});
const chat = (ids: string[]) => ({
  requests: [{ id: "t1", checkpoint: { timeline: clipsOn(ids, (id) => id) } }],
});
/** Every file that says what the project names, and what each says when it names `ids`. */
const SOURCES = {
  library: {
    path: joinPath(P, INTERNAL_DIR, "library.json"),
    doc: (ids: string[]) => ({
      version: 1,
      clips: ids.map((id) => ({
        id,
        filename: "take.mp4",
        path: `library/${id}.mp4`,
        kind: "video",
      })),
    }),
  },
  timeline: {
    path: joinPath(P, INTERNAL_DIR, "timeline.json"),
    doc: (ids: string[]) => clipsOn(ids, (id) => `library/${id}.mp4`),
  },
  openChat: { path: joinPath(P, INTERNAL_DIR, "transcript.json"), doc: chat },
  chatPutAway: { path: joinPath(P, INTERNAL_DIR, "chat", "sessions", "c0ffee01.json"), doc: chat },
} as const;
type Source = keyof typeof SOURCES;

type State =
  | { kind: "absent" }
  | { kind: "readable" | "damaged in place" | "damaged, kept aside"; names: string[] }
  | { kind: "damaged, kept aside, then written anew"; names: string[]; now: string[] };
const names = fc.subarray(IDS);
const state: fc.Arbitrary<State> = fc.oneof(
  fc.constant<State>({ kind: "absent" }),
  names.map((n): State => ({ kind: "readable", names: n })),
  names.map((n): State => ({ kind: "damaged in place", names: n })),
  names.map((n): State => ({ kind: "damaged, kept aside", names: n })),
  fc
    .tuple(names, names)
    .map(([n, now]): State => ({ kind: "damaged, kept aside, then written anew", names: n, now })),
);

describe("the close-time cleanup never deletes what a project file could name", () => {
  it("for any mix of damaged and readable files: nothing goes while one is damaged, and exactly the unnamed media goes otherwise (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ library: state, timeline: state, openChat: state, chatPutAway: state }),
        async (s) => {
          const d = new ProjectDisk();
          for (const id of IDS) {
            d.put(mediaPath(id), `bytes of ${id}`);
            d.put(thumbPath(id), `thumbnail of ${id}`);
          }
          for (const [source, st] of Object.entries(s) as [Source, State][]) {
            if (st.kind === "absent") continue;
            const { path, doc } = SOURCES[source];
            const text = JSON.stringify(doc(st.names), null, 2);
            if (st.kind === "readable") {
              d.put(path, text);
              continue;
            }
            d.put(path, text.slice(0, Math.floor(text.length / 2)));
            if (st.kind === "damaged in place") continue;
            await readJsonOrRecover(d, path, null); // what the open does to it
            if (st.kind === "damaged, kept aside, then written anew")
              d.put(path, JSON.stringify(doc(st.now)));
          }
          const store = new ProjectStoreAccess(P, d);
          const media = (await sweepOwnedMedia(store)).removed;
          const cache = (await sweepArtifactCache(store)).removed;

          const states = Object.values(s) as State[];
          const named = new Set(
            states.flatMap((st) =>
              st.kind === "absent" ? [] : "now" in st ? [...st.names, ...st.now] : st.names,
            ),
          );
          const damaged = states.some((st) => st.kind !== "absent" && st.kind !== "readable");
          // Never: a file any of them names, readable or damaged, is still there.
          for (const id of named) expect(d.bytes(mediaPath(id)), id).toBeDefined();
          if (damaged) {
            // A damaged file could name anything: every media file and thumbnail stays.
            expect(media).toEqual([]);
            expect(cache).toEqual([]);
            for (const id of IDS) expect(d.bytes(thumbPath(id)), id).toBeDefined();
          } else {
            // All readable: exactly the media none of them names goes, as before.
            expect([...media].sort()).toEqual(
              IDS.filter((id) => !named.has(id)).map((id) => `${id}.mp4`),
            );
            const listed = s.library.kind === "readable" ? s.library.names : [];
            for (const id of listed) expect(d.bytes(thumbPath(id)), id).toBeDefined();
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
