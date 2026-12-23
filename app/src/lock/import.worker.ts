// The import Web Worker (a Vite module worker): runs runImport off the main thread with the vendored,
// same-origin pdf.js and Tesseract files. Protocol:
//   in:  { type: "start", file, manifest, paths, target?, change? }  |  { type: "pick", book, edition }  |  { type: "unpick" }  |
//        { type: "go", ocr }  |  { type: "change" }  |  { type: "cancel" }
//   out: { type: "progress", phase, done, total }  |  { type: "alive" }  |  { type: "choose", pages }  |
//        { type: "plan", plan }  |  { type: "report", report }  |  { type: "error", cancelled, name, kind? }
// The run pauses on "choose" until "pick" or "unpick" arrives (a PDF that matched no edition), and on "plan"
// until "go", "change" (pick the book again) or "cancel" arrives.
// An error carries only its name (and a StoreError's kind), never its message, which could quote the file.
// The file stays in this page's memory: nothing is uploaded, and no book text is logged or posted back.
import { ImportCancelled, runImport, type ImportChoice, type ImportPlan, type ImportProgress, type ImportReport, type ImportTarget } from "./importer";
import type { Manifest } from "./manifest";
import { createOcr } from "./ocr";
import { openPdf } from "./pdf";
import * as store from "./store";

/** Absolute same-origin URLs, resolved by the page (a Worker's own base is its script's URL). */
export interface ImportPaths {
  pdfWorker: string;          // pdfjs/pdf.worker.min.mjs
  standardFonts: string;      // pdfjs/standard_fonts/
  ocrWorker: string;          // ocr/worker.min.js
  ocrCore: string;            // ocr/ (tesseract.js picks the simd or plain LSTM core)
  ocrLang: string;            // ocr/lang
}

export type ToWorker =
  | { type: "start"; file: Blob; manifest: Manifest; paths: ImportPaths; game?: string; target?: ImportTarget; change?: boolean }
  | { type: "pick"; book: string; edition: string }                // answer to "choose": read it as this book
  | { type: "unpick" }                                             // decline "choose": nothing is read
  | { type: "go"; ocr: boolean }                                  // the user confirmed the plan: start reading
  | { type: "change" }                                            // the plan's "Change book": ask which book again
  | { type: "cancel" };
export type FromWorker =
  | ({ type: "progress" } & ImportProgress)
  | { type: "alive" }                                             // a heartbeat: resets the page's watchdog only
  | { type: "choose"; pages: number }                             // no edition matched: nothing is read until "pick"
  | { type: "plan"; plan: ImportPlan }                             // nothing is read until "go"
  | { type: "report"; report: ImportReport }
  | { type: "error"; cancelled: boolean; name: string; kind?: store.StoreErrorKind };

const ctx = self as unknown as { onmessage: ((e: MessageEvent<ToWorker>) => void) | null; postMessage(m: FromWorker): void };
let running: AbortController | null = null;
/** Resolves the run's pending confirm(); set while the page is being asked. */
let go: ((choice: ImportChoice) => void) | null = null;
/** Resolves the run's pending choose(); set while the page is being asked which book the PDF is. */
let pick: ((t: ImportTarget | undefined) => void) | null = null;

ctx.onmessage = async (e) => {
  const m = e.data;
  if (m.type === "cancel") {
    running?.abort();
    return;
  }
  if (m.type === "pick") {
    const answer = pick;
    pick = null;
    answer?.({ book: m.book, edition: m.edition });
    return;
  }
  if (m.type === "unpick") {
    const answer = pick;
    pick = null;
    answer?.(undefined);
    return;
  }
  if (m.type === "go" || m.type === "change") {
    const answer = go;
    go = null;
    answer?.(m.type === "change" ? { ocr: false, change: true } : { ocr: m.ocr === true });
    return;
  }
  if (m.type !== "start" || running) return;
  const ac = (running = new AbortController());
  store.useGameStore(m.game ?? "dungeon"); // a Worker has no localStorage: the page says which game this is
  try {
    const report = await runImport(m.file, {
      manifest: m.manifest,
      openPdf: (data) => openPdf(data, { workerSrc: m.paths.pdfWorker, standardFontDataUrl: m.paths.standardFonts }),
      createOcr: () => createOcr({ workerPath: m.paths.ocrWorker, corePath: m.paths.ocrCore, langPath: m.paths.ocrLang }),
      store,
      signal: ac.signal,
      target: m.target,
      change: m.change === true,
      onProgress: (p) => ctx.postMessage({ type: "progress", ...p }),
      onAlive: () => ctx.postMessage({ type: "alive" }),
      confirm: (plan) => new Promise<ImportChoice>((resolve, reject) => {
        go = (choice) => resolve(choice);
        ac.signal.addEventListener("abort", () => reject(new ImportCancelled()), { once: true });
        ctx.postMessage({ type: "plan", plan });
      }),
      choose: (info) => new Promise<ImportTarget | undefined>((resolve, reject) => {
        pick = resolve;
        ac.signal.addEventListener("abort", () => reject(new ImportCancelled()), { once: true });
        ctx.postMessage({ type: "choose", pages: info.pages });
      }),
    });
    ctx.postMessage({ type: "report", report });
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z][\w.]{0,63}$/.test(err.name) ? err.name : "Error";
    ctx.postMessage({
      type: "error", cancelled: err instanceof ImportCancelled, name,
      ...(err instanceof store.StoreError ? { kind: err.kind } : {}),
    });
  } finally {
    running = null;
    go = null;
    pick = null;
  }
};
