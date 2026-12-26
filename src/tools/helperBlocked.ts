// When Windows will not let one of ArtDaddy's own helpers run (art-daddy/backlog#757).
//
// Smart App Control or another app control policy refused to start the app's ffprobe (os error 4551, "An Application
// Control policy has blocked this file", in the PC's own language). The refusal reached the agent in Windows' words, so
// it told the person their file was blocked and asked them for another copy, and the app itself said nothing. The speech
// engine has read the same refusal by its error number since 0.30.0 (speechEngineStart.ts, art-daddy/backlog#274); this
// applies that rule, unchanged, to how every other start of a helper ended, at the doors a helper is started by: the
// page's runs (tauri.ts) and the app's jobs (jobSupervisor.ts `runAsJob`). No tool has to remember it.
import { reportAppError } from "../api/appEvents";
import { BLOCKED_OPENING } from "../lib/appControl";
import { useProjectNotice } from "../store/projectNotice";
import type { CommandResult } from "./command";
import { BROWSER_BIN } from "./sidecar";
import { engineBlockedByWindows, howEngineEnded } from "./speechEngineStart";

/** What the person calls each helper the app starts (sidecar.ts `SIDECAR_BINS`), and what stops working while Windows
 *  blocks it. */
const HELPERS: Readonly<Record<string, { name: string; stops: string }>> = {
  ffmpeg: { name: "video helper", stops: "Media cannot be read or exported" },
  ffprobe: { name: "video helper", stops: "Media cannot be read or exported" },
  "yt-dlp": { name: "download helper", stops: "Videos cannot be downloaded" },
  "whisper-cli": { name: "speech engine", stops: "Nothing is transcribed" },
  [BROWSER_BIN]: { name: "browser helper", stops: "Web pages cannot be opened" },
};

const helperOf = (program: string): { name: string; stops: string } =>
  HELPERS[program] ?? { name: "helper", stops: "What needs it does not work" };

/** The notice the person sees: the speech engine's words (StatusBar.tsx), for this helper, and that it is not their
 *  file. No "try again": the same start is refused the same way until the PC allows it. */
export function blockedNotice(program: string): string {
  const helper = helperOf(program);
  return (
    `Windows blocked ArtDaddy's ${helper.name} on this PC (Smart App Control or another app control policy), not ` +
    `your file. ${helper.stops} while Windows blocks it. On a work or school PC, ask whoever manages it to allow ArtDaddy.`
  );
}

/** What the run hands back in place of Windows' words, which every tool passes on to the agent. Short enough to pass
 *  whole through the smallest cut a tool makes of a failed run's words (placement.ts keeps 160 characters), and it
 *  carries the number, never Windows' words in the PC's language. */
export function blockedReply(program: string, run: CommandResult): string {
  const how = howEngineEnded(run).replace(/^start refused(?:, )?/, "");
  return `${BLOCKED_OPENING}${helperOf(program).name} on this PC${how ? ` (${how})` : ""}, not the file: do not retry, and do not ask for another copy of it.`;
}

/** The app_error line, in a category of its own: the program and how its start ended (an os error number, an exit
 *  status), never a path or a file name. */
export function blockedReport(program: string, run: CommandResult): string {
  return `helper_blocked: ${program} (${howEngineEnded(run)})`;
}

/** The lines reported this session: each kind once, however many runs it refuses. */
const reported = new Set<string>();

/** Tests only: a new session. */
export function __resetHelperBlocked(): void {
  reported.clear();
}

/** How a run of `program` ended, read by the speech engine's rule. When Windows would not let it run (a start refused
 *  with a system integrity error, or the program ended by its code integrity before it printed a word), the person is
 *  told by the project notice, we are told once per kind, and the result to hand back says so instead of Windows'
 *  words. Null for anything else: a start refused for another reason, and every run that got as far as the helper's
 *  own code (a damaged file is the file's), go on as they were. */
export function windowsBlocked(program: string, run: CommandResult): CommandResult | null {
  if (!engineBlockedByWindows(run)) return null;
  try {
    useProjectNotice.getState().notify(blockedNotice(program));
    const line = blockedReport(program, run);
    if (!reported.has(line)) {
      reported.add(line);
      reportAppError(line);
    }
  } catch {
    // Telling must never fail the run: its door resolves with this result or not at all.
  }
  return { code: run.code ?? -1, stdout: "", stderr: blockedReply(program, run) };
}
