// What the person has typed and not sent, box by box, and whether the box on screen holds any.
//
// The rule (art-daddy/backlog#921): what the person typed and has not sent stays in the box until they send it or clear
// it. A box is made again whenever its screen is (the profile and Back, the Assistant hidden and shown, the Credits
// screen and Back, another project and back), so what each box holds lives here, in memory and never on disk, and a box
// made again starts from it, whether paid plans are open or not. A project's chat box is kept by project, and each chat
// of the project keeps its own: store/chat.ts parks the box with the chat it puts away and gives the chat it opens its
// own back (switchChatDraft). The prompt on Home is kept on its own.
//
// A file on its way into a box (an import, a document being read) belongs to the box it was attached in, not to
// whichever box is on screen when it comes in: the box carries it (beginAttach) wherever the box goes, and it lands
// there.
//
// The wake for words the assistant was told were not ready must not start a turn while a draft sits in the box on
// screen (a turn turns Send into Stop, and the draft could not be sent), so that box says here, when its content goes
// from empty to something and back, and the wake asks at the moment it would start.
import { create } from "zustand";

import type { Attachment } from "../api/types";
import { mentionKey, type Mention } from "../timeline/mentions";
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

/** A file on its way into a box (beginAttach). */
export interface Incoming {
  readonly id: string;
  /** The name of a document the reader is reading, shown on its chip; absent for an import. */
  readonly reading?: string;
}

/** What a project's chat box holds: what it would send. */
export interface DraftContent {
  text: string;
  attachments: Attachment[];
  mentions: Mention[];
  /** The files on their way into this box, present only while there are any. */
  incoming?: Incoming[];
}

/** What the prompt on Home holds: what Start would make the project with. */
export interface HomeDraft {
  text: string;
  footage: Footage[];
  aspect: string;
}

/** A box that holds nothing. */
export const EMPTY_DRAFT: DraftContent = Object.freeze({
  text: "",
  attachments: Object.freeze([]) as unknown as Attachment[],
  mentions: Object.freeze([]) as unknown as Mention[],
});

type Boxes = ReadonlyMap<string, DraftContent>;

interface Drafts {
  /** Each project's box, by project: what the chat open there would send. */
  open: Boxes;
  /** The boxes of each project's chats that are put away, by project and then by chat. */
  parked: ReadonlyMap<string, Boxes>;
  /** The prompt on Home. */
  home: HomeDraft | null;
}

// Maps, not objects: a chat id or project id is never mistaken for something every object has.
const NO_DRAFTS: Drafts = { open: new Map(), parked: new Map(), home: null };
const useDrafts = create<Drafts>(() => NO_DRAFTS);

/** Nothing typed (not even a space), nothing attached or on its way, no chip: a box like this is let go. */
const holdsNothing = (d: DraftContent): boolean =>
  d.text === "" && d.attachments.length === 0 && d.mentions.length === 0 && !d.incoming?.length;

function withBox(boxes: Boxes, key: string, draft: DraftContent): Boxes {
  const next = new Map(boxes);
  if (holdsNothing(draft)) next.delete(key);
  else next.set(key, draft);
  return next;
}

/** Two boxes made one: the words of each, the first's first, each file and chip once, and what is on its way into
 *  either. */
function joinDrafts(first: DraftContent, then: DraftContent): DraftContent {
  if (holdsNothing(then)) return first;
  if (holdsNothing(first)) return then;
  const paths = new Set(first.attachments.map((a) => a.path));
  const keys = new Set(first.mentions.map(mentionKey));
  const joined: DraftContent = {
    text: [first.text, then.text].filter((t) => t !== "").join("\n\n"),
    attachments: [...first.attachments, ...then.attachments.filter((a) => !paths.has(a.path))],
    mentions: [...first.mentions, ...then.mentions.filter((m) => !keys.has(mentionKey(m)))],
  };
  const incoming = [...(first.incoming ?? []), ...(then.incoming ?? [])];
  if (incoming.length) joined.incoming = incoming;
  return joined;
}

/** What the chat box of `projectId` holds. */
export function chatDraft(projectId: string): DraftContent {
  return useDrafts.getState().open.get(projectId) ?? EMPTY_DRAFT;
}

/** The same, for the box itself: it shows again whenever this changes. */
export function useChatDraft(projectId: string): DraftContent {
  return useDrafts((s) => s.open.get(projectId) ?? EMPTY_DRAFT);
}

/** The person typed, attached, sent or cleared in the box of `projectId`, or a chip beside it changed (store/chat.ts
 *  says so). Every character is kept as typed. */
export function editChatDraft(
  projectId: string,
  edit: (draft: DraftContent) => DraftContent,
): void {
  useDrafts.setState((s) => {
    const was = s.open.get(projectId) ?? EMPTY_DRAFT;
    const now = edit(was);
    if (
      now.text === was.text &&
      now.attachments === was.attachments &&
      now.mentions === was.mentions &&
      now.incoming === was.incoming
    )
      return s;
    return { open: withBox(s.open, projectId, now) };
  });
}

let attaching = 0;

/** A file is on its way into the box of `projectId`: an import, or a document the reader is reading (`reading` names
 *  it, for its chip). It belongs to that box wherever the box goes before it comes in: put away with its chat, carried
 *  by New chat, handed over with an empty chat that is dropped. Call what this returns once, with what came in (nothing
 *  when it failed or was refused): it lands in that box, or nowhere when the box went with a deleted chat. */
export function beginAttach(
  projectId: string,
  reading?: string,
): (landed: readonly Attachment[]) => void {
  const ticket: Incoming = {
    id: `attach-${++attaching}`,
    ...(reading === undefined ? {} : { reading }),
  };
  editChatDraft(projectId, (d) => ({ ...d, incoming: [...(d.incoming ?? []), ticket] }));
  let landed = false;
  return (files) => {
    if (landed) return;
    landed = true;
    useDrafts.setState((s) => landIn(s, projectId, ticket.id, files));
  };
}

/** The box of `projectId` that carries ticket `id`, open or put away, with the files in it and the ticket gone. */
function landIn(
  s: Drafts,
  projectId: string,
  id: string,
  files: readonly Attachment[],
): Partial<Drafts> {
  const carries = (d: DraftContent) => d.incoming?.some((t) => t.id === id) ?? false;
  const arrived = (d: DraftContent): DraftContent => {
    const next: DraftContent = {
      text: d.text,
      attachments: files.length ? [...d.attachments, ...files] : d.attachments,
      mentions: d.mentions,
    };
    const rest = (d.incoming ?? []).filter((t) => t.id !== id);
    if (rest.length) next.incoming = rest;
    return next;
  };
  const open = s.open.get(projectId);
  if (open && carries(open)) return { open: withBox(s.open, projectId, arrived(open)) };
  const chats = s.parked.get(projectId);
  if (chats)
    for (const [chat, box] of chats) {
      if (!carries(box)) continue;
      const rest = withBox(chats, chat, arrived(box));
      const parked = new Map(s.parked);
      if (rest.size) parked.set(projectId, rest);
      else parked.delete(projectId);
      return { parked };
    }
  return s;
}

/** A chat of `projectId` is opened in place of the one on screen (store/chat.ts). The box goes with the chat it was
 *  typed in: the chat left is put away under `leaving` with its box, and the chat opened shows its own again, or an
 *  empty box. A chat left with no messages is dropped rather than put away (`leaving` null), and what its box held goes
 *  with the person: after what the chat opened held. Returns the chips the box holds now, for the chat. */
export function switchChatDraft(
  projectId: string,
  leaving: string | null,
  opening: string,
): Mention[] {
  let mentions = EMPTY_DRAFT.mentions;
  useDrafts.setState((s) => {
    const box = s.open.get(projectId) ?? EMPTY_DRAFT;
    const chats = new Map(s.parked.get(projectId));
    const own = chats.get(opening) ?? EMPTY_DRAFT;
    chats.delete(opening);
    if (leaving !== null && !holdsNothing(box)) chats.set(leaving, box);
    const now = leaving === null ? joinDrafts(own, box) : own;
    mentions = now.mentions;
    const parked = new Map(s.parked);
    if (chats.size) parked.set(projectId, chats);
    else parked.delete(projectId);
    return { open: withBox(s.open, projectId, now), parked };
  });
  return mentions;
}

/** A put-away chat of `projectId` was deleted: its box goes with it. */
export function dropChatDraft(projectId: string, chatId: string): void {
  useDrafts.setState((s) => {
    const chats = s.parked.get(projectId);
    if (!chats?.has(chatId)) return s;
    const rest = new Map(chats);
    rest.delete(chatId);
    const parked = new Map(s.parked);
    if (rest.size) parked.set(projectId, rest);
    else parked.delete(projectId);
    return { parked };
  });
}

/** The prompt on Home says what it holds now: kept while it holds words or footage. */
export function keepHomeDraft(draft: HomeDraft): void {
  useDrafts.setState({ home: isDraft(draft.text, draft.footage.length) ? draft : null });
}

/** What the prompt on Home held when it was last on screen, if anything: Home made again starts from it. */
export function keptHomeDraft(): HomeDraft | null {
  return useDrafts.getState().home;
}

// The box a Restore Checkpoint filled with the prompt it took out of the chat, as the restore left it, and the chat it was
// filled in. Undo restore in that chat empties the box again only while it is still exactly that box, however often it
// was made in between: the prompt is back in the chat, and a box still holding it would send it twice. Anything done to
// the box since (a character typed or deleted, even back to the same words, a file attached or removed, a chip) makes
// it the person's, and it stays.
const restoredBoxes = new Map<string, { chatId: string | null; box: DraftContent }>();

/** A Restore Checkpoint in chat `chatId` of `projectId` hands the prompt it took out back to the box, in place of the
 *  words and files the box held. */
export function putBackRestoredPrompt(
  projectId: string,
  chatId: string | null,
  prompt: { text: string; attachments: Attachment[] },
): void {
  editChatDraft(projectId, (d) => ({ ...d, text: prompt.text, attachments: prompt.attachments }));
  restoredBoxes.set(projectId, { chatId, box: chatDraft(projectId) });
}

/** Undo restore in chat `chatId` of `projectId` brought the prompt back into the chat: the box gives up its words and
 *  files if it is still exactly as the restore left it. */
export function takeBackRestoredPrompt(projectId: string, chatId: string | null): void {
  const noted = restoredBoxes.get(projectId);
  if (!noted || noted.chatId !== chatId) return;
  restoredBoxes.delete(projectId);
  if (chatDraft(projectId) === noted.box)
    editChatDraft(projectId, (d) => ({ ...d, text: "", attachments: [] }));
}

/** Tests only. */
export function __resetComposer(): void {
  useComposer.setState({ hasDraft: false });
  useDrafts.setState(NO_DRAFTS, true);
  restoredBoxes.clear();
}
