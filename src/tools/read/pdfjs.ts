// pdf.js (pdfjs-dist, Apache-2.0), loaded the first time a PDF is read: the import below is dynamic, so
// the library is a chunk of its own that the app fetches only then. The legacy build, because the app
// runs in each system's own web view, which may lack the newest JavaScript that the modern build
// assumes.
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

export type Pdfjs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

let loading: Promise<Pdfjs> | null = null;

/** pdf.js's own test for Node, so that this module and pdf.js agree on where its worker runs. */
function underNode(): boolean {
  const proc: unknown = (globalThis as { process?: unknown }).process;
  return typeof proc === "object" && proc !== null && String(proc) === "[object process]";
}

/**
 * pdf.js, ready to open a document. In the app its worker is the worker file the build emits
 * (the `?url` import above), and runs on a thread of its own. Under Node (the tests) pdf.js runs
 * that worker in-process by itself, from its own package, so the build's URL is not given to it.
 * A load that fails is tried again on the next call.
 */
export function loadPdfjs(): Promise<Pdfjs> {
  if (loading === null) {
    const started = import("pdfjs-dist/legacy/build/pdf.mjs").then((pdfjs) => {
      if (!underNode()) pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdfjs;
    });
    loading = started;
    started.catch(() => {
      if (loading === started) loading = null;
    });
  }
  return loading;
}
