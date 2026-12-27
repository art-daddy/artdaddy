// Which stretches of a file have words kept in the app cache, and where they can be joined (speechParts.ts,
// art-daddy/backlog#222): one small list per file, model and language, beside the transcripts themselves.
//
// The transcripts are what counts. A list that is lost (evicted, cut short, written by a later version) is made again from
// the transcripts a plan meets (transcribe.ts, `listKept`), and costs at most that a stretch is heard once more; a
// transcript that is gone is found out when it is read, and its stretch is heard again. So nothing here can fail a run or
// an answer.
//
// Only what was heard with the voice filter is listed: its record of the voice is what says where a file may be cut.
import type { AppCache } from "./appCache";
import { partName, type HeardRange } from "./speechParts";
import { voiceFilterCacheKey, type Span } from "./speechVoiceFilter";

/** A stretch of the list, and the key its transcript is kept under. */
export type KeptRange = HeardRange & { readonly key: string };

/** A stretch as it is stored: `window` names the run whose transcript holds it, its window and {@link partKey} slot. */
type StoredRange = HeardRange & { readonly window: string };

const VERSION = 1;
/** The newest are kept: a file looked at in ever new stretches never makes a list that is slow to read. */
const KEEP = 400;

const listKey = (full: string): string => `${voiceFilterCacheKey(full)}|parts`;
const windowKey = (full: string, window: string): string =>
  voiceFilterCacheKey(`${full}|w${window}`);

/** The key of a window heard while files are heard in parts: its audio cut on the file's own clock, and told the
 *  language `told`, the planner's, when it was told one. Apart from the window's key, which releases before parts read
 *  and keep only their own words under. */
export const partKey = (key: string, told: string | null): string =>
  `${key}|${told ? `told-${told}` : "file"}`;

/** The whole-file key, the window (ms) and the {@link partKey} slot of a transcript's key without the filter's mark, or
 *  null for a whole file's. */
export function windowOfKey(
  key: string,
): { full: string; from: number; to: number | null; slot?: string } | null {
  const m = /^(.*)\|w(\d+)-(\d*)(?:\|(file|told-[^|]*))?$/s.exec(key);
  return (
    m && {
      full: m[1],
      from: Number(m[2]),
      to: m[3] === "" ? null : Number(m[3]),
      ...(m[4] ? { slot: m[4] } : {}),
    }
  );
}

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isSpan = (v: unknown): v is Span =>
  Array.isArray(v) && v.length === 2 && isTime(v[0]) && isTime(v[1]) && v[0] <= v[1];

function isStored(v: unknown): v is StoredRange {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<keyof StoredRange, unknown>;
  return (
    isTime(r.from) &&
    (r.to === null || (isTime(r.to) && r.to > r.from)) &&
    (r.language === null || typeof r.language === "string") &&
    typeof r.joins === "boolean" &&
    Array.isArray(r.pauses) &&
    r.pauses.every(isSpan) &&
    Array.isArray(r.voice) &&
    r.voice.every(isSpan) &&
    typeof r.window === "string"
  );
}

async function read(cache: Pick<AppCache, "get">, full: string): Promise<StoredRange[]> {
  const list = await cache.get<{ v?: unknown; ranges?: unknown }>("transcripts", listKey(full));
  return list?.v === VERSION && Array.isArray(list.ranges) ? list.ranges.filter(isStored) : [];
}

const wasTold = (r: StoredRange): number => Number(r.window.includes("|told-"));

/** The stretches kept of the file, model and language whose whole-file transcript has the key `full`: the ones told no
 *  language first, so that the plan takes their words where two hold a request equally well. */
export async function keptRanges(cache: Pick<AppCache, "get">, full: string): Promise<KeptRange[]> {
  return (await read(cache, full))
    .sort((a, b) => wasTold(a) - wasTold(b))
    .map((stored) => {
      const { window, ...range } = stored;
      return { ...range, ...(wasTold(stored) ? { told: true } : {}), key: windowKey(full, window) };
    });
}

/** Whether `a` makes `b` needless: it holds all of it, in its language, and can be joined to others. */
const replaces = (a: HeardRange, b: HeardRange): boolean =>
  a.joins &&
  a.from <= b.from &&
  (a.to === null || (b.to !== null && b.to <= a.to)) &&
  (b.language === null || a.language === b.language);

/** The writes still under way, by list: each reads the list the one before it left. */
const writing = new Map<string, Promise<void>>();

/** Add what the run over `window` heard to the list of `full`, its transcript kept under that window's `slot`. */
export function keepRanges(
  cache: Pick<AppCache, "get" | "put">,
  full: string,
  window: { readonly from: number; readonly to: number | null },
  heard: readonly HeardRange[],
  slot = "file",
): Promise<void> {
  const name = `${partName(window)}|${slot}`;
  const write = async (): Promise<void> => {
    const before = (await read(cache, full)).filter(
      (r) => r.window !== name && !heard.some((h) => replaces(h, r)),
    );
    const ranges = [...before, ...heard.map((h) => ({ ...h, window: name }))].slice(-KEEP);
    await cache.put("transcripts", listKey(full), { v: VERSION, ranges });
  };
  const mine = (writing.get(full) ?? Promise.resolve()).then(write).catch(() => undefined);
  writing.set(full, mine);
  return mine.finally(() => {
    if (writing.get(full) === mine) writing.delete(full);
  });
}
