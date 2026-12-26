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
import type { WorkerWait } from "./firstPicture";
import {
  feedUntil,
  HeldBack,
  LOOKAHEAD,
  MOST_KEPT,
  REORDER_WINDOW,
  shownLater,
} from "./heldFrames";
import { type Orientation, UPRIGHT, displaySize, mp4Orientation } from "./orientation";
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

interface Pending {
  ts: number;
  resolve: (frame: VideoFrame | null) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const PUMP_MARGIN = 12; // samples fed past the target to flush the reorder buffer
export const INDEX_CHUNK = 1 << 20; // bytes per read while hunting the moov (Tauri caps a range at ~1 MB)
export const INDEX_BUDGET = 64 << 20; // give up looking for an index after this much; a file whose
// moov never appears is not decodable here anyway, and an unbounded hunt is the bug we are fixing
/** A part of the file that could not be read is asked for again after this long, then after twice as long each time. The
 *  draw loop asks 60 times a second: without a pause a drive that is gone would be asked as often. */
const READ_AGAIN_MS = 250;
const READ_AGAIN_MOST_MS = 8000;
/** So many reads in a row that failed are a failure to report: one is a hiccup that the next makes good. */
const READS_FAILED = 3;

/** The clock a file's pictures are shown by: its ticks a second, the tick of its first picture, and the one its last
 *  picture ends at. */
export interface PictureClock {
  timescale: number;
  start: number;
  end: number;
}

/** The clock of a file with these samples. */
export function clockOf(samples: readonly Sample[], timescale: number): PictureClock {
  const start = samples.reduce((m, s) => Math.min(m, s.cts), Infinity);
  // A muxer may leave the last sample's duration at 0; it still shows for a frame.
  const frameTicks = samples.find((s) => s.duration > 0)?.duration ?? 0;
  const end = samples.reduce(
    (m, s) => Math.max(m, s.cts + (s.duration > 0 ? s.duration : frameTicks)),
    -Infinity,
  );
  return { timescale, start, end };
}

/** `samples`, counted by `from`, each at its moment by the clock `to`. */
function onClock(samples: readonly Sample[], from: PictureClock, to: PictureClock): Sample[] {
  const rate = to.timescale / from.timescale;
  return samples.map((s) => ({
    ...s,
    cts: to.start + Math.round((s.cts - from.start) * rate),
    duration: Math.round(s.duration * rate),
  }));
}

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
  /** Where the picture ENDS, in the same source seconds as frameAt/pump: the end of the last frame
   *  shown. Past it the export draws nothing of this clip (its overlay passes the picture beneath
   *  once the stream ends), so the preview must not either (UJ-033). */
  end = 0;
  decoderStarts = 0; // diagnostic: number of decoder (re)configurations

  // Persistent decode state: one running decoder + a bounded frame buffer.
  private decoder: VideoDecoder | null = null;
  private buffer = new Map<number, VideoFrame>(); // timestamp(micros) -> frame, at most MOST_KEPT
  private fedIndex = -1; // last sample actually handed to the decoder
  private requestedIndex = -1; // last sample QUEUED for feeding; reads are async, so a pump
  // that scheduled from fedIndex would re-request the same span every frame
  private wantedEnd = -1; // last sample the playhead needs NOW: what is queued past it is not handed over
  private feeding: Promise<void> = Promise.resolve();
  private feedEpoch = 0; // bumped when a run ends, so in-flight reads drop their output
  /** Where the file could not be read last (a sample), when it is asked for again, and how many reads in a row that were.
   *  A read that works ends it. */
  private unread: { at: number; again: number; times: number } | null = null;
  private drainedRun = -1; // the feedEpoch whose run pump already drained at the stream's end
  private runStart = -1; // keyframe index the current run began at
  private pending: Pending | null = null;
  private maxOutputTs = -1; // highest presentation timestamp output in this run
  private keepTs = -1; // ts currently wanted on screen; everything before it is closed
  private askedAt = NaN; // the moment (seconds) last asked for, and the one keepTs is of
  private keptAt = NaN;
  private readonly held = new HeldBack(); // the pictures this file's decoder keeps back
  private readonly over = new AbortController(); // aborted by close(): what is still being read is for nobody

  /** `onFailure` hears what goes wrong later, long after any call that could have been given it: a decoder that stopped
   *  with an error, a part of the film that cannot be read. A file that cannot be opened, or was closed before it was, is
   *  the rejection of `whenReady()`, with a typed reason.
   *  `onUnreadable` hears a read of the frames that failed or came back short after that, for a caller with another file
   *  to go on with (a lighter copy, whose original is there).
   *  `clock` is the original's, for a lighter copy: its pictures are then shown at the original's own ticks, whatever the
   *  copy counts in, and end where the original's do. */
  constructor(
    private readonly url: string,
    private readonly onFailure?: (reason: PreviewFailure) => void,
    private readonly onUnreadable?: () => void,
    private readonly clock?: PictureClock,
  ) {
    this.ready = this.load();
    this.ready.catch(() => undefined); // no error by itself: whoever waits for it hears it
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  /** What a picture that is not there yet waits for (firstPicture.ts). Safari's decoder counts what it
   *  has been handed as begun, so there `decoder` is never the answer. */
  get waitsFor(): WorkerWait {
    if (!this.config) return "index";
    const given = this.fedIndex - this.runStart + 1;
    if (!this.decoder || given <= 0) return "read";
    if (this.maxOutputTs >= 0) return "this_frame";
    return this.decoder.decodeQueueSize >= given ? "decoder" : "first_frame";
  }

  /** How many pictures this file's decoder keeps back, as far as was learned. */
  get keptBack(): number {
    return this.held.count;
  }

  /** The picture the playhead is on, decoded or not: the timestamp it has. A closed decoder (a lighter copy that was
   *  refused, until the original takes over) knows only the moment it was closed at: after a move none is right. */
  get wants(): number {
    return this.over.signal.aborted && this.askedAt !== this.keptAt ? NaN : this.keepTs;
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
          this.over.signal.throwIfAborted(); // closed meanwhile: it does not come back to life
          this.config = config;
          const own = clockOf(samples, this.timescale);
          const clock = this.clock ?? own;
          this.samples = this.clock ? onClock(samples, own, clock) : samples;
          this.timescale = clock.timescale;
          this.startCts = clock.start;
          this.end = (clock.end - clock.start) / clock.timescale;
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
    return readRange(this.url, start, end, this.over.signal);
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
    if (this.needsRestart(ti, targetTs, ki)) {
      this.restartAt(ki);
    }
    return new Promise<VideoFrame | null>((resolve) => {
      const req: Pending = { ts: targetTs, resolve, timer: undefined };
      this.pending = req;
      const end = Math.min(ti + PUMP_MARGIN, this.samples.length - 1);
      this.wantedEnd = end;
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
    this.askedAt = tSec;
    if (!this.config || this.samples.length === 0) return;
    const ti = this.targetIndex(tSec);
    this.keepTs = this.toMicros(this.samples[ti].cts);
    this.keptAt = tSec;
    this.trimPast(); // free already-shown frames every tick so the decoder pool never fills
    const end = feedUntil(this.samples, ti, this.heldBack() + LOOKAHEAD);
    this.wantedEnd = end;
    if (this.buffer.has(this.keepTs) && this.fedIndex >= end) return; // target + lookahead ready
    const ki = this.keyframeBefore(ti);
    if (this.needsRestart(ti, this.keepTs, ki)) {
      this.restartAt(ki);
    }
    this.feedRange(this.fedIndex + 1, end);
    if (end === this.samples.length - 1) this.drainAtEnd();
  }

  /** How many pictures this file's decoder keeps back, after one more look at it: what went in and has not come out,
   *  once the decoder has taken everything it was handed. */
  private heldBack(): number {
    const { samples, decoder, fedIndex, runStart, held } = this;
    const busy = !decoder || decoder.decodeQueueSize > 0 || this.requestedIndex > fedIndex;
    if (busy || runStart < 0 || this.drainedRun === this.feedEpoch) return held.count;
    let inside = 0;
    let keyInside = false;
    for (let i = fedIndex; i >= runStart; i--) {
      const { cts, isSync } = samples[i];
      if (i > runStart && cts < samples[runStart].cts) continue; // leads the run's keyframe: never went in (feedRange)
      if (this.toMicros(cts) > this.maxOutputTs) {
        inside++;
        keyInside ||= isSync;
      } else if (fedIndex - i > REORDER_WINDOW) break;
    }
    held.look(this.feedEpoch, inside, keyInside);
    return held.count;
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
      if (this.fedIndex < this.samples.length - 1) {
        this.drainedRun = -1; // the playhead went back before the end was handed over: the run goes on
        return;
      }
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
    // Samples are in DECODE order — cts is non-monotonic with B-frames — so scan
    // all and pick the greatest cts <= target to display.
    let ti = 0;
    let best = -Infinity;
    for (let i = 0; i < this.samples.length; i++) {
      const c = this.samples[i].cts;
      if (c <= targetCts && c > best) {
        best = c;
        ti = i;
      }
    }
    return ti;
  }

  /** The keyframe a run that must show sample `ti` starts from: the last one before it in decode order that is not
   *  shown after it. In an open GOP (x265's at a scene cut: a CRA keyframe) the pictures decoded just after a keyframe
   *  but shown before it lead it, and refer to the GOP before; one of those is decoded from the keyframe before. */
  private keyframeBefore(ti: number): number {
    const cts = this.samples[ti].cts;
    let ki = ti;
    while (ki > 0 && !(this.samples[ki].isSync && this.samples[ki].cts <= cts)) ki--;
    return ki;
  }

  private ensureDecoder(): void {
    if (this.decoder) return;
    // What a decoder says after it was let go is not this run's: its picture is closed, or nobody would close it.
    const decoder: VideoDecoder = new VideoDecoder({
      output: (frame) => (this.decoder === decoder ? this.onOutput(frame) : frame.close()),
      error: () => {
        if (this.decoder !== decoder) return;
        this.onFailure?.("decoder_error");
        if (this.pending) this.settle(this.pending, null, false);
        this.disposeDecoder();
      },
    });
    this.decoder = decoder;
    decoder.configure(this.config as VideoDecoderConfig);
    this.decoderStarts += 1;
    this.runStart = -1;
    this.fedIndex = -1;
    this.requestedIndex = -1;
    this.maxOutputTs = -1;
  }

  /** Whether the run there is cannot show sample `index`: it started after it, has given it out and let it go, or is
   *  in another group. Or it was handed so much past it that its pictures would pile up behind this one: the playhead
   *  came back before the decoder got to them. A new run decodes a few pictures instead, and those are never decoded. */
  private needsRestart(index: number, timestamp: number, keyframe: number): boolean {
    return (
      !this.decoder ||
      this.runStart < 0 ||
      index < this.runStart ||
      (!this.buffer.has(timestamp) && timestamp <= this.maxOutputTs) ||
      keyframe > this.requestedIndex + 1 ||
      shownLater(this.samples, index, this.fedIndex) >= MOST_KEPT
    );
  }

  private restartAt(ki: number): void {
    this.disposeDecoder();
    this.ensureDecoder();
    this.runStart = ki;
    this.fedIndex = ki - 1;
    this.requestedIndex = ki - 1;
    this.maxOutputTs = -1;
  }

  /** Fetch samples [from..to] and hand them to the decoder, in order. Serialised on one
   *  chain: two overlapping pumps must not interleave chunks into the decoder. The bytes
   *  are released as soon as they are queued — EncodedVideoChunk copies them. */
  private feedRange(from: number, to: number): void {
    from = Math.max(from, this.requestedIndex + 1);
    if (from > to || (from === this.unread?.at && performance.now() < this.unread.again)) return;
    this.requestedIndex = to;
    const run = this.feedEpoch; // NOT bumped here: sequential feeds append to the same run
    // The pictures that lead the keyframe this run started from (shown before it, decoded after it: HEVC's RASL after
    // a CRA) refer to frames before that keyframe, which this decoder never saw. Chrome's decoder drops them; WebKit's
    // failed on them, and every seek into such a GOP started a decoder that failed again: the picture stood still on a
    // Mac (art-daddy/backlog#294). They are not needed: they are shown before anything this run was started to show.
    const key = this.runStart;
    const keyCts = key >= 0 ? this.samples[key].cts : -Infinity;
    // The playhead can go back while a read is under way. What it does not need any more is not handed over: a decoder
    // gives out all it was handed, and in a long group that is every picture up to where the playhead was.
    const last = (): number => Math.min(to, this.wantedEnd);
    this.feeding = this.feeding
      .then(async () => {
        // Superseded: a seek restarted the run, or the batch before this one was cut short.
        if (run !== this.feedEpoch || from !== this.fedIndex + 1) return;
        for (let i = from; i <= last();) {
          // Samples are contiguous in the file, so one read covers a span of them; readRange
          // already loops over the server's ~1 MB cap.
          let j = i;
          let bytes = this.samples[i].size;
          while (
            j + 1 <= last() &&
            this.samples[j + 1].offset === this.samples[j].offset + this.samples[j].size &&
            bytes + this.samples[j + 1].size <= INDEX_CHUNK
          ) {
            j++;
            bytes += this.samples[j].size;
          }
          const start = this.samples[i].offset;
          const read = await this.readRange(start, start + bytes - 1).catch(() => null);
          if (run !== this.feedEpoch || !this.decoder) return;
          if (!read) return this.readFailed(i);
          const buf = read.bytes;
          for (; i <= Math.min(j, last()); i++) {
            const s = this.samples[i];
            const at = s.offset - start;
            if (at + s.size > buf.length) return this.readFailed(i); // a short read: not half a picture
            this.unread = null;
            if (i > key && s.cts < keyCts) {
              this.fedIndex = i;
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
            this.fedIndex = i;
          }
        }
      })
      .catch(() => {
        if (run === this.feedEpoch && this.decoder) this.onUnreadable?.();
      })
      .then(() => {
        // Whatever cut it short, the rest is not on its way: it is asked for again when it is needed.
        if (run === this.feedEpoch && from <= this.fedIndex + 1 && this.fedIndex < to)
          this.requestedIndex = this.fedIndex;
      });
  }

  /** The file could not be read at sample `i`. It is read again there after a pause, and anywhere else at once. */
  private readFailed(i: number): void {
    const times = (this.unread?.times ?? 0) + 1;
    const pause = Math.min(READ_AGAIN_MS * 2 ** (times - 1), READ_AGAIN_MOST_MS);
    this.unread = { at: i, again: performance.now() + pause, times };
    if (times === 1) this.onUnreadable?.();
    if (times === READS_FAILED) this.onFailure?.("read_failed");
  }

  private onOutput(frame: VideoFrame): void {
    if (frame.timestamp > this.maxOutputTs) this.maxOutputTs = frame.timestamp;
    if (frame.timestamp < this.keepTs && frame.timestamp !== this.pending?.ts) {
      frame.close();
      return;
    }
    this.buffer.get(frame.timestamp)?.close();
    this.buffer.set(frame.timestamp, frame);
    if (this.buffer.size > MOST_KEPT) this.dropLast();
    if (this.pending && frame.timestamp === this.pending.ts)
      this.settle(this.pending, frame, false);
  }

  /** Close the open picture that is shown last. The one on screen is the first of them, so it stays; one that the playhead
   *  comes to after all is decoded again (needsRestart). What is fed keeps their number down before this has to. */
  private dropLast(): void {
    let last = -Infinity;
    for (const ts of this.buffer.keys()) if (ts > last && ts !== this.pending?.ts) last = ts;
    this.buffer.get(last)?.close();
    this.buffer.delete(last);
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

  private disposeDecoder(): void {
    if (this.decoder && this.decoder.state !== "closed") {
      try {
        this.decoder.close();
      } catch {
        /* already closed */
      }
    }
    this.decoder = null;
    for (const f of this.buffer.values()) f.close();
    this.buffer.clear();
    this.runStart = -1;
    this.fedIndex = -1;
    this.feedEpoch += 1; // strand any read still in flight for it
  }

  /** For good: nothing more is read or decoded, and every picture is closed. */
  close(): void {
    this.over.abort();
    if (this.pending) this.settle(this.pending, null, false);
    this.disposeDecoder();
    this.samples = [];
    this.config = null;
  }
}
