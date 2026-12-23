import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { useModelDownload } from "../store/modelDownload";
import type { ClientToolContext } from "./context";
import { __resetModelDecline } from "./modelDecline";
import { ProjectStoreAccess, type FsLike } from "./store";
import {
  __resetModelDownloads,
  ensureWhisperModel,
  WHISPER_MODELS,
  type WhisperModelSpec,
  whisperModelPath,
} from "./transcribe";

function latch(): { ready: Promise<void>; release: () => void } {
  let release!: () => void;
  const ready = new Promise<void>((done) => {
    release = done;
  });
  return { ready, release };
}

const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const MODEL = new Uint8Array([1, 2, 3, 4, 5, 6]);
const SPEC: WhisperModelSpec = {
  file: WHISPER_MODELS.small.file,
  revision: WHISPER_MODELS.small.revision,
  bytes: MODEL.length,
  sha256: digest(MODEL),
};
const outcome = <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => e as Error);
/** What a request was told: the failure's words, or whether the model was fetched for it or was already in place. */
const told = (result: { downloaded: boolean } | Error): string =>
  result instanceof Error ? result.message : result.downloaded ? "installed" : "available";

/** One disk in memory and one place to fetch a six-byte model from. The first download is sent [1, 2] and then [3, 4],
 *  and its write of [3, 4] is held until the test lets it land: a Cancel cannot take back a write already under way.
 *  Every later download waits for `serveTail`, and is sent what it asks for (with `lateCancel`, a 404: the first is
 *  sent the whole model at once). Every read and write is a promise that is already settled, so the order is the code's
 *  and no clock's. */
function rig(lateCancel = false) {
  const path = whisperModelPath("/data/projects/p", "small", SPEC.file);
  const part = `${path}.${SPEC.sha256.slice(0, 12)}.part`;
  const disk = new Map<string, Uint8Array>();
  const file = (p: string): Uint8Array => {
    const data = disk.get(p);
    if (!data) throw new Error(`no such file: ${p}`);
    return data;
  };
  const lastWriteBegun = latch();
  const lastWriteLands = latch();
  const serveTail = latch();
  let holdLastWrite = true;
  let beforeModelCheck: (() => Promise<void>) | undefined;
  let beforeRename: (() => Promise<void>) | undefined;
  const fs: FsLike = {
    async exists(p) {
      if (p === path && beforeModelCheck) {
        const hold = beforeModelCheck;
        beforeModelCheck = undefined;
        await hold();
      }
      return disk.has(p);
    },
    async stat(p) {
      return { isDirectory: false, size: file(p).length };
    },
    async mkdir() {},
    async readTextFile(p) {
      return new TextDecoder().decode(file(p));
    },
    async writeTextFile(p, text) {
      disk.set(p, new TextEncoder().encode(text));
    },
    async appendBytes(p, data) {
      if (p === part && holdLastWrite && data[0] === 3) {
        holdLastWrite = false;
        lastWriteBegun.release();
        await lastWriteLands.ready;
      }
      disk.set(p, new Uint8Array([...(disk.get(p) ?? []), ...data]));
    },
    async probeMedia(p, headBytes) {
      const data = file(p);
      const sha256 = digest(data);
      return {
        id12: sha256.slice(0, 12),
        sha256,
        size: data.length,
        head: data.subarray(0, headBytes),
      };
    },
    async rename(from, to) {
      if (to === path && beforeRename) {
        const hold = beforeRename;
        beforeRename = undefined;
        await hold();
      }
      const data = file(from);
      disk.delete(from);
      disk.set(to, data);
    },
    async remove(p) {
      disk.delete(p);
    },
  };
  const ctx: ClientToolContext = {
    store: new ProjectStoreAccess("/data/projects/p", fs),
    runner: { run: async () => ({ code: 1, stdout: "", stderr: "" }) },
  };
  const offsets: number[] = [];
  const fetchModel: typeof fetch = async (_url, init) => {
    const range = new Headers(init?.headers).get("range");
    const offset = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1]) : 0;
    offsets.push(offset);
    const first = offsets.length === 1;
    if (!first) await serveTail.ready;
    if (!first && lateCancel) return new Response(null, { status: 404 });
    const chunks =
      first && !lateCancel ? [MODEL.slice(0, 2), MODEL.slice(2, 4)] : [MODEL.slice(offset)];
    return new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          chunks.forEach((chunk) => stream.enqueue(chunk));
          stream.close();
        },
      }),
      {
        status: range ? 206 : 200,
        headers: {
          "Content-Length": String(MODEL.length - offset),
          ...(range && { "Content-Range": `bytes ${offset}-${MODEL.length - 1}/${MODEL.length}` }),
        },
      },
    );
  };
  const read = (p: string): number[] | null => (disk.has(p) ? [...file(p)] : null);
  return {
    /** The person's Cancel on the progress line. */
    cancel(): void {
      const click = useModelDownload.getState().cancel;
      if (!click) throw new Error("the speech model's Cancel was not on the screen");
      click();
    },
    ask(signal?: AbortSignal): Promise<{ path: string; downloaded: boolean } | Error> {
      return outcome(ensureWhisperModel({ ...ctx, signal }, "small", fetchModel, SPEC));
    },
    lastWriteBegun,
    lastWriteLands,
    serveTail,
    /** The next request's look for the model on the disk waits for `hold`. */
    holdNextModelCheck(hold: () => Promise<void>): void {
      beforeModelCheck = hold;
    },
    holdNextPromotion(hold: () => Promise<void>): void {
      beforeRename = hold;
    },
    readPart: () => read(part),
    readInstalled: () => read(path),
    offsets,
  };
}

afterEach(() => {
  __resetModelDownloads();
  __resetModelDecline();
});

// A file being downloaded has one writer at a time. The person's Cancel stops a download, but not a write it has under way,
// so a stopped download keeps its place until it has ended: a download asked for after it starts only then, from what is
// on the disk by then. Two writers at once append the same bytes twice, and the checksum then throws the part away.
describe("the speech model's file has one writer at a time", () => {
  it("lets the next download write only after the stopped one's last write has landed, so it resumes from every byte the part holds", async () => {
    const r = rig();
    const first = r.ask();
    await r.lastWriteBegun.ready;
    expect(r.readPart()).toEqual([1, 2]);
    r.cancel();

    // A request queued behind the stopped download leaves before it begins...
    const leaving = new AbortController();
    const queued = r.ask(leaving.signal);
    await setImmediate();
    leaving.abort();
    expect(await queued).toBeInstanceOf(Error);
    await setImmediate();

    // ...and the next one comes while the stopped download's last write is still under way.
    const next = r.ask();
    await setImmediate();
    r.lastWriteLands.release();
    expect(await first).toBeInstanceOf(Error);
    expect(r.readPart(), "the stopped download's bytes are all kept").toEqual([1, 2, 3, 4]);
    r.serveTail.release();
    const result = await next;

    expect({
      reply: told(result),
      installed: r.readInstalled(),
      requestedOffsets: r.offsets,
    }).toEqual({ reply: "installed", installed: [...MODEL], requestedOffsets: [0, 4] });
  });

  it("gives a request queued behind a stopped download the model that download still put in place, and fetches nothing again", async () => {
    const r = rig(true);
    const promoting = latch();
    const promoted = latch();
    r.holdNextPromotion(async () => {
      promoting.release();
      await promoted.ready;
    });
    const finishing = r.ask();
    // Checked and being moved into place: past the last point where a Cancel stops it.
    await promoting.ready;
    r.cancel();

    const next = r.ask();
    await setImmediate();
    promoted.release();
    await finishing;
    expect(r.readInstalled()).toEqual([...MODEL]);
    r.serveTail.release();
    const result = await next;

    expect({
      reply: told(result),
      installed: r.readInstalled(),
      requestedOffsets: r.offsets,
    }).toEqual({ reply: "available", installed: [...MODEL], requestedOffsets: [0] });
  });
});

// The person's Cancel reaches every request that was waiting for the model when it was pressed, also one still looking
// whether the model is on the disk (a look of several reads, or a whole checksum): it is told the download was cancelled,
// as one that had joined the download is, and starts no download of its own. A request made after the Cancel may start
// one (the first test above): somebody asked for the model again.
describe("the person's Cancel on the speech model's download", () => {
  it("holds for a request that was still looking for the model when it was pressed: nothing is fetched again", async () => {
    const r = rig();
    const first = r.ask();
    await r.lastWriteBegun.ready;

    const looking = latch();
    const looked = latch();
    r.holdNextModelCheck(async () => {
      looking.release();
      await looked.ready;
    });
    const alreadyLooking = r.ask();
    await looking.ready;
    r.cancel();
    looked.release();
    await setImmediate();

    r.lastWriteLands.release();
    expect(await first).toBeInstanceOf(Error);
    r.serveTail.release();
    const result = await alreadyLooking;

    expect({
      reply: told(result),
      installed: r.readInstalled(),
      savedPart: r.readPart(),
      requestedOffsets: r.offsets,
    }).toEqual({
      reply: expect.stringMatching(/^speech model download cancelled/),
      installed: null,
      savedPart: [1, 2, 3, 4],
      requestedOffsets: [0],
    });
  });

  it("tells a request that ends its look after the stopped download has ended how much of the model is kept", async () => {
    const r = rig();
    const first = r.ask();
    await r.lastWriteBegun.ready;

    const looking = latch();
    const looked = latch();
    r.holdNextModelCheck(async () => {
      looking.release();
      await looked.ready;
    });
    const alreadyLooking = r.ask();
    await looking.ready;
    r.cancel();

    // The stopped download's last write lands and the download ends, before the look does.
    r.lastWriteLands.release();
    expect(await first).toBeInstanceOf(Error);
    r.serveTail.release();
    looked.release();
    const result = await alreadyLooking;

    expect({
      reply: told(result),
      savedPart: r.readPart(),
      requestedOffsets: r.offsets,
    }).toEqual({
      // Four of the model's six bytes are on the disk for next time.
      reply: expect.stringMatching(/^speech model download cancelled at 66% of /),
      savedPart: [1, 2, 3, 4],
      requestedOffsets: [0],
    });
  });
});
