// Nothing stays open when the preview ends, whatever it was in the middle of (art-daddy/backlog#119): a decoder and the
// pictures it gave out keep their memory until somebody closes them. The runtime and its reader are the real ones, over
// a real file. The decoder is a stand-in that counts: each of its pictures is closed once, or it says so.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startPreviewRuntime, type PreviewScope } from "./previewRuntime";
import type { PreviewInbound, PreviewOutbound } from "./protocol";
import { emptyTimeline, type Timeline } from "../timeline/model";

const graphics = vi.hoisted(() => ({ broken: false }));
vi.mock("./renderer", () => ({
  PreviewRenderer: class {
    lost = false;
    setTexture = () => undefined;
    hasTexture = () => false;
    dropTextures = () => undefined;
    render = () => {
      if (graphics.broken) throw new Error("the graphics driver gave up");
    };
    dispose = () => undefined;
  },
}));

const FILM = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));

/** The drive: how often it was asked, and the answers it still owes while it is slow. */
const drive = { slow: false, asked: 0, owes: new Set<() => void>() };
async function read(_url: string, { headers, signal }: RequestInit): Promise<Response> {
  drive.asked++;
  if (drive.slow)
    await new Promise<void>((answer, refuse) => {
      drive.owes.add(answer);
      signal?.addEventListener("abort", () => {
        drive.owes.delete(answer);
        refuse(new DOMException("nobody wants it any more", "AbortError"));
      });
    });
  const [, from, to] = new Headers(headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
  const start = Number(from);
  const end = Math.min(Number(to) + 1, FILM.length);
  return new Response(new Uint8Array(FILM.subarray(start, end)), {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end - 1}/${FILM.length}` },
  });
}

let open = 0;
function picture(timestamp: number) {
  let closed = false;
  open++;
  return {
    timestamp,
    format: "NV12",
    close: () => {
      if (closed) throw new Error(`the picture at ${timestamp} was closed twice`);
      closed = true;
      open--;
    },
  };
}

/** Gives out each picture as it is handed over, or all of them when it is told to `finish`. */
class FakeDecoder {
  static slow = false;
  static all: FakeDecoder[] = [];
  state = "unconfigured";
  decodeQueueSize = 0;
  waits: number[] = [];
  constructor(private readonly on: { output: (picture: unknown) => void }) {
    FakeDecoder.all.push(this);
  }
  configure(): void {
    this.state = "configured";
  }
  decode({ timestamp }: { timestamp: number }): void {
    this.waits.push(timestamp);
    if (!FakeDecoder.slow) this.finish();
  }
  finish(): void {
    for (const timestamp of this.waits.splice(0)) this.on.output(picture(timestamp));
  }
  async flush(): Promise<void> {}
  close(): void {
    this.state = "closed";
  }
}

const TIMELINE: Timeline = {
  ...emptyTimeline(160, 96, 30),
  tracks: [
    {
      id: "v1",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "one",
          kind: "video",
          media_ref: "film",
          timeline_in: 0,
          timeline_out: 90,
          source_in: 0,
          source_out: 90,
        },
      ],
    },
  ],
};

const said: PreviewOutbound[] = [];
let send: (message: PreviewInbound) => void;
let dispose: () => void;
const show = (timeline: Timeline = TIMELINE): void =>
  send({ type: "render", timeline, time: 0.4, urls: { film: "film.mp4" } });
const has = (type: PreviewOutbound["type"]): boolean =>
  said.some((message) => message.type === type);
const until = (there: () => boolean): Promise<void> =>
  vi.waitFor(() => expect(there()).toBe(true), { timeout: 10_000, interval: 5 });
const later = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

beforeEach(() => {
  graphics.broken = false;
  Object.assign(drive, { slow: false, asked: 0, owes: new Set() });
  Object.assign(FakeDecoder, { slow: false, all: [] });
  open = 0;
  said.length = 0;
  vi.stubGlobal("fetch", read);
  vi.stubGlobal("VideoDecoder", FakeDecoder);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(init: object) {
        Object.assign(this, init);
      }
    },
  );
  const scope: PreviewScope = {
    onmessage: null,
    postMessage: (message) => void said.push(message),
  };
  dispose = startPreviewRuntime(scope);
  send = (data) => scope.onmessage?.({ data } as MessageEvent<PreviewInbound>);
  send({ type: "init", canvas: {} as OffscreenCanvas });
});
afterEach(() => dispose());

describe("a preview that is told to end says so once everything is closed", () => {
  const moments: Array<[string, () => Promise<void>]> = [
    [
      "it shows a picture and holds the next ones",
      async () => {
        show();
        await until(() => has("firstFrame") && open > 1);
      },
    ],
    [
      "it reads the index of a film",
      async () => {
        drive.slow = true;
        show();
        await until(() => drive.owes.size > 0);
      },
    ],
    [
      "it reads the next part of a film",
      async () => {
        show();
        await until(() => has("firstFrame"));
        drive.slow = true;
        send({ type: "seek", time: 2 });
        await until(() => drive.owes.size > 0);
      },
    ],
    [
      "its decoder works on what it was handed",
      async () => {
        FakeDecoder.slow = true;
        show();
        await until(() => FakeDecoder.all.some(({ waits }) => waits.length > 0));
      },
    ],
    [
      "it cannot draw any more",
      async () => {
        show();
        await until(() => has("firstFrame"));
        graphics.broken = true;
        send({ type: "seek", time: 1 });
        await until(() => has("error") && open > 0);
      },
    ],
  ];

  it.each(moments)("while %s", async (_when, comeTo) => {
    await comeTo();
    const { asked } = drive;
    send({ type: "dispose" });
    expect(said.at(-1)).toEqual({ type: "disposed" });
    expect(open).toBe(0);
    expect(FakeDecoder.all.map(({ state }) => state)).toEqual(FakeDecoder.all.map(() => "closed"));
    await later(20);
    expect(drive.owes.size, "reads nobody waits for").toBe(0);
    for (const decoder of FakeDecoder.all) decoder.finish(); // it gives out the rest all the same
    await later(50);
    expect(open, "pictures that came after the end").toBe(0);
    expect(drive.asked, "reads after the end").toBe(asked);
    expect(said.at(-1)).toEqual({ type: "disposed" });
  });
});

it("a clip that is taken away while its film is read, and put back, shows it: the read given up is no failure", async () => {
  drive.slow = true;
  show();
  await until(() => drive.owes.size > 0);
  drive.slow = false;
  show({ ...TIMELINE, tracks: [] });
  show();
  await until(() => has("firstFrame"));
  expect(said.filter(({ type }) => type === "failure")).toEqual([]);
});
