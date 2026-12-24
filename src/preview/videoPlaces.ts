// Which decoder shows which place of a video file.
//
// A decoder runs forward through its file from a keyframe. The preview kept one for each FILE and asked it for every layer's
// picture in turn, so two layers that show two places of one recording restarted it for each other on every turn of the draw
// loop: 16 layers of 3 recordings made about 700 decoders a second, and the web view went to 53 GB (art-daddy/backlog#500).
// Here a running decoder serves one place in its file and is never restarted for another layer's sake. Layers that show the
// same picture of a file share one.
//
// Every decoder asks for its room before it is made (previewMemory.ts). When there is not room for all of them, the largest
// layers play and the others keep their last picture. A layer that shows nothing of its own clip yet, as after a cut, has a turn
// before the others, and once for a while before the largest too. While the playhead stands still they all take turns, until
// each shows its own. No layer is ever drawn with the picture of another place: until it has its own it shows the file's poster.
import {
  CLOSING_TURNS,
  decoderBytes,
  drawnSize,
  textureBytes,
  type Size,
} from "./previewBudget";
import type { PreviewMemory, Weight } from "./previewMemory";
import type { Layer } from "./scene";
import type { DecoderLease, VideoSource } from "./videoSource";

/** A place moved by no more than this, in seconds, is still the same layer's: it played on, or was nudged. */
const NEAR_S = 0.5;
/** Turns a place nobody asks for keeps its decoder beside the others of its file. Two layers less than one picture apart ask
 *  for two places on one turn and for one on the next. */
const LINGER_TURNS = 30;
/** Turns the playhead has to stand still before a layer that shows its picture gives its room to one that does not. */
const SETTLED_TURNS = 8;
/** Turns without anything from its decoder after which a layer lets the others go first: its picture may never come. The turn
 *  that a layer without a picture of its own has before the largest one is no longer than that either. */
const STUCK_TURNS = 120;
/** Turns a layer may still show its picture from before a jump of its time, about a second. */
const LEFT_OVER_TURNS = 60;
/** Decoders started for one picture after which the preview no longer counts as behind for it: none of them gave it. */
const GIVEN_UP = 3;
/** How much larger another layer must be to take the room of one that plays: two of about one size do not swap for ever. */
const HOLDER = 1.5;

interface Place {
  /** The key of its texture. The file's own key is its poster's. */
  readonly key: string;
  readonly video: VideoSource;
  /** What was asked of it last: a time in the file, for the layer at this height, on this turn. */
  time: number;
  z: number;
  askedOn: number;
  /** Decoders started for the time asked for now, while its picture has not come. */
  starts: number;
  /** The picture in its texture, by its time; null when it has none, NaN when it is from a file that was replaced. */
  shown: number | null;
  /** The turn on which the time asked for jumped, or another layer took it over, as long as its picture is from before that. */
  behindSince: number | null;
  /** The turn on which it has had its turn before the largest layer. */
  turnEnds: number | null;
  /** The texture its layers were drawn with last. */
  drawnWith: string | null;
  /** Turns it had room for a decoder and nothing came of it, and what had come by then. */
  waited: number;
  outputs: number;
}

interface Film {
  readonly source: string;
  readonly places: Place[];
  /** Places it has had so far: each gets a texture key of its own. */
  count: number;
  /** Whether its first picture has been told of. */
  told: boolean;
}

interface Want {
  film: Film;
  place: Place;
  layers: Layer[];
  time: number;
  /** Whether there is room for its decoder now. */
  seated: boolean;
  /** Whether there is, when all the others rest. */
  fits: boolean;
  /** Whether the preview counts as behind while its picture is missing and the project plays. */
  awaited: boolean;
}

export class VideoPlaces {
  private readonly films = new Map<string, Film>();
  private turnNo = 0;
  private lastTime = NaN;
  private stillFor = 0;
  private wants: Want[] = [];
  /** A file on the canvas cannot be read yet. */
  private missing = false;

  constructor(
    private readonly memory: PreviewMemory,
    private readonly tell: {
      /** The first picture of a file is on the canvas. */
      firstFrame(source: string): void;
      /** Whether the file cannot be shown at all: nothing waits for it. */
      failed(source: string): boolean;
    },
  ) {}

  /** The file as `open` reads it: its own reader is the first place's. One that was there under this name is closed, and its
   *  picture stays on the canvas until the new one has its own. */
  add(source: string, open: (lease: DecoderLease) => VideoSource): VideoSource {
    const old = this.films.get(source);
    const before = old?.places.find(({ shown }) => shown !== null);
    if (old) for (const place of [...old.places]) this.closePlace(old, place, place === before);
    const film: Film = { source, places: [], count: old?.count ?? 0, told: false };
    this.films.set(source, film);
    return this.open(film, open, before).video;
  }

  reader(source: string): VideoSource | undefined {
    return this.films.get(source)?.places[0].video;
  }

  remove(source: string): void {
    const film = this.films.get(source);
    if (!film) return;
    for (const place of [...film.places]) this.closePlace(film, place);
    this.films.delete(source);
  }

  closeAll(): void {
    for (const { places } of this.films.values()) for (const { video } of places) video.close();
    this.films.clear();
  }

  /** Whether the canvas shows a decoded picture of the file. */
  hasPicture(source: string): boolean {
    return this.films.get(source)?.places.some(({ shown }) => shown !== null) ?? false;
  }

  /** The texture `key` went to make room. */
  dropped(key: string): void {
    for (const { places } of this.films.values())
      for (const place of places) if (place.key === key) place.shown = null;
  }

  /** The draw loop has turned. */
  turn(): void {
    this.turnNo += 1;
    this.stillFor += 1;
  }

  /** Find each of the scene's video layers a place in its file. The textures they may be drawn with, whether they are there yet
   *  or not, and how large. */
  arrange(layers: readonly Layer[], time: number): Map<string, Size> {
    if (time !== this.lastTime) this.stillFor = 0;
    this.lastTime = time;
    this.wants = [];
    this.missing = false;
    const drawn = new Map<string, Layer[]>();
    for (const [source, own] of bySource(layers)) {
      const film = this.films.get(source);
      const wants = film ? this.assign(film, own) : [];
      this.wants.push(...wants);
      const rest = own.filter((layer) => !wants.some((want) => want.layers.includes(layer)));
      if (!rest.length) continue;
      drawn.set(source, rest); // its poster
      if (!this.tell.failed(source)) this.missing = true;
    }
    for (const { film, place, layers: own } of this.wants) {
      drawn.set(place.key, own);
      // In time for when its picture from before a jump may no longer be shown.
      if (this.needsPoster(place, LEFT_OVER_TURNS / 2))
        drawn.set(film.source, [...(drawn.get(film.source) ?? []), ...own]);
    }
    return new Map([...drawn].map(([key, own]) => [key, drawnSize(own)]));
  }

  /** Bring those layers to their pictures, as far as they have been decoded, and name the texture that has each. */
  show(canvas: Size): { changed: boolean; starving: boolean } {
    const { wants } = this;
    const still = this.stillFor >= SETTLED_TURNS;
    let changed = false;
    let starving = this.missing;
    for (const want of wants) this.ask(want);
    this.seat(wants, canvas);
    for (const { film, place, seated, fits, awaited, time } of wants) {
      const { video, key } = place;
      const waitedFor =
        (awaited || still) && fits && place.starts < GIVEN_UP && !this.tell.failed(film.source);
      if (!seated) {
        video.idle();
        if (waitedFor && place.waited < STUCK_TURNS && !shows(place, time)) starving = true;
        continue;
      }
      video.pump(time);
      if (video.outputs === place.outputs) place.waited += 1;
      else place.waited = 0;
      place.outputs = video.outputs;
      const frame = video.nearestFrame(time);
      if (
        frame &&
        (place.shown !== frame.timestamp || this.memory.timesOf(key) > 1) &&
        this.memory.put(key, frame, "picture", video.orientation)
      ) {
        place.shown = frame.timestamp;
        changed = true;
        if (!film.told) this.tell.firstFrame(film.source);
        film.told = true;
      }
      if (frame && place.shown === frame.timestamp) {
        place.starts = 0;
        place.behindSince = null;
        place.turnEnds = null;
      } else if (waitedFor) starving = true;
    }
    for (const { film, place, layers } of wants) {
      const key = this.needsPoster(place, LEFT_OVER_TURNS) ? film.source : place.key;
      for (const layer of layers) layer.source = key;
      if (place.drawnWith !== key) changed = true;
      place.drawnWith = key;
    }
    this.leave(wants);
    return { changed, starving };
  }

  /** Whether its layers have no picture of their own to show, or only one that is from before a jump `turns` ago. */
  private needsPoster({ shown, behindSince }: Place, turns: number): boolean {
    return shown === null || (behindSince !== null && this.turnNo - behindSince > turns);
  }

  /** Give each picture asked of a file a place: the one that is there already, one that comes to it by itself, one that is free
   *  now, or a new one. As long as the file is still being read there is only the first. */
  private assign(film: Film, layers: Layer[]): Want[] {
    const [own] = film.places;
    const want = (place: Place, drawn: Layer[]): Want => ({
      film,
      place,
      layers: drawn,
      time: drawn[0].sourceTime ?? 0,
      seated: true,
      fits: true,
      awaited: true,
    });
    if (film.places.length === 1 && layers.length === 1) return [want(own, layers)];
    const asks = new Map<number, Layer[]>();
    for (const layer of layers) {
      const picture = own.video.pictureAt(layer.sourceTime ?? 0);
      if (picture === null) {
        // A picture left from the file that was here before is only for the layer that had it.
        const near = ({ sourceTime = 0 }: Layer): boolean =>
          own.shown === null || Math.abs(sourceTime - own.time) <= NEAR_S;
        const drawn = layers.filter(near);
        return drawn.length ? [want(own, drawn)] : [];
      }
      const same = asks.get(picture);
      if (same) same.push(layer);
      else asks.set(picture, [layer]);
    }
    const free = new Set(film.places);
    const found = new Map<Layer[], Place>();
    const pairs: Array<{ ask: Layer[]; place: Place; gap: number }> = [];
    for (const ask of asks.values()) {
      const at = ask[0].sourceTime ?? 0;
      for (const place of film.places) {
        const gap = Math.abs(place.time - at);
        if (gap <= NEAR_S || place.video.reaches(at)) pairs.push({ ask, place, gap });
      }
    }
    for (const { ask, place } of pairs.sort((a, b) => a.gap - b.gap))
      if (!found.has(ask) && free.delete(place)) found.set(ask, place);
    return [...asks.values()].map((ask) => {
      const place = found.get(ask) ?? latest(free, ask[0].z) ?? this.another(film);
      free.delete(place);
      return want(place, ask);
    });
  }

  /** Say which of them there is room for. One that has no decoder keeps its texture, made as small as it is drawn if need be. */
  private seat(wants: Want[], canvas: Size): void {
    const asked = new Set(wants.map(({ place }) => place));
    const { most, fair } = this.memory.roomBeside(new Set([...asked].map(({ key }) => key)));
    const plays = (place: Place): number => {
      const { bytes, texture } = weightOf(place);
      return bytes + texture;
    };
    const sum = (places: Iterable<Place>, bytes: (place: Place) => number): number =>
      [...places].reduce((all, place) => all + bytes(place), 0);
    const needed = sum(asked, plays);
    const lingering = this.places().filter((place) => place.video.running && !asked.has(place));
    if (needed + sum(lingering, plays) > fair) for (const { video } of lingering) video.idle();
    if (needed <= fair) {
      for (const { place } of wants) {
        place.waited = 0;
        place.turnEnds = null;
      }
      return;
    }
    const resting = sum(asked, ({ key }) => this.memory.standing(key));
    const order = wants.map((want) => {
      const { place, layers, time } = want;
      const { key, video } = place;
      const fine = this.memory.timesOf(key) <= this.memory.least(key, video.dims);
      const has = shows(place, time) && fine;
      if (has) place.waited = 0;
      const rests = has && this.stillFor >= SETTLED_TURNS;
      const tried = Math.max(0, place.starts - 1) + Math.floor(place.waited / STUCK_TURNS);
      return {
        want,
        rests,
        turn: rests ? Number.MAX_SAFE_INTEGER : tried,
        bare: bare(place, time),
        /** What it takes to play, beside the textures of them all. */
        more: plays(place) - this.memory.standing(key),
        weight: areaOn(canvas, layers) * (video.running ? HOLDER : 1),
        z: Math.max(...layers.map(({ z }) => z)),
      };
    });
    // Of two alike the one in front goes first: it may cover the other.
    order.sort((a, b) => a.turn - b.turn || b.weight - a.weight || b.z - a.z);
    // Before the others go on beside the largest, each layer gets a picture of its own clip.
    const [largest, ...others] = order;
    others.sort((a, b) => a.turn - b.turn || Number(b.bare) - Number(a.bare));
    // One there is no room for beside the largest has the largest wait, but only once and not for long.
    const { turnNo } = this;
    const first = [largest, ...others].find(({ want: { place }, bare: isBare, more }) => {
      if (!isBare || resting + more > most) return false;
      if (place !== largest.want.place && resting + largest.more + more <= fair) return false;
      return (place.turnEnds ??= turnNo + STUCK_TURNS) > turnNo;
    });
    let taken = resting;
    for (const one of new Set([first ?? largest, largest, ...others])) {
      const { want, rests, more } = one;
      const room = taken + more <= (taken === resting ? most : fair);
      want.fits = resting + more <= most;
      want.seated = room && !(rests && !want.place.video.running);
      if (want.seated) taken += more;
      // The page holds the playhead and the sound for a moment while the preview is behind. A layer that waits for room does
      // not come to its picture in that moment.
      want.awaited = one === largest && one === (first ?? largest) && room;
    }
  }

  /** Places nobody asked for. Beside others of the same file they stay a moment, fed on with the nearest of them. Then the
   *  first gives back its decoder, and the others go. */
  private leave(wants: Want[]): void {
    const asked = new Set(wants.map(({ place }) => place));
    for (const film of this.films.values()) {
      const times = wants.filter((want) => want.film === film).map(({ time }) => time);
      if (!times.length) this.closeOthers(film);
      for (const place of [...film.places]) {
        if (asked.has(place)) continue;
        const { video } = place;
        if (times.length && video.running && this.turnNo - place.askedOn <= LINGER_TURNS) {
          const near = times
            .filter((time) => video.reaches(time))
            .sort((a, b) => Math.abs(a - place.time) - Math.abs(b - place.time))[0];
          if (near === undefined) continue;
          video.pump(near);
          place.time = near;
        } else if (place === film.places[0]) {
          video.idle(); // its picture stands in when it is back on the canvas, if it is still there
        } else this.closePlace(film, place);
      }
    }
  }

  /** Note what is asked of a place on this turn. */
  private ask({ place, layers, time }: Want): void {
    if (time !== place.time) place.starts = 0;
    const jumped = Math.abs(time - place.time) > NEAR_S;
    if (jumped) {
      place.turnEnds = null;
      place.waited = 0;
    }
    const cut = jumped || place.askedOn < this.turnNo - 1;
    if ((cut || place.behindSince !== null) && shows(place, time)) place.behindSince = null;
    else if (cut) place.behindSince ??= this.turnNo;
    place.time = time;
    place.z = layers[0].z;
    place.askedOn = this.turnNo;
  }

  private places(): Place[] {
    return [...this.films.values()].flatMap(({ places }) => places);
  }

  private another(film: Film): Place {
    return this.open(film, (lease) => film.places[0].video.another(lease));
  }

  private open(
    film: Film,
    read: (lease: DecoderLease) => VideoSource,
    before?: Place,
  ): Place {
    const place: Place = {
      key: before?.key ?? `${film.source}\u0000place\u0000${film.count}`,
      video: read({
        mayStart: () => this.memory.claim(place, weightOf(place), "decoder"),
        started: () => (place.starts += 1),
        stopped: () => this.memory.release(place, CLOSING_TURNS),
      }),
      time: before?.time ?? -Infinity,
      z: before?.z ?? NaN,
      askedOn: before?.askedOn ?? -Infinity,
      starts: 0,
      shown: before ? NaN : null,
      behindSince: null,
      turnEnds: null,
      drawnWith: null,
      waited: 0,
      outputs: 0,
    };
    film.count += 1;
    film.places.push(place);
    return place;
  }

  private closeOthers(film: Film): void {
    for (const place of film.places.slice(1)) this.closePlace(film, place);
  }

  private closePlace(film: Film, place: Place, keepPicture = false): void {
    place.video.close();
    if (!keepPicture) this.memory.drop((key) => key === place.key);
    film.places.splice(film.places.indexOf(place), 1);
  }
}

/** What a place takes while it plays: its decoder, and its texture in full. */
const weightOf = ({ key, video: { dims, pixelBytes } }: Place): Required<Weight> => ({
  bytes: decoderBytes(dims, pixelBytes),
  key,
  texture: textureBytes(dims),
});

function bySource(layers: readonly Layer[]): Map<string, Layer[]> {
  const out = new Map<string, Layer[]>();
  for (const layer of layers) {
    const own = out.get(layer.source);
    if (own) own.push(layer);
    else out.set(layer.source, [layer]);
  }
  return out;
}

/** Whether its texture has the picture shown at `time`. */
const shows = (place: Place, time: number): boolean =>
  place.shown !== null && place.shown === place.video.pictureAt(time);

/** Whether its layer has nothing of its own clip on the canvas yet: no picture at all, or one from before the jump. */
const bare = (place: Place, time: number): boolean =>
  place.shown === null || (place.behindSince !== null && !shows(place, time));

/** Of the places free now, the one that was asked last, and of those the one that served this height: the pictures of two
 *  layers do not change places when the playhead jumps. */
function latest(free: ReadonlySet<Place>, z: number): Place | undefined {
  let best: Place | undefined;
  for (const place of free)
    if (
      !best ||
      place.askedOn > best.askedOn ||
      (place.askedOn === best.askedOn && place.z === z && best.z !== z)
    )
      best = place;
  return best;
}

/** The most that one of these layers covers of the canvas, in its pixels. */
function areaOn(canvas: Size, layers: readonly Layer[]): number {
  const covered = layers.map(({ opacity, clipBox: { x, y, w, h } }) => {
    if (opacity <= 0) return 0;
    const width = Math.min(canvas.w, x + w) - Math.max(0, x);
    const height = Math.min(canvas.h, y + h) - Math.max(0, y);
    return Math.max(0, width) * Math.max(0, height);
  });
  return Math.max(...covered);
}
