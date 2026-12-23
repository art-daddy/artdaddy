// The exports on their way to the queue (review round 1 of art-daddy/artdaddy#295, art-daddy/backlog#750): from the moment the
// person accepted Save As, or a call of the `export` tool began, until the queue admitted the export or refused it. The queue's
// record answers for an export from its admission on; before that only this does. While one is here, quitting the app asks first
// (App.tsx), and a Quit stops each one as it stops a queued export (exportQueue.ts `stopExportsForQuit`). Nothing here reaches the
// queue, so the menu bar holds an export from the Save As on without loading it.

interface Preparation {
  readonly stop: () => void;
  readonly ended: Promise<void>;
  readonly end: () => void;
}

const preparations = new Set<Preparation>();

/** Hold an export that is preparing until the returned release is called, however its preparation ends (admitted, refused,
 *  stopped, failed). `stop` stops it: the quit's own Cancel. Releasing twice is releasing once. */
export function holdExportPreparation(stop: () => void): () => void {
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const held: Preparation = { stop, ended, end };
  preparations.add(held);
  return () => {
    if (preparations.delete(held)) held.end();
  };
}

/** How many exports are preparing now. */
export function exportsPreparing(): number {
  return preparations.size;
}

/** Stop every export preparing now; resolves once each of them has let go (admitted or refused). One whose stop throws is still
 *  waited for: it is released as any other is. */
export function stopPreparations(): Promise<void> {
  const now = [...preparations];
  for (const held of now) {
    try {
      held.stop();
    } catch {
      // one preparation's trouble never keeps the others running
    }
  }
  return Promise.all(now.map((held) => held.ended)).then(() => undefined);
}

/** Tests only: forget every preparation, as released. */
export function __resetPreparations(): void {
  for (const held of preparations) held.end();
  preparations.clear();
}
