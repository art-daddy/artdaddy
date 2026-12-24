// Frame-accurate video decode for the preview. mp4box.js parses the file's INDEX (moov)
// and a WebCodecs VideoDecoder decodes samples read straight off disk by byte range.
// frameAt(t) seeks to the nearest keyframe <= t, decodes forward, and returns the
// VideoFrame at t (a valid WebGL TexImageSource). Browser-only (WebCodecs); unit-coverage
// excluded and validated by preview-probe-video.html in a real browser.
//
// Memory is O(the window being viewed), NOT O(the file): we keep the sample TABLE (a few
// numbers each) and fetch a sample's bytes only to hand them to the decoder. Reading the
// whole file instead is what crashed the app on a 1.84 GB recording — and on desktop the
// asset fetch is served by the Rust process, which read_to_end's the file, so the fatal
// allocation happened before any JS could catch it. Range requests are capped at ~1 MB by
// Tauri's asset protocol, so every read here is inherently bounded; an answer that ignores
// the range (a `data:` URL) is read only as far as the span asked for (rangeRead.ts).
//
// A fresh decoder per frameAt (decode keyframe->target each call) keeps this
// simple + correct; a persistent forward-decoding decoder is a later optimisation.
import MP4Box, { type MP4ArrayBuffer, type MP4Info } from "mp4box";

import type { PreviewFailure } from "../api/editorEvents";
import { codecFamily, PreviewFailureError } from "./previewFailure";
import { provenToReader } from "./decodeKinds";
import { type Orientation, UPRIGHT, displaySize, mp4Orientation } from "./orientation";
import { OPEN_PICTURES, pixelBytes } from "./previewBudget";
import { readRange } from "./rangeRead";

interface Sample {
  cts: number; // timescale units
  duration: number;
  isSync: boolean;
  offset: number; // byte position of this sample's data in the file
  size: number; // its length in bytes
}

export function indexedVideoSamples(
  file: ReturnType<typeof MP4Box.createFile>,
  trackId: number,
): Sample[] {
  const corrected = new Map<number, number>();
  for (const [moofNumber, moof] of file.moofs.entries()) {
    let previousTrackEnd = moof.start;
    for (const [trackNumber, traf] of moof.trafs.entries()) {
      const header = traf.tfhd;
      const samples = file
        .getTrackById(header.track_id)
        .samples.filter((sample) => sample.moof_number === moofNumber + 1);
      const base =
        header.flags & 1
          ? header.base_data_offset
          : header.flags & 0x20000 || trackNumber === 0
            ? moof.start
            : previousTrackEnd;
      let position = base;
      let sampleNumber = 0;
      for (const run of traf.truns) {
        if (run.flags & 1) position = base + run.data_offset;
        for (let index = 0; index < run.sample_count; index += 1) {
          const sample = samples[sampleNumber++];
          if (!sample) throw new Error("fragment sample count does not match its index");
          if (header.track_id === trackId) corrected.set(sample.number, position);
          position += sample.size;
        }
      }
      previousTrackEnd = position;
    }
  }
  return file.getTrackById(trackId).samples.map((sample) => ({
    cts: sample.cts,
    duration: sample.duration,
    isSync: sample.is_sync,
    offset: corrected.get(sample.number) ?? sample.offset,
    size: sample.size,
  }));
}

export interface VideoDims {
  w: number;
  h: number;
}

/** False only when the web view itself answers that it cannot decode `config`. No answer (no WebCodecs check here,
 *  or one that throws) is not a no: the decoder is tried, as before. */
async function decodable(config: VideoDecoderConfig): Promise<boolean> {
  if (typeof VideoDecoder === "undefined" || typeof VideoDecoder.isConfigSupported !== "function")
    return true;
  try {
    return (await VideoDecoder.isConfigSupported(config)).supported !== false;
  } catch {
    return true;
  }
}

/** Bytes [from, to) of a file from the parts of it read so far, or null when they do not hold every one of them. */
export function bytesOf(
  parts: ReadonlyArray<{ start: number; bytes: Uint8Array }>,
  from: number,
  to: number,
): Uint8Array | null {
  if (!(to > from)) return null;
  const out = new Uint8Array(to - from);
  const held = new Uint8Array(to - from);
  for (const { start, bytes } of parts) {
    const lo = Math.max(from, start);
    const hi = Math.min(to, start + bytes.length);
    if (lo >= hi) continue;
    out.set(bytes.subarray(lo - start, hi - start), lo - from);
    held.fill(1, lo - from, hi - from);
  }
  return held.every(Boolean) ? out : null;
}

/** A file's pictures in the order they are shown, and for each sample the keyframe it is decoded from. Both are asked for several
 *  times on every turn of the draw loop by every layer, and a recording of an hour has 200,000 samples: looking through them
 *  all took 16 layers half a billion steps a second (art-daddy/backlog#500). */
interface Order {
  shown: Uint32Array;
  keyOf: Uint32Array;
}
const orders = new WeakMap<Sample[], Order>();
function orderOf(samples: Sample[]): Order {
  let order = orders.get(samples);
  if (!order) {
    const keyOf = new Uint32Array(samples.length);
    let key = 0;
    samples.forEach(({ isSync }, i) => {
      if (isSync) key = i;
      keyOf[i] = key;
    });
    const shown = [...samples.keys()]
      .sort((a, b) => samples[a].cts - samples[b].cts || a - b)
      .filter((i, at, all) => at === 0 || samples[i].cts !== samples[all[at - 1]].cts);
    orders.set(samples, (order = { shown: Uint32Array.from(shown), keyOf }));
  }
  return order;
}

/** Whoever counts what all decoders of the preview hold together (videoPlaces.ts). */
export interface DecoderLease {
  /** Whether there is room for one more. Asked right before it is made; a yes holds the room until `stopped`. */
  mayStart(): boolean;
  /** It begins at a keyframe, a new one or one that ran already. */
  started(): void;
  /** It is closed, or could not be made. */
  stopped(): void;
}

interface Pending {
  ts: number;
  resolve: (frame: VideoFrame | null) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

// At most OPEN_PICTURES decoded frames are held open at once — it MUST stay under the
// WebCodecs decoder's output-frame pool, else it stalls (preview freezes mid-clip)
const PUMP_MARGIN = 12; // samples fed past the target to flush the reorder buffer
const LOOKAHEAD = 4; // frames kept decoded ahead of the on-screen frame during playback
const RETRY_TURNS = 60; // pumps, about a second, before a run that did not give the picture it was started for is tried again
const MAX_FAILED_RUNS = 5; // runs in a row that a read ended, before the pictures around it are given up
const AROUND = 1e6; // microseconds: what one failed read says about the pictures beside it
const INDEX_CHUNK = 1 << 20; // bytes per read while hunting the moov (Tauri caps a range at ~1 MB)
const INDEX_BUDGET = 64 << 20; // give up looking for an index after this much; a file whose
// moov never appears is not decodable here anyway, and an unbounded hunt is the bug we are fixing

export class VideoSource {
  private samples: Sample[] = [];
  private config: VideoDecoderConfig | null = null;
  private timescale = 1;
  private startCts = 0; // min composition time (B-frame reorder offset)
  private readonly ready: Promise<void>;
  /** The size the picture is SHOWN at: the stored frame turned by the file's display matrix, as
   *  ffmpeg turns it for the export. A phone's portrait clip is stored 1920x1080 and shown 1080x1920. */
  dims: VideoDims = { w: 0, h: 0 };
  /** How this file's decoded frames are stored relative to the shown picture. Its frames must be
   *  uploaded with it (PreviewRenderer.setTexture) or they draw on their side (UJ-015). */
  orientation: Orientation = UPRIGHT;
  duration = 0;
  /** The codec family of the stream (`avc1`, `hev1`...), known once the index has been read: what a failure report says
   *  about WHICH video it could not show, without anything of the file. */
  codecFamily = "";
  /** What one pixel of a decoded picture takes, by the format the file names. */
  pixelBytes = pixelBytes("");
  /** Where the picture ENDS, in the same source seconds as frameAt/pump: the end of the last frame
   *  shown. Past it the export draws nothing of this clip (its overlay passes the picture beneath
   *  once the stream ends), so the preview must not either (UJ-033). */
  end = 0;
  decoderStarts = 0; // diagnostic: number of decoder (re)configurations
  outputs = 0; // pictures any of its decoders gave so far

  // Persistent decode state: one running decoder + a bounded frame buffer.
  private decoder: VideoDecoder | null = null;
  private leased = false; // the lease said yes and has not heard since that it is over
  private buffer = new Map<number, VideoFrame>(); // timestamp(micros) -> frame
  private fedIndex = -1; // last sample actually handed to the decoder
  private requestedIndex = -1; // last sample QUEUED for feeding; reads are async, so a pump
  // that scheduled from fedIndex would re-request the same span every frame
  private feeding: Promise<void> = Promise.resolve();
  private feedEpoch = 0; // bumped on restart/seek so in-flight reads drop their output
  private drainedRun = -1; // the feedEpoch whose run pump already drained at the stream's end
  private runStart = -1; // keyframe index the current run began at
  private pending: Pending | null = null;
  private maxOutputTs = -1; // highest presentation timestamp output in this run
  private keepTs = -1; // ts currently wanted on screen; protected from lookahead eviction
  // The picture pump last started a run for, whether it came, and the pumps since that wanted a run for it again.
  private run: { picture: number; came: boolean; turns: number } | null = null;
  // The file did not give what a run needed: the picture wanted then, how often in a row, and the pumps since the last time.
  private broken: { picture: number; times: number; turns: number } | null = null;

  /** `onFailure` hears a decoder that stopped with an error (the decoder reports it on its own, long after any call that
   *  could have been given it). A failure to read the file is the rejection of `whenReady()`, with a typed reason.
   *  `lease` is asked before each decoder is made. `opened` is a reader of the same file that has its index already. */
  constructor(
    private readonly url: string,
    private readonly onFailure?: (reason: PreviewFailure) => void,
    private readonly lease?: DecoderLease,
    opened?: VideoSource,
  ) {
    if (opened) {
      this.samples = opened.samples;
      this.config = opened.config;
      this.timescale = opened.timescale;
      this.startCts = opened.startCts;
      this.dims = opened.dims;
      this.orientation = opened.orientation;
      this.duration = opened.duration;
      this.codecFamily = opened.codecFamily;
      this.pixelBytes = opened.pixelBytes;
      this.end = opened.end;
    }
    this.ready = opened ? opened.ready : this.load();
  }

  /** A second reader of the file, with a decoder of its own. Nothing is read for it: it shares the index. */
  another(lease?: DecoderLease): VideoSource {
    return new VideoSource(this.url, this.onFailure, lease, this);
  }

  /** Whether it has a decoder now. */
  get running(): boolean {
    return this.decoder !== null;
  }

  /** The time of the picture shown at `tSec`, as its frame carries it, or null until the index has been read. */
  pictureAt(tSec: number): number | null {
    if (!this.config || this.samples.length === 0) return null;
    return this.toMicros(this.samples[this.targetIndex(tSec)].cts);
  }

  /** Whether it has the picture at `tSec`, or the decoder that runs now comes to it by itself. */
  reaches(tSec: number): boolean {
    if (!this.decoder || this.samples.length === 0) return false;
    const ti = this.targetIndex(tSec);
    const ts = this.toMicros(this.samples[ti].cts);
    return this.buffer.has(ts) || !this.needsRestart(ti, ts, this.keyframeBefore(ti));
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  private load(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // Kept here until the source is known to be decodable and wholly set up: the draw loop pumps a source as soon
      // as it has a config and samples, and a source it pumps half set up (its start time not yet known, its ready
      // still pending) could be left showing its first frame after a seek.
      let config = null as VideoDecoderConfig | null; // set by onReady, which TypeScript cannot follow
      let samples: Sample[] = [];
      // The parts of the file read for its index: the decoder description is taken from them as the file has it.
      const parts: Array<{ start: number; bytes: Uint8Array }> = [];
      const file = MP4Box.createFile();
      file.onError = (e) =>
        reject(new PreviewFailureError("unsupported", `mp4box(${this.url}): ${e}`));
      file.onReady = (info: MP4Info) => {
        const track = info.videoTracks[0];
        if (!track) {
          reject(new PreviewFailureError("no_track", "no video track in file"));
          return;
        }
        this.timescale = track.timescale;
        this.codecFamily = codecFamily(track.codec);
        this.pixelBytes = pixelBytes(track.codec);
        this.orientation = mp4Orientation(file, track);
        this.dims = displaySize({ w: track.video.width, h: track.video.height }, this.orientation);
        this.duration = track.duration / track.timescale;
        config = {
          codec: track.codec,
          codedWidth: track.video.width,
          codedHeight: track.video.height,
          description: this.description(file, track.id, parts),
        };
        // The moov alone carries the sample table (mp4box fills offsets/sizes from stco+stsz
        // before onReady), so the index costs a few numbers per frame and NO media bytes.
        samples = indexedVideoSamples(file, track.id);
      };
      void (async () => {
        try {
          // Walk the file's BOX structure, not its bytes: appendBuffer returns the next
          // position mp4box wants, which skips a whole mdat in one step — so a
          // moov-at-the-end recording costs two reads, not the file.
          let pos = 0;
          let read = 0;
          while (!samples.length && read < INDEX_BUDGET) {
            const chunk = await this.readRange(pos, pos + INDEX_CHUNK - 1);
            if (!chunk.bytes.length) break;
            read += chunk.bytes.length;
            parts.push({ start: chunk.start, bytes: chunk.bytes });
            const buf = chunk.bytes.buffer as MP4ArrayBuffer;
            buf.fileStart = chunk.start;
            const next = file.appendBuffer(buf);
            pos =
              typeof next === "number" && next > chunk.start
                ? next
                : chunk.start + chunk.bytes.length;
            if (pos >= chunk.total) break;
          }
          file.flush();
          if (!samples.length || !config) {
            reject(new PreviewFailureError("no_index", "no sample index found (no moov)"));
            return;
          }
          // Only the kind of stream a decode check proves is decoded from the file itself (decodeKinds.ts). A file not
          // looked at yet is tried as it is, and an H.264 of another profile (High 10, 4:2:2, 4:4:4) the web view does
          // decode would show colours nobody checked until its copy came. It fails here instead, as one the web view
          // refuses does, and its copy stands in (art-daddy/backlog#294).
          if (!provenToReader(config.codec, config.description as Uint8Array | undefined)) {
            reject(
              new PreviewFailureError(
                "unsupported",
                `the preview plays ${config.codec} from its copy: no check proves its kind`,
              ),
            );
            return;
          }
          // A stream this web view says it cannot decode fails here, once, and reads nothing more. Handed on, every
          // frame of the draw loop started a decoder that failed and re-read the file to feed it: a 4K HEVC original
          // was read by range 250 to 305 times while its preview copy was made (Edge 158, art-daddy/backlog#294).
          if (!(await decodable(config))) {
            reject(
              new PreviewFailureError("unsupported", `this web view cannot decode ${config.codec}`),
            );
            return;
          }
          this.config = config;
          this.samples = samples;
          this.startCts = samples.reduce((m, s) => Math.min(m, s.cts), Infinity);
          // A muxer may leave the last sample's duration at 0; it still shows for a frame.
          const frameTicks = samples.find((s) => s.duration > 0)?.duration ?? 0;
          const endCts = samples.reduce(
            (m, s) => Math.max(m, s.cts + (s.duration > 0 ? s.duration : frameTicks)),
            -Infinity,
          );
          this.end = (endCts - this.startCts) / this.timescale;
          resolve();
        } catch (e) {
          // Anything that went wrong reading the file (a refused range, a dropped connection) is a failure to read it.
          reject(
            e instanceof PreviewFailureError
              ? e
              : new PreviewFailureError("read_failed", String(e)),
          );
        }
      })();
    });
  }

  private readRange(
    start: number,
    end: number,
  ): Promise<{ bytes: Uint8Array; start: number; total: number }> {
    return readRange(this.url, start, end);
  }

  /** The stream's decoder description: its avcC, hvcC, vpcC or av1C payload, byte for byte as the file has it, taken
   *  from the `parts` of the file read for its index. mp4box writes an hvcC back without the four reserved bits before
   *  min_spatial_segmentation_idc (0x0000 where the file has 0xf000), so its own writing is used only where those parts
   *  do not hold the whole box. */
  private description(
    file: ReturnType<typeof MP4Box.createFile>,
    trackId: number,
    parts: ReadonlyArray<{ start: number; bytes: Uint8Array }>,
  ): Uint8Array {
    const trak = file.getTrackById(trackId);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC ?? entry.hvcC ?? entry.vpcC ?? entry.av1C;
      if (box) {
        const asRead = bytesOf(parts, box.start + box.hdr_size, box.start + box.size);
        if (asRead) return asRead;
        const stream = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8); // skip the 8-byte box header
      }
    }
    throw new Error("no codec description (avcC/hvcC) in file");
  }

  private toMicros(cts: number): number {
    return Math.round((cts * 1e6) / this.timescale);
  }

  /** The VideoFrame at source time `tSec`, or null. The frame is OWNED by this
   *  VideoSource (buffered for reuse) — upload it, do NOT close it. Sequential
   *  (forward) calls reuse the running decoder + its lookahead buffer; a
   *  backward seek or a jump to another GOP restarts from the nearest keyframe. */
  async frameAt(tSec: number): Promise<VideoFrame | null> {
    await this.ready;
    if (!this.config || this.samples.length === 0) return null;
    // Abandon any in-flight request (rapid seeks); its caller skips that frame.
    if (this.pending) this.settle(this.pending, null, false);

    const ti = this.targetIndex(tSec);
    const targetTs = this.toMicros(this.samples[ti].cts);
    this.keepTs = targetTs;
    this.trimPast();
    const cached = this.buffer.get(targetTs);
    if (cached) return cached;

    const ki = this.keyframeBefore(ti);
    if (this.needsRestart(ti, targetTs, ki) && !this.restartAt(ki)) return null;
    return new Promise<VideoFrame | null>((resolve) => {
      const req: Pending = { ts: targetTs, resolve, timer: undefined };
      this.pending = req;
      const end = Math.min(ti + PUMP_MARGIN, this.samples.length - 1);
      this.feedRange(this.fedIndex + 1, end);
      // Near the stream end the target may still be held in the reorder buffer — drain it
      // once the reads land. (flush requires a keyframe next, so the run is marked to restart.)
      if (end >= this.samples.length - 1) {
        void this.feeding.then(() => {
          if (this.pending !== req || !this.decoder) return;
          return this.decoder
            .flush()
            .then(() => this.settle(req, this.buffer.get(targetTs) ?? null, true))
            .catch(() => this.settle(req, null, true));
        });
      }
      // Safety net: never hang if the frame is never emitted.
      req.timer = setTimeout(
        () => this.settle(req, this.buffer.get(targetTs) ?? null, false),
        3000,
      );
    });
  }

  /** Non-blocking playback driver: keep the decoder running FORWARD around `tSec`,
   *  topping up a small look-ahead so nearestFrame() always has something to show.
   *  Restarts only on a backward seek or a jump into a different GOP. Pair with
   *  nearestFrame() + a render loop instead of awaiting frameAt() during playback. */
  pump(tSec: number): void {
    if (!this.config || this.samples.length === 0) return;
    const ti = this.targetIndex(tSec);
    this.keepTs = this.toMicros(this.samples[ti].cts);
    this.trimPast(); // free already-shown frames every tick so the decoder pool never fills
    const end = Math.min(ti + LOOKAHEAD, this.samples.length - 1);
    // target + lookahead ready, or as much of it as the file gives
    if (this.buffer.has(this.keepTs) && (this.fedIndex >= end || this.broken)) return;
    const ki = this.keyframeBefore(ti);
    if (this.needsRestart(ti, this.keepTs, ki) && !this.restartFor(ki)) return;
    this.feedRange(this.fedIndex + 1, end);
    if (end === this.samples.length - 1) this.drainAtEnd();
  }

  /** Start the run that shows the picture wanted now. A run that was started for this very picture and is over without it would
   *  end the same way: it is tried again after a while, not on the next turn. */
  private restartFor(ki: number): boolean {
    const { run, broken } = this;
    if (broken && Math.abs(this.keepTs - broken.picture) < AROUND) {
      if (broken.times >= MAX_FAILED_RUNS || ++broken.turns < RETRY_TURNS) {
        this.disposeDecoder(); // it does not hold the picture wanted now, and nothing more will be fed to it
        return false;
      }
    } else this.broken = null;
    if (run?.picture === this.keepTs && !run.came && ++run.turns < RETRY_TURNS) return false;
    if (!this.restartAt(ki)) return false;
    this.run = { picture: this.keepTs, came: false, turns: 0 };
    return true;
  }

  /** Once the stream's LAST sample is fed, drain the decoder. It holds the last frames back to put
   *  them in display order, and at the end of a stream nothing follows to push them out - so the
   *  final frames of every clip never drew in playback, and a clip of a frame or two drew nothing
   *  at all (UJ-034). frameAt drains for the same reason. Once per run: after a flush the decoder
   *  wants a keyframe, so the run is over and the next pump that needs a frame starts a new one. */
  private drainAtEnd(): void {
    const run = this.feedEpoch;
    if (this.drainedRun === run) return;
    this.drainedRun = run;
    void this.feeding.then(() => {
      if (run !== this.feedEpoch || !this.decoder) return; // superseded: a seek restarted the run
      return this.decoder.flush().then(
        () => {
          if (run === this.feedEpoch) this.runStart = -1;
        },
        () => undefined, // closed mid-drain by a seek or idle(); that run is gone anyway
      );
    });
  }

  /** Sync: the buffered frame with the greatest ts <= `tSec` (the one to display
   *  right now), or null if nothing at/behind the target is decoded yet. OWNED by
   *  this VideoSource — upload it, do NOT close it. */
  nearestFrame(tSec: number): VideoFrame | null {
    if (this.samples.length === 0) return null;
    const targetTs = this.toMicros(this.samples[this.targetIndex(tSec)].cts);
    let best: VideoFrame | null = null;
    let bestTs = -Infinity;
    for (const [ts, f] of this.buffer) {
      if (ts <= targetTs && ts > bestTs) {
        bestTs = ts;
        best = f;
      }
    }
    return best;
  }

  /** Release the decoder + buffered frames but keep the demuxed samples, so an
   *  off-screen clip stops using memory yet can re-pump instantly. No-op if idle. */
  idle(): void {
    this.run = null;
    this.broken = null;
    if (this.decoder || this.buffer.size) this.disposeDecoder();
  }

  private settle(req: Pending, frame: VideoFrame | null, endReached: boolean): void {
    if (this.pending !== req) return;
    this.pending = null;
    if (req.timer !== undefined) clearTimeout(req.timer);
    if (endReached) this.runStart = -1;
    req.resolve(frame);
  }

  private targetIndex(tSec: number): number {
    const targetCts = Math.max(0, tSec) * this.timescale + this.startCts;
    // Samples are in DECODE order — cts is non-monotonic with B-frames — so the greatest cts <= target is looked for in
    // the order they are shown.
    const { shown } = orderOf(this.samples);
    let from = 0;
    let to = shown.length;
    while (from < to) {
      const mid = (from + to) >> 1;
      if (this.samples[shown[mid]].cts <= targetCts) from = mid + 1;
      else to = mid;
    }
    return from > 0 ? shown[from - 1] : 0;
  }

  /** The keyframe a run that must show sample `ti` starts from: the last one before it in decode order that is not
   *  shown after it. In an open GOP (x265's at a scene cut: a CRA keyframe) the pictures decoded just after a keyframe
   *  but shown before it lead it, and refer to the GOP before; one of those is decoded from the keyframe before. */
  private keyframeBefore(ti: number): number {
    const { keyOf } = orderOf(this.samples);
    let ki = keyOf[ti];
    while (ki > 0 && this.samples[ki].cts > this.samples[ti].cts) ki = keyOf[ki - 1];
    return ki;
  }

  private makeDecoder(): VideoDecoder {
    const decoder: VideoDecoder = new VideoDecoder({
      output: (frame) => (this.decoder === decoder ? this.onOutput(frame) : frame.close()),
      error: () => {
        if (this.decoder !== decoder) return;
        this.onFailure?.("decoder_error");
        if (this.pending) this.settle(this.pending, null, false);
        this.disposeDecoder();
      },
    });
    return decoder;
  }

  private needsRestart(index: number, timestamp: number, keyframe: number): boolean {
    return (
      !this.decoder ||
      this.runStart < 0 ||
      index < this.runStart ||
      (!this.buffer.has(timestamp) && timestamp <= this.maxOutputTs) ||
      keyframe > this.requestedIndex + 1
    );
  }

  /** Begin a run at the keyframe `ki`. A decoder that runs already is emptied and goes on: closing it for another one would mean
   *  to wait until its memory is back. False when there is none, and no room for one now. */
  private restartAt(ki: number): boolean {
    this.feedEpoch += 1; // strand any read still in flight for the previous run
    this.closeFrames();
    if (this.decoder?.state === "closed") this.disposeDecoder();
    if (!this.decoder) {
      if (this.lease && !this.lease.mayStart()) return false;
      this.leased = true;
    }
    try {
      if (this.decoder) this.decoder.reset();
      else this.decoder = this.makeDecoder();
      this.decoder.configure(this.config as VideoDecoderConfig);
    } catch {
      this.countFailure();
      this.disposeDecoder();
      this.onFailure?.("decoder_error");
      return false;
    }
    this.lease?.started();
    this.decoderStarts += 1;
    this.runStart = ki;
    this.fedIndex = ki - 1;
    this.requestedIndex = ki - 1;
    this.maxOutputTs = -1;
    return true;
  }

  private countFailure(): void {
    this.broken = { picture: this.keepTs, times: (this.broken?.times ?? 0) + 1, turns: 0 };
    this.run = null; // it is over: the wait for the next one is the one above
  }

  /** The file did not give what `run` needs next, so it is over. What it was fed before may still hold the picture wanted now;
   *  without that one its decoder is closed, and its room is free. */
  private async failRun(run: number): Promise<void> {
    if (run === this.feedEpoch && this.decoder && this.fedIndex >= this.runStart)
      await this.decoder.flush().catch(() => undefined);
    if (run !== this.feedEpoch || !this.decoder) return; // a seek or idle() was faster
    this.countFailure();
    this.feedEpoch += 1; // what is still to be read for it is not
    this.runStart = -1;
    if (this.pending) this.settle(this.pending, this.buffer.get(this.pending.ts) ?? null, true);
    if (!this.buffer.has(this.keepTs)) this.disposeDecoder();
  }

  /** Fetch samples [from..to] and hand them to the decoder, in order. Serialised on one
   *  chain: two overlapping pumps must not interleave chunks into the decoder. The bytes
   *  are released as soon as they are queued — EncodedVideoChunk copies them. */
  private feedRange(from: number, to: number): void {
    from = Math.max(from, this.requestedIndex + 1);
    if (from > to) return;
    this.requestedIndex = to;
    const run = this.feedEpoch; // NOT bumped here: sequential feeds append to the same run
    // The pictures that lead the keyframe this run started from (shown before it, decoded after it: HEVC's RASL after
    // a CRA) refer to frames before that keyframe, which this decoder never saw. Chrome's decoder drops them; WebKit's
    // failed on them, and every seek into such a GOP started a decoder that failed again: the picture stood still on a
    // Mac (art-daddy/backlog#294). They are not needed: they are shown before anything this run was started to show.
    const key = this.runStart;
    const keyCts = key >= 0 ? this.samples[key].cts : -Infinity;
    this.feeding = this.feeding
      .then(async () => {
        if (run !== this.feedEpoch) return; // a restart/seek superseded this batch
        for (let i = from; i <= to;) {
          // Samples are contiguous in the file, so one read covers a span of them; readRange
          // already loops over the server's ~1 MB cap.
          let j = i;
          let bytes = this.samples[i].size;
          while (
            j + 1 <= to &&
            this.samples[j + 1].offset === this.samples[j].offset + this.samples[j].size &&
            bytes + this.samples[j + 1].size <= INDEX_CHUNK
          ) {
            j++;
            bytes += this.samples[j].size;
          }
          const start = this.samples[i].offset;
          const { bytes: buf } = await this.readRange(start, start + bytes - 1);
          if (run !== this.feedEpoch || !this.decoder) return;
          for (let k = i; k <= j; k++) {
            const s = this.samples[k];
            const at = s.offset - start;
            // short read: stop rather than decode garbage
            if (at + s.size > buf.length) throw new Error("the file ends inside a sample");
            if (k > key && s.cts < keyCts) {
              this.fedIndex = k;
              continue;
            }
            this.decoder.decode(
              new EncodedVideoChunk({
                type: s.isSync ? "key" : "delta",
                timestamp: this.toMicros(s.cts),
                duration: this.toMicros(s.duration),
                data: buf.subarray(at, at + s.size),
              }),
            );
            this.fedIndex = k;
          }
          i = j + 1;
        }
      })
      .catch(() => this.failRun(run));
  }

  private onOutput(frame: VideoFrame): void {
    this.outputs += 1;
    if (this.run?.picture === frame.timestamp) {
      this.run.came = true;
      this.broken = null;
    }
    if (frame.timestamp > this.maxOutputTs) this.maxOutputTs = frame.timestamp;
    if (frame.timestamp < this.keepTs && frame.timestamp !== this.pending?.ts) {
      frame.close();
      return;
    }
    this.buffer.get(frame.timestamp)?.close();
    this.buffer.set(frame.timestamp, frame);
    this.evict();
    if (this.pending && frame.timestamp === this.pending.ts)
      this.settle(this.pending, frame, false);
  }

  // Bound the buffer. PAST frames (ts < keepTs, already scrolled past) go first, then the one
  // that would be shown last; never the one on screen, and never the awaited pending frame.
  private evict(): void {
    while (this.buffer.size > OPEN_PICTURES) {
      let victim = -1;
      for (const ts of this.buffer.keys()) {
        if (ts === this.pending?.ts || ts === this.keepTs) continue;
        victim = ts < this.keepTs ? ts : Math.max(victim, ts);
        if (ts < this.keepTs) break;
      }
      if (victim < 0) break;
      this.buffer.get(victim)?.close();
      this.buffer.delete(victim);
    }
  }

  // Close every buffered frame strictly before the on-screen target (keepTs).
  // Called each pump so a forward run holds only the target + a small look-ahead,
  // keeping the count under the decoder's pool. The displayed frame is already
  // copied into its GL texture, so closing it here doesn't blank the canvas.
  private trimPast(): void {
    for (const [ts, f] of this.buffer) {
      if (ts < this.keepTs && ts !== this.pending?.ts) {
        f.close();
        this.buffer.delete(ts);
      }
    }
  }

  private closeFrames(): void {
    for (const f of this.buffer.values()) f.close();
    this.buffer.clear();
  }

  private disposeDecoder(): void {
    const { decoder } = this;
    this.decoder = null;
    this.feedEpoch += 1;
    this.runStart = -1;
    this.fedIndex = -1;
    this.closeFrames();
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        /* already closed */
      }
    }
    if (!this.leased) return;
    this.leased = false;
    this.lease?.stopped();
  }

  close(): void {
    if (this.pending) this.settle(this.pending, null, false);
    this.disposeDecoder();
    this.samples = [];
    this.config = null;
  }
}
