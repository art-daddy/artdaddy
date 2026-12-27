// Per-clip preview in the timeline: video/image clips show their pre-generated
// poster (library/thumbnails/<id>.jpg, falling back to an image source), text
// clips show their text in the clip's own colour. Browser-only (asset-URL
// resolution + <img>), so it's excluded from unit coverage like ClipWaveform.
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";

import { getUsage, subscribeUsage, wordedNow } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import {
  FREE_AI_PAUSED,
  GET_MORE_CREDITS,
  isOutOfCredits,
  OUT_OF_CREDITS,
  outOfCreditsHeadline,
  wordsToSay,
} from "../lib/outOfCredits";
import { resolveSourceUrl } from "../preview/resolve";
import { onMediaDerived, type MediaDerived } from "../preview/mediaDerived";
import { imageProxyRel, posterRel, proxyKey, sourceFile } from "../preview/proxyPaths";
import { kindOf, needsPreviewProxy } from "../media/formats";
import type { Clip } from "../timeline/model";
import { joinWords } from "../timeline/wordJoin";
import { INTERNAL_DIR, joinPath, type ProjectStoreAccess } from "../tools/store";
import { wordsForThePerson } from "./jobNoteSummary";
import { saysNotEnoughCredits } from "./NotEnoughCreditsLink";
import { useRefusalWording } from "./useRefusalWording";

/** library/<id>.<ext> -> internals/cache/thumbnails/<id>.jpg (or null if the source
 *  isn't a library clip). Falls back to the generated poster when absent. */
function thumbPath(source: string): string | null {
  const m = /(?:^|[\\/])library[\\/]([^\\/]+)\.[^.\\/]+$/i.exec(source);
  if (!m) return null;
  return `${INTERNAL_DIR}/cache/thumbnails/${m[1]}.jpg`;
}

/** The picture of a clip whose file is `resolved`, or null while there is none. What the app makes is asked for by its
 *  whole path: a relative one that is not there yet is looked up in the library too, which reads all of it. */
async function pictureOf(store: ProjectStoreAccess, resolved: string): Promise<string | null> {
  const made = (rel: string) => resolveSourceUrl(store, joinPath(store.projectDir, rel));
  const thumb = thumbPath(resolved);
  let u = thumb ? await made(thumb) : null;
  // Imported clips have no library thumbnail — use the generated poster.
  if (!u) u = await made(posterRel(resolved));
  // A still the browser can draw is its own thumbnail; one it cannot (TIFF/HEIC), or an SVG,
  // falls back to the generated PNG rather than showing nothing.
  if (!u && kindOf(resolved) === "image")
    u = await (needsPreviewProxy(resolved)
      ? made(imageProxyRel(resolved))
      : resolveSourceUrl(store, resolved));
  return u;
}

function clipText(clip: Clip): string {
  if (typeof clip.text === "string" && clip.text.trim()) return clip.text;
  const c = clip.content;
  if (Array.isArray(c)) {
    return joinWords(
      c.map((s) =>
        s && typeof s === "object"
          ? String((s as Record<string, unknown>).text ?? "")
          : String(s ?? ""),
      ),
    ).trim();
  }
  if (typeof c === "string") return c;
  return "";
}

/** A press or click with Ctrl or Cmd held, which on a clip is the clip's: an additive selection, or a volume key on
 *  audio. */
const modified = (e: { ctrlKey: boolean; metaKey: boolean }) => e.ctrlKey || e.metaKey;

/** What a failed clip says of the case when it fits a clip a few seconds long, where the refusal is for one request
 *  that needs more credits than are left. The whole of what the job note says is the clip's tooltip. */
const NOT_ENOUGH_HEADLINE = "Not enough credits.";

/** What a failed clip says while free AI is paused for everyone (the owner's words for a clip, 19 Dec); its tooltip keeps
 *  the whole sentence. */
const PAUSED_HEADLINE = "Free AI paused.";

/** Whether paid plans are open for the account, as /usage last said. */
export function usePlansOpen(): boolean {
  return useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
}

/** What a clip whose generation failed for `reason` says of a refusal for credits, where paid plans are open: the case in
 *  the words the other surfaces use (`headline`), and the whole of what the person is told (`told`). The case is the one
 *  the refusal was written for, as the job note and the tool card say it (credit limit reached, free AI paused for
 *  everyone, out of credits), never the case of the moment; or not enough credits for this request. What the person is
 *  told is what a refusal made now says, with the way to get more for now (art-daddy/backlog#1001). Null for any other
 *  failure, or where paid plans are closed. */
export function creditRefusal(
  reason: string | undefined,
  plansOpen: boolean,
): { headline: string; told: string } | null {
  if (!plansOpen || !reason) return null;
  const words = wordsForThePerson(reason);
  const notEnough = saysNotEnoughCredits(words);
  if (!notEnough && !isOutOfCredits(reason)) return null;
  const said = notEnough ? NOT_ENOUGH_HEADLINE : (outOfCreditsHeadline(reason) ?? OUT_OF_CREDITS);
  return {
    headline: said === FREE_AI_PAUSED ? PAUSED_HEADLINE : said,
    told: notEnough ? words : (wordsToSay(wordedNow(reason)) ?? said),
  };
}

/** A failed clip whose generation was refused for credits, where paid plans are open (`creditRefusal`): the case and,
 *  under it, Get more credits. The whole of what the person is told is the tooltip over both and the name of what the
 *  clip says, so a clip too short for the case still says it. A backdrop, never a lid (art-daddy/backlog#892): the red is
 *  drawn over the clip's picture and under the controls the clip keeps (`children`: an audio clip's volume line), which
 *  are given the words to draw over themselves, so a press anywhere on the words reaches them. The words take no press
 *  but a plain one on the offer; a Ctrl/Cmd press is the clip's there too (on an audio clip it adds a volume key).
 *  Anything else (another failure, or paid plans closed) draws `otherwise` and the controls: the failed clip it always
 *  was. */
export function CreditRefusedClip({
  reason,
  otherwise = null,
  children = (said) => said,
}: {
  reason: string | undefined;
  otherwise?: ReactElement | null;
  /** The controls the clip keeps, given what the refusal says (null when it says nothing) to draw over themselves. */
  children?: (said: ReactElement | null) => ReactNode;
}) {
  // What the person is told is worded for the billing state now, so the clip says it again as that arrives.
  useRefusalWording();
  const refusal = creditRefusal(reason, usePlansOpen());
  if (!refusal)
    return (
      <>
        {otherwise}
        {children(null)}
      </>
    );
  const said = (
    <span className="pointer-events-none absolute inset-0 flex flex-col justify-center overflow-hidden px-2 text-[11px] leading-[14px] text-red-200">
      <span role="group" className="flex min-w-0 flex-col items-start" title={refusal.told}>
        <span className="max-w-full truncate font-semibold">{refusal.headline}</span>
        {/* The clip drags on pointer down and selects on click: a plain click on the offer opens plans and does
            neither. */}
        <button
          type="button"
          onPointerDown={(e) => {
            if (!modified(e)) e.stopPropagation();
          }}
          onClick={(e) => {
            if (modified(e)) return;
            e.stopPropagation();
            requestBillingScreen("open");
          }}
          className="pointer-events-auto max-w-full truncate font-medium underline underline-offset-2 hover:opacity-80"
        >
          {GET_MORE_CREDITS}
        </button>
      </span>
    </span>
  );
  return (
    <>
      <span aria-hidden className="pointer-events-none absolute inset-0 bg-red-950" />
      {children(said)}
    </>
  );
}

export function ClipThumbnail({
  store,
  clip,
  kind,
  status,
  reason,
}: {
  store: ProjectStoreAccess | null | undefined;
  clip: Clip;
  kind: string;
  /** "generating" | "failed" when this clip's media is not ready yet. */
  status?: string;
  /** Why the media failed, as its job recorded it (editor `mediaErrors`). */
  reason?: string;
}) {
  const source = typeof clip.media_ref === "string" ? clip.media_ref : "";
  const isText = kind === "text" || clip.kind === "text";
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!store || isText || !source) {
      setUrl(null);
      return;
    }
    let alive = true;
    let looking = false;
    let file = sourceFile(source); // the file the clip names, as the last look found it
    let shown = ""; // the file whose picture is on screen, by its artifacts' key
    let heard: MediaDerived[] = []; // news that came during a look: whose it is, that look tells
    const mine = (news: MediaDerived): boolean =>
      (news.file === file || news.refs.includes(source)) && proxyKey(news.source) !== shown;
    const look = async (): Promise<void> => {
      looking = true;
      heard = [];
      try {
        // A clip stores a bare library id: it has no extension for the thumbnail /
        // image regexes, and hashes to a poster key no generator wrote. Resolve it to
        // the real path first so all three lookups see `…/library/<id>.<ext>`.
        const resolved = (await store.resolveRef(source)) ?? source;
        file = sourceFile(resolved);
        const found = await pictureOf(store, resolved);
        // A clip whose file was moved keeps the picture it has until the moved file has one.
        if (alive && (found || !shown)) {
          shown = found ? proxyKey(resolved) : "";
          setUrl(found);
        }
      } finally {
        looking = false;
        if (alive && heard.some(mine)) void look();
      }
    };
    // The poster is generated in the background, so a clip placed (or a library tile shown)
    // before it finishes resolves to nothing and would keep its placeholder forever. It looks
    // again at news of its OWN file only: a burst of other assets finishing costs it nothing.
    const off = onMediaDerived((news) => {
      if (looking) heard.push(news);
      else if (mine(news)) void look();
    });
    void look();
    return () => {
      alive = false;
      off();
    };
  }, [store, source, isText]);

  // Media that does not exist yet still occupies the timeline, so the clip has to SAY so —
  // otherwise it reads as an ordinary clip that renders black.
  if (status === "generating" || status === "failed") {
    const failed = status === "failed";
    const generic = (
      <span
        className={`pointer-events-none absolute inset-0 flex items-center truncate px-2 text-[11px] font-semibold ${
          failed ? "bg-red-950/60 text-red-200" : "shimmer bg-black/40 text-white/90"
        }`}
      >
        {failed ? "Generation failed" : "Generating\u2026"}
      </span>
    );
    return failed && reason ? <CreditRefusedClip reason={reason} otherwise={generic} /> : generic;
  }

  if (isText) {
    const text = clipText(clip);
    if (!text) return null;
    const styleColor = (clip.style as Record<string, unknown> | undefined)?.color;
    const color = typeof styleColor === "string" ? styleColor : "#ffffff";
    return (
      <span
        className="pointer-events-none absolute inset-0 flex items-center truncate px-2 text-[11px] font-semibold"
        style={{ color }}
      >
        {text}
      </span>
    );
  }

  if (!url) return null;
  return (
    <>
      <img
        src={url}
        alt=""
        className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-80"
      />
      {/* darken the left where the filename label sits, keep it legible */}
      <span className="pointer-events-none absolute inset-0 bg-gradient-to-r from-black/55 via-black/10 to-transparent" />
    </>
  );
}
