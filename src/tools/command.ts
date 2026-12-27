// Abstraction over spawning a bundled/PATH binary. The Tauri shell plugin
// implements this in production (src/tools/tauri.ts); tests inject a mock.
export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CommandStep {
  args: string[];
  duration: number;
  /** What the step makes in a segmented export (render.ts, exportSegments.ts): the export's continuous sound (`audio`) or one segment of its
   *  picture (`segment`). Absent on every other plan's steps. */
  role?: "audio" | "segment";
}

export interface CommandRunner {
  /** Run a binary. When `signal` is provided and it aborts, a running process is
   *  killed and the result comes back with a "cancelled" stderr. `cwd` sets the process working
   *  directory (the renderer runs ffmpeg in a scratch dir so libass .ass files resolve by bare name;
   *  input + output paths are absolute, so cwd never affects them).
   *
   *  `onStdout` receives decoded output AS IT ARRIVES. Without it a caller only ever sees the
   *  whole buffer at exit, which is why a render could report nothing until it finished. */
  run(
    program: string,
    args: string[],
    signal?: AbortSignal,
    cwd?: string,
    onStdout?: (chunk: string) => void,
  ): Promise<CommandResult>;
  runSequence?(
    steps: readonly CommandStep[],
    signal?: AbortSignal,
    cwd?: string,
    onStdout?: (chunk: string) => void,
    audio?: CommandStep,
  ): Promise<CommandResult>;
}

/** One signal that aborts when ANY of `signals` does (a probe's deadline, the export's Cancel, the turn's Stop), for a runner
 *  that adds a stop of its own to the caller's: replacing the caller's signal instead would lose its deadline. `off` lets go of
 *  the signals once the command is over. Undefined when none is given. */
export function anySignal(signals: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal | undefined;
  off: () => void;
} {
  const given = [...new Set(signals.filter((one): one is AbortSignal => one !== undefined))];
  if (given.length <= 1) return { signal: given[0], off: () => undefined };
  const any = new AbortController();
  const stop = (): void => any.abort();
  for (const one of given) {
    if (one.aborted) any.abort();
    else one.addEventListener("abort", stop, { once: true });
  }
  return {
    signal: any.signal,
    off: () => {
      for (const one of given) one.removeEventListener("abort", stop);
    },
  };
}

/** How many starts of an export's commands are under way at this moment (see {@link launchForExport}). */
let exportStarts = 0;

/** Whether the command a runner is asked to start now is one of an export's. A runner asks it as it is called, before its first
 *  await: the app then starts the process owned by the app and at full speed (tauri.ts `exportWork`, sidecar_run.rs), and any
 *  other command (a thumbnail, a poster frame, an agent's own ffmpeg) as it always did, at the window's speed. */
export function startedForExport(): boolean {
  return exportStarts > 0;
}

/** THE way an export starts a command through the page (art-daddy/backlog#474, round 2 of #160's review): `start` is called at
 *  once, and every command a runner is asked to start before it returns is the export's. Its preparation's reads start theirs
 *  through it (exportReads.ts `readForExport`, `checkForExport`), the end of the export through {@link exportRunner}; its renders
 *  are jobs of the app process, started by the app's own door (jobs/budget.rs). exportLaunch.conformance.test.ts drives every
 *  kind of export and fails on any command started outside it. */
export function launchForExport<T>(start: () => T): T {
  exportStarts++;
  try {
    return start();
  } finally {
    exportStarts--;
  }
}

/** `runner`, with every command it is asked to start started for an export: for a context whose commands are all the export's
 *  (render.ts: the queue's run of an export, under its supervised runner, and `finishRenderJob`). */
export function exportRunner(runner: CommandRunner): CommandRunner {
  const forExport: CommandRunner = {
    run: (program, args, signal, cwd, onStdout) =>
      launchForExport(() => runner.run(program, args, signal, cwd, onStdout)),
  };
  const sequence = runner.runSequence;
  if (sequence)
    forExport.runSequence = (steps, signal, cwd, onStdout, audio) =>
      launchForExport(() => sequence.call(runner, steps, signal, cwd, onStdout, audio));
  return forExport;
}

/** How many starts of a look's frame processes are under way at this moment (see {@link launchForLook}). */
let lookStarts = 0;

/** Whether the command a runner is asked to start now is a look's frame process (lookPool.ts). Asked as `startedForExport` is,
 *  before the runner's first await: the app then starts it as it starts an export's, owned by the app and at full speed
 *  (art-daddy/backlog#273: a look's frames ran at the window's speed while exports ran at full speed). */
export function startedForLook(): boolean {
  return lookStarts > 0;
}

/** THE way a look starts a frame process (lookPool.ts `LookPool.runner`): every command a runner is asked to start before
 *  `start` returns is the look's. */
export function launchForLook<T>(start: () => T): T {
  lookStarts++;
  try {
    return start();
  } finally {
    lookStarts--;
  }
}

/** How many starts of background commands are under way at this moment (see {@link launchForBackground}). */
let backgroundStarts = 0;

/** Whether the command a runner is asked to start now is work nobody waits on: the index's (an import's posters and preview
 *  copy, its speech and loudness runs). Asked as `startedForExport` is, before the runner's first await: the app then runs
 *  the process below normal priority (tauri.ts `backgroundWork`, background.rs), so a look, an export and the window get
 *  the processors first (art-daddy/backlog#273: a look took 7 to 51 s beside them at the same priority, 3 s alone). */
export function startedForBackground(): boolean {
  return backgroundStarts > 0;
}

/** THE way background work starts a command: every command a runner is asked to start before `start` returns is
 *  background work. */
export function launchForBackground<T>(start: () => T): T {
  backgroundStarts++;
  try {
    return start();
  } finally {
    backgroundStarts--;
  }
}

/** `runner`, with every command it is asked to start started as background work: for a context whose commands nobody waits
 *  on (indexCoordinator.ts: the index's drains). */
export function backgroundRunner(runner: CommandRunner): CommandRunner {
  const background: CommandRunner = {
    run: (program, args, signal, cwd, onStdout) =>
      launchForBackground(() => runner.run(program, args, signal, cwd, onStdout)),
  };
  const sequence = runner.runSequence;
  if (sequence)
    background.runSequence = (steps, signal, cwd, onStdout, audio) =>
      launchForBackground(() => sequence.call(runner, steps, signal, cwd, onStdout, audio));
  return background;
}

/** How many starts of a lighter copy's commands are under way at this moment (see {@link copyRunner}). */
let copyStarts = 0;

/** Whether the command a runner is asked to start now makes a lighter copy of a video (preview/lighterMaker.ts), the one work
 *  that gives way to every other (workGate.ts). Asked as `startedForExport` is, before the runner's first await. */
export function startedForCopy(): boolean {
  return copyStarts > 0;
}

/** `runner`, with every command it is asked to start started as the making of a lighter copy: it holds nothing back, and a
 *  run that is stopped resolves when its process is gone, which is what the work it gave way to waits for. */
export function copyRunner(runner: CommandRunner): CommandRunner {
  return {
    run: (program, args, signal, cwd, onStdout) => {
      copyStarts++;
      try {
        return runner.run(program, args, signal, cwd, onStdout);
      } finally {
        copyStarts--;
      }
    },
  };
}

/** What `work` resolves to, or null as soon as `signal` aborts: a caller that must not wait past a deadline or a Cancel stops
 *  waiting even when the runner its command went through does not stop the process. What `work` gives after that is dropped. */
export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = (): void => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Trim a failed process's stderr to `max` chars, keeping BOTH ends.
 *
 *  ffmpeg names the cause on one of its FIRST lines ("Padded dimensions cannot be
 *  smaller than input dimensions") and then floods with per-stream noise, so a
 *  tail-only excerpt drops the only line worth reading — that is why a `-22` abort
 *  once needed a track-by-track bisect. The tail still matters (whisper/yt-dlp put
 *  their summary last), so keep a head-heavy split of both. */
export function stderrExcerpt(stderr: string | null | undefined, max = 1500): string {
  const s = (stderr ?? "").trim();
  if (s.length <= max) return s;
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  const cut = s.length - head - tail;
  return `${s.slice(0, head)}\n…[${cut} chars elided]…\n${s.slice(-tail)}`;
}

/** What ffmpeg last said went wrong: its last line tagged as an error (`[error]`, `[fatal]`, `[panic]`), without the tag,
 *  else the last line it wrote; without the time a look's runs stamp each line with (lookPhases.ts). Undefined when it
 *  wrote nothing. */
export function ffmpegFailure(stderr: string): string | undefined {
  const unstamped = (l: string): string => l.replace(/^\d{2}:\d{2}:\d{2}\.\d{3} /, "");
  const lines = (stderr ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map(unstamped);
  const tagged = lines.filter((l) => /\[(error|fatal|panic)\]/.test(l));
  if (tagged.length)
    return tagged[tagged.length - 1]
      .replace(/^(\[[^\]]*@[^\]]*\]\s*)*\[(error|fatal|panic)\]\s*/, "")
      .trim();
  const last = stderrExcerpt(stderr, 200).split(/\r?\n/).filter(Boolean).pop();
  return last === undefined ? undefined : unstamped(last);
}

/** The END of a failed process's stderr, within `max` characters plus a marker of how much came
 *  before: ffmpeg prints what stopped it last, after the inputs it read. run_ffmpeg used to hand
 *  its agent `stderrExcerpt`'s head-heavy cut, and ffmpeg's head is its banner and the inputs, so
 *  the agent read "I/O error" and never the line that named the problem (backlog #280). */
export function stderrTail(stderr: string | null | undefined, max = 1500): string {
  const s = (stderr ?? "").trim();
  return s.length <= max ? s : `…[${s.length - max} chars elided]…\n${s.slice(-max)}`;
}
