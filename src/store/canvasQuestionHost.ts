// "Clip and project differ": the question on screen, and who waits for its answer.
//
// The doors that place a person's clips ask here (store/editorCommands.ts), and the box at the root of the editor shows what is asked
// (components/CanvasQuestionDialog.tsx). A question ends once: with an answer, or without one, when there is no box to show it in, when
// another is on screen already, or when its project closes (the signal). Without an answer the promise REJECTS, which is not the same as
// "Keep Current": nothing is changed and the project does not count as asked.
import { create } from "zustand";

import { useCanvasSetting } from "./canvasSetting";

export interface OpenCanvasQuestion {
  readonly id: number;
  readonly title: string;
  readonly message: string;
}

export const useCanvasQuestion = create<{ open: OpenCanvasQuestion | null }>(() => ({
  open: null,
}));

/** The box's title: a question about a video clip, or about pictures (timeline/canvasAuto.ts). */
const TITLES = { clip: "Clip and project differ", pictures: "Pictures and project differ" };

let nextId = 1;
let boxes = 0;
/** Ends the question on screen: with the person's answer, or without one. */
let end: ((answer: boolean | Error) => void) | null = null;

let forTests: ((message: string, title: string) => Promise<boolean>) | null = null;

/** Tests only: answers in the box's place. One that throws stands for a question that could not be shown. */
export function __setCanvasChangeConfirmationForTests(handler: typeof forTests): void {
  forTests = handler;
}

/** The box announces itself; the returned function takes it away, and a question still open then ends without an answer. */
export function mountCanvasQuestionBox(): () => void {
  boxes++;
  return () => {
    boxes--;
    if (boxes === 0) end?.(new Error("the question's box went away"));
  };
}

/** The question a clip, or a batch of pictures, that does not fit the project puts to the person. True: change the project to match.
 *  False: keep it as it is. Rejects when nobody answered. */
export async function confirmCanvasChange(
  message: string,
  about?: { subject?: "pictures" },
  signal?: AbortSignal,
): Promise<boolean> {
  const title = about?.subject === "pictures" ? TITLES.pictures : TITLES.clip;
  if (forTests) return (await forTests(message, title)) === true;
  if (signal?.aborted) throw new Error("the project closed before it was asked");
  if (boxes === 0) throw new Error("there is no box to ask in");
  if (end) throw new Error("another question is on screen");
  return new Promise<boolean>((resolve, reject) => {
    const closed = (): void => end?.(new Error("the project closed"));
    end = (answer) => {
      end = null;
      signal?.removeEventListener("abort", closed);
      useCanvasQuestion.setState({ open: null });
      if (answer instanceof Error) reject(answer);
      else resolve(answer);
    };
    signal?.addEventListener("abort", closed, { once: true });
    useCanvasQuestion.setState({ open: { id: nextId++, title, message } });
  });
}

/** The person's answer to question `id`; a second answer to it is ignored. With `remember` it is also what happens from now on, in every
 *  project on this computer. */
export function answerCanvasQuestion(id: number, change: boolean, remember: boolean): void {
  if (useCanvasQuestion.getState().open?.id !== id) return;
  if (remember) useCanvasSetting.getState().pick(change ? "change" : "keep");
  end?.(change);
}
