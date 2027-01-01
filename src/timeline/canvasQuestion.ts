// How often a person is asked about the project's shape (art-daddy/backlog#1231): once per project, and never while a setting of
// this computer answers for them. Pure: no disk, no store and no clock of its own.
//
// The question ("Clip and project differ", "Pictures and project differ") comes up when a person puts something on an EMPTY
// timeline and it does not fit the project (timeline/canvasAuto.ts). Two facts decide whether it does, and each has one owner:
//   - the SETTING, on this computer (store/canvasSetting.ts): what to do when something doesn't fit, and `since`, the round of
//     asking that is running;
//   - the MARK, in the project (`canvas_question` in its project.json, tools/project.ts): the round its question was answered in.
// A round only ever grows. Choosing "Ask me" starts a newer one, and with it every mark made so far stops counting, in every
// project at once and without opening any of them. A new round is never below the clock, so it is also newer than a mark that
// came with a project from another computer.
//
// The assistant is not in here: it is never asked, and it reads neither the setting nor the mark.

/** What happens when something doesn't fit: the person is asked, the project is changed, or the project keeps its shape. */
export type CanvasChoice = "ask" | "change" | "keep";

export interface CanvasSetting {
  choice: CanvasChoice;
  /** A project that answered in an earlier round than this is asked again. */
  since: number;
}

/** A computer where nobody has chosen anything, or where what was saved cannot be read. */
export const ASK_ME: CanvasSetting = { choice: "ask", since: 0 };

const isRound = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** The setting as it was saved. Whatever cannot be read falls back to "Ask me", field by field: a choice nobody knows must not
 *  bring back a question that was answered. */
export function readCanvasSetting(saved: string | null): CanvasSetting {
  let value: unknown = null;
  try {
    value = JSON.parse(saved ?? "null");
  } catch {
    /* not JSON: nothing is known */
  }
  const { choice, since } = (value ?? {}) as { choice?: unknown; since?: unknown };
  return {
    choice: choice === "change" || choice === "keep" ? choice : ASK_ME.choice,
    since: isRound(since) ? since : ASK_ME.since,
  };
}

/** The setting after the person picked `choice`. "Ask me" means every project, the ones already asked included, so it starts a
 *  new round each time it is picked. */
export function pickCanvasChoice(
  setting: CanvasSetting,
  choice: CanvasChoice,
  now: number,
): CanvasSetting {
  return { choice, since: choice === "ask" ? Math.max(now, setting.since) + 1 : setting.since };
}

/** The round a project's question was answered in, from its project.json: null when it never was, or when it cannot be told. */
export function askedRound(project: unknown): number | null {
  const mark = (project as { canvas_question?: { round?: unknown } | null } | null)
    ?.canvas_question;
  return isRound(mark?.round) ? mark.round : null;
}

/** `project` with its question answered in `round`. */
export function markAsked<T extends object>(project: T, round: number): T {
  return { ...project, canvas_question: { round } };
}

/** Whether an answer given in `round` still counts. One from a round that has not begun, here or anywhere, is no answer. */
export function stillCounts(round: number | null, since: number, now: number): boolean {
  return round !== null && round >= since && round <= Math.max(now, since);
}

/** What a person's placement on an empty timeline does to a project it does not fit: the project takes the shape and nothing is
 *  said ("follow"), the person is asked, the project is changed and the person is told, or its shape is left alone. */
export type CanvasStep = "follow" | "ask" | "change" | "leave";

export function canvasStep(now: {
  choice: CanvasChoice;
  /** This project's question was answered, in a round that counts. */
  asked: boolean;
  /** Nobody has chosen the project's shape yet. */
  auto: boolean;
  /** What is being placed has a video in it, and is not pictures alone. */
  video: boolean;
}): CanvasStep {
  const { choice, asked, auto, video } = now;
  // Pictures adapt to a shape somebody chose.
  if (!video && !auto) return "leave";
  // An Auto project takes its first video's shape and nothing is lost by it, so nobody is asked and nothing is said...
  const follows = auto && video;
  if (choice === "change") return follows ? "follow" : "change";
  // ...except when it was asked about pictures before: that answer stands, whatever comes next.
  if (asked) return "leave";
  if (follows) return "follow";
  return choice === "keep" ? "leave" : "ask";
}
