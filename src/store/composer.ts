// Whether the person has an unsent draft in the chat box, and a draft itself while the Credits screen is open in its
// place.
//
// The chat box keeps its text in the component, where nothing else can see it. The wake for words the
// assistant was told were not ready must not start a turn while a draft sits there (a turn turns Send into
// Stop, and the draft could not be sent), so the box says here, when its content goes from empty to
// something and back, and the wake asks at the moment it would start.
//
// The Credits screen opens in place of the screen the person was typing on (a project with its chat box, or Home with
// its prompt), and Back makes that screen again. So each box also tells this module what it holds, the Credits screen
// says when it opens, and a box made again after it opened starts from what it held. A box made again with no visit to
// the Credits screen in between (after the profile, the chat pane hidden, another project) starts empty, as it always
// has; with billing off the Credits screen never opens, so nothing comes back (review of art-daddy/artdaddy#235).
import { create } from "zustand";

import type { Attachment } from "../api/types";
import type { Mention } from "../timeline/mentions";
import type { Footage } from "./firstPrompt";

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

/** What a project's chat box holds: what it would send. */
export interface DraftContent {
  text: string;
  attachments: Attachment[];
  mentions: Mention[];
}

/** What the prompt on Home holds: what Start would make the project with. */
export interface HomeDraft {
  text: string;
  footage: Footage[];
  aspect: string;
}

// The last box's draft. Only in memory, never on disk, and one: a box that holds nothing lets it go, so it comes back
// only to the box it was written in, with no other box in between.
let kept:
  | { box: "project"; projectId: string; draft: DraftContent }
  | { box: "home"; draft: HomeDraft }
  | null = null;
// Whether the Credits screen opened after the last box said what it held.
let plansSince = false;

/** The box for `projectId` says what it holds now. */
export function keepDraft(projectId: string, draft: DraftContent): void {
  plansSince = false;
  kept = isDraft(draft.text, draft.attachments.length + draft.mentions.length)
    ? { box: "project", projectId, draft }
    : null;
}

/** What the box for `projectId` held when the Credits screen opened in its place, if it held anything. */
export function keptDraft(projectId: string): DraftContent | null {
  return plansSince && kept?.box === "project" && kept.projectId === projectId ? kept.draft : null;
}

/** The prompt on Home says what it holds now. */
export function keepHomeDraft(draft: HomeDraft): void {
  plansSince = false;
  kept = isDraft(draft.text, draft.footage.length) ? { box: "home", draft } : null;
}

/** What the prompt on Home held when the Credits screen opened in its place, if it held anything. */
export function keptHomeDraft(): HomeDraft | null {
  return plansSince && kept?.box === "home" ? kept.draft : null;
}

/** The Credits screen opened (src/billing/BillingPage.tsx): the box it replaced starts from its draft after Back. */
export function plansOpened(): void {
  plansSince = true;
}

/** Tests only. */
export function __resetComposer(): void {
  useComposer.setState({ hasDraft: false });
  kept = null;
  plansSince = false;
}
