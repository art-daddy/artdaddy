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

/** The END of a failed process's stderr, within `max` characters plus a marker of how much came
 *  before: ffmpeg prints what stopped it last, after the inputs it read. run_ffmpeg used to hand
 *  its agent `stderrExcerpt`'s head-heavy cut, and ffmpeg's head is its banner and the inputs, so
 *  the agent read "I/O error" and never the line that named the problem (backlog #280). */
export function stderrTail(stderr: string | null | undefined, max = 1500): string {
  const s = (stderr ?? "").trim();
  return s.length <= max ? s : `…[${s.length - max} chars elided]…\n${s.slice(-max)}`;
}
