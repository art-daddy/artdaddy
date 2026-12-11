// The part of pdf.js's API the PDF reader uses, typed here because pdf.js is not an npm dependency of
// this app: its legacy build is vendored, unmodified, in public/pdfjs (pdfjs-dist 5.4.624,
// Apache-2.0; see public/pdfjs/LICENSE and THIRD-PARTY-NOTICES.md), and loaded by pdfjs.ts.

export interface PDFPageProxy {
  getTextContent(): Promise<{ items: unknown[] }>;
  cleanup(): unknown;
}

export interface PDFDocumentProxy {
  readonly numPages: number;
  getPage(pageNumber: number): Promise<PDFPageProxy>;
  getOutline(): Promise<unknown[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: { num: number; gen: number }): Promise<number>;
  getMetadata(): Promise<unknown>;
}

export interface PDFDocumentLoadingTask {
  readonly promise: Promise<PDFDocumentProxy>;
  destroy(): Promise<void>;
}

/** The module pdf.min.mjs exports, as far as this app uses it. */
export interface Pdfjs {
  getDocument(params: Record<string, unknown>): PDFDocumentLoadingTask;
  GlobalWorkerOptions: { workerSrc: string };
}
