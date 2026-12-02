// Live-preview audio: decode + play every AUDIO-KIND clip, mixed + synced to the
// playhead via Web Audio. A video's own audio is split onto a dedicated audio
// clip when it's added, so we sound only audio clips (mirroring the renderer +
// other NLEs/Premiere) -- playing the video clip's embedded track too would DOUBLE it.
// The Rendered preview plays the exported mp4's own audio; the Live composite
// draws video frames only, so without this it is silent. Browser-only (Web Audio)
// -- excluded from unit coverage and guarded so it cleanly no-ops where
// AudioContext is unavailable (e.g. the happy-dom test environment).
import type { Animatable, Timeline } from "../timeline/model";
import { useProjectNotice } from "../store/projectNotice";
import { audibleTracks, clipPlays } from "../timeline/visibility";
import type { ProjectStoreAccess } from "../tools/store";
import { openWindowSound, previewRunner } from "./conformAudio";
import { displayName, overPreviewBudget, silentSoundNotice, tooLargeNotice } from "./mediaBudget";
import { peakOf } from "./meter";
import { type Pcm, type VoicePath, chunksFor, renderSpan, sourceFrame } from "./resample";
import { resolveSourceUrl } from "./resolve";
import { ChunkCache, type Extract, type WavReader } from "./wavChunks";

export { setPreviewAudioRunner } from "./conformAudio";

type AudioCtor = { new (): AudioContext };

/** Chunks read and kept across every clip, as the file holds them (16-bit): 24 of 10 s at 48 kHz
 *  stereo is about 46 MB, whatever the length of the clips on the timeline. */
const CACHED_CHUNKS = 24;
/** How much sound one piece of a clip holds. Pieces are built on the page's main thread, so a
 *  piece due within SOON_SEC of the clock holds at most that much and is built at once (all a
 *  restart builds); any later one holds at most SLICE_SEC and the pump builds one a task, so no
 *  task builds more than half a second of sound (QA of art-daddy/artdaddy#67: a restart built the
 *  next 10 s inside the frame that asked for it, 125 ms on a busy PC, and the picture held more). */
const SOON_SEC = 0.25;
const SLICE_SEC = 0.5;
/** Sound scheduled ahead of the clock, and chunks read ahead of it. */
const AHEAD_SEC = 2;
const PREFETCH_SEC = 8;
const PUMP_MS = 250;
/** A piece whose chunk arrives after its moment starts this far ahead of the clock instead: time to
 *  build it and still start it SAFE_LEAD_SEC ahead. */
const LATE_LEAD_SEC = 0.04;
/** Times a window's sound may fail to load in one session before it is left silent. */
const MAX_TRIES = 3;
/** How far ahead of the clock a piece's first frame must still be when start() is called. The
 *  browser renders ahead of the clock it reports (QA of #67 saw a start 12 ms ahead come out late),
 *  and a slow page can be held up between reading the clock and the call; a piece started late plays
 *  from its first frame over the next one. Frames nearer than this are not played. 20 ms is the lead
 *  a sound played whole has always had: no click in 661 restarts on a page four times slower. */
const SAFE_LEAD_SEC = 0.02;
/** How far ahead of the clock Play, or a restart, puts the playhead's sound: room to build its first
 *  piece and still start that SAFE_LEAD_SEC ahead on an ordinary PC. */
const PLAY_LEAD_SEC = 0.03;

/** The context time at which a source given to start() begins on context sample frame `frame`.
 *  Chrome starts a source on the frame `ceil(when * sampleRate)`, so `when * sampleRate` must not
 *  come out above the frame: a hair over it, from floating point, would start it one frame late
 *  and leave one frame of silence where its piece meets the one before. */
export function frameTime(frame: number, sampleRate: number): number {
  let t = frame / sampleRate;
  while (t * sampleRate > frame) t -= Math.max(Number.MIN_VALUE, t * Number.EPSILON);
  return t;
}

/** The sound a clip plays: a whole decoded file, played by one node; or a conformed window read a
 *  chunk at a time, played in pieces built at the context's rate (resample.ts), so a long clip is
 *  never held, or read, in one piece. */
type ClipSound = WholeSound | ChunkedSound;

class WholeSound {
  constructor(readonly buffer: AudioBuffer) {}
  get duration(): number {
    return this.buffer.duration;
  }
  get rate(): number {
    return this.buffer.sampleRate;
  }
}

class ChunkedSound {
  private readonly reading = new Set<number>();
  private readonly failed = new Set<number>();

  constructor(
    private readonly key: string,
    private readonly reader: WavReader,
    private readonly cache: ChunkCache<Int16Array>,
    private readonly arrived: () => void,
  ) {}

  get duration(): number {
    return this.reader.duration;
  }

  get rate(): number {
    return this.reader.format.rate;
  }

  get frames(): number {
    return this.reader.frames;
  }

  get channels(): number {
    return this.reader.format.channels;
  }

  get chunkFrames(): number {
    return this.reader.chunkFrames;
  }

  /** The samples of the chunk holding frame `f`, read with the frame after its end (the first of
   *  the next chunk), so a frame between the two is worked out from both; null while it is still
   *  being read (asking starts the read). */
  pcmAt(f: number): Pcm | null {
    const k = Math.floor(f / this.reader.chunkFrames);
    if (!(k >= 0 && k < this.reader.chunks)) return null;
    const id = `${this.key}#${k}`;
    const samples = this.cache.get(id);
    if (samples) return { start: k * this.reader.chunkFrames, samples };
    if (!this.reading.has(k) && !this.failed.has(k)) {
      this.reading.add(k);
      void this.reader
        .read(k, 1)
        .then((read) => {
          if (read.length >= this.channels) this.cache.set(id, read);
          else this.failed.add(k);
        })
        .catch(() => this.failed.add(k))
        .finally(() => {
          this.reading.delete(k);
          this.arrived();
        });
    }
    return null;
  }
}

/** A clip being played: its gains are let go once nothing more plays through them. */
interface Playing {
  /** The clip's volume envelope: everything it plays goes into it. */
  into: AudioNode;
  done: boolean;
  /** Pieces started and not yet ended. */
  live: number;
  release: () => void;
}

/** A clip whose sound is read in chunks, played in pieces a little ahead of the clock. The browser
 *  never resamples a piece: each is built at the context's rate (renderSpan) and plays from a whole
 *  context frame at playbackRate 1, which every engine plays as a straight copy. Its frame k sounds
 *  on context frame `origin + k` and is its sound at k * step frames past where it started, so a
 *  piece begins on exactly the frame after the one before it ended, with the next sample, whatever
 *  the context's rate, the clip's speed, or where playback started. */
interface Voice extends Playing {
  sound: ChunkedSound;
  path: VoicePath;
  /** The sound's frames per context frame: its rate times the clip's speed over the context's. */
  step: number;
  ctxRate: number;
  origin: number;
  /** Frames scheduled so far, and how many the clip plays in all. */
  k: number;
  total: number;
}

const isVoice = (v: Playing): v is Voice => "step" in v;

interface Scheduled {
  trackId: string;
  source: string;
  /** Which decoded sound this clip plays: the source alone when the whole file was decoded,
   *  the source PLUS its window when only that window was extracted. */
  key: string;
  /** Source second the decoded sound starts at — 0 for a whole-file decode, srcIn for a
   *  conformed window. Every offset below is in BUFFER time, so it subtracts this. */
  base: number;
  startSec: number; // timeline in-point (s)
  endSec: number; // timeline out-point (s)
  srcInSec: number; // in-point within the source (s)
  srcOutSec: number; // out-point within the source (s); <= srcIn = whole buffer
  volume: number; // constant gain
  /** Volume keyframes as [clip-relative SECONDS, gain], empty when the volume is constant. */
  volumeCurve: Array<[number, number]>;
  speed: number; // playback rate
  loop: boolean; // repeat the source window to fill the slot
  stretch: boolean; // time-fit the source window to the slot (pitch approx in preview)
  fadeInSec: number;
  fadeOutSec: number;
}

function sampleVolume(v: Animatable | undefined): number {
  if (typeof v === "number") return v;
  if (Array.isArray(v) && v.length) return Number(v[0]?.v) || 0;
  return 1;
}

/** Volume keyframes as [clip-relative seconds, gain]. Empty for a constant volume.
 *
 *  This used to be `sampleVolume` alone, which took key[0] and played the WHOLE clip at it: a
 *  "duck the music under the voice" curve was audible as a flat level, and the exporter ignored
 *  it outright. The curve is the property; sampling one point of it is not. */
function volumeCurve(v: Animatable | undefined, fps: number): Array<[number, number]> {
  if (!Array.isArray(v) || v.length < 2) return [];
  return v
    .map((k) => [(Number(k?.t) || 0) / fps, Number(k?.v) || 0] as [number, number])
    .sort((a, b) => a[0] - b[0]);
}

/** Linear interpolation of a `[seconds, gain]` curve at clip-relative `t`, holding the end
 *  values outside it — the same shape `sampleAnim` gives the exporter. */
function sampleCurve(curve: Array<[number, number]>, t: number): number {
  if (!curve.length) return 1;
  if (t <= curve[0][0]) return curve[0][1];
  const last = curve[curve.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 1; i < curve.length; i++) {
    const [t1, v1] = curve[i];
    if (t > t1) continue;
    const [t0, v0] = curve[i - 1];
    const span = t1 - t0;
    return span > 0 ? v0 + ((v1 - v0) * (t - t0)) / span : v1;
  }
  return last[1];
}

/** A metering tap: the point audio passes through, plus a stereo pair of analysers hanging off
 *  it. The analysers are a BRANCH, never in series — a meter that broke the audio path would be
 *  a bad trade for a picture of the audio path. */
interface Bus {
  input: GainNode;
  left: AnalyserNode;
  right: AnalyserNode;
}

export type StereoPeaks = [left: number, right: number];

/** The analyser pair `createMeterTap` hangs off a node. Exported so the real-browser audio lane
 *  can build the SAME graph against an OfflineAudioContext — a fake AudioContext cannot model
 *  channel counts, which is exactly how the mono bug below survived a green suite. */
export interface MeterTap {
  readonly left: AnalyserNode;
  readonly right: AnalyserNode;
}

/** Hang a stereo analyser pair off `input`. A splitter feeds one analyser per channel, so a
 *  hard-panned signal reads on the side it is actually on rather than as a mono average.
 *
 *  The `stereo` gain in front is load-bearing: a ChannelSplitter interprets its input as
 *  DISCRETE, so a mono source lights channel 0 and leaves channel 1 at silence — the right
 *  meter sat dead at 0% for every mono file, which is not what the user hears. Forcing an
 *  explicit 2-channel "speakers" input up-mixes mono to both sides first. */
export function createMeterTap(ctx: BaseAudioContext, input: AudioNode): MeterTap | null {
  try {
    const stereo = ctx.createGain();
    stereo.channelCount = 2;
    stereo.channelCountMode = "explicit";
    stereo.channelInterpretation = "speakers";
    const split = ctx.createChannelSplitter(2);
    const left = ctx.createAnalyser();
    const right = ctx.createAnalyser();
    // 2048 samples is ~43ms at 48k — comfortably longer than a 60Hz frame, so consecutive
    // reads OVERLAP and a transient cannot fall between two of them unseen.
    left.fftSize = 2048;
    right.fftSize = 2048;
    input.connect(stereo);
    stereo.connect(split);
    split.connect(left, 0);
    split.connect(right, 1);
    return { left, right };
  } catch {
    return null; // metering is never worth failing playback over
  }
}

/** Linear peak on each side over the analyser's most recent window. */
export function readTapPeaks(
  tap: MeterTap | null,
  scratch?: Float32Array<ArrayBuffer>,
): StereoPeaks {
  if (!tap?.left || !tap.right) return [0, 0];
  const buf = scratch ?? new Float32Array(new ArrayBuffer(tap.left.fftSize * 4));
  tap.left.getFloatTimeDomainData(buf);
  const l = peakOf(buf);
  tap.right.getFloatTimeDomainData(buf);
  return [l, peakOf(buf)];
}

/** The engine the meters read. StagePanel owns the instance and publishes it here rather than
 *  the meters constructing their own — a second PreviewAudio would mean a second AudioContext,
 *  a second output of the same clips, and meters measuring a graph nobody can hear. */
let current: PreviewAudio | null = null;
export function publishPreviewAudio(a: PreviewAudio | null): void {
  current = a;
}
export function previewAudio(): PreviewAudio | null {
  return current;
}

export class PreviewAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private masterBus: Bus | null = null;
  private readonly buses = new Map<string, Bus>();
  /** Reused across every read so metering at 60Hz allocates nothing. */
  private scratch: Float32Array<ArrayBuffer> | null = null;
  private readonly sounds = new Map<string, ClipSound | null>(); // null = in-flight / no audio
  /** Windows whose sound failed to load (not "no sound": a failure), by how many times. Each is
   *  tried again on the next load or Play, at most MAX_TRIES times in all, so a window that keeps
   *  failing never becomes an ffmpeg run per edit. A relink or a project switch starts it over. */
  private readonly failures = new Map<string, number>();
  /** Bumped when the decoded sounds are dropped, so a load still running from before cannot touch
   *  what came after. */
  private epoch = 0;
  private cache = new ChunkCache<Int16Array>(CACHED_CHUNKS);
  private nodes = new Set<AudioBufferSourceNode>();
  private voices: Playing[] = [];
  private pumping: ReturnType<typeof setInterval> | null = null;
  /** The pump's next run in a task of its own, while a slice is due (pumpSoon). */
  private soon: ReturnType<typeof setTimeout> | null = null;
  private clips: Scheduled[] = [];
  private store: ProjectStoreAccess | null = null;
  private project: string | null = null; // whose schedule `clips`/`sounds` belong to
  private playing = false;
  private fromSec = 0; // playhead when play() was called
  private startedAt = 0; // ctx.currentTime when play() was called

  setStore(store: ProjectStoreAccess | null | undefined): void {
    this.store = store ?? null;
  }

  /** Bind the engine to a project, dropping the previous one's schedule + decoded audio.
   *  Idempotent BY DESIGN: re-announcing the project that is already loaded must never
   *  throw its schedule away. StagePanel used to call the bare reset() from an effect
   *  declared after load(), so on every project open React ran load() then reset() and
   *  the user pressed play to silence. Keying the teardown on the project makes a stray
   *  or late reset a no-op instead of a bug. */
  setProject(id: string | null | undefined): void {
    const next = id ?? null;
    if (next === this.project) return;
    this.project = next;
    this.reset();
  }

  /** Rebuild the schedule from the timeline and decode any not-yet-seen sources. */
  load(timeline: Timeline | null): void {
    const fps = Number(timeline?.canvas?.fps) || 30;
    const clips: Scheduled[] = [];
    for (const tr of audibleTracks(timeline)) {
      for (const c of tr.clips ?? []) {
        // Sound ONLY audio-kind clips (mirrors the renderer + other NLEs/Premiere):
        // a video's audio is split onto its own audio clip on add, so playing the
        // video clip's embedded audio here would double it.
        if (c.kind !== "audio") continue;
        if (!clipPlays(c)) continue;
        const src = typeof c.media_ref === "string" ? c.media_ref : "";
        if (!src) continue;
        if (typeof c.timeline_in !== "number" || typeof c.timeline_out !== "number") continue;
        const speed = Number(c.speed) > 0 ? Number(c.speed) : 1;
        const srcIn = Number(c.source_in) || 0;
        // source_out is OPTIONAL for audio (model + validator); when absent/degenerate,
        // derive it from the timeline span AT THE CLIP'S SPEED — mirrors the exporter
        // (render.ts) + deriveSourceSpans (source_out = source_in + span*speed) so a
        // source-window-less clip plays its full duration at the right rate, not silence,
        // and preview matches export (no drift at non-1x speed).
        const rawSrcOut = Number(c.source_out);
        const srcOut =
          Number.isFinite(rawSrcOut) && rawSrcOut > srcIn
            ? rawSrcOut
            : srcIn + Math.max(0, c.timeline_out - c.timeline_in) * speed;
        clips.push({
          trackId: String(tr.id ?? ""),
          source: src,
          key: src, // rewritten to the window's key if this clip gets conformed
          base: 0,
          startSec: c.timeline_in / fps,
          endSec: c.timeline_out / fps,
          srcInSec: srcIn / fps,
          srcOutSec: srcOut / fps,
          volume: sampleVolume(c.volume),
          volumeCurve: volumeCurve(c.volume, fps),
          speed,
          loop: c.loop === true,
          stretch: c.stretch === true,
          fadeInSec: (Number(c.fade?.in) || 0) / fps,
          fadeOutSec: (Number(c.fade?.out) || 0) / fps,
        });
      }
    }
    this.clips = clips;
    void this.decode(clips);
  }

  private ctor(): AudioCtor | undefined {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    return g.AudioContext ?? g.webkitAudioContext;
  }

  private ensureCtx(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = this.ctor();
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
      this.masterBus = this.tap(this.ctx, this.master);
    } catch {
      this.ctx = null;
      this.master = null;
      this.masterBus = null;
    }
    return this.ctx;
  }

  /** Hang a tap off `input` and remember it as this bus's meter source. */
  private tap(ctx: AudioContext, input: GainNode): Bus | null {
    const t = createMeterTap(ctx, input);
    if (!t) return null;
    this.scratch ??= new Float32Array(new ArrayBuffer(t.left.fftSize * 4));
    return { input, left: t.left, right: t.right };
  }

  /** The bus a track's clips play through, created on first use. */
  private busFor(ctx: AudioContext, trackId: string): GainNode | null {
    if (!this.master) return null;
    const existing = this.buses.get(trackId);
    if (existing) return existing.input;
    let input: GainNode;
    try {
      input = ctx.createGain();
      input.connect(this.master);
    } catch {
      return this.master;
    }
    const bus = this.tap(ctx, input) ?? { input, left: null!, right: null! };
    this.buses.set(trackId, bus);
    return input;
  }

  private peaks(bus: Bus | null): StereoPeaks {
    if (!bus?.left || !bus.right) return [0, 0];
    return readTapPeaks(
      bus,
      (this.scratch ??= new Float32Array(new ArrayBuffer(bus.left.fftSize * 4))),
    );
  }

  /** Linear peak levels since the last read: the master, and every track that has sounded.
   *  Returns zeros when paused, so a stopped meter falls to silence instead of freezing. */
  levels(): { master: StereoPeaks; tracks: Record<string, StereoPeaks> } {
    if (!this.playing) return { master: [0, 0], tracks: {} };
    const tracks: Record<string, StereoPeaks> = {};
    for (const [id, bus] of this.buses) tracks[id] = this.peaks(bus);
    return { master: this.peaks(this.masterBus), tracks };
  }

  /** Decode what each clip needs. Preview audio is bounded by the clip's WINDOW, not the
   *  source file: ffmpeg extracts just that span (see conformAudio), and the extract is read a
   *  chunk at a time as playback reaches it (see wavChunks), never whole. Without an ffmpeg (the
   *  web build) it falls back to decoding the source whole, which is why the size ceiling still
   *  guards that path. */
  private async decode(clips: Scheduled[]): Promise<void> {
    if (!this.store || clips.length === 0) return;
    const ctx = this.ensureCtx();
    if (!ctx) return;
    const runner = await previewRunner();
    // One decode per distinct window, not per clip: two clips on the same span share a sound.
    const wanted = new Map<string, Scheduled[]>();
    for (const c of clips) {
      const key = runner
        ? `${c.source}|${c.srcInSec.toFixed(3)}|${c.srcOutSec.toFixed(3)}`
        : c.source;
      c.key = key;
      c.base = runner ? Math.max(0, c.srcInSec) : 0;
      (wanted.get(key) ?? wanted.set(key, []).get(key)!).push(c);
    }
    const epoch = this.epoch;
    await Promise.all(
      [...wanted].map(async ([key, group]) => {
        if (this.sounds.has(key)) return; // decoded or already in-flight
        if ((this.failures.get(key) ?? 0) >= MAX_TRIES) return; // failed every time: left alone
        this.sounds.set(key, null);
        const c = group[0];
        try {
          let sound: ClipSound | null;
          if (runner) {
            // Waits for a conform another reader started, and opens only a whole extract.
            let extract: Extract | null;
            try {
              extract = await openWindowSound(
                { store: this.store!, runner },
                c.source,
                c.srcInSec,
                c.srcOutSec,
              );
            } catch {
              // The run, its rename or the read failed, or the run hung: not "no sound". Forget it,
              // so the next load or Play tries again rather than the clip staying silent for the
              // session (art-daddy/backlog#146).
              if (epoch === this.epoch && this.sounds.get(key) === null) {
                this.sounds.delete(key);
                this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
              }
              return;
            }
            if (!extract) return; // no audio in that span — legitimately silent
            if (extract.kind === "refused") {
              const abs = await this.store?.resolveRef?.(c.source).catch(() => null);
              useProjectNotice
                .getState()
                .notify(silentSoundNotice(displayName(abs, c.source), extract.size));
              return;
            }
            sound =
              extract.kind === "chunks"
                ? new ChunkedSound(key, extract.reader, this.cache, () => this.pump())
                : new WholeSound(await ctx.decodeAudioData(extract.bytes));
          } else {
            if (await this.tooBigToDecode(c.source)) return;
            const url = await resolveSourceUrl(this.store!, c.source);
            if (!url) return;
            const bytes = await (await fetch(url)).arrayBuffer();
            sound = new WholeSound(await ctx.decodeAudioData(bytes));
          }
          // Only keep it if the slot is still present — reset() (project switch)
          // deletes it, which is how we drop a stale in-flight decode.
          if (this.sounds.has(key)) this.sounds.set(key, sound);
        } catch {
          /* video with no audio track / undecodable — stays null and is skipped */
        }
      }),
    );
    if (this.playing) this.reschedule(); // late-decoded audio joins in-progress playback
  }

  /** Only reachable without an ffmpeg to conform with (the web build): there the source is
   *  still pulled in whole, so an oversized one would be an out-of-memory crash. Answered
   *  from a stat, never by reading the file. */
  private async tooBigToDecode(src: string): Promise<boolean> {
    const abs = await this.store?.resolveRef?.(src).catch(() => null);
    const size = abs ? await this.store?.byteSize?.(abs).catch(() => null) : null;
    if (!overPreviewBudget(size)) return false;
    useProjectNotice.getState().notify(tooLargeNotice(displayName(abs, src), size as number));
    return true;
  }

  /** Ensure the context is live + resumed. Call inside the Play click so the
   *  browser's autoplay policy lets audio start. */
  prime(): void {
    const ctx = this.ensureCtx();
    void ctx?.resume?.();
  }

  /** Start playback from `fromSec` (the playhead). A window whose sound failed to load is tried
   *  again here, as on the next load. */
  play(fromSec: number): void {
    if (this.clips.some((c) => !this.sounds.has(c.key))) void this.decode(this.clips);
    this.start(fromSec);
  }

  private start(fromSec: number): void {
    const ctx = this.ensureCtx();
    if (!ctx || !this.master) {
      console.log("[audio] play: no ctx/master");
      return;
    }
    void ctx.resume?.();
    this.stopNodes();
    this.playing = true;
    this.fromSec = fromSec;
    this.startedAt = ctx.currentTime + PLAY_LEAD_SEC; // every source schedules in the future
    // Every clip's first piece is started here; what follows is built by the pump, a slice a task,
    // after the frame that asked for sound: a restart happens inside a frame of the stage.
    for (const c of this.clips) this.scheduleClip(ctx, c, fromSec, this.startedAt);
    if (this.voices.some((v) => !v.done)) {
      this.pumpSoon();
      if (!this.pumping) this.pumping = setInterval(() => this.pump(), PUMP_MS);
    }
  }

  pause(): void {
    this.playing = false;
    this.stopNodes();
  }

  /** Resync to a new playhead mid-playback (e.g. a scrub while playing). No-op when paused. */
  seek(toSec: number): void {
    if (this.playing) this.start(toSec);
  }

  dispose(): void {
    this.stopNodes();
    this.playing = false;
    try {
      void this.ctx?.close?.();
    } catch {
      /* ignore */
    }
    this.ctx = null;
    this.master = null;
    this.masterBus = null;
    this.buses.clear();
    this.scratch = null;
    this.sounds.clear();
    this.failures.clear();
    this.epoch += 1;
    this.cache = new ChunkCache<Int16Array>(CACHED_CHUNKS);
    this.clips = [];
    this.project = null; // a disposed engine holds no project, so a rebind reloads
  }

  /** Forget the windows that decoded to nothing, so the next load() tries them again: a file
   *  relinked since was offline when they were tried. Decoded audio is kept. */
  forgetUnresolved(): void {
    for (const [key, sound] of this.sounds) if (sound === null) this.sounds.delete(key);
    this.failures.clear();
  }

  /** Drop the schedule + decoded audio; keep the context. Prefer setProject() for a
   *  project switch — it only tears down when the project actually changed. */
  reset(): void {
    this.stopNodes();
    this.playing = false;
    this.sounds.clear();
    this.failures.clear();
    this.epoch += 1;
    // A chunk still being read for the project that went away lands in the old cache, unseen.
    this.cache = new ChunkCache<Int16Array>(CACHED_CHUNKS);
    this.clips = [];
    // Track ids belong to the project that just went away; keeping their buses would leave
    // meters reading against lanes that no longer exist.
    for (const bus of this.buses.values()) {
      try {
        bus.input.disconnect();
      } catch {
        /* already gone */
      }
    }
    this.buses.clear();
  }

  private reschedule(): void {
    if (!this.ctx) return;
    const now = this.fromSec + (this.ctx.currentTime - this.startedAt);
    this.start(Math.max(0, now));
  }

  private scheduleClip(ctx: AudioContext, c: Scheduled, fromSec: number, t0: number): void {
    if (c.endSec <= fromSec) return; // already finished before the playhead
    const sound = this.sounds.get(c.key);
    if (!sound || !this.master) return; // not decoded yet / no audio track
    const clipFrom = Math.max(c.startSec, fromSec);
    const when = t0 + (clipFrom - fromSec); // ctx time this clip should sound
    const wallDur = c.endSec - clipFrom; // seconds it occupies on the timeline
    if (wallDur <= 0) return;
    const into = clipFrom - c.startSec; // timeline seconds already elapsed in the clip

    // Source window within the decoded sound, in BUFFER time: a conformed extract starts at
    // the clip's source in-point, so `base` shifts both edges back to it (0 when whole-file).
    const srcIn = Math.max(0, c.srcInSec - c.base);
    const srcOut =
      c.srcOutSec > c.srcInSec ? Math.min(c.srcOutSec - c.base, sound.duration) : sound.duration;
    const srcSpan = Math.max(0, srcOut - srcIn);

    let offset: number;
    let rate: number;
    let startDur: number | undefined; // source secs to play; undefined = loop until the slot ends
    let looped = false;
    if (c.loop && srcSpan > 1e-4) {
      // Repeat the source window to fill the slot.
      rate = c.speed;
      offset = srcIn + ((((into * rate) % srcSpan) + srcSpan) % srcSpan);
      looped = true;
    } else if (c.stretch && srcSpan > 1e-4) {
      // Time-fit the window to the slot. playbackRate shifts pitch in preview
      // (export uses pitch-preserving atempo); timing/sync is what matters here.
      rate = srcSpan / (c.endSec - c.startSec);
      offset = srcIn + into * rate;
      startDur = wallDur * rate; // consumes exactly up to srcOut
    } else {
      // Play the source once at `speed`, clamped to what's left of the sound.
      rate = c.speed;
      offset = srcIn + into * c.speed;
      if (offset >= sound.duration) return;
      startDur = Math.min(wallDur * c.speed, sound.duration - offset);
      if (startDur <= 0) return;
    }

    // Two gains, in graph order: the volume ENVELOPE then the fade ramps. Interleaving both
    // onto one AudioParam means two independent schedules fighting over the same automation
    // timeline; separate nodes multiply, which is what the exporter's `volume` then `afade`
    // chain does too.
    const envGain = ctx.createGain();
    const gain = ctx.createGain();
    // When the clip stops sounding: a loop runs until the slot ends; the rest after
    // startDur (source secs) at their rate.
    const audibleEnd = looped ? when + wallDur : when + (startDur as number) / rate;
    const vol = c.volume;
    if (c.volumeCurve.length) {
      // Keyframe times are clip-relative, but playback can start mid-clip (scrubbing), so the
      // schedule is anchored to the clip's own start and past keys are skipped after seeding
      // the level the curve is already at.
      const clipStartCtxTime = when - (clipFrom - c.startSec) / rate;
      envGain.gain.setValueAtTime(sampleCurve(c.volumeCurve, clipFrom - c.startSec), when);
      for (const [tSec, v] of c.volumeCurve) {
        const at = clipStartCtxTime + tSec / rate;
        if (at <= when) continue;
        envGain.gain.linearRampToValueAtTime(v, at);
      }
    } else {
      envGain.gain.setValueAtTime(vol, when);
    }
    // Micro-fade clip edges (declick): a hard cut mid-waveform pops. Ramp a few
    // ms at head/tail; a real user fade (longer) supersedes it.
    const dur = audibleEnd - when;
    const declick = Math.min(0.005, dur / 2);
    // Fade in only at the clip head — scrubbing INTO a clip lands mid-waveform
    // deliberately and shouldn't fade.
    const fin = clipFrom === c.startSec ? Math.max(c.fadeInSec, declick) : 0;
    if (fin > 0) {
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(1, when + Math.min(fin, dur));
    } else {
      gain.gain.setValueAtTime(1, when);
    }
    const fout = Math.max(c.fadeOutSec, declick);
    if (fout > 0 && fout < dur) {
      gain.gain.setValueAtTime(1, audibleEnd - fout);
      gain.gain.linearRampToValueAtTime(0, audibleEnd);
    }
    envGain.connect(gain).connect(this.busFor(ctx, c.trackId) ?? this.master);
    // From here on in whole frames: the playhead's position rounds to the nearest frame of the
    // sound, and the clip's first frame sounds on a whole context frame.
    const fs = sound.rate;
    const first = Math.round(offset * fs);
    const span = looped ? null : Math.round((startDur as number) * fs);
    const origin = Math.ceil(when * ctx.sampleRate - 1e-6);
    const playing: Playing = {
      into: envGain,
      done: false,
      live: 0,
      release: () => {
        try {
          envGain.disconnect();
          gain.disconnect();
        } catch {
          /* already torn down */
        }
      },
    };
    this.voices.push(playing);
    if (sound instanceof WholeSound) {
      this.startWhole(ctx, playing, sound, { origin, first, span, rate, srcIn, srcOut, wallDur });
      return;
    }
    const step = (fs * rate) / ctx.sampleRate;
    const voice: Voice = Object.assign(playing, {
      sound,
      step,
      ctxRate: ctx.sampleRate,
      origin,
      k: 0,
      // A loop fills its slot; the rest play their span.
      total: Math.round(span === null ? wallDur * ctx.sampleRate : span / step),
      path: {
        first,
        frames: sound.frames,
        until: span === null ? Math.round(srcOut * fs) : first + span,
        loopFrom: looped ? Math.round(srcIn * fs) : null,
      },
    });
    this.pumpVoice(ctx, voice, SOON_SEC, Infinity);
  }

  /** A sound decoded whole plays as one node, the browser keeping its own pace through it: no
   *  piece meets another there. A loop repeats its window until the slot ends. */
  private startWhole(
    ctx: AudioContext,
    p: Playing,
    sound: WholeSound,
    at: {
      origin: number;
      first: number;
      span: number | null;
      rate: number;
      srcIn: number;
      srcOut: number;
      wallDur: number;
    },
  ): void {
    const fs = sound.rate;
    const fps = fs * at.rate;
    const timeOf = (played: number): number =>
      frameTime(at.origin + (played * ctx.sampleRate) / fps, ctx.sampleRate);
    const frames = at.span === null ? Infinity : Math.min(sound.buffer.length - at.first, at.span);
    if (!(frames > 0)) {
      this.finish(p);
      return;
    }
    const node = ctx.createBufferSource();
    node.buffer = sound.buffer;
    node.playbackRate.value = at.rate;
    node.connect(p.into);
    try {
      if (at.span !== null) node.start(timeOf(0), at.first / fs, frames / fs);
      else {
        node.loop = true;
        node.loopStart = Math.round(at.srcIn * fs) / fs;
        node.loopEnd = Math.round(at.srcOut * fs) / fs;
        node.start(timeOf(0), at.first / fs);
      }
    } catch {
      this.finish(p);
      return;
    }
    if (at.span === null) {
      try {
        node.stop(timeOf(Math.round(at.wallDur * fps)));
      } catch {
        /* ignore */
      }
    }
    this.track(p, node);
    this.finish(p);
  }

  /** Schedule what is due on every playing clip and read ahead what will be. Runs on a timer
   *  while anything plays, as soon as a chunk arrives, and again in a task of its own while a
   *  slice is due. What is due soon on any clip is built and started first, at once; then one
   *  slice of what follows, for the clip whose sound runs out first. */
  private pump(): void {
    const ctx = this.ctx;
    if (!ctx || !this.playing) return;
    const live = this.voices.filter((v): v is Voice => !v.done && isVoice(v));
    for (const v of live) this.pumpVoice(ctx, v, SOON_SEC, Infinity);
    const next = (v: Voice): number => frameTime(v.origin + v.k, v.ctxRate);
    let builds = 1;
    let started = 0;
    for (const v of live.filter((x) => !x.done).sort((a, b) => next(a) - next(b))) {
      if (builds <= 0) break;
      const did = this.pumpVoice(ctx, v, AHEAD_SEC, builds);
      builds -= did.built;
      started += did.started;
    }
    // A slice was started and there may be more due: the next one in a task of its own. (One built
    // too slowly and dropped waits for the timer, so a machine that cannot keep up never spins.)
    if (builds <= 0 && started > 0) this.pumpSoon();
    this.voices = this.voices.filter((v) => !v.done || v.live > 0);
    if (!this.voices.some((v) => !v.done) && this.pumping) {
      clearInterval(this.pumping);
      this.pumping = null;
    }
  }

  /** Pump again soon, in a task of its own, never inside the frame or task that asked for sound. */
  private pumpSoon(): void {
    if (this.soon !== null) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      this.pump();
    }, 0);
  }

  /** Start the pieces of `v` due within `horizon` seconds, building at most `builds` of them, then
   *  ask for the chunks it will read next. The clock is read again for every piece: building one
   *  takes time. Says how many pieces it built, and how many of them it started. */
  private pumpVoice(
    ctx: AudioContext,
    v: Voice,
    horizon: number,
    builds: number,
  ): { built: number; started: number } {
    let built = 0;
    let started = 0;
    let dropped = 0;
    while (!v.done && built < builds) {
      if (v.k >= v.total) {
        this.finish(v);
        break;
      }
      const now = ctx.currentTime;
      const when = frameTime(v.origin + v.k, v.ctxRate);
      if (when >= now + horizon) break;
      // Too near to start on (its chunk came late, or it was built too slowly): move on with the
      // clock, a whole number of frames, so the clip keeps time with the picture instead of
      // playing behind it.
      if (when < now + SAFE_LEAD_SEC) {
        v.k = Math.min(v.total, v.k + Math.ceil((now + LATE_LEAD_SEC - when) * v.ctxRate));
        continue;
      }
      const most = Math.ceil((when < now + SOON_SEC ? SOON_SEC : SLICE_SEC) * v.ctxRate);
      const buffer = this.piece(ctx, v, most);
      if (!buffer) return { built, started }; // still being read: the pump comes back when it arrives
      built++;
      // Nothing of it was still far enough ahead to start: once, the clock decides again; twice,
      // and the next pump tries again rather than spin here.
      if (this.launch(ctx, v, buffer)) started++;
      else if (++dropped > 1) break;
    }
    if (v.done) return { built, started };
    const ahead = Math.min(
      v.total,
      Math.ceil((ctx.currentTime + PREFETCH_SEC) * v.ctxRate) - v.origin,
    );
    const each = v.sound.chunkFrames;
    for (const c of chunksFor(v.path, v.step, v.k, ahead, each)) v.sound.pcmAt(c * each);
    return { built, started };
  }

  /** Start `buffer`, the frames of `v` from its frame `k` on, on context frame `origin + k`. The
   *  clock is read at the last moment: frames nearer than SAFE_LEAD_SEC are not played (it starts
   *  from its first frame still that far ahead), so no piece is ever started late (QA of #67: a
   *  piece started late plays from its first frame over the next one). One started this near its
   *  moment also stops on the frame the next one starts on, so that if the browser still starts it
   *  late, it cannot play over the next. False when nothing of it was still far enough ahead. */
  private launch(ctx: AudioContext, v: Voice, buffer: AudioBuffer): boolean {
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(v.into);
    const first = v.origin + v.k;
    v.k += buffer.length;
    const now = ctx.currentTime;
    const skip = Math.max(0, Math.ceil((now + SAFE_LEAD_SEC) * v.ctxRate) - first);
    if (skip >= buffer.length) {
      node.disconnect();
      return false;
    }
    try {
      if (skip === 0) node.start(frameTime(first, v.ctxRate));
      else node.start(frameTime(first + skip, v.ctxRate), skip / v.ctxRate);
    } catch {
      node.disconnect();
      return false;
    }
    if (frameTime(first, v.ctxRate) < now + SOON_SEC) {
      try {
        node.stop(frameTime(first + buffer.length, v.ctxRate));
      } catch {
        /* it ends with its buffer all the same */
      }
    }
    this.track(v, node);
    return true;
  }

  /** The next piece of `v`, from its frame `k`, at the context's rate: as many frames as have been
   *  read, up to `most`; null while the first of them is still being read. */
  private piece(ctx: AudioContext, v: Voice, most: number): AudioBuffer | null {
    if (!v.sound.pcmAt(sourceFrame(v.path, Math.floor(v.k * v.step)))) return null;
    const ch = v.sound.channels;
    const n = Math.min(most, v.total - v.k);
    const buffer = ctx.createBuffer(ch, n, v.ctxRate);
    const out = Array.from({ length: ch }, (_, c) => buffer.getChannelData(c));
    const got = renderSpan((f) => v.sound.pcmAt(f), v.path, ch, v.step, v.k, n, out);
    if (got === n) return buffer;
    if (got === 0) return null;
    // It ends at the first frame not read yet, and the next piece starts there. What was built is
    // copied, not built again.
    const part = ctx.createBuffer(ch, got, v.ctxRate);
    for (let c = 0; c < ch; c++) part.getChannelData(c).set(out[c].subarray(0, got));
    return part;
  }

  private finish(v: Playing): void {
    v.done = true;
    if (v.live === 0) v.release();
  }

  /** Count `node` as playing for `v` until it ends; then let it go, and `v`'s gains once `v` is
   *  done and nothing of it plays. */
  private track(v: Playing, node: AudioBufferSourceNode): void {
    v.live++;
    this.nodes.add(node);
    node.onended = () => {
      this.nodes.delete(node);
      try {
        node.disconnect();
      } catch {
        /* already torn down */
      }
      if (--v.live === 0 && v.done) v.release();
    };
  }

  private stopNodes(): void {
    for (const n of this.nodes) {
      try {
        n.onended = null;
        n.stop();
        n.disconnect();
      } catch {
        /* already stopped */
      }
    }
    this.nodes.clear();
    for (const v of this.voices) v.release();
    this.voices = [];
    if (this.pumping) {
      clearInterval(this.pumping);
      this.pumping = null;
    }
    if (this.soon !== null) {
      clearTimeout(this.soon);
      this.soon = null;
    }
  }
}
