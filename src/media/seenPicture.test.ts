// Whether a still has transparency is asked once per file, of the shipped ffmpeg, and only of a picture that can have
// any (art-daddy/backlog#346): what it costs, and that a picture the probe cannot read is sent as before. The probe's
// own pixels are judged in src/media/seenPicture.smoke.e2e.ts.
import { beforeEach, describe, expect, it } from "vitest";

import { encodePng } from "../test/png";
import { DARK_ON_CLEAR_PROBE, OPAQUE_PROBE } from "../test/seenProbe";
import { ProjectStoreAccess, type FsLike } from "../tools/store";
import { _resetSeenBackgrounds, seenBackgroundOf } from "./seenPicture";

/** A disk whose files have a size and a time, and an ffmpeg that answers a probe with `answer`. */
function rig(answer: () => { code: number; probe?: Uint8Array }) {
  const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  const runs: string[][] = [];
  const fs: FsLike = {
    exists: async (p) => files.has(p),
    readTextFile: async () => "{}",
    writeTextFile: async () => undefined,
    mkdir: async () => undefined,
    readBytes: async (p) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return f.bytes;
    },
    stat: async (p) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return { isDirectory: false, size: f.bytes.length, mtimeMs: f.mtimeMs };
    },
    remove: async (p) => void files.delete(p),
  };
  const store = new ProjectStoreAccess("/proj", fs);
  const runner = {
    run: async (program: string, args: string[]) => {
      runs.push([program, ...args]);
      const { code, probe } = answer();
      if (probe) files.set(args[args.length - 1], { bytes: probe, mtimeMs: 1 });
      return { code, stdout: "", stderr: "" };
    },
  };
  const put = (p: string, mtimeMs = 1_000) =>
    files.set(p, { bytes: new Uint8Array([1, 2, 3]), mtimeMs });
  return { store, runner, runs, files, put };
}

beforeEach(() => _resetSeenBackgrounds());

describe("whether a still is laid on a background before a model sees it", () => {
  it("is not asked of a picture whose own header says none of it can be clear", async () => {
    const { store, runner, runs, files } = rig(() => ({ code: 0, probe: DARK_ON_CLEAR_PROBE }));
    files.set("/a/frame.png", {
      bytes: encodePng({ w: 4, h: 4, rgb: new Uint8Array(48) }),
      mtimeMs: 1,
    });
    expect(await seenBackgroundOf({ store, runner }, "/a/frame.png")).toBeNull();
    expect(runs).toEqual([]);
    // One with an alpha channel is asked, whatever its pixels turn out to be.
    const rgba = encodePng({ w: 4, h: 4, rgb: new Uint8Array(48) });
    rgba[25] = 6;
    files.set("/a/logo.png", { bytes: rgba, mtimeMs: 1 });
    expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBe("white");
    expect(runs).toHaveLength(1);
  });

  it("is never asked of a picture that cannot be transparent, a video, or what is no picture", async () => {
    const { store, runner, runs, put } = rig(() => ({ code: 0, probe: DARK_ON_CLEAR_PROBE }));
    for (const p of ["/a/photo.jpg", "/a/PHOTO.JPEG", "/a/clip.mp4", "/a/song.mp3", "/a/notes"]) {
      put(p);
      expect(await seenBackgroundOf({ store, runner }, p), p).toBeNull();
    }
    expect(runs).toEqual([]);
  });

  it("is asked once per picture, and again of one replaced in place", async () => {
    const { store, runner, runs, put } = rig(() => ({ code: 0, probe: DARK_ON_CLEAR_PROBE }));
    put("/a/logo.png");
    const together = await Promise.all([
      seenBackgroundOf({ store, runner }, "/a/logo.png"),
      seenBackgroundOf({ store, runner }, "/a/logo.png"),
    ]);
    expect(together).toEqual(["white", "white"]);
    expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBe("white");
    expect(runs).toHaveLength(1);
    put("/a/logo.png", 9_000); // written again
    await seenBackgroundOf({ store, runner }, "/a/logo.png");
    expect(runs).toHaveLength(2);
  });

  it("is no for a picture every part of which shows", async () => {
    const { store, runner, put } = rig(() => ({ code: 0, probe: OPAQUE_PROBE }));
    put("/a/screen.png");
    expect(await seenBackgroundOf({ store, runner }, "/a/screen.png")).toBeNull();
  });

  it("is no, and the picture is sent as before, when the probe fails or makes something else", async () => {
    for (const answer of [
      () => ({ code: 1 }),
      () => ({ code: 0 }),
      () => ({ code: 0, probe: new Uint8Array(10) }),
      () => ({ code: 0, probe: DARK_ON_CLEAR_PROBE.subarray(1) }),
    ]) {
      _resetSeenBackgrounds();
      const { store, runner, put } = rig(answer);
      put("/a/logo.png");
      expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBeNull();
    }
  });

  // Its answer is shared by every caller and kept for the session: a failure (a Stop killed it, the disk hiccupped) must
  // be neither, or the picture went to models black where it is clear until the app was restarted.
  it("forgets a probe that failed, so the next ask probes again and finds the answer", async () => {
    let failing = true;
    const { store, runner, runs, put } = rig(() =>
      failing ? { code: 1 } : { code: 0, probe: DARK_ON_CLEAR_PROBE },
    );
    put("/a/logo.png");
    expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBeNull();
    failing = false;
    expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBe("white");
    expect(await seenBackgroundOf({ store, runner }, "/a/logo.png")).toBe("white");
    expect(runs).toHaveLength(2);
  });

  it("runs on the tool's detached runner, so the turn that asks first cannot end it for the others", async () => {
    const { store, runner, runs, put } = rig(() => ({ code: 0, probe: DARK_ON_CLEAR_PROBE }));
    put("/a/logo.png");
    const turn = { run: async () => ({ code: 1, stdout: "", stderr: "killed" }) };
    expect(
      await seenBackgroundOf(
        { store, runner: turn, detach: () => ({ store, runner }) },
        "/a/logo.png",
      ),
    ).toBe("white");
    expect(runs).toHaveLength(1);
  });

  it("leaves nothing of the probe behind", async () => {
    const { store, runner, files, put } = rig(() => ({ code: 0, probe: DARK_ON_CLEAR_PROBE }));
    put("/a/logo.png");
    await seenBackgroundOf({ store, runner }, "/a/logo.png");
    expect([...files.keys()]).toEqual(["/a/logo.png"]);
  });
});
