import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { contextUse, estimatedWindow } from "../agent/contextWindow";
import { DOCUMENT_EXTENSIONS, attachDocument as attachForReadFile } from "../agent/documents";
import { PAID_TOOLS } from "../agent/loop";
import { paidToolCredits, type GenerationRecord } from "../agent/toolCredits";
import { startDesktopSignIn } from "../api/desktopAuth";
import { recordContextMeter, type ContextMeterChat } from "../api/agentEvents";
import type { Attachment, FileNode } from "../api/types";
import type { FeedbackKind } from "../api/feedback";
import { BRAND } from "../brand";
import { isOutOfCredits } from "../lib/outOfCredits";
import DiscordCreditsCta from "./DiscordCreditsCta";
import GetMoreCreditsButton from "./GetMoreCreditsButton";
import { followProjectFiles } from "../lib/libraryFollow";
import { onOsDragOver, onOsDrop, webOwnsFileDrops } from "../lib/osDrop";
import {
  acceptDroppedFiles,
  acceptDroppedPaths,
  filesFromItems,
  uploadFiles as importFiles,
  importFootage,
  importPaths,
  leaveOutAppleDouble,
  MEDIA_RE,
} from "../lib/upload";
import { useChat } from "../store/chat";
import { waitedLine } from "../store/approvalNote";
import {
  beginAttach,
  chatDraft,
  editChatDraft,
  isDraft,
  putBackRestoredPrompt,
  takeBackRestoredPrompt,
  useChatDraft,
  useComposer,
  type Landing,
} from "../store/composer";
import { effortsFor } from "../store/chatControls";
import { compactNow, provideCompactNow } from "../store/compactNow";
import { openCompactDialog } from "../store/compactDialog";
import { LONG_WINDOW } from "../store/contextSize";
import { attachDocument, isDocumentPath, provideDocumentReader } from "../store/documentReader";
import { chatTitle, restoreOffer, type Turn } from "../store/chatTranscript";
import { useAuth } from "../store/auth";
import { useEditor } from "../store/editor";
import { onProjectJobsChanged, openedProjectJobs } from "../tools/genJobs";
import {
  discardFirstPrompt,
  peekFirstFootage,
  peekFirstPrompt,
  takeFirstFootage,
  takeFirstPrompt,
} from "../store/firstPrompt";
import { frameAtSeconds } from "../timeline/frames";
import { mentionKey, mentionLabel } from "../timeline/mentions";
import {
  buildMentionOptions,
  detectAtQuery,
  stripAtQuery,
  type MentionOption,
} from "../timeline/mentionOptions";
import { ApprovalStack } from "./ApprovalBar";
import ChatHistoryMenu, { ICON_BUTTON, PlusIcon } from "./ChatHistoryMenu";
import CompactDialog from "./CompactDialog";
import CompactingLine from "./CompactingLine";
import CompactionNote from "./CompactionNote";
import ConfirmDialog from "./ConfirmDialog";
import ContextRing from "./ContextRing";
import EffortWindowPanel from "./EffortWindowPanel";
import { TooLongActions, TooLongNotice } from "./TooLongCard";
import {
  compactionOf,
  endedTooLong,
  isHiddenCompaction,
  isTooLongPart,
  shownParts,
  undoableCompaction,
} from "../agent/compaction";
import MessagePart from "./MessagePart";
import { CONTINUED_NOTE, isContinuePrompt, turnToContinue } from "../agent/cutReply";
import ModelPicker from "./ModelPicker";
import { Pane } from "./Pane";
import PermissionModeMenu from "./PermissionModeMenu";
import ReportProblemDialog from "./ReportProblemDialog";
import { trackLabelById } from "./timeline/labels";
import StatusLine from "./StatusLine";
import ToolCalls from "./ToolCalls";
import ExportCard from "./ExportCard";
import SpeechCardPane from "./SpeechCardPane";
import { buildRows, type SummaryContext, type TranscriptRow } from "./toolSummary";
import { STARTER_PROMPTS } from "./starterPrompts";
import { jobNoteSummary } from "./jobNoteSummary";
import NotEnoughCreditsLink, { saysNotEnoughCredits } from "./NotEnoughCreditsLink";
import { Button, cn } from "./ui";
import { useRefusalWording } from "./useRefusalWording";
import McpChip from "./McpChip";
import { useProjectNotice } from "../store/projectNotice";
import { attachmentsFromUploads, mediaKindFromName } from "./chatMedia";
import { pickAttachPaths } from "./attachDialog";

const COMPOSER_MIN_HEIGHT = 40;
const COMPOSER_MAX_HEIGHT = 220;

/** Does this finished turn reply to a refusal for credits, in the agent's own words? A tool refused for credits, or the
 *  app's note of a background job refused for them, and then the agent's reply: the top bar's "Get more credits" follows
 *  that reply (art-daddy/backlog#846). */
function answersCreditRefusal(turn: Turn, rows: TranscriptRow[]): boolean {
  if (turn.status !== "done") return false;
  const refusal = (text: string | undefined) =>
    !!text && (isOutOfCredits(text) || saysNotEnoughCredits(text));
  let refused = turn.system === true && refusal(turn.userText);
  for (const row of rows) {
    if (row.kind === "tools") refused ||= row.calls.some((c) => !c.ok && refusal(c.error));
    else if (refused && row.part.kind === "text" && String(row.part.text ?? "").trim() !== "")
      return true;
  }
  return false;
}

/** The line under a reply (backlog#840). "working" only while the chat runs that reply: the busy flag, which the Stop
 *  button is drawn from. "waiting" (for the person's OK, never a spinner) only while a card for it is up: the cards are
 *  drawn from the same list. Nothing under any other reply, whatever its status says: a reply a new message replaced,
 *  one paused at Continue and one whose other card was answered each said "working…" with nothing running. */
function lineUnder(
  status: Turn["status"],
  last: boolean,
  running: boolean,
  cards: number,
): "working" | "waiting" | null {
  if (!last) return null;
  if (status === "streaming") return running ? "working" : null;
  if (status === "awaiting") return cards > 0 ? "waiting" : null;
  return null;
}

/** Flatten the project file tree to library media refs for the @ picker. */
function collectMediaRefs(nodes: FileNode[]): { ref: string; name: string; kind: string }[] {
  const out: { ref: string; name: string; kind: string }[] = [];
  for (const n of nodes) {
    if (n.type === "dir") out.push(...collectMediaRefs(n.children ?? []));
    else if (MEDIA_RE.test(n.name))
      out.push({ ref: n.path, name: n.name, kind: mediaKindFromName(n.name) });
  }
  return out;
}

/** A document for the reader, and how it comes in to the box it was attached in. */
interface DocumentToRead {
  path: string;
  land: Landing;
}

/** The name on a document's chip while it is read. */
const documentName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Outline thumbs-up/down (Copilot-style): muted stroke icon that fills in when
 *  selected. `down` flips to the thumbs-down glyph. */
function ThumbIcon({ down = false, filled = false }: { down?: boolean; filled?: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {down ? (
        <>
          <path d="M17 14V2" />
          <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
        </>
      ) : (
        <>
          <path d="M7 10v12" />
          <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
        </>
      )}
    </svg>
  );
}

export default function ChatView({ onHide }: { onHide?: () => void } = {}) {
  const {
    turns,
    projectId,
    transcriptId,
    closing,
    streaming,
    pending,
    execWork,
    waitedNote,
    notePrice,
    session,
    model,
    effort,
    mode,
    error,
    setControls,
    send,
    approve,
    deny,
    restoreTo,
    stop,
    canContinue,
    continueRun,
    continueReply,
    canRetry,
    retry,
    pendingMentions,
    addMention,
    removeMention,
    sendFeedback,
    switching,
    rewind,
    restored: restoreRecord,
    newChat,
    listChats,
    openChat,
    deleteChat,
    undoRestore,
    confirmRewind,
    cancelRewind,
  } = useChat();
  const aiStatus = useAuth((s) => s.status);
  // A job note and the offer under a reply refused for credits read saved refusals as made now (jobNoteSummary,
  // saysNotEnoughCredits): the chat draws them again as the billing state arrives.
  useRefusalWording();
  // The context window (art-daddy/backlog#229): a compaction running, what to say about one asked for, and its actions.
  const windowChat = useChat();
  const { compacting, compactionNote, undoCompaction, compactAndRetry, roundCredits, setAside } =
    windowChat;
  const compactChatNow = windowChat.compactNow;
  const windowModel = model;
  // The ring's "Compact now" opens the dialog that asks what to keep (store/compactNow.ts is its seam).
  useEffect(() => provideCompactNow(openCompactDialog), []);
  // A document picked with the paperclip or dropped on the chat goes to read_file's reader, which attaches it by a doc_
  // reference (store/documentReader.ts is the message box's seam, agent/documents.ts the reader).
  useEffect(
    () => provideDocumentReader({ extensions: DOCUMENT_EXTENSIONS, attach: attachForReadFile }),
    [],
  );
  const openSignIn = () => void startDesktopSignIn();
  const verifyAuth = useAuth((s) => s.verify);
  const aiReady = aiStatus === "unlocked";
  // What this project's box holds lives in store/composer.ts, not here: a box made again (the profile and Back, the
  // Assistant hidden and shown, the Credits screen and Back) starts from it, and each chat of the project keeps its own
  // (store/chat.ts swaps them as chats are opened).
  const draftKey = projectId ?? "";
  const { text, attachments, incoming } = useChatDraft(draftKey);
  const setText = useCallback(
    (next: string | ((prev: string) => string)) =>
      editChatDraft(draftKey, (d) => ({
        ...d,
        text: typeof next === "function" ? next(d.text) : next,
      })),
    [draftKey],
  );
  const setAttachments = useCallback(
    (next: Attachment[] | ((prev: Attachment[]) => Attachment[])) =>
      editChatDraft(draftKey, (d) => ({
        ...d,
        attachments: typeof next === "function" ? next(d.attachments) : next,
      })),
    [draftKey],
  );
  // A file on its way in (an import, on the paperclip; a document the reader is reading, on its chip) is the box's too:
  // it comes in to the box it was attached in, wherever that box has gone by then (store/composer.ts beginAttach), and a
  // box made again still waits for it. Nothing is sent before it is attached.
  const uploading = incoming?.some((t) => t.reading === undefined) ?? false;
  const readingDocs = (incoming ?? []).flatMap((t) => (t.reading === undefined ? [] : [t.reading]));
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The project's files, for the @ / Add-context picker to list its media from when it opens.
  const projectFiles = useRef<FileNode[]>([]);
  const [picker, setPicker] = useState<{
    query: string;
    options: MentionOption[];
    fromAt: boolean;
  } | null>(null);
  const [rated, setRated] = useState<Record<string, FeedbackKind>>({});
  const [reportingTurn, setReportingTurn] = useState<string | null>(null);

  // The wake for words the assistant was told were not ready must not start a turn while a draft sits in the box (text,
  // a file attached, or a chip added), so the box says here whether it holds one. Cleared when the pane goes: the draft
  // waits in store/composer.ts and no box is left to protect.
  useEffect(() => {
    useComposer.getState().setDraft(isDraft(text, attachments.length + pendingMentions.length));
  }, [text, attachments.length, pendingMentions.length]);
  useEffect(() => () => useComposer.getState().setDraft(false), []);
  const projectDir = useEditor((s) => s.store?.projectDir ?? null);

  useLayoutEffect(() => {
    const composer = composerRef.current;
    if (!composer) return;

    if (!text) {
      composer.style.height = `${COMPOSER_MIN_HEIGHT}px`;
      composer.style.overflowY = "hidden";
      return;
    }

    // Zeroing first makes scrollHeight report the content instead of preserving an
    // accidentally stretched textarea as its own minimum.
    composer.style.height = "0px";
    const contentHeight = Math.max(COMPOSER_MIN_HEIGHT, composer.scrollHeight);
    composer.style.height = `${Math.min(contentHeight, COMPOSER_MAX_HEIGHT)}px`;
    composer.style.overflowY = contentHeight > COMPOSER_MAX_HEIGHT ? "auto" : "hidden";
  }, [text]);

  // Tool summaries name a track the way the ruler does. Subscribed rather than read once,
  // so adding a track relabels the sentences with it. A track the transcript mentions but
  // the timeline no longer has keeps its raw id, which is at least honest.
  const tracks = useEditor((s) => s.timeline?.tracks);
  const summaryCtx: SummaryContext = useMemo(() => {
    const byId = trackLabelById(tracks ?? []);
    return { trackLabel: (id: string) => byId[id] ?? id };
  }, [tracks]);

  // Thumbs / report: optimistically mark the turn, roll back if the upload fails.
  const rate = (turnId: string, kind: FeedbackKind, requestId?: string) => {
    setRated((r) => ({ ...r, [turnId]: kind }));
    void sendFeedback(kind, { requestId }).then((ok) => {
      if (!ok)
        setRated((r) => {
          const n = { ...r };
          delete n[turnId];
          return n;
        });
    });
  };

  // A report carries the user's note, so it is marked sent only once stored (the
  // dialog stays open on failure so the typed text survives a retry).
  const submitReport = async (note: string): Promise<boolean> => {
    const turnId = reportingTurn;
    if (!turnId) return false;
    const ok = await sendFeedback("report", { note });
    if (ok) {
      setRated((r) => ({ ...r, [turnId]: "report" }));
      setReportingTurn(null);
    }
    return ok;
  };

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [turns, streaming]);

  // What the user typed in the assistant pane before this project existed. A box made again that already holds
  // something (that prompt, changed) keeps what it holds.
  useEffect(() => {
    const first = projectId ? peekFirstPrompt(projectId) : null;
    if (first && projectId && !chatDraft(projectId).text) setText(first);
  }, [projectId, setText]);

  useEffect(() => {
    if (!projectId || !transcriptId || !aiReady || closing || streaming || uploading) return;
    if (turns.some((turn) => !turn.system)) {
      discardFirstPrompt(projectId);
      return;
    }
    // The footage they chose on the start screen is still to come in: the first message goes out with it.
    if (peekFirstFootage(projectId).length) return;
    const first = takeFirstPrompt(projectId);
    if (!first) return;
    const withFootage = attachments;
    setText("");
    setAttachments([]);
    void send(first, withFootage);
  }, [
    projectId,
    transcriptId,
    aiReady,
    closing,
    streaming,
    uploading,
    turns,
    send,
    attachments,
    setText,
    setAttachments,
  ]);

  // The files for the @ / Add-context picker; follows the library like FileTree does. Kept in a ref and their media
  // listed when the picker opens, so a change to the library does not draw the whole chat again (review-230 r2 of
  // backlog#740, R2-1).
  useEffect(() => {
    projectFiles.current = [];
    if (!projectId) return;
    return followProjectFiles(projectId, { tree: (t) => void (projectFiles.current = t) });
  }, [projectId]);

  // Read the LIVE editor state on demand (not via a subscription) so scrubbing
  // the playhead doesn't re-render the whole transcript.
  const openPicker = (query: string, fromAt: boolean) => {
    const ed = useEditor.getState();
    const fps = Number(ed.timeline?.canvas?.fps) || 30;
    const options = buildMentionOptions(
      {
        timeline: ed.timeline,
        playheadFrame: ed.timeline ? frameAtSeconds(ed.playhead, fps) : null,
        selectedRange: ed.selectedRange,
        selectedGap: ed.selectedGap,
        media: collectMediaRefs(projectFiles.current),
      },
      query,
    );
    setPicker({ query, options, fromAt });
  };

  const chooseMention = (opt: MentionOption) => {
    addMention(opt.mention);
    if (picker?.fromAt) setText((t) => stripAtQuery(t));
    setPicker(null);
  };

  const onChangeText = (v: string) => {
    setText(v);
    const q = detectAtQuery(v);
    if (q !== null) openPicker(q, true);
    else if (picker?.fromAt) setPicker(null);
  };

  // The footage they chose on the start screen comes in as soon as the project is open, before anything is
  // sent: an import needs the open project's store, so it could not happen on the start screen, and the first
  // message waits for it (above) so that it goes out with the footage attached (T-30).
  const liveProject = useRef(projectId);
  liveProject.current = projectId;
  const storeReady = useEditor((s) => !!projectId && s.projectId === projectId && !!s.store);
  useEffect(() => {
    if (!projectId || !storeReady) return;
    const footage = takeFirstFootage(projectId);
    if (!footage.length) return;
    const land = beginAttach(projectId);
    void importFootage(projectId, footage)
      .then((landed) => {
        // They left this project while it came in. Its footage is in its library, but the first message must
        // not go out later, on their return, without it.
        if (liveProject.current !== projectId) {
          discardFirstPrompt(projectId);
          return;
        }
        // None of it came in (the importer said why): their text waits in the composer, and nothing goes to
        // the agent without the footage they chose.
        if (landed.length === 0) discardFirstPrompt(projectId);
        else land(attachmentsFromUploads(landed));
      })
      .catch(() => discardFirstPrompt(projectId))
      .finally(() => land([]));
  }, [projectId, storeReady]);

  // Documents go to the reader (store/documentReader.ts) one at a time, each on its own chip from the moment it was
  // attached; what the reader gives back comes in to the box it was attached in, and why it could not be is said. A
  // project left meanwhile gets none of them.
  const readDocuments = useCallback(
    async (documents: readonly DocumentToRead[]) => {
      const pid = projectId ?? null;
      try {
        for (const { path, land } of documents) {
          const got = await attachDocument(path, pid);
          if ((liveProject.current ?? null) === pid) {
            if (got.ok) land([got.attachment]);
            else useProjectNotice.getState().notify(got.reason);
          }
          land([]);
        }
      } finally {
        // A document the reader never got to must not hold Send back.
        for (const { land } of documents) land([]);
      }
    },
    [projectId],
  );

  const uploadFiles = async (files: File[]) => {
    if (!projectId || files.length === 0) return;
    const land = beginAttach(projectId);
    try {
      // Through the shared importer, which REPORTS a failure. Importing here directly is how
      // a rejected attach became an unhandled rejection and the user saw nothing at all.
      land(attachmentsFromUploads(await importFiles(projectId, files)));
    } catch (e) {
      // uploadFiles reports per-FILE failures; this catches a throw of the boundary itself, which
      // would otherwise be an unhandled rejection and show the user nothing at all.
      useProjectNotice
        .getState()
        .notify(`Couldn't attach: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      land([]);
    }
  };

  // A file dropped on the composer attaches it. On desktop the drop arrives from Tauri as a
  // PATH, so it is LINKED in place exactly like File > Import rather than copied; the composer
  // had no drop target of any kind before, so dropping media here did nothing at all.
  useEffect(() => {
    if (!projectId) return;
    const off = onOsDrop("chat", (d) => {
      setDragOver(false);
      // A document goes to the reader; everything else through the door every drop uses. Each is on its way into this
      // box from the moment it is dropped.
      void readDocuments(
        d.paths
          .filter((p) => isDocumentPath(p))
          .map((path) => ({ path, land: beginAttach(projectId, documentName(path)) })),
      );
      const media = acceptDroppedPaths(
        d.paths.filter((p) => !isDocumentPath(p)),
        projectId,
      );
      if (!media.length) return;
      const land = beginAttach(projectId);
      void importPaths(projectId, media)
        .then((uploaded) => land(attachmentsFromUploads(uploaded)))
        .finally(() => land([]));
    });
    const offOver = onOsDragOver((d) => setDragOver(d?.target === "chat"));
    return () => {
      off();
      offOver();
    };
  }, [projectId, readDocuments]);

  /** Desktop opens the OS dialog; the hidden input is the WEB fallback only — a file input
   *  never opens on macOS while the window keeps native drag-drop. Documents go to the reader, the rest into the
   *  library by reference. Everything one Attach picks is on its way into the box it was clicked in, from the click:
   *  the box on screen when the picker closes, or when a file comes in, may be another chat's. */
  const onAttachClick = async () => {
    if (!projectId) return;
    const land = beginAttach(projectId);
    let documents: DocumentToRead[] = [];
    try {
      const picked = await pickAttachPaths();
      if (picked === null) {
        fileInputRef.current?.click();
        return;
      }
      documents = picked
        .filter((p) => isDocumentPath(p))
        .map((path) => ({ path, land: land.alongside(documentName(path)) }));
      // A Mac's hidden `._` files picked with the clips are left out, and the person is told once.
      const media = leaveOutAppleDouble(
        picked.filter((p) => !isDocumentPath(p)),
        projectId,
        "reference",
      );
      if (media.length) land(attachmentsFromUploads(await importPaths(projectId, media)));
    } catch (e) {
      useProjectNotice
        .getState()
        .notify(`Couldn't attach: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      land([]);
    }
    await readDocuments(documents);
  };

  const onPickFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // allow re-picking the same file
    await uploadFiles(files);
  };

  // Ctrl/Cmd+V of a clipboard image/video auto-attaches it (Copilot-style). Shared with the
  // library's paste: naming the file from the raw MIME subtype produced `.jpeg` / `.quicktime`
  // and imported macOS's preview still of a copied video instead of the video.
  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = filesFromItems(e.clipboardData?.items);
    if (files.length === 0) return;
    e.preventDefault();
    await uploadFiles(files);
  };

  const onSend = () => {
    if (!aiReady) {
      // While a saved session is still being confirmed (an editor opened before it, src/api/earlyStart.ts) there is
      // nothing to sign in to yet: the text stays in the box until the check answers.
      if (aiStatus !== "checking") openSignIn();
      return;
    }
    if (!text.trim() || streaming || switching || uploading || readingDocs.length) return;
    const t = text;
    const atts = attachments;
    setText("");
    setAttachments([]);
    void send(t, atts);
  };

  // The assistant is working, the project is closing, or a chat is being swapped: chats cannot be
  // put away or opened for the moment.
  const busy = streaming || Boolean(pending?.length) || closing || switching;
  const canNewChat = Boolean(projectId) && turns.length > 0 && !busy;
  // How full the chat's window is (the ring under the box), and the standard size the effort panel names: the window of
  // the last round unless that round ran at the longer size.
  const meter = contextUse(session, model);
  const standardWindow = meter.window < LONG_WINDOW ? meter.window : estimatedWindow(model);
  // What the chat's paid tools were charged, for the ring's credits: the project's record of each generation, read again
  // whenever it changes (read at the project's opening, a generation begun, a job ended).
  const [generations, setGenerations] = useState<readonly GenerationRecord[] | null>(null);
  useEffect(() => {
    setGenerations(null);
    if (!projectDir) return;
    let live = true;
    const read = () =>
      void openedProjectJobs(projectDir)?.then(
        (ledger) =>
          live &&
          setGenerations(
            ledger.list().map((j) => ({
              kind: j.kind,
              status: j.status,
              media_refs: j.media_refs,
              charged_credits: j.charged_credits,
            })),
          ),
        () => undefined,
      );
    read();
    const off = onProjectJobsChanged((dir) => {
      if (dir === projectDir) read();
    });
    return () => {
      live = false;
      off();
    };
  }, [projectDir]);
  const toolCredits = useMemo(
    () => paidToolCredits(turns, generations, PAID_TOOLS),
    [turns, generations],
  );
  // Why the ring's two actions cannot be taken right now, if they cannot.
  const ringBlocked = busy
    ? "Available when the assistant is done"
    : canNewChat
      ? undefined
      : "Nothing in this chat yet";
  // The ring's events are filed under this chat, whatever round last labelled the agent's events.
  const meterChat: ContextMeterChat = {
    model,
    project_id: projectId ?? "",
    transcript_id: transcriptId ?? "",
  };
  // The prompt a Restore Checkpoint handed back goes into the box noted with its chat (store/composer.ts), so Undo
  // restore can take it out again while the box is still as the restore left it (an Attach that came to nothing left it
  // so), even one made again in between; another chat or project does not inherit it, and nothing typed or attached
  // since is taken.
  const putBack = (prompt: { text: string; attachments: Attachment[] }) =>
    putBackRestoredPrompt(draftKey, transcriptId, prompt);

  // Restoring a checkpoint takes the conversation back to before that prompt, so the prompt
  // and everything after it leave the transcript and the text returns to the composer, ready
  // to edit and resend. Undo restore brings it all back until the next message. When the project has changed
  // since this chat last touched it, the store asks first (`rewind`) and nothing happens yet.
  const onRestore = async (turnId: string) => {
    const prompt = await restoreTo(turnId);
    if (prompt) putBack(prompt);
  };

  // The prompt is back in the chat, so a composer still holding exactly what the restore put there would send it twice.
  const onUndoRestore = async (opts?: { confirmed?: boolean }) => {
    if (!(await undoRestore(opts))) return;
    takeBackRestoredPrompt(draftKey, transcriptId);
  };

  // What Undo restore brings back: the last restore, or a turn an older build's Undo hid at the chat's end.
  const offer = restoreOffer(restoreRecord, turns);
  const restoredTurn = offer ? turns.find((t) => t.id === offer.turnId) : undefined;
  const visibleTurns = turns.filter((t) => !t.undone);
  // The compaction Undo takes back, while its turn is the chat's last and nothing is running.
  const undoableId =
    streaming || switching || closing ? null : (undoableCompaction(turns)?.id ?? null);
  const lastVisibleId = visibleTurns.at(-1)?.id;
  const turnLines = visibleTurns.map((turn) =>
    lineUnder(turn.status, turn.id === lastVisibleId, streaming, pending?.length ?? 0),
  );
  // Each turn's rows: shown below, and read for whether the turn answers a refusal for credits. A call with no answer
  // reads as running only while the chat runs its reply.
  const turnRows = visibleTurns.map((turn, n) =>
    buildRows(
      shownParts(turn, setAside ?? null).filter((p) => !isHiddenCompaction(p)),
      summaryCtx,
      turnLines[n] === "working",
    ),
  );
  // The turn whose cut reply "Continue" carries on: only ever the chat's newest.
  const continuableId = turnToContinue(turns)?.id;

  // "Start a new chat" on the "Too long for this chat" card: the message that did not fit goes to the new chat's
  // composer, so nothing has to be typed again. It is not a restore: no Undo restore takes it back out.
  const newChatWith = async (turn: (typeof turns)[number]) => {
    if (await newChat())
      editChatDraft(draftKey, (d) => ({
        ...d,
        text: turn.userText,
        attachments: turn.attachments,
      }));
  };

  return (
    <Pane
      title="Assistant"
      onHide={onHide}
      className="relative"
      bodyClassName="flex min-h-0 flex-col overflow-hidden"
      actions={
        <>
          <button
            type="button"
            onClick={() => void newChat()}
            disabled={!canNewChat}
            aria-label="New chat"
            title={busy ? "New chat — available when the assistant is done" : "New chat"}
            className={ICON_BUTTON}
          >
            <PlusIcon />
          </button>
          <ChatHistoryMenu
            currentTitle={chatTitle(turns.map((t) => t.userText))}
            busy={busy}
            disabled={!projectId}
            listChats={listChats}
            openChat={openChat}
            deleteChat={deleteChat}
          />
        </>
      }
    >
      {/* Its space above and below is part of what scrolls, so that in a very small window the list can give way entirely. */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 before:block before:h-4 after:block after:h-4"
      >
        {visibleTurns.length === 0 && (
          <div className="pt-2">
            <p className="mb-3 text-center text-sm text-neutral-400">
              Ask anything, or start with:
            </p>
            <div className="space-y-1.5">
              {STARTER_PROMPTS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  disabled={!aiReady}
                  // Fills the composer instead of sending: the user still gets to edit it, and
                  // several of these reach paid generation, so a stray click must not spend.
                  onClick={() => {
                    setText(p.text);
                    composerRef.current?.focus();
                  }}
                  title={p.text}
                  className="flex w-full items-center gap-2 rounded-lg border border-edge bg-neutral-900/60 px-3 py-2 text-left text-sm text-neutral-300 hover:border-neutral-600 hover:bg-neutral-800 hover:text-neutral-100 disabled:opacity-40"
                >
                  <span aria-hidden className="text-neutral-600">
                    ›
                  </span>
                  <span className="truncate">{p.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {visibleTurns.map((turn, n) => (
          <div key={turn.id} className="group space-y-2">
            {turn.checkpoint && (
              <div className="flex justify-center opacity-60 transition-opacity group-hover:opacity-100">
                <button
                  type="button"
                  disabled={streaming || switching}
                  onClick={() => void onRestore(turn.id)}
                  title="Undo back to before this message and put it back in the composer"
                  className="flex items-center gap-1 rounded-full border border-neutral-600 px-2 py-0.5 text-[11px] text-neutral-300 hover:border-neutral-500 hover:bg-neutral-800 hover:text-neutral-100 disabled:opacity-40"
                >
                  ⟲ Restore Checkpoint
                </button>
              </div>
            )}
            {turn.userText &&
              (turn.system ? (
                // The app wrote this, not the user — show it as a note so the transcript never
                // reads as if they typed it.
                <div className="flex justify-center">
                  <div className="max-w-[90%] rounded-md border border-neutral-800 bg-neutral-900/60 px-3 py-1.5 text-center text-[11px] text-neutral-400">
                    {isContinuePrompt(turn.userText)
                      ? CONTINUED_NOTE
                      : jobNoteSummary(turn.userText)}
                    {isOutOfCredits(turn.userText) && (
                      <DiscordCreditsCta refusal={turn.userText} className="block" />
                    )}
                    <NotEnoughCreditsLink text={turn.userText} className="block" />
                  </div>
                </div>
              ) : (
                <div className="flex justify-end">
                  <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-accent/20 px-3 py-2 text-sm">
                    {turn.userText}
                  </div>
                </div>
              ))}
            {turn.attachments.length > 0 && (
              <div className="flex flex-wrap justify-end gap-1">
                {turn.attachments.map((a, i) => (
                  <span
                    key={i}
                    className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-400"
                  >
                    📎 {a.caption ?? a.path}
                  </span>
                ))}
              </div>
            )}
            {(turn.parts.length > 0 || turnLines[n] !== null) && (
              <div className="flex gap-2.5">
                {/* Fixed height + shrink-0: as a stretching flex item it grew to the whole
                    message and squashed the lion. Plated, because the bare mark is line art
                    and at this size it reads as a blob. */}
                <img
                  src="/icon.png"
                  alt=""
                  aria-hidden
                  className="mt-1 h-[26px] w-[26px] shrink-0 self-start rounded-[7px]"
                />
                <div className="min-w-0 flex-1 space-y-2">
                  {turnRows[n].map((row) => {
                    if (row.kind === "tools")
                      return <ToolCalls key={row.key} calls={row.calls} ctx={summaryCtx} />;
                    const compaction = compactionOf(row.part);
                    if (compaction)
                      return (
                        <CompactionNote
                          key={row.key}
                          part={compaction}
                          undoable={compaction.id === undoableId}
                          busy={streaming || switching}
                          onUndo={() => void undoCompaction()}
                        />
                      );
                    if (isTooLongPart(row.part))
                      return <TooLongNotice key={row.key} part={row.part} model={windowModel} />;
                    return <MessagePart key={row.key} part={row.part} />;
                  })}
                  {answersCreditRefusal(turn, turnRows[n]) && <GetMoreCreditsButton />}
                  {turn.id === continuableId && (
                    // Under the cut line of the chat's newest reply: the app asks the agent to carry on (store/chat.ts
                    // continueReply). Gone once anything else is sent; idle while a turn or a compaction runs.
                    <div>
                      <Button
                        variant="primary"
                        onClick={() => void continueReply()}
                        disabled={busy || !aiReady}
                      >
                        Continue
                      </Button>
                    </div>
                  )}
                  {compacting && turn.id === lastVisibleId ? (
                    <CompactingLine since={compacting.startedAt} />
                  ) : (
                    turnLines[n] && <StatusLine waiting={turnLines[n] === "waiting"} />
                  )}
                </div>
              </div>
            )}
            {turn.status === "interrupted" && (
              <p className="pl-[36px] text-[11px] text-neutral-500">
                {waitedNote?.turn === turn.id
                  ? waitedLine(waitedNote)
                  : "This reply was cut short: the app closed or the project was switched before it finished. Send a message to carry on."}
              </p>
            )}
            {turn.status === "done" && (
              <div
                className={cn(
                  "flex items-center gap-0.5 pt-0.5 transition-opacity",
                  rated[turn.id] ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                )}
              >
                <button
                  type="button"
                  onClick={() => rate(turn.id, "up")}
                  disabled={Boolean(rated[turn.id])}
                  title="Good response"
                  aria-label="Good response"
                  className={cn(
                    "rounded-md p-1 text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:hover:bg-transparent",
                    rated[turn.id] === "up" && "text-accent hover:text-accent",
                  )}
                >
                  <ThumbIcon filled={rated[turn.id] === "up"} />
                </button>
                <button
                  type="button"
                  onClick={() => rate(turn.id, "down")}
                  disabled={Boolean(rated[turn.id])}
                  title="Bad response — sends the transcript + timeline to help us fix it"
                  aria-label="Bad response"
                  className={cn(
                    "rounded-md p-1 text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:hover:bg-transparent",
                    rated[turn.id] === "down" && "text-accent hover:text-accent",
                  )}
                >
                  <ThumbIcon down filled={rated[turn.id] === "down"} />
                </button>
              </div>
            )}
            {turn.status === "error" &&
              (endedTooLong(turn.parts) ? (
                // Too long for this chat: compact and send it again, or carry on in a new chat.
                <TooLongActions
                  canCompact={
                    canRetry &&
                    turn.id === turns.at(-1)?.id &&
                    !windowChat.compactBlocked &&
                    !turn.parts.some((p) => isTooLongPart(p) && p.compactable === false)
                  }
                  busy={streaming || switching}
                  onCompactAndRetry={() => void compactAndRetry()}
                  onNewChat={() => void newChatWith(turn)}
                />
              ) : (
                <div className="flex flex-wrap items-center gap-3 self-start">
                  {canRetry && turn.id === turns.at(-1)?.id && (
                    <Button variant="primary" onClick={() => void retry()}>
                      ↻ Try again
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={() => setReportingTurn(turn.id)}
                    disabled={Boolean(rated[turn.id])}
                    className="text-[11px] text-red-300/80 underline hover:text-red-200 disabled:text-neutral-500 disabled:no-underline"
                  >
                    {rated[turn.id] ? "Report sent — thanks" : "Report this problem"}
                  </button>
                </div>
              ))}
          </div>
        ))}
        {compactionNote && (
          <p role="status" className="text-center text-[11px] text-neutral-500">
            {compactionNote}
          </p>
        )}
        {canContinue && (
          <div className="mx-auto flex max-w-[85%] flex-col items-center gap-2 rounded-lg border border-edge bg-neutral-900/60 px-4 py-3 text-center">
            <p className="text-xs text-neutral-400">
              {BRAND.displayName} has been running for a long time — continue to iterate?
            </p>
            <Button variant="primary" onClick={() => void continueRun()}>
              ▶ Continue
            </Button>
          </div>
        )}
      </div>

      {/* What waits for a yes has what the messages above and the message box below leave it (see the typing field). */}
      {!!pending?.length && (
        <ApprovalStack
          pending={pending}
          work={execWork}
          onApprove={approve}
          onDeny={(callId) => deny(undefined, callId)}
          onPrice={notePrice}
        />
      )}

      {error && (
        <div className="border-t border-red-500/30 bg-red-500/10 px-5 py-2 text-xs text-red-300">
          {error}
          {isOutOfCredits(error) && <DiscordCreditsCta refusal={error} className="mt-1 block" />}
        </div>
      )}

      {/* Until the next message is sent, what a Restore Checkpoint (or an older build's Undo) hid is one click from
          coming back, one step at a time, newest first. */}
      {restoredTurn && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-edge bg-neutral-900/60 px-5 py-2 text-xs text-neutral-300"
        >
          <span className="min-w-0 truncate">
            Went back to before &ldquo;{chatTitle([restoredTurn.userText])}&rdquo;.
          </span>
          <button
            type="button"
            onClick={() => void onUndoRestore()}
            disabled={streaming || switching}
            className="shrink-0 rounded px-2 py-0.5 font-medium text-accent hover:bg-neutral-800 disabled:opacity-40"
          >
            Undo restore
          </button>
        </div>
      )}

      <div
        className={cn(
          "shrink-0 border-t border-edge px-5 py-3",
          dragOver && "ring-2 ring-inset ring-accent",
        )}
        data-artdaddy-drop="chat"
        onDragOver={(e) => {
          // Web only: on desktop the page must not claim the drag (see osDrop).
          if (!webOwnsFileDrops()) return;
          if (![...e.dataTransfer.types].includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
        }}
        onDrop={(e) => {
          // Web only: on desktop the drop arrives through osDrop, carrying real paths.
          if (!webOwnsFileDrops()) return;
          setDragOver(false);
          const files = acceptDroppedFiles([...(e.dataTransfer.files ?? [])], projectId ?? "");
          if (!files.length) return;
          e.preventDefault();
          void uploadFiles(files);
        }}
      >
        <ExportCard />
        <SpeechCardPane
          chat={projectDir && transcriptId ? { dir: projectDir, session: transcriptId } : null}
        />
        {picker && picker.options.length > 0 && (
          <div className="mb-2 max-h-56 overflow-y-auto rounded-lg border border-edge bg-neutral-900 py-1 text-sm shadow-xl">
            {picker.options.map((o) => (
              <button
                key={o.key}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  chooseMention(o);
                }}
                className="flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-neutral-800"
              >
                <span className="w-14 shrink-0 text-[10px] uppercase tracking-wide text-neutral-500">
                  {o.group}
                </span>
                <span className="truncate">{o.label}</span>
              </button>
            ))}
          </div>
        )}
        {!aiReady && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-edge bg-neutral-900 px-3 py-2 text-xs text-neutral-400">
            <span>
              {aiStatus === "offline"
                ? "Can't reach the server — editing works offline; reconnect to use AI."
                : aiStatus === "checking"
                  ? "Checking your sign-in…"
                  : // MCP is no longer an alternative to signing in: that door is gated too, so
                    // offering it here would promise something the bridge refuses.
                    "Sign in to use AI. Editing works without it."}
            </span>
            {aiStatus !== "checking" && (
              <Button
                variant="ghost"
                onClick={() => {
                  if (aiStatus === "offline") void verifyAuth();
                  else openSignIn();
                }}
              >
                {aiStatus === "offline" ? "Retry" : "Sign in"}
              </Button>
            )}
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,video/*,audio/*"
          multiple
          className="hidden"
          onChange={(e) => void onPickFiles(e)}
        />
        {/* The message box (the owner's design of 11 Dec 2026, like Copilot's): attach, @ and what is attached on
            its top row, the model and the "Effort · Window" button on its bottom row, Send on the right. The halo
            lives on a wrapper: its ring has to sit OUTSIDE the box's own border, and the box sits above its glow. */}
        <div className={cn("halo relative min-w-0 w-full rounded-lg", streaming && "halo-on")}>
          <div
            role="group"
            aria-label="Message box"
            className="relative z-10 min-w-0 rounded-lg border border-edge bg-neutral-900 p-1.5 focus-within:border-accent"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-0.5">
              <button
                type="button"
                disabled={!projectId || streaming || uploading || !aiReady}
                onClick={() => void onAttachClick()}
                title="Attach"
                aria-label="Attach"
                className={BOX_BUTTON}
              >
                {uploading ? "\u2026" : <PaperclipIcon />}
              </button>
              <button
                type="button"
                disabled={!projectId || streaming || !aiReady}
                onClick={() => (picker && !picker.fromAt ? setPicker(null) : openPicker("", false))}
                title="Add editor context — playhead, range, clip, gap, or media"
                className={BOX_BUTTON}
              >
                @
              </button>
              {attachments.map((a, i) => (
                <span key={i} className={cn(BOX_CHIP, "bg-neutral-800 text-neutral-300")}>
                  <span aria-hidden>{attachmentIcon(a.kind)}</span>
                  <span className="max-w-[160px] truncate">{a.caption ?? a.path}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                    className="px-0.5 text-neutral-500 hover:text-neutral-200"
                    aria-label="remove attachment"
                  >
                    ×
                  </button>
                </span>
              ))}
              {readingDocs.map((name, i) => (
                <span
                  key={`reading-${i}`}
                  role="status"
                  aria-label={`Reading ${name}`}
                  className={cn(BOX_CHIP, "bg-neutral-800 text-neutral-400")}
                >
                  <span aria-hidden className="animate-pulse">
                    {attachmentIcon("document")}
                  </span>
                  <span className="max-w-[160px] truncate">{name}</span>
                  <span aria-hidden>{"\u2026"}</span>
                </span>
              ))}
              {pendingMentions.map((m) => {
                const key = mentionKey(m);
                return (
                  <span key={key} className={cn(BOX_CHIP, "bg-accent/20 text-accent")}>
                    <span className="max-w-[180px] truncate">@{mentionLabel(m)}</span>
                    <button
                      type="button"
                      onClick={() => removeMention(key)}
                      className="px-0.5 text-accent/70 hover:text-accent"
                      aria-label="remove mention"
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
            <textarea
              value={text}
              ref={composerRef}
              disabled={!aiReady}
              onChange={(e) => onChangeText(e.target.value)}
              onPaste={(e) => void onPaste(e)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  onSend();
                }
              }}
              placeholder="Message the editor…"
              rows={1}
              className={cn(
                "block h-10 min-h-10 w-full resize-none overflow-y-hidden bg-transparent px-1.5 py-1.5 text-sm leading-5 outline-none",
                // A long draft gives way to what waits for a yes: in a small window there is no room for both.
                !!pending?.length && "max-h-[calc(100vh-30rem)] !overflow-y-auto",
              )}
            />
            {/* Positioned: the model list and the effort panel open above this row, as drawn. */}
            <div className="relative flex min-w-0 items-center gap-0.5">
              <ModelPicker
                model={model}
                onChange={(v) =>
                  setControls(
                    effortsFor(v).includes(effort) ? { model: v } : { model: v, effort: "low" },
                  )
                }
              />
              <span aria-hidden className="mx-0.5 h-3 w-px shrink-0 bg-neutral-700" />
              <EffortWindowPanel
                model={model}
                effort={effort}
                onEffort={(v) => setControls({ effort: v })}
                chatId={transcriptId}
                standardWindow={standardWindow}
                onLongSessionsPressed={() => recordContextMeter("long_sessions", meter, meterChat)}
              />
              {streaming ? (
                <Button
                  className="ml-auto h-7 shrink-0 px-2 py-0 text-xs"
                  variant="danger"
                  onClick={() => void stop()}
                >
                  ⏹ Stop
                </Button>
              ) : (
                <button
                  type="button"
                  aria-label="Send"
                  title="Send"
                  disabled={
                    uploading || readingDocs.length > 0 || switching || !text.trim() || !aiReady
                  }
                  onClick={onSend}
                  className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-brand text-white transition hover:bg-brand-hi disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand"
                >
                  <SendIcon />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Under the box: the permission mode on the left with the MCP chip, the context ring on the right. Positioned:
            the mode's list opens above this row. */}
        <div className="relative mt-1.5 flex min-w-0 items-center gap-1 text-xs leading-4">
          {/* The mode's name is never cut short in a narrow pane: the MCP chip beside it gives way first. */}
          <div className="shrink-0">
            <PermissionModeMenu mode={mode} onChange={(m) => setControls({ mode: m })} />
          </div>
          <McpChip />
          <div className="ml-auto shrink-0">
            <ContextRing
              session={session}
              model={model}
              toolCredits={toolCredits}
              onNewChat={() => void newChat()}
              onCompactNow={compactNow}
              blocked={ringBlocked}
              onReport={(action, reading, via) =>
                recordContextMeter(action, reading, meterChat, via)
              }
            />
          </div>
        </div>
      </div>
      <ReportProblemDialog
        open={reportingTurn !== null}
        onCancel={() => setReportingTurn(null)}
        onSubmit={submitReport}
      />
      {/* "Compact now" opens this (the context window's popover); the focus line is optional. An approval that came while
          it was open must be answered first: a compaction never runs over one. Where the chat's server cannot take a
          compaction (an older one), it says so and offers a new chat instead. */}
      <CompactDialog
        onCompact={(focus) => compactChatNow(focus)}
        creditsEstimate={roundCredits}
        disabled={closing || switching || Boolean(compacting) || Boolean(pending?.length)}
        blockedReason="Available when the assistant is done"
        unavailable={windowChat.compactBlocked ?? null}
        onNewChat={() => void newChat()}
      />
      {/* Going back replaces the timeline. When something outside this chat changed it since (by
          hand, or in another chat), that work would go with it, so the person agrees first. */}
      <ConfirmDialog
        open={rewind !== null}
        title={rewind?.action === "redo" ? "Go forward?" : "Go back?"}
        destructive
        confirmLabel={rewind?.action === "redo" ? "Go forward anyway" : "Go back anyway"}
        onCancel={cancelRewind}
        onConfirm={async () => {
          // Undoing a restore over outside changes also takes the prompt it handed back out of the
          // composer, the same as when it needed no question.
          if (rewind?.action === "undo_restore") {
            cancelRewind();
            await onUndoRestore({ confirmed: true });
            return;
          }
          const prompt = await confirmRewind();
          if (prompt) putBack(prompt);
        }}
      >
        The project has changed since this chat last edited it, by hand or in another chat. Going{" "}
        {rewind?.action === "redo" ? "forward" : "back"} replaces the timeline, and those changes
        will be lost.
      </ConfirmDialog>
    </Pane>
  );
}

/** The look of the attach and @ buttons on the message box's top row. */
const BOX_BUTTON =
  "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-sm leading-none text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40 disabled:hover:bg-transparent";
/** The look of what is attached, beside them. */
const BOX_CHIP = "ml-1 flex h-5 min-w-0 items-center gap-1 rounded pl-2 pr-1 text-[11px] leading-4";

/** What an attachment's chip shows before its name. */
function attachmentIcon(kind: string | null | undefined): string {
  if (kind === "video") return "\uD83C\uDFAC";
  if (kind === "audio") return "\uD83C\uDFB5";
  if (kind === "document") return "\uD83D\uDCC4";
  return "\uD83D\uDDBC";
}

const ICON = {
  width: 14,
  height: 14,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

function PaperclipIcon() {
  return (
    <svg {...ICON} strokeWidth={1.5}>
      <path
        d="M11 5.5V11a3 3 0 0 1-6 0V4.25a2 2 0 0 1 4 0V10.5a1 1 0 0 1-2 0V5.5"
        transform="rotate(45 8 8)"
      />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg {...ICON} strokeWidth={1.75}>
      <path d="M8 12.5v-9M4.25 7.25 8 3.5l3.75 3.75" />
    </svg>
  );
}
