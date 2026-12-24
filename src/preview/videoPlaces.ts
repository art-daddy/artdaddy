// Which decoder shows which place of a video file.
//
// A decoder runs forward through its file from a keyframe. The preview kept one for each FILE and asked it for every layer's
// picture in turn, so two layers that show two places of one recording restarted it for each other on every turn of the draw
// loop: 16 layers of 3 recordings made about 700 decoders a second, and the web view went to 53 GB (art-daddy/backlog#500).
// Here a running decoder serves one place in its file and is never restarted for another layer's sake. Layers that show the
// same picture of a file share one.
//
// All decoders together stay inside the preview's budget (previewBudget.ts). When there is not room for all of them, the
// largest layers play and the others keep their last picture. A layer that shows nothing of its own clip yet, as after a cut,
// has a turn before all but the largest. While the playhead stands still they all take turns, until each shows its own.
import {
  DecoderLedger,
  decoderBytes,
  textureBytes,
  turnsBetweenStarts,
  type Size,
} from "./previewBudget";
import type { Layer } from "./scene";
import type { TextureShelf } from "./textureShelf";
import type { DecoderLease, VideoSource } from "./videoSource";

/** A place moved by no more than this, in seconds, is still the same layer's: it played on, or was nudged. */
const NEAR_S = 0.5;
/** Turns a place nobody asks for keeps its decoder beside the others of its file. Two layers less than one picture apart ask
 *  for two places on one turn and for one on the next. */
const LINGER_TURNS = 30;
/** Turns the playhead has to stand still before a layer that shows its picture gives its room to one that does not. */
const SETTLED_TURNS = 8;
/** Turns without anything from its decoder after which a layer lets the others go first: its picture may never come. */
const STUCK_TURNS = 120;
/** Decoders started for one picture after which the preview no longer counts as behind for it: none of them gave it. */
const GIVEN_UP = 3;
/** How much larger another layer must be to take the room of one that plays: two of about one size do not swap for ever. */
const HOLDER = 1.5;
/** The part of the budget decoders leave to captions, frames of animated stills and photos on their way. Captions come and go
 *  with every word: inside this part they take nobody's room. */
const SPARE = 1 / 16;

interface Place {
  /** The key of its texture. The first place of a file has the file's own, which its poster is drawn under too. */
  readonly key: string;
  readonly video: VideoSource;
  /** What was asked of it last: a time in the file, for the layer at this height, on this turn. */
  time: number;
  z: number;
  askedOn: number;
  /** The turn its decoder was started on, and for what time. */
  startedOn: number;
  startedFor: number;
  /** Decoders started for the time asked for now, while its picture has not come. */
  starts: number;
  /** The picture in its texture, by its time; null when it has none of its own. */
  shown: number | null;
  /** The time asked for has jumped, and `shown` is from before that. */
  behind: boolean;
  /** Turns it had room for a decoder and nothing came of it, and what had come by then. */
  waited: number;
  outputs: number;
}

interface Film {
  readonly source: string;
  readonly places: Place[];
  /** Places it has had so far: each gets a texture key of its own. */
  count: number;
}

interface Want {
  film: Film;
  place: Place;
  layers: Layer[];
  time: number;
  /** Whether there is room for its decoder now. */
  seated: boolean;
  /** Whether the preview counts as behind while its picture is missing and the project plays. */
  awaited: boolean;
}

export class VideoPlaces {
  private readonly films = new Map<string, Film>();
  private readonly ledger = new DecoderLedger();
  private turnNo = 0;
  private lastTime = NaN;
  private stillFor = 0;
  private pace = 1;
  private wants: Want[] = [];
  /** A file on the canvas cannot be read yet. */
  private missing = false;

  constructor(
    private readonly shelf: TextureShelf,
    private readonly budget: number,
    private readonly tell: {
      /** The first picture of a file that had none on the canvas. */
      firstFrame(source: string): void;
      /** Whether the file cannot be shown at all: nothing waits for it. */
      failed(source: string): boolean;
    },
  ) {}

  /** What the decoders hold, those closed a moment ago included. */
  get heldBytes(): number {
    return this.ledger.bytes;
  }

  /** The file as `open` reads it: its own reader is the first place's. */
  add(source: string, open: (lease: DecoderLease) => VideoSource): VideoSource {
    const film: Film = { source, places: [], count: 0 };
    this.films.set(source, film);
    return this.open(film, open).video;
  }

  reader(source: string): VideoSource | undefined {
    return this.films.get(source)?.places[0].video;
  }

  remove(source: string): void {
    const film = this.films.get(source);
    if (!film) return;
    this.closeOthers(film);
    film.places[0].video.close();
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

  /** The shelf dropped the texture `key` to stay inside the budget. */
  dropped(key: string): void {
    for (const { places } of this.films.values())
      for (const place of places) if (place.key === key) place.shown = null;
  }

  /** The draw loop has turned. */
  turn(): void {
    this.turnNo += 1;
    this.stillFor += 1;
    this.ledger.turn();
  }

  /** Find each of the scene's video layers a place in its file. The textures they may be drawn with, whether they are there yet
   *  or not. */
  arrange(layers: readonly Layer[], time: number): string[] {
    if (time !== this.lastTime) this.stillFor = 0;
    this.lastTime = time;
    this.wants = [];
    this.missing = false;
    const keys: string[] = [];
    for (const [source, own] of bySource(layers)) {
      const film = this.films.get(source);
      if (film) this.wants.push(...this.assign(film, own));
      else {
        keys.push(source); // its poster
        if (!this.tell.failed(source)) this.missing = true;
      }
    }
    for (const { film, place } of this.wants) {
      keys.push(place.key);
      if (place.shown === null) keys.push(film.source);
    }
    return keys;
  }

  /** Bring those layers to their pictures, as far as they have been decoded, and name the texture that has each. */
  show(canvas: Size): { changed: boolean; starving: boolean } {
    const { wants } = this;
    const still = this.stillFor >= SETTLED_TURNS;
    let changed = false;
    let starving = this.missing;
    for (const want of wants) this.ask(want);
    this.seat(wants, canvas);
    for (const { film, place, seated, awaited, time } of wants) {
      const { video } = place;
      const waitedFor =
        (awaited || still) && place.starts < GIVEN_UP && !this.tell.failed(film.source);
      if (!seated) {
        video.idle();
        if (waitedFor && place.waited < STUCK_TURNS && !shows(place, time)) starving = true;
        continue;
      }
      const due = this.turnNo - place.startedOn >= this.pace || video.reaches(time);
      if (due) video.pump(time);
      if (video.outputs === place.outputs) place.waited += 1;
      else place.waited = 0;
      place.outputs = video.outputs;
      // Between two starts, while the playhead is dragged, the picture the last one was for is shown when it comes.
      const frame = video.nearestFrame(due ? time : place.startedFor);
      if (frame && place.shown !== frame.timestamp) {
        const first = !this.hasPicture(film.source);
        this.shelf.put(place.key, frame, "picture", video.orientation);
        place.shown = frame.timestamp;
        changed = true;
        if (first) this.tell.firstFrame(film.source);
      }
      if (frame && due) {
        place.starts = 0;
        place.behind = false;
      } else if (waitedFor) starving = true;
    }
    for (const { film, place, layers } of wants) {
      // Until its own picture comes, a layer shows what another one has of the same file, or the file's poster.
      const from =
        place.shown !== null
          ? place
          : wants.find((other) => other.film === film && other.place.shown !== null)?.place;
      for (const layer of layers) layer.source = from?.key ?? film.source;
    }
    this.leave(wants);
    return { changed, starving };
  }

  /** Give each picture asked of a file a place: the one that is there already, one that comes to it by itself, one that is free
   *  now, or a new one. */
  private assign(film: Film, layers: Layer[]): Want[] {
    const [own] = film.places;
    const want = (place: Place, drawn: Layer[]): Want => ({
      film,
      place,
      layers: drawn,
      time: drawn[0].sourceTime ?? 0,
      seated: true,
      awaited: true,
    });
    if (film.places.length === 1 && layers.length === 1) return [want(own, layers)];
    const asks = new Map<number, Layer[]>();
    for (const layer of layers) {
      const picture = own.video.pictureAt(layer.sourceTime ?? 0);
      if (picture === null) return [want(own, layers)]; // the file is still being read, and has no places yet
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

  /** Say which of them there is room for. */
  private seat(wants: Want[], canvas: Size): void {
    const asked = new Set(wants.map(({ place }) => place));
    const drawn = this.shelf.drawnBytes((key) => wants.some(({ place }) => place.key === key));
    let room = this.budget - drawn.picture - Math.max(this.budget * SPARE, drawn.caption);
    let needed = 0;
    for (const { place } of wants) {
      room -= textureBytes(place.video.dims);
      needed += decoderBytes(place.video.dims);
    }
    const lingering = this.places().filter((place) => place.video.running && !asked.has(place));
    const kept = lingering.reduce((sum, { video }) => sum + decoderBytes(video.dims), 0);
    if (needed + kept > room) for (const { video } of lingering) video.idle();
    if (needed <= room) {
      for (const { place } of wants) place.waited = 0;
      this.pace = turnsBetweenStarts(needed, room);
      return;
    }
    const order = wants.map((want) => {
      const { place } = want;
      const has = shows(place, want.time);
      if (has) place.waited = 0;
      const rests = has && this.stillFor >= SETTLED_TURNS;
      const tried = Math.max(0, place.starts - 1) + Math.floor(place.waited / STUCK_TURNS);
      return {
        want,
        rests,
        turn: rests ? Number.MAX_SAFE_INTEGER : tried,
        bare: bare(place, want.time),
        weight: areaOn(canvas, want.layers) * (place.video.running ? HOLDER : 1),
        z: Math.max(...want.layers.map(({ z }) => z)),
      };
    });
    // Of two alike the one in front goes first: it may cover the other.
    order.sort((a, b) => a.turn - b.turn || b.weight - a.weight || b.z - a.z);
    // The largest plays on whatever happens beside it. Before the others go on, each layer gets a picture of its own clip.
    const others = order.splice(1);
    order.push(...others.sort((a, b) => a.turn - b.turn || Number(b.bare) - Number(a.bare)));
    let taken = 0;
    for (const [n, { want, rests }] of order.entries()) {
      const bytes = decoderBytes(want.place.video.dims);
      want.seated =
        (taken === 0 || taken + bytes <= room) && !(rests && !want.place.video.running);
      if (want.seated) taken += bytes;
      // The page holds the playhead and the sound for a moment while the preview is behind. A layer that waits for room does
      // not come to its picture in that moment.
      want.awaited = n === 0;
    }
    this.pace = turnsBetweenStarts(taken, room);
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
          video.idle();
          place.shown = null;
        } else this.closePlace(film, place);
      }
    }
  }

  /** Note what is asked of a place on this turn. */
  private ask({ place, layers, time }: Want): void {
    if (time !== place.time) place.starts = 0;
    if (Math.abs(time - place.time) > NEAR_S) {
      place.behind = true;
      place.waited = 0;
    }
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

  private open(film: Film, read: (lease: DecoderLease) => VideoSource): Place {
    const place: Place = {
      key: film.count ? `${film.source}\u0000place\u0000${film.count}` : film.source,
      video: read({
        mayStart: () => this.mayStart(place),
        started: () => {
          place.starts += 1;
          place.startedFor = place.time;
          place.startedOn = this.turnNo;
          this.ledger.started(place, decoderBytes(place.video.dims));
        },
        stopped: () => this.ledger.stopped(place),
      }),
      time: -Infinity,
      z: NaN,
      askedOn: -Infinity,
      startedOn: -Infinity,
      startedFor: 0,
      starts: 0,
      shown: null,
      behind: false,
      waited: 0,
      outputs: 0,
    };
    film.count += 1;
    film.places.push(place);
    return place;
  }

  /** The last word before a decoder is made, whoever asks: with it, those running, those whose memory is not back yet and the
   *  textures they will fill must fit. One alone may always run, however large its picture is. */
  private mayStart(starting: Place): boolean {
    let bytes = this.ledger.bytes + decoderBytes(starting.video.dims);
    for (const place of this.places())
      if ((place === starting || place.video.running) && !this.shelf.has(place.key))
        bytes += textureBytes(place.video.dims);
    return this.shelf.makeRoom(bytes) || this.ledger.bytes === 0;
  }

  private closeOthers(film: Film): void {
    for (const place of film.places.slice(1)) this.closePlace(film, place);
  }

  private closePlace(film: Film, place: Place): void {
    place.video.close();
    this.shelf.drop((key) => key === place.key);
    film.places.splice(film.places.indexOf(place), 1);
  }
}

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
  place.shown === null || (place.behind && !shows(place, time));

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
