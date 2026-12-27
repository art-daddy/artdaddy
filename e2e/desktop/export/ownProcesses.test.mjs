// The 8K memory lane's check that an export's processes ended counts the export's own ffmpeg, never the app's later work on the
// delivered file (art-daddy/backlog#864). The command lines are those of the 0.32.0 QA run's 8K exports, with their folders replaced.
//   node --test e2e/desktop/export/ownProcesses.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { test } from "node:test";

import { childrenNamed, exportOwn, ownGone } from "./ownProcesses.mjs";
import { roleOf } from "./scenarios/17-8k-memory.mjs";

const EXE = String.raw`"\\?\C:\ArtDaddy\artdaddy-ffmpeg.exe"`;
const WORK = String.raw`C:\Users\me\AppData\Local\com.artdaddy.qa.export\work`;
const CLIP10 = "C:/Users/me/Videos/busy-n4_8192x4096_30_10s.mp4";
const CLIP8 = "C:/Users/me/Videos/busy-n4_8192x4096_30_8s.mp4";
const DELIVERED = `"C:/Users/me/Videos/qa186 8k layers.mp4"`;
const cmd = (...parts) => [EXE, ...parts].join(" ");

const FINAL = cmd(
  "-y -hide_banner -loglevel warning -filter_complex_threads 1 -nostats -progress pipe:1 -threads:v 1 -f concat -safe 0 -i",
  String.raw`${WORK}\exports\render-b4b7d292-4487-4148-a23e-a793254dab47-23fb2d4b4016331a\native-stream-ZrHy3j\segments.ffconcat`,
  String.raw`-f nut -i file:\\.\pipe\artdaddy-export-2652-native-stream-ZrHy3j-1`,
  "-framerate 30 -threads:v 1 -i C:/ArtDaddy/resources/brand/watermark-16x9.png",
  "-threads:v 1 -i C:/ArtDaddy/resources/brand/endcard-16x9.mp4 -ar 48000 -filter_complex",
  "[0:v]null[base];[1:a]asetpts=N/SR/TB[acomposed];[base]scale=out_range=tv,format=yuv420p[tv];" +
    "[2:v]scale=8192:4096:out_range=tv,format=yuva420p,loop=loop=-1:size=1:start=0,settb=1/30,setpts=N,trim=duration=8.033333[wm];" +
    "[tv][wm]overlay=0:0:format=yuv420:eof_action=pass[branded];[branded]fps=30,format=yuv420p,setsar=1,setpts=PTS-STARTPTS[mainv];" +
    "[3:v]scale=8192:4096:flags=lanczos,fps=30,format=yuv420p,setsar=1,setpts=PTS-STARTPTS[ecv];" +
    "[mainv][ecv]concat=n=2:v=1:a=0[brandjoined];[brandjoined]tpad=stop_mode=clone:stop=1,trim=end_frame=301,setpts=N/(30*TB)[outv];" +
    "[acomposed]asetpts=N/SR/TB,apad=whole_dur=10.033333333,atrim=duration=10.033333333[abrand]",
  "-map [outv] -map [abrand] -c:v libx264 -pix_fmt yuv420p -r 30 -threads:v 1 -preset veryfast -crf 23 -c:a aac -frames:v 301",
  "-t 10.033333333 -f mp4 -ftp-write-seekable 1 -protocol_whitelist ftp,tcp -fs 17932679650",
  `ftp://export:${"0f".repeat(32)}@127.0.0.1:62492/output.mp4`,
);
const PRODUCER = cmd(
  "-y -hide_banner -loglevel warning -filter_complex_threads 1 -nostats -progress pipe:2",
  `-ss 0.000000 -to 6.000000 -threads:v 1 -i ${CLIP10} -ss 0.000000 -to 6.000000 -threads:v 1 -i ${CLIP8}`,
  "-/filter_complex part0_graph.ffgraph -map [tv] -c:v rawvideo -pix_fmt yuv420p -r 30 -threads:v 1 -an -t 8.000000 -f nut pipe:1",
);
const SOUND = cmd(
  `-y -hide_banner -loglevel warning -nostats -progress pipe:2 -ss 0.000000 -to 6.000000 -i ${CLIP10}`,
  "-/filter_complex audio_graph.ffgraph -map [aspan] -vn -c:a pcm_f64le -ar 48000 -t 8.000000 -f nut pipe:1",
);
const THUMBNAIL = cmd(
  `-y -hide_banner -loglevel error -ss 1.00 -i ${DELIVERED} -frames:v 1 -vf`,
  "scale=-2:360,blackframe=amount=0,metadata=select:key=lavfi.blackframe.pblack:value=90:function=less,thumbnail=n=40",
  "-q:v 4 C:/Users/me/AppData/Roaming/ArtDaddy-test/projects/p/internals/cache/posters/62cd57068773.r2.tmp-e3btav.jpg",
);
const LOUDNESS = cmd(
  `-hide_banner -nostats -i ${DELIVERED} -map 0:a:0 -vn -af ebur128=peak=true:framelog=quiet,volumedetect -f null -`,
);
const transcription = (input) =>
  cmd(
    `-y -hide_banner -loglevel error -i ${input} -ar 16000 -ac 1 -c:a pcm_s16le`,
    `C:/Users/me/AppData/Local/com.artdaddy.qa.export/work/launch-18f238d4bf452158-a5c/transcribe/4d7cc02fbdfb.mxse65414.tmp.wav`,
  );

/** A process as the lane's sampler keeps it: its role read from its command line. */
const seenAs = (pid, line) => ({ pid, role: roleOf(line), cmd: line });
/** A process as the kernel lists it now. */
const running = (pid, line) => ({ pid, cmd: line });
/** A clock that moves only when the wait sleeps. */
function clock() {
  let at = 0;
  return {
    now: () => at,
    sleep: async (ms) => {
      at += ms;
    },
  };
}

// As in the 0.32.0 run's 8k-layers: the export's three processes had ended by Done, and the app had begun to transcribe the project's
// 8 s clip as the lane read Done.
const SEEN = [
  seenAs(432, FINAL),
  seenAs(2936, PRODUCER),
  seenAs(6396, SOUND),
  seenAs(5152, transcription(CLIP8)),
];
const LATER = [
  running(848, THUMBNAIL),
  running(1128, LOUDNESS),
  running(568, transcription(DELIVERED)),
  running(5152, transcription(CLIP8)),
];

test("the export's own are its final, producer and sound; a later thumbnail, loudness or transcription ffmpeg is ignored", async () => {
  const own = exportOwn(SEEN);
  assert.deepEqual(
    own.map((p) => [p.pid, p.role]),
    [
      [432, "final"],
      [2936, "producer"],
      [6396, "sound"],
    ],
  );
  // The app's later work runs all 30 s (the thumbnail of 8k-layers ran 43 s): the export's processes are gone at once.
  const looks = [];
  const time = clock();
  const gone = await ownGone(own, {
    look: () => {
      looks.push(time.now());
      return LATER;
    },
    roleOf,
    ...time,
  });
  assert.deepEqual(gone, { goneMs: 0, left: [], error: null });
  assert.deepEqual(looks, [0]);
});

test("an export's own encoder still running at 30 s fails", async () => {
  const time = clock();
  let last = null;
  const gone = await ownGone(exportOwn(SEEN), {
    look: () => {
      last = time.now();
      return [running(432, FINAL), ...LATER];
    },
    roleOf,
    ...time,
  });
  assert.equal(gone.goneMs, null);
  assert.deepEqual(
    gone.left.map((p) => [p.pid, p.role]),
    [[432, "final"]],
  );
  assert.ok(last >= 30_000, `it looked until 30 s, the last look at ${last} ms`);
});

test("an export's own process that ends at 12 s is seen gone then, while the app's later work goes on", async () => {
  const time = clock();
  const gone = await ownGone(exportOwn(SEEN), {
    look: () => (time.now() < 12_000 ? [running(2936, PRODUCER), ...LATER] : LATER),
    roleOf,
    ...time,
  });
  assert.deepEqual(gone, { goneMs: 12_000, left: [], error: null });
});

test("a pid Windows gave again to a later process is not the export's; one whose command line could not be read is", async () => {
  // The final's pid now belongs to the delivered file's thumbnail.
  const reused = await ownGone(exportOwn(SEEN), {
    look: () => [running(432, THUMBNAIL)],
    roleOf,
    ...clock(),
  });
  assert.deepEqual(reused, { goneMs: 0, left: [], error: null });
  // The kernel listed the final's pid without its command line: it cannot be told apart, so it still runs.
  const unread = await ownGone(exportOwn(SEEN), {
    look: () => [running(432, null)],
    roleOf,
    ...clock(),
  });
  assert.equal(unread.goneMs, null);
  assert.deepEqual(
    unread.left.map((p) => p.pid),
    [432],
  );
});

test("a look that fails is never taken for none running", async () => {
  const failing = await ownGone(exportOwn(SEEN), {
    look: () => {
      throw new Error("the app's processes could not be read: exit 1");
    },
    roleOf,
    ...clock(),
  });
  assert.equal(failing.goneMs, null);
  assert.match(failing.error, /could not be read/);
  let calls = 0;
  const once_ = await ownGone(exportOwn(SEEN), {
    look: () => {
      calls += 1;
      if (calls === 1) throw new Error("busy");
      return LATER;
    },
    roleOf,
    ...clock(),
  });
  assert.deepEqual(once_, { goneMs: 200, left: [], error: null });
});

test(
  "the kernel look lists a real child with its command line, and the wait ends only once that child has ended",
  { skip: process.platform !== "win32" && "Windows only (the lane's kernel look)" },
  async () => {
    // A stand-in for the export's final: a child of this process whose command line reads as a final.
    const child = spawn(
      process.execPath,
      [
        "-e",
        "setInterval(() => {}, 1000)",
        "segments.ffconcat",
        "ftp://export:x@127.0.0.1:1/output.mp4",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    const exited = once(child, "exit");
    const name = path.basename(process.execPath);
    try {
      const listed = childrenNamed(process.pid, name).find((p) => p.pid === child.pid);
      assert.ok(listed, "the kernel lists the child");
      assert.match(listed.cmd, /segments\.ffconcat/);
      assert.equal(roleOf(listed.cmd), "final");
      const own = [{ pid: child.pid, role: "final", cmd: listed.cmd }];
      const look = () => childrenNamed(process.pid, name);
      const held = await ownGone(own, { look, roleOf, ms: 1_000, every: 100 });
      assert.equal(held.goneMs, null, "the child still runs");
      assert.deepEqual(
        held.left.map((p) => p.pid),
        [child.pid],
      );
      child.kill();
      await exited;
      const gone = await ownGone(own, { look, roleOf, ms: 10_000, every: 100 });
      assert.notEqual(gone.goneMs, null, JSON.stringify(gone));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  },
);
