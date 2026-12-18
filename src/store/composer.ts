// Whether the person has an unsent draft in the chat box, and the draft itself while the box is away.
//
// The chat box keeps its text in the component, where nothing else can see it. The wake for words the
// assistant was told were not ready must not start a turn while a draft sits there (a turn turns Send into
// Stop, and the draft could not be sent), so the box says here, when its content goes from empty to
// something and back, and the wake asks at the moment it would start.
//
// The box goes whenever the project's screen does (Plans & credits, the profile, the chat pane hidden), so it
// also tells this module what it holds, and a box that comes back for the same project starts from it.
import { create } from "zustand";

import type { Attachment } from "../api/types";
import type { Mention } from "../timeline/mentions";

interface ComposerState {
  /** True while the box holds text or an attachment that has not been sent. */
  hasDraft: boolean;
  setDraft: (hasDraft: boolean) => void;
}

export const useComposer = create<ComposerState>((set) => ({
  hasDraft: false,
  setDraft: (hasDraft) => set((s) => (s.hasDraft === hasDraft ? s : { hasDraft })),
}));

export function composerHasDraft(): boolean {
  return useComposer.getState().hasDraft;
}

/** Whether a box's content counts as a draft: any visible character, or something attached. */
export function isDraft(text: string, attachments: number): boolean {
  return text.trim().length > 0 || attachments > 0;
}

/** What a box holds: what it would send. */
export interface DraftContent {
  text: string;
  attachments: Attachment[];
  mentions: Mention[];
}

// The last box's draft, for its project. Only in memory, never on disk, and one: a box that holds nothing lets it go, so
// it comes back only to the project it was written in, with no other box in between.
let kept: (DraftContent & { projectId: string }) | null = null;

/** The box for `projectId` says what it holds now. */
export function keepDraft(projectId: string, draft: DraftContent): void {
  kept = isDraft(draft.text, draft.attachments.length + draft.mentions.length)
    ? { projectId, ...draft }
    : null;
}

/** What the box for `projectId` held when it went away, if it held anything. */
export function keptDraft(projectId: string): DraftContent | null {
  if (!kept || kept.projectId !== projectId) return null;
  const { text, attachments, mentions } = kept;
  return { text, attachments, mentions };
}

/** Tests only. */
export function __resetComposer(): void {
  useComposer.setState({ hasDraft: false });
  kept = null;
}
