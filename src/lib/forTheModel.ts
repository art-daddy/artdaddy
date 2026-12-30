// What a tool's reply says to the model and never to the person (art-daddy/backlog#886): each direction as the app's own
// producer writes it, so a failed tool's card (lib/forThePerson.ts) stops where the first of them starts and nowhere
// else. What the person named or wrote, a file's name or a prompt a provider quotes, is not read as one for a capital or
// an order it holds ("REEL (NOT GRADED).mov", art-daddy/artdaddy#242): only these words of the app's are, and none is
// read inside what a reply quotes, though a name holds one word for word ("How to choose one of the takes.mov"). A name
// a reply writes without quotes is read as it stands.
//
// `{}` stands for a value the producer fills in; any run of spaces is one; a direction's first letter may be written
// either way, as a sentence or a clause opens it. An entry is the direction's first words, enough to tell it from
// anything else: the card stops where it starts, whatever follows. A few entries are where 0.32.0's card already
// stopped though the words speak to the person too (a parameter written as code, "use Report a problem"): they stay, so
// no card says more than it did. A reply written tomorrow that gives the model a direction adds it here:
// components/toolCardWords.test.tsx walks every string of the source and fails while a card would show one, and holds
// each entry to words the app writes.

/** The directions, by the file that writes them. */
export const FOR_THE_MODEL: readonly string[] = [
  // agent/compose.ts
  "call inspect_media on the ref to view it",
  "call get_timeline before relying on clip ids, positions or durations.",
  "Use that ref as the media_ref in tools",
  "call `inspect_media` with its ref:",
  "library_op action='list' shows what is still importing)",
  // agent/documents.ts
  "read each by its ref with read_file (never a path)",
  // agent/importNote.ts
  "Do not import these files again.]",
  "Do not wait for these and do not poll the library: each one appears by itself when it finishes (library_op action='list' shows what is still importing).",
  "An empty or short library right now does NOT mean there is no media.",
  "Work with what is already in the library, tell the person which files are still coming in, and if the request needs one of them, say it can be done once it lands.",
  // agent/stateBlock.ts
  "do not call either again before your first edit.]",
  "get_timeline (window it with start_frame and end_frame); for every asset call library_op with action list.]",
  // agent/toolBound.ts
  "Do not repeat the same call: tell the user it took too long and try something smaller (a shorter time range, a smaller file) or another way.",
  // api/ai.ts
  "Do NOT retry this or any other paid call — say the sign-in is needed and stop.",
  "Do NOT immediately retry the same call.",
  "Either switch to a different model if this tool takes one, or tell the user the service is busy and to try again in a few minutes.",
  // api/usage.ts
  "Do not suggest any other app, service, tool or workaround, or any other way to get credits.",
  'Tell the user, in these words or close to them: "',
  "Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything;",
  "Ask the user to approve a smaller or cheaper request before substituting anything;",
  "Do NOT retry this or any other paid tool — tell the user",
  "tell them they can join the ArtDaddy Discord",
  "and stop. Do not suggest any other app",
  'in these words or close to them: "',
  // lib/outOfCredits.ts
  "Do NOT retry the same request.",
  // mcp/bridge.ts
  "ask the user to finish the update/check in the app, then reconnect; do not retry tools now",
  "call manage_project action='open' again",
  "call manage_project action='open' with project_id",
  "call manage_project action='current' to see what is actually active, then action='open' again.",
  "Call manage_project with action='list' then action='open' first.",
  "ask the user to sign in in the ArtDaddy window, then call this again",
  "ask the user to sign in to",
  // mcp/instructions.ts
  "Call manage_project with action='list' to see them",
  "Do this before reading a timeline or making any edit.",
  "Do other work or end your turn; asking again sooner only repeats the answer.",
  "Pass `mode` when the person says which",
  "Never guess how long one takes; when asked, give manage_exports' `time_left_s`.",
  "Say what you started and END your turn.",
  "eta_s (about how long is left) and retry_after_s (the soonest a second look is worth it).",
  "place it after it has landed, or give it a length.",
  "say in plain words what happened and offer to try again as it was, only on their yes.",
  "Do not offer that when its `failure` says trying again will not help:",
  "Say what you are fetching first.",
  // media/formats.ts
  "Use MP4 or another type ArtDaddy takes:",
  "Give it one (for example clip.mp4) or set source.mimeType.",
  // media/svgPicture.ts
  "Use a complete copy, or save it again from the app that made it",
  // project/jobLedger.ts
  "use Report a problem if it keeps happening.",
  // timeline/canvas.ts
  'Pass "WIDTHxHEIGHT" (e.g.',
  "(use one of: {})",
  "Omit both to keep the current",
  "Omit width/height to keep the current",
  "pass BOTH for an exact size.",
  // timeline/canvasAuto.ts
  "call set_project_settings with fps and re-read get_timeline.",
  "ask them first, then call set_project_settings with size width",
  "ask them first, then call set_project_settings and re-read get_timeline.",
  // timeline/chipRestart.ts
  "do not start another.",
  // timeline/costTable.ts
  "NOT MEASURED (the audit did not run it)",
  // timeline/effectRegistry.ts
  'Give it a value ({}), or use remove:["{}"] / enabled:false to turn it off.',
  // timeline/engine.ts
  "manage_project action='open' and check the reply's 'ready' is true before retrying.",
  "retry or save to reconcile",
  // timeline/errors.ts
  "tell the user, and don't try to rebuild it.",
  // timeline/exportAwaiting.ts
  "tell them to answer it there.",
  "Do not call export again for",
  "wait_seconds (up to 60) shows 'awaiting_confirmation' until they answer, then the export's progress like any other, or 'declined' if they choose Cancel.",
  "call manage_exports action 'cancel' with this job_id.",
  "call manage_exports action 'cancel' with any one of these job_ids.",
  "tell them so, and do not export again.",
  "Do not export again unless they ask.",
  // timeline/exportItems.ts
  "omit it to export the whole timeline.",
  "Don't retry that folder: tell the user, and offer to put the files in their Downloads folder instead (leave output_dir out).",
  "wait for it, or check it with manage_exports.",
  "choose a folder and export again",
  // timeline/exportStart.ts
  "Ask them once which they want",
  // timeline/exportToolArgs.ts
  "Ask the user which they want.",
  "Ask the user whether to export at Quality (leave mode out).",
  "leave mode out for them.",
  // timeline/exportQuestions.ts
  "choose Cancel, free up some space",
  // timeline/exportQueue.ts
  "Do other work, or call manage_exports again with wait_seconds: it answers the moment they end.",
  "Do not call this in a loop: pass wait_seconds (up to",
  "manage_exports action='list' shows them",
  "use 'list' or 'cancel'",
  // timeline/exportWords.ts
  "do not cancel it for that alone.",
  "Do not cancel it for that: only the person decides to stop it.",
  "Pass this on to the person, and do not cancel the export unless their latest message asks you to stop it.",
  // timeline/frames.ts
  "pass a whole number of frames (seconds x fps).",
  // timeline/helpers.ts
  "timeline_in (got in={}, out={} frames)",
  "or omit it to place them automatically",
  "to place them on a free track, or clear that track first",
  "use add_captions with subtitle_media_ref to place its cues as captions",
  "in ignore_sync_locked_tracks to leave it in place",
  // timeline/operations.ts
  "give the cut window: a non-empty ranges list ([{start,end}, ...] in frames) OR a single start+end pair.",
  "clip_id (the cut is clamped to that one clip's span); the track_id you also passed was ignored — pass just track_id to cut across the whole track.",
  "Omit track_id on one of them and it is placed on a free track, or change the timing so they don't overlap.",
  "Pass track_id to choose the tracks yourself.",
  "source_in (got in={}, out={} frames)",
  // timeline/ops.ts
  "Omit both to read the WHOLE timeline; you don't need to know its length.",
  "do NOT place image",
  // timeline/placement.ts
  "if you meant {} FRAMES, pass {}.",
  "used source_span (~{} frames)",
  "use duration + loop/stretch to fill a longer span.",
  "pass clip_ids[] or caption_group",
  "pass at least one of",
  "pass loop or stretch.",
  "pass duration with loop or stretch instead of source_span.",
  // timeline/props.ts
  "pass 'add' and/or 'remove'",
  "pass at least one property to set",
  // timeline/render.ts
  "call resolveClipSources(ctx, timeline) first",
  "wait for it or choose another name.",
  "Choose Quality and export again.",
  "pass output_dir for a folder or output_path for one file, not both.",
  // timeline/routeWords.ts
  "Do not cancel it and start another.",
  // Both slow-export notes open with these words. The rest of the longer note names the Switch button, which
  // timeline/exportNames.guard.test.ts holds to routeWords.ts alone.
  "Tell the person how long is left",
  "use fewer layers or clips, and export again.",
  // timeline/shape.ts
  "update_text{caption_group}, or pass caption_detail:true for each clip",
  // tools/audio.ts
  "place it once it has landed (add_clips with no length fits it exactly).",
  // tools/captions.ts
  "omit track_id to caption the track with the most speech",
  "a tool failure, NOT an absence of speech:",
  "Omit subtitle_media_ref to caption spoken audio.",
  // tools/captionTranscript.ts
  "tell the user the time.",
  "Do not describe or guess what is said, and if it is still not ready after two or three tries, stop and tell the user to ask again later.",
  "Tell the user it is still being transcribed.",
  "Then call add_captions again with the same arguments: it adds the captions at once when the words are ready.",
  // tools/ffmpegArgs.ts
  "a placeholder cannot stand in a filtergraph's sws_flags (",
  // tools/geminiEncode.ts
  "Use a shorter input video and analyse it in parts.",
  // tools/genCalls.ts
  "call list_models (options:",
  "leave reference_images out",
  "Use fewer reference_images",
  "leave resolution out",
  "leave quality out",
  "leave aspect_ratio out",
  "leave count out",
  "leave duration out",
  "leave lyrics out",
  "leave instrumental on",
  "leave seed out",
  "use a model that takes",
  "use a model that makes",
  "start_frame (the clip interpolates start_frame -> end_frame)",
  "don't combine it with start_frame/end_frame",
  "choose one of {}",
  // tools/generation.ts
  "Do NOT retry the same model — either switch to a DIFFERENT",
  "retry once with reference_images omitted and the character described in words; if that passes, the reference was the cause.",
  // tools/genJobs.ts
  "use Report a problem if it does not come back",
  // tools/genModels.ts
  "leave generate_audio on",
  // tools/helperBlocked.ts
  "do not retry, and do not ask for another copy of it.",
  // tools/import.ts
  "(read-only, never copied).",
  "Use the file's own link; for a video page (YouTube and similar) use download_video.",
  "Use url or path for anything larger.",
  "Use a complete copy, or repair it in the app that made it first.",
  // tools/inspect.ts
  "Pass a library id/filename (import_media a local file first) or a clip_id.",
  "Pass start_seconds/end_seconds covering up to",
  "Call inspect_media again later for it.",
  "Pass just one, or matching values.",
  "media_ref (a library asset) or clip_id (a placed timeline clip).",
  "Pass a library id/filename or a clip_id.",
  // tools/library.ts
  "use import_media to bring media into the library (source.url, source.bytes, or source.path for a local file/directory linked in place).",
  // tools/loudness.ts
  "Call inspect_media again: it answers at once when it is done, or pass wait_seconds (up to 60) to wait for it.",
  "Call inspect_media again for it: that call waits for it.",
  // tools/media.ts
  "Pass a library asset id or filename (not a system path).",
  "Pass a library id or filename (import_media a local file first).",
  // tools/net.ts
  "Omit BOTH for the whole video, or pass BOTH for a sub-window.",
  "omit both for the whole video.",
  "ask for a shorter section, or download the whole video once and trim the clip on the timeline.",
  // tools/project.ts
  "use library_op list",
  "choose a folder outside it",
  "choose a folder that does not contain it",
  "choose a folder for the project",
  "This does NOT switch you or the user's screen",
  "Tell the user the new project is in their project list.",
  // tools/projectRef.ts; contract/catalog.json's replies to a replaced tool's name say it too
  "Call manage_project with action {}",
  // tools/read/folder.ts
  "Read a subfolder's path to look inside it, or use find.]",
  // tools/read/lines.ts
  "give the words or the /pattern/ to look for.",
  // tools/read/pager.ts
  "Use offset={} to read more.",
  // tools/read/pdf.ts
  'give page numbers such as "3", "1-5" or "2, 4-6".',
  "Ask for a copy saved without the password.",
  "ask for another copy.",
  "Pass pages to search part of it, at most",
  'Use find with pages="{}" to search the rest of that page.',
  'Use pages="{}" for the rest of what you asked for.',
  'Use pages="{}" to list the matches from page {} on, or narrow the search.',
  "Use pages from 1 to {}.",
  'Use pages="1".',
  'Ask for at most {} at a time, e.g. pages="{}".',
  'pass pages, at most {} a call (e.g. pages="1-5"), {}.',
  // tools/read/readFile.ts
  "ask the person to attach it again.",
  "give the file's full path instead.",
  "get_transcript (the timeline) or inspect_media (one asset); for the assets, get_project_state.",
  "pass pages to search part of it.",
  // tools/read/textRead.ts
  "Use an offset from 1 to",
  // tools/refState.ts
  "Generate it again or use different media — do not retry this ref.",
  "The ref is correct; you will be told when it lands, then place it.",
  "To place it now instead, give this entry {}.",
  "Do other work or end your turn and place it no sooner than",
  "Ask the user to relink it (right-click it in the library, then Relink…) or to choose other media.",
  "The ref '{}' is correct; don't guess a file path.",
  "Don't re-generate it and don't guess a file path.",
  "The ref is correct; you will be told when it lands.",
  "Do other work or end your turn, and ask again no sooner than",
  "Don't poll, don't re-generate it and don't guess a file path.",
  "The ref is correct, but nothing will tell you when it lands: this connection cannot wake you.",
  "Don't import it again, don't poll and don't guess a file path.",
  "tell the person it can be done once the file is in.",
  // tools/speechFailure.ts
  "Do not retry the same file; tell the user.",
  "Calling again once may work; if it fails again, say that transcription is unavailable for it.",
  "Do not start it again unless they ask for it.",
  "Calling again retries the download from where it stopped.",
  "Tell the user that transcribing needs a one-time download of the speech model and an internet connection.",
  "Do not retry; tell the user.",
  "Call again without `language` (it is detected from the audio) or with another code.",
  // tools/style.ts
  "choose another name",
  "use fewer/shorter references",
  "pass its media id instead.",
  // tools/transcribe.ts
  "ask for the stretch you need (transcribeSpan)",
  "Call get_transcript again for them; their absence here is not silence.",
  "Nothing will tell you when that media lands: call get_transcript again",
  "You will be told when that media lands; call get_transcript again then.",
  // tools/transcriptWords.ts
  "Don't guess what is said.",
  "Tell the user, and ask again later, or ask for a shorter span if you need them sooner.",
  "stop asking and tell the user.",
  "Tell the user, and ask again later.",
  "Ask for a shorter span with start_seconds and end_seconds.",
  "Tell the user, and stop asking.",
  // tools/video.ts
  "Pass a library asset id (media_...), a library filename, or a project-relative path.",
  "call `download_video` first, then pass the local path it returns.",
  "DO NOT round to quarter-seconds out of habit — if the moment is at 01:24.567, write 01:24.567, not 01:24.500.",
  "DO NOT write bare 'MM:SS' (e.g.",
  "These are NOT on-screen text",
  "do not consider spoken narration, voice-over, music, sound effects",
  "start_seconds (got start=",
  "Pass a shorter start_seconds/end_seconds window.",
  "too long for video_ask (",
  "Do NOT lump multiple visually distinct shots into one block.",
  "Do not default to the 'first contiguous match'.",
  "Use this EXACT Markdown format:",
  "do NOT paraphrase editorial intent; describe only what is rendered into the pixels",
  "video too long for video_find_moment (",
  "Call download_video first, then pass its returned media_ref.",
  // tools/vision.ts
  "Keep contents under ~600 characters.",
  "order is [y_min, x_min, y_max, x_max], NOT [x,y,w,h])",
  "do not invent text that is not visible.",
  "Pass a library asset id or a project-relative artifact ref (not a system path).",
  // tools/whisperLanguages.ts
  'Pass a short code such as "en", "es", "hi" or "tl" (Filipino).',
  // update/compatibility.ts
  "do not retry AI tools on this build.",
  "retry after the check completes.",
];

/** What was or was not done, shouted for the model: a fact the person is told as well, in lower case. */
export const SHOUTED_FACTS: readonly string[] = [
  // tools/captions.ts, tools/captionTranscript.ts
  "Captions were NOT added",
  // timeline/canvasAuto.ts
  "The canvas was NOT changed",
  "and it was NOT changed",
];

/** A value the producer fills in. */
const HOLE = "{}";

/** One entry as a pattern: its words as written, a run of spaces as any, `{}` as any value, and its first letter in
 *  either case. */
export function directionPattern(entry: string): string {
  const pattern = entry
    .split(HOLE)
    .map((words) =>
      words
        .split(/\s+/)
        .map(escaped)
        .join(String.raw`\s+`),
    )
    .join(String.raw`[\s\S]*?`);
  return pattern.replace(/^[A-Za-z]/, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`);
}

const escaped = (words: string): string => words.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

const DIRECTION = new RegExp(FOR_THE_MODEL.map(directionPattern).join("|"), "g");

/** What a reply quotes, the way the app quotes a name or a prompt ('…', "…" or “…”): from a mark at the start or after
 *  anything but a letter or a digit, and before anything but a space, to the first of its kind before anything but a
 *  letter or a digit, or at the end. An apostrophe in a word ("user's") neither opens nor closes, and a mark that is
 *  never closed quotes nothing. */
const QUOTED =
  /(?<![\p{L}\p{N}_])(?:'(?=\S)[\s\S]*?'|"(?=\S)[\s\S]*?"|\u201c(?=\S)[\s\S]*?\u201d)(?![\p{L}\p{N}_])/gu;

/** Where the first direction to the model starts in `text`, or -1. What the reply quotes is what a person named or
 *  wrote, so no direction starts there, whatever it holds ("How to choose one of the takes.mov"). */
export function firstDirection(text: string): number {
  const quotes = [...text.matchAll(QUOTED)].map((q) => [q.index, q.index + q[0].length] as const);
  DIRECTION.lastIndex = 0;
  for (let found = DIRECTION.exec(text); found; found = DIRECTION.exec(text)) {
    const at = found.index;
    const quote = quotes.find(([start, end]) => start < at && at < end);
    if (!quote) return at;
    DIRECTION.lastIndex = quote[1];
  }
  return -1;
}
