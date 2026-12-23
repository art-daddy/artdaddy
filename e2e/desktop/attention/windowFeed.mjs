// What the attention lane hears from its test window (window.ps1), on the lane's own clock (art-daddy/backlog#863).
//
// The test window stamps each line with .NET Framework's DateTime.UtcNow, whose grain is the system timer's (often 15.6
// ms), while the lane marks its own moments with Node's Date.now(), to the millisecond. Compared with each other, an
// answer written inside the tick of the lane's mark reads as older than the mark: the lane waited 15 s for an answer it
// already had (0.32.0, the first try of the attention lane) and could equally have taken an earlier answer of the same
// kind. So each command carries a number that its answer echoes, and no clock is compared to match them; and each line
// is stamped `at` by the lane's clock as it arrives, which is what the lane's counts of flashes and activations between
// its own marks read. The window's `t` stays in the report, unread by any check.

/** A feed of the test window's output. `push` takes its stdout as it comes; `command` writes a command through `write`
 *  and waits for the answer that carries its number. */
export function windowFeed({ now = () => Date.now() } = {}) {
  const events = [];
  const waiters = [];
  let partial = "";
  let seq = 0;
  const next = (match, ms = 15_000, why = "the test window did not answer") =>
    new Promise((resolve, reject) => {
      const found = events.find(match);
      if (found) return resolve(found);
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => {
        if (waiters.includes(w)) {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(why));
        }
      }, ms);
    });
  return {
    events,
    next,
    /** Take a chunk of the window's stdout: each whole JSON line is an event, stamped `at` as it arrives. */
    push(chunk) {
      partial += String(chunk);
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        const event = { ...JSON.parse(line), at: now() };
        events.push(event);
        for (const w of [...waiters])
          if (w.match(event)) {
            waiters.splice(waiters.indexOf(w), 1);
            w.resolve(event);
          }
      }
    },
    /** Write `line` with the next number and wait for the window's `event` answer that carries it. A command the window
     *  could not carry out ends the wait at once, with the window's message. */
    async command(write, line, event, ms = 15_000) {
      const id = ++seq;
      write(`${line} #${id}\n`);
      const answer = await next(
        (e) => e.id === id && (e.event === event || e.event === "error"),
        ms,
        `the test window did not answer "${line}" (#${id}) within ${ms / 1000} s`,
      );
      if (answer.event !== event)
        throw new Error(`the test window could not do "${line}" (#${id}): ${answer.message}`);
      return answer;
    },
  };
}

/** How many of `events` of this kind for the window `hwnd` arrived from `from` (inclusive) to `to` (exclusive), by the
 *  lane's clock. */
export function heardBetween(events, kind, hwnd, from, to = Infinity) {
  return events.filter((e) => e.event === kind && e.hwnd === hwnd && e.at >= from && e.at < to)
    .length;
}
