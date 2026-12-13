// The Export dialog's "Graphics chip: Auto / Off" row: what this PC's chip is doing for exports (it is tested, it passed, it did not, it stopped
// an export and is set aside for a day), one switch, and where it applies a hint a person can act on. Drawn where the app finds a chip of a
// known maker and the picture is one the chip serves; the person's own Off is drawn wherever a chip is found, so it can always be undone.
// Off is the person's own switch (artdaddy.chipPref.v1): the chip is then never tested, offered or used (`findChip` reads it).
// Where this row is drawn the dialog leaves out the old Mode row (Full quality / Fast), which says the same about the same chip: `onDrawn` is how the
// dialog knows.
// Where the dialog provides `ChipRowReporter` (the D2 view, whose Advanced settings door hides this row), the row also tells it what it knows and hands
// it the way back to Auto, so the front can say a saved Off or an old NVIDIA driver with the door closed (#608, timeline/chipNotice.ts).
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { exportFlag } from "../api/exportFlags";
import { processorName } from "../platform/host";
import { chipAdvice } from "../timeline/chipAdvice";
import { CHIP_NOTICE_WORDS, offCostsSpeed } from "../timeline/chipNotice";
import { readChipPref, writeChipPref, type ChipPref } from "../timeline/chipPref";
import { chipRowModel, type ChipRowState } from "../timeline/chipRow";
import { chipStatusOf, findChip, liftChipSetAside, type ChipStatus } from "../timeline/chipTest";
import { sizeClassOf, type SizeClass } from "../timeline/exportEncoder";
import { deliveredPicture, type ExportResolution } from "../timeline/exportOptions";
import { ChipRowReporter } from "./chipRowReport";

const TRY_AGAIN = "Try it again now";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The size class the picture will be delivered in, which is the one the chip is tested at; null for a picture outside every class (wider than 3840 or above
 *  3840 by 2160 pixels, 8K for one, or above 60 frames a second), which the processor makes and no chip is asked about. With no project the row speaks for 1080p. */
function sizeClassFor(
  workload: { width: number; height: number; fps: number } | null,
  resolution: ExportResolution,
  fps: number | null,
): SizeClass | null {
  if (!workload) return "hd";
  try {
    const picture = deliveredPicture(workload, { resolution, fps });
    return sizeClassOf(picture.width, picture.height, picture.fps);
  } catch {
    return "hd";
  }
}

export default function ChipRow({
  workload = null,
  resolution = "source",
  fps = null,
  onChange,
  onDrawn,
  notes,
}: {
  /** The project's picture, which with the settings below says the size the chip is tested at. Absent: 1080p. */
  workload?: { width: number; height: number; fps: number } | null;
  resolution?: ExportResolution;
  fps?: number | null;
  /** The person changed what the app will do about the chip (the switch, or Try it again now): whatever decided the encoder from it
   *  asks again. */
  onChange?: () => void;
  /** Whether the row is on screen, told once its first look has answered (never before: until then nothing is known, and "not drawn yet" must not be
   *  taken for "not drawn") and again whenever that changes. Told before the browser paints, so the dialog never shows this row and the old Mode row together. */
  onDrawn?: (drawn: boolean) => void;
  /** Words to draw as the note of a state in place of the row's own (`CHIP_ROW_NOTES`); a state not named keeps its own. Only the words change: whether the row is drawn, what it
   *  asks of the PC and what it tells `onDrawn` stay as they are. */
  notes?: Partial<Record<Exclude<ChipRowState, "none">, string>>;
}): JSX.Element | null {
  const sizeClass = sizeClassFor(workload, resolution, fps);
  const [pref, setPref] = useState<ChipPref>(() => readChipPref(storage()));
  const [status, setStatus] = useState<ChipStatus | null>(null);
  const [processor, setProcessor] = useState<string | null>(null);
  const [testing, setTesting] = useState(true);
  const [again, setAgain] = useState(0);

  // Looked at when the dialog opens, when the size class or the switch changes and when a chip is tried again: what is remembered
  // first (so a row appears at once where there is a chip), then the test if it has not been made for this size (the dialog's own look
  // joins the same one), then what is remembered again. A picture the chip does not serve is read at 1080p and never tested: only the
  // switch and the chip's presence matter there. Nothing here can fail an export or the dialog.
  useEffect(() => {
    let stale = false;
    const stop = new AbortController();
    setTesting(true);
    void (async () => {
      try {
        const first = await chipStatusOf(sizeClass ?? "hd");
        if (stale) return;
        setStatus(first);
        if (sizeClass !== null && first.found && first.pref === "auto")
          await findChip(sizeClass, { allowRun: true, signal: stop.signal });
        if (stale) return;
        const last = await chipStatusOf(sizeClass ?? "hd");
        if (stale) return;
        setStatus(last);
        // The processor's name is asked only where the Intel hint could use it: every chip the app sees is another maker's.
        const named =
          last.found &&
          last.pref === "auto" &&
          last.adapters.every((entry) => entry.adapter.maker !== "intel")
            ? await processorName()
            : null;
        if (!stale) setProcessor(named);
      } catch {
        /* the row says what it knew */
      } finally {
        if (!stale) setTesting(false);
      }
    })();
    return () => {
      stale = true;
      stop.abort();
    };
  }, [sizeClass, pref, again]);

  // What the row knows: the model's inputs, and what it tells the dialog's front.
  const facts = {
    found: status?.found === true,
    pref,
    verdict: status?.verdict ?? "unknown",
    setAside: status?.setAside === true,
    flagsOn: status?.flagsOn === true,
    sizeServed: sizeClass !== null,
  };
  const model = chipRowModel({ ...facts, testing, quickFlagOn: exportFlag("quick_export") });
  const drawn = model.visible && model.note !== null;
  // Answered: the first look has put the chip's status in, or has ended without one.
  const answered = status !== null || !testing;
  useLayoutEffect(() => {
    if (answered) onDrawn?.(drawn);
  }, [answered, drawn, onDrawn]);

  // The switch. One function for the row's whole life, so the dialog's front can hold the way back to Auto and press it as the Auto choice would.
  const prefNow = useRef(pref);
  prefNow.current = pref;
  const onChangeNow = useRef(onChange);
  onChangeNow.current = onChange;
  const choose = useCallback((next: ChipPref): void => {
    if (next === prefNow.current) return;
    prefNow.current = next;
    writeChipPref(storage(), next);
    setPref(next);
    onChangeNow.current?.();
  }, []);
  const turnOn = useCallback(() => choose("auto"), [choose]);

  // Words that are the person's to act on, only where the row has settled on an answer (and never beside "Off").
  const hint =
    model.state === "auto_passed" || model.state === "auto_not_passed"
      ? chipAdvice({
          adapters: (status?.adapters ?? []).map(({ adapter, result }) => ({
            maker: adapter.maker,
            driver: adapter.driver,
            result,
          })),
          processor,
        })
      : null;

  // What the row knows, told to the dialog's front once the first look has answered (nothing before: "not known yet" must not read as "no chip").
  const report = useContext(ChipRowReporter);
  const { found, verdict, setAside, flagsOn, sizeServed } = facts;
  const adviceKind = hint?.kind ?? null;
  const adviceText = hint?.text ?? null;
  useEffect(() => {
    if (!report) return;
    const advice =
      adviceKind !== null && adviceText !== null ? { kind: adviceKind, text: adviceText } : null;
    report(
      answered
        ? { facts: { found, pref, verdict, setAside, flagsOn, sizeServed, advice }, turnOn }
        : null,
    );
  }, [
    report,
    answered,
    found,
    pref,
    verdict,
    setAside,
    flagsOn,
    sizeServed,
    adviceKind,
    adviceText,
    turnOn,
  ]);
  useEffect(() => () => report?.(null), [report]);

  // Off says it is slower exactly where the Off note says what Off costs.
  const slowerId = useId();
  const offSlower = offCostsSpeed(facts);

  if (!model.visible || model.note === null) return null;

  const tryAgain = (): void => {
    void liftChipSetAside().then(() => {
      onChange?.();
      setAgain((count) => count + 1);
    });
  };

  const shownNote = (model.state === "none" ? undefined : notes?.[model.state]) ?? model.note;
  const link = model.action === "try_again_now" && shownNote.endsWith(TRY_AGAIN);

  return (
    <div className="text-xs text-neutral-400" data-testid="chip-row">
      <div className="flex items-center gap-3">
        <span className="w-20 shrink-0">Graphics chip</span>
        <div
          role="radiogroup"
          aria-label="Graphics chip"
          className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-neutral-100"
        >
          {(["auto", "off"] as const).map((value) => {
            // The mark is outside the label, so the choice is still named "Off"; it describes the choice instead.
            const marked = value === "off" && offSlower;
            return (
              <span key={value} className="inline-flex items-center gap-1.5">
                <label className="inline-flex items-center gap-2">
                  <input
                    type="radio"
                    name="chip-pref"
                    value={value}
                    checked={pref === value}
                    onChange={() => choose(value)}
                    aria-describedby={marked ? slowerId : undefined}
                    className="accent-accent"
                  />
                  {value === "auto" ? "Auto" : "Off"}
                </label>
                {marked && (
                  <span
                    id={slowerId}
                    data-testid="chip-row-off-slower"
                    className="text-xs text-neutral-400"
                  >
                    {CHIP_NOTICE_WORDS.offSlower}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      </div>
      <p data-testid="chip-row-note" className="mt-0.5 pl-[5.75rem] leading-snug">
        {link ? (
          <>
            {shownNote.slice(0, shownNote.length - TRY_AGAIN.length)}
            <button
              type="button"
              onClick={tryAgain}
              className="underline underline-offset-2 hover:text-neutral-200"
            >
              {TRY_AGAIN}
            </button>
          </>
        ) : (
          shownNote
        )}
      </p>
      {hint && (
        <p data-testid="chip-row-hint" className="mt-1 pl-[5.75rem] leading-snug text-neutral-300">
          {hint.text}
        </p>
      )}
    </div>
  );
}
