// pdf.js (Apache-2.0), loaded the first time a PDF is read. Its legacy build is vendored unmodified
// in public/pdfjs (pdfjs-dist 5.4.624; the file hashes match the published package): the app serves
// that folder as it is and imports the library from there at run time, so it is never part of the
// app's own bundle and costs nothing until a PDF is read. The legacy build, because the app runs in
// each system's own web view, which may lack the newest JavaScript the modern build assumes.
import type { Pdfjs } from "./pdfjsApi";

export type { Pdfjs };

let loading: Promise<Pdfjs> | null = null;

/** pdf.js's own test for Node, so that this module and pdf.js agree on where its worker runs. */
function underNode(): boolean {
  const proc: unknown = (globalThis as { process?: unknown }).process;
  return typeof proc === "object" && proc !== null && String(proc) === "[object process]";
}

/** Where the library and its worker are: under the app's base URL in the app; in the checkout's
 *  public/pdfjs under Node (the tests), where pdf.js runs the worker in-process. */
async function locations(): Promise<{ lib: string; worker: string }> {
  if (underNode()) {
    // Named through variables so the app's bundler never tries to bundle Node's own modules.
    const urlModule = "node:url";
    const pathModule = "node:path";
    const [{ pathToFileURL }, path] = await Promise.all([
      import(/* @vite-ignore */ urlModule) as Promise<typeof import("node:url")>,
      import(/* @vite-ignore */ pathModule) as Promise<typeof import("node:path")>,
    ]);
    const proc = (globalThis as unknown as { process: { cwd(): string } }).process;
    const dir = path.resolve(proc.cwd(), "public", "pdfjs");
    return {
      lib: pathToFileURL(path.join(dir, "pdf.min.mjs")).href,
      worker: pathToFileURL(path.join(dir, "pdf.worker.min.mjs")).href,
    };
  }
  const base = import.meta.env.BASE_URL || "/";
  return { lib: `${base}pdfjs/pdf.min.mjs`, worker: `${base}pdfjs/pdf.worker.min.mjs` };
}

/** pdf.js, ready to open a document. A load that fails is tried again on the next call. */
export function loadPdfjs(): Promise<Pdfjs> {
  if (loading === null) {
    const started = locations().then(async ({ lib, worker }) => {
      const pdfjs = (await import(/* @vite-ignore */ lib)) as Pdfjs;
      pdfjs.GlobalWorkerOptions.workerSrc = worker;
      return pdfjs;
    });
    loading = started;
    started.catch(() => {
      if (loading === started) loading = null;
    });
  }
  return loading;
}
