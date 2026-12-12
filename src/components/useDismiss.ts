import { useEffect, type RefObject } from "react";

/** Why a popover closed by itself: a press outside it, or Escape (after which the keyboard's focus belongs back on the
 *  button that opened it). */
export type DismissReason = "outside" | "escape";

/** Close a popover on a press outside `root` or on Escape, while it is open. The message box's menus and panels share
 *  it, as the chat history menu does the same by hand. */
export function useDismiss(
  open: boolean,
  root: RefObject<HTMLElement | null>,
  close: (reason: DismissReason) => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close("outside");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close("escape");
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, root, close]);
}
