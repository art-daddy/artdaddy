// The question a clip, or a batch of pictures, puts to the person when it does not fit their project: one of the app's own boxes, because a
// system box cannot offer "Don't ask again" and cannot be taken away when its project closes. When it is asked, and what the answer does, is
// timeline/canvasAuto.ts; who waits for the answer is store/canvasQuestionHost.ts.
//
// It answers like the system box it replaced: the same words, "Change to Match" ready under Enter, Escape for "Keep Current", the two buttons
// in each system's own order.
import { useEffect, useId, useRef, useState } from "react";

import {
  answerCanvasQuestion,
  mountCanvasQuestionBox,
  useCanvasQuestion,
  type OpenCanvasQuestion,
} from "../store/canvasQuestionHost";
import { useCloseCoordinator } from "../store/closeCoordinator";
import { useExportQuestions } from "../store/exportQuestionHost";
import { isMac } from "../timeline/shortcuts";
import { useSignInCovers } from "./KeptUnderSignIn";
import { useAskForAttention } from "./useAttention";

/** What stands in front of the editor and is answered first: the box waits, and comes back after it. */
function useSomethingInFront(): boolean {
  const signIn = useSignInCovers();
  const leaving = useCloseCoordinator((s) => s.pending !== null);
  const exporting = useExportQuestions((s) => s.open !== null && !s.open.hidden);
  return signIn || leaving || exporting;
}

/** Mounted once, with the editor. */
export default function CanvasQuestionDialog(): JSX.Element | null {
  useEffect(() => mountCanvasQuestionBox(), []);
  const open = useCanvasQuestion((s) => s.open);
  const waits = useSomethingInFront();
  return open && !waits ? <Box key={open.id} question={open} /> : null;
}

function Box({ question }: { question: OpenCanvasQuestion }): JSX.Element {
  const [remember, setRemember] = useState(false);
  const [opener] = useState(() => document.activeElement);
  const box = useRef<HTMLDivElement>(null);
  const ready = useRef<HTMLButtonElement>(null);
  const ids = useId();
  useAskForAttention(true);

  const answer = (change: boolean): void => answerCanvasQuestion(question.id, change, remember);
  const keepCurrent = useRef(() => {});
  keepCurrent.current = () => answer(false);

  useEffect(() => {
    ready.current?.focus({ preventScroll: true });
    return () => {
      // Back to where the person was, unless something else has taken the focus.
      if (document.activeElement === document.body && opener instanceof HTMLElement)
        opener.focus({ preventScroll: true });
    };
  }, [opener]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const panel = box.current;
      if (!panel) return;
      // The editor's shortcuts listen on the window: while the question is up, no key is for them.
      e.stopPropagation();
      if (e.key === "Tab") {
        // Moved here and not by the webview: macOS leaves buttons out of the Tab order unless the person asked for them.
        e.preventDefault();
        const stops = [...panel.querySelectorAll<HTMLElement>("input, button")];
        const at = Math.max(
          stops.indexOf(document.activeElement as HTMLElement),
          e.shiftKey ? 0 : -1,
        );
        stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
        return;
      }
      // A key still held down from before the box came up, or one typed at what is behind it, is not an answer.
      const held = e.repeat && ["Enter", " ", "Escape"].includes(e.key);
      if (e.key === "Escape" && !held) keepCurrent.current();
      else if (held || !panel.contains(e.target as Node)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const change = (
    <button
      key="change"
      ref={ready}
      type="button"
      onClick={() => answer(true)}
      className="rounded-md bg-neutral-100 px-3 py-1.5 text-sm font-medium text-neutral-900 hover:bg-white"
    >
      Change to Match
    </button>
  );
  const keep = (
    <button
      key="keep"
      type="button"
      onClick={() => answer(false)}
      className="rounded-md px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-800"
    >
      Keep Current
    </button>
  );

  return (
    // A click never takes the focus from the buttons, so Enter goes on answering with the one that has it.
    <div
      className="fixed inset-0 z-[105] flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${ids}-title`}
        aria-describedby={`${ids}-message`}
        className="max-h-full w-[460px] max-w-[92vw] overflow-y-auto rounded-xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100 shadow-xl"
      >
        <h1 id={`${ids}-title`} className="text-lg font-semibold tracking-tight">
          {question.title}
        </h1>
        <p id={`${ids}-message`} className="for-person mt-2 whitespace-pre-line">
          {question.message}
        </p>
        <label className="mt-4 inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            aria-describedby={`${ids}-remember`}
            className="accent-accent"
          />
          Don't ask again
        </label>
        <p id={`${ids}-remember`} className="for-person mt-1 pl-6">
          Remembers your answer for every project. To change it later, use View &gt; Show Inspector
          with nothing selected.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          {isMac() ? [keep, change] : [change, keep]}
        </div>
      </div>
    </div>
  );
}
