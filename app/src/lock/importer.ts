// The on-device importer: the owner's PDF in, verified sections and page images in IndexedDB out.
// Pure orchestration: pdf.js, Tesseract, the store and the page encoder are injected (the Web Worker binds
// the real ones, the tests fakes). The file never leaves the device and none of its text is logged.
import { digestFile, fieldHash } from "./hash";
import type { Edition, Manifest, SkelSection } from "./manifest";
import type { PdfDoc, RGBAImage } from "./pdf";
import type { Ocr } from "./ocr";
import type { TextItem } from "./extract";
import { RENDER_SCALE } from "./ocr";
import { verifyCell } from "./verify";
import { guessCell, guessDicePrefixed, guessInterrupt, guessJoined, guessLabelled, guessSlice } from "./closedset";
import { cellSource, ocrCrop, type PageReader } from "./cellsource";
import {
  expectedHash, fieldsOf, pageRotation, rebuildSection, rowCounts, sectionPages, unlocated, type CellResult, type Field,
} from "./rebuild";
import type * as Store from "./store";

// Legacy ids are remapped on the main thread (it has localStorage): see legacy.ts, ui/books.ts and library.ts.

/** Scale and WebP quality of the saved page images (shown as "original page" and cropped beside unverified cells). */
export const PAGE_SCALE = 1.5;
export const PAGE_QUALITY = 0.8;

/**
 * What the importer will open at all. Every picked file is parsed now (its page count decides whether the
 * file can be read at all), so the input is bounded before pdf.js and a full in-memory copy of it see it.
 */
export const MAX_PDF_BYTES = 400_000_000;
export const MAX_PDF_PAGES = 600;

/** Rough cost per page for the estimate offered before a run (a 200-page book took about ten minutes). */
const EST_SECONDS_PER_PAGE = 3;
/** Rough size of one saved page image (WebP at PAGE_SCALE). */
const EST_BYTES_PER_PAGE = 120_000;
/**
 * Rough extra cost per text-kind cell of the OCR fallback, one OCR crop each. Upper bound: it assumes every such
 * cell has no usable text layer (true of a scan; a partial text layer needs less).
 */
const EST_OCR_SECONDS_PER_CELL = 1.5;

/** How a PDF was identified: by its fingerprint ("hash"), by a unique page count ("pages"), or by the user ("choice"). */
export type ImportMatch = "hash" | "pages" | "choice";

/** A book and edition the user picked for a PDF that no edition identified (no match or an ambiguous page count). */
export interface ImportTarget { book: string; edition: string }

/**
 * What a run is about to do, offered before any page is read so it can be declined first: how the file was
 * recognised, how big it is, and roughly how long and how much device space it will take. `read` counts the
 * pages still to read, so a resumed run is cheaper.
 */
export interface ImportPlan {
  book: string; edition: string; by: ImportMatch;                  // match kind (see ImportMatch)
  pages: number;                                                   // pages in the file
  read: number;                                                    // pages it will read (fewer on a resumed run)
  seconds: number;                                                 // estimate, for `read`
  ocrSeconds: number;                                              // upper-bound extra on top of `seconds` if OCR is chosen
  bytes: number;                                                   // estimate of the page images `read` saves
}

/**
 * What the user chose at the plan. `ocr`: retry a text-kind field that reads nothing with OCR of the same box
 * (slower; the only way to read a scanned copy's text, which has no text layer where its cells sit). `change`:
 * the user wants a different book for this PDF (a page-count or chosen match): ask which book again.
 */
export interface ImportChoice { ocr: boolean; change?: boolean }

export type ImportReport =
  | { kind: "free" }
  /** Not readable as a PDF, or no fingerprint or page count identified it and no book was chosen (`pages`: if it could be counted). */
  | { kind: "unknown"; pages?: number }
  /** The matched edition needs pages this file does not have: nothing was read from it and nothing was stored. */
  | { kind: "short"; book: string; pages: number; needed: number }
  /** The book is already unlocked from a recognised edition: this unverified copy would replace verified rows. */
  | { kind: "refused"; book: string; edition: string }
  /** Over MAX_PDF_BYTES: the file is neither hashed nor opened. */
  | { kind: "too-large"; bytes: number; max: number }
  /** Over MAX_PDF_PAGES: the document is closed before anything is read from it. */
  | { kind: "too-many-pages"; pages: number; max: number }
  | { kind: "done"; book: string; edition: string; rows: number; verified: number; unverified: number;
      /**
       * "hash": the bytes matched the edition's fingerprint, so every row could be checked against it.
       * "pages": only the page count matched (an unrecognised copy of the edition), so every row is unverified.
       * "choice": the user picked the book and edition for a file that matched no edition; every row is unverified.
       */
      by: ImportMatch;
      /**
       * Text-kind fields this run tried to read, those whose reading came back with any text at all, and how many
       * of those came from the OCR fallback (their text layer was empty). A copy with `tried > 0` and
       * `read === 0` has no readable text where the book's cells sit. Absent on a resumed run, which may not
       * re-read the pages that would show the text.
       */
      text?: { tried: number; read: number; ocr: number };
      /**
       * available: stored patch entries for this book and edition in the manifest. tried: patches whose key
       * matched a raw reading in this run (a resumed run counts only its own pages). hit: those that verified.
       */
      patches?: { available: number; tried: number; hit: number } };

export type ImportProgress = { phase: "hash" | "pages"; done: number; total: number };

export interface ImportDeps {
  manifest: Manifest;
  openPdf(data: Uint8Array): Promise<PdfDoc>;
  createOcr(): Promise<Ocr>;
  store: typeof Store;
  signal: AbortSignal;
  onProgress(p: ImportProgress): void;
  /** A heartbeat for the page's stall watchdog: after the OCR starts, and at most every ALIVE_MS in the field loop. */
  onAlive?(): void;
  /** Page image encoder; default: WebP via OffscreenCanvas. */
  encodePage?(img: RGBAImage): Promise<Blob>;
  /** Asked once the file is understood and before the first page is read; throw ImportCancelled to stop. */
  confirm?(plan: ImportPlan): Promise<ImportChoice | void>;
  /** Asked when no fingerprint or page count identifies the edition; returns the user's pick, or undefined to stop. */
  choose?(info: { pages: number }): Promise<ImportTarget | undefined>;
  /** A book/edition already chosen for this file (Replace after a refused copy): used before page-count matching or choosing. */
  target?: ImportTarget;
  /** The report's "Change book": ask which book to read this PDF as, ignoring the page-count match. */
  change?: boolean;
}

/** The run stopped: cancelled, or the books were locked (forgotten) while it ran. */
export class ImportCancelled extends Error {
  constructor() {
    super("import cancelled");
    this.name = "ImportCancelled";
  }
}

/** A page image as WebP (OffscreenCanvas, so it works inside the Worker). */
export async function webpPage(img: RGBAImage): Promise<Blob> {
  const canvas = new OffscreenCanvas(img.width, img.height);
  // pdf.ts hands over a fresh, unshared buffer, so it goes into ImageData without a copy.
  canvas.getContext("2d")!.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
  return canvas.convertToBlob({ type: "image/webp", quality: PAGE_QUALITY });
}

/** `last`: the section's last page, or 0 when it has none (it is then stored at the first page done). */
export const ALIVE_MS = 10_000;

interface Plan { s: SkelSection; fields: Field[]; last: number }

/** Patch counters, plus how many text-kind fields were attempted, how many read anything and how many by OCR. */
interface Stats { tried: number; hit: number; text: { tried: number; read: number; ocr: number } }

/**
 * Reads and verifies one field. Empty fields (no hash) are not read; unlocated ones are unverified. A text-kind
 * field that reads nothing is, when `ocrFallback` is set, read again by OCR of the same box and that reading is
 * checked against the same hash: the proof, not the source, decides whether its row can be verified.
 */
async function readField(
  sid: string, f: Field, ed: string, key: Uint8Array, page: PageReader, stats: Stats, ocrFallback: boolean, guess = false,
): Promise<CellResult> {
  const expected = expectedHash(f, ed);
  if (expected === "") return { text: "", ok: true };
  const hashOf = (t: string) => fieldHash(key, f.field, sid, f.block, f.row, f.col, t);
  /** A cell that can't be read from the page: try the closed set of card values (see closedset.ts). */
  const guessed = (): CellResult => {
    const g = guess ? guessCell(expected, hashOf) : undefined;
    return g === undefined ? { text: "", ok: false } : { text: g, ok: true };
  };
  const loc = f.loc!;
  if (unlocated(loc)) return guessed();
  const src = cellSource(loc, page);
  if (!src) return guessed();
  const raw = await src.raw();
  let cell = src.cell;
  if (loc.kind === "text") {
    stats.text.tried++;
    if (raw.trim()) stats.text.read++;
    else if (ocrFallback && page.image()) {
      // No text layer under this box (a scan): OCR it and verify that reading like any other.
      const t = await page.read(loc.box);
      cell = { ocr: async () => t };
      if (t.trim()) {
        stats.text.read++;
        stats.text.ocr++;
      }
    }
  }
  const r = await verifyCell(cell, expected, hashOf, f.h[ed]?.patch, hashOf);
  if (r.patch) stats.tried++;
  if (r.patch === "hit") stats.hit++;
  if (!r.ok) {
    const g = guessed();
    if (g.ok) return g;
    const d = guess ? guessDicePrefixed(expected, r.text, hashOf) : undefined;
    if (d !== undefined) return { text: d, ok: true };
    const l = guess ? guessLabelled(expected, r.text, hashOf) : undefined;
    if (l !== undefined) return { text: l, ok: true };
    const sl = guess ? guessSlice(expected, r.text, hashOf) : undefined;
    if (sl !== undefined) return { text: sl, ok: true };
    const it = guess ? guessInterrupt(expected, r.text, hashOf) : undefined;
    if (it !== undefined) return { text: it, ok: true };
    const jn = guess ? guessJoined(expected, r.text, hashOf) : undefined;
    if (jn !== undefined) return { text: jn, ok: true };
  }
  return { text: r.text, ok: r.ok };
}

/** A field the run could read: it has a hash to check and a box on the page. */
const placed = (f: Field, ed: string): boolean => expectedHash(f, ed) !== "" && !!f.loc && !unlocated(f.loc);

/** Two-column tables (creature cards) get the closed-set guess for cells that can't be read. */
const guessable = (pl: { s: SkelSection }, f: Field): boolean => {
  if (f.block < 0 || (f.field !== "cell" && f.field !== "col")) return false;
  const b = pl.s.blocks[f.block];
  return b?.type === "table" && b.cols === 2;
};

/**
 * Fingerprints the file and, for a known edition, reads every locked field of its book page by page.
 * Each page is rendered once at PAGE_SCALE for its saved image, and once at RENDER_SCALE when it has OCR or
 * dice fields (or text fields, when the plan chose the OCR fallback). A section is stored as soon as all its
 * pages are done; progress is saved after each page,
 * so a later run of the same book, edition and file resumes after the last finished page. Throws ImportCancelled when the
 * signal aborts or the store is forgotten (Lock) during the run.
 */
export async function runImport(file: Blob, deps: ImportDeps): Promise<ImportReport> {
  const { manifest, store, signal } = deps;
  if (file.size > MAX_PDF_BYTES) return { kind: "too-large", bytes: file.size, max: MAX_PDF_BYTES };
  const epoch = store.storeEpoch();
  const check = () => {
    if (signal.aborted || store.storeEpoch() !== epoch) throw new ImportCancelled();
  };

  const { fp, key } = await digestFile(file, (done, total) => deps.onProgress({ phase: "hash", done, total }), check);
  check();
  if (manifest.books.some((b) => b.freeFp?.includes(fp))) return { kind: "free" };
  let hit: { book: Manifest["books"][number]; edition: Edition } | undefined;
  for (const b of manifest.books) {
    const e = b.editions.find((x) => x.fp === fp);
    if (e) { hit = { book: b, edition: e }; break; }
  }

  const data = new Uint8Array(await file.arrayBuffer());
  let doc: PdfDoc;
  try {
    doc = await deps.openPdf(data);
  } catch (err) {
    if (hit) throw err;                                         // a known edition that will not open is a real error
    return { kind: "unknown" };                                 // not a PDF whose pages can even be counted
  }
  check();
  if (doc.pages > MAX_PDF_PAGES) { doc.close(); return { kind: "too-many-pages", pages: doc.pages, max: MAX_PDF_PAGES }; }
  const stats: Stats = { tried: 0, hit: 0, text: { tried: 0, read: 0, ocr: 0 } };
  let ocrFallback = false;                                      // the plan's choice: OCR text fields that read nothing
  const encode = deps.encodePage ?? webpPage;

  check();
  let lastAlive = -Infinity;
  const alive = () => {
    const t = Date.now();
    if (t - lastAlive < ALIVE_MS) return;
    lastAlive = t;
    deps.onAlive?.();
  };
  let ocr: Promise<Ocr> | undefined;
  const getOcr = () => (ocr ??= deps.createOcr().then((o) => { deps.onAlive?.(); return o; })); // the model load can be slow
  /** The book and edition a user target names, if it is a non-free book and an edition of it. */
  const resolveTarget = (t: ImportTarget | undefined) => {
    const b = t ? manifest.books.find((x) => x.slug === t.book && !x.free) : undefined;
    const e = t ? b?.editions.find((x) => x.id === t.edition) : undefined;
    return b && e ? { book: b, edition: e } : undefined;
  };
  let target = deps.target;
  let change = deps.change === true;                            // the plan's or report's "Change book": ignore the match and ask
  let slug = "", ed = "";
  let edition!: Edition;
  let by: ImportMatch = "choice";
  let plans: Plan[] = [], pending: Plan[] = [], pages: number[] = [];
  let results = new Map<string, Map<string, CellResult>>();
  let resumeAt = 0;
  try {
    for (;;) {
      let picked: { book: Manifest["books"][number]; edition: Edition } | undefined = hit;
      let byPages = false;
      if (!picked) {
        // No fingerprint matched. The manifest's page numbers are what place every cell, so an unrecognised copy of
        // an edition still imports when its page count is exactly that edition's - but the hashes are keyed to the
        // edition's own bytes, so nothing can be checked and every row is stored unverified. An unmatched or
        // ambiguous page count asks the user which book it is: any file can be imported as any book, unverified.
        // A target (a choice carried through Replace) is used first, so the user is not asked again. "Change book"
        // on the plan ignores the page count and any target, and asks the user again.
        const same = manifest.books.flatMap((b) => b.editions.filter((e) => e.pages === doc.pages).map((edition) => ({ book: b, edition })));
        const targeted = change ? undefined : resolveTarget(target);
        if (targeted) {
          picked = targeted;
          // A target whose page count also uniquely matched that same edition is still a page-count copy.
          byPages = same.length === 1 && same[0].book === targeted.book && same[0].edition === targeted.edition;
        } else if (!change && same.length === 1) { picked = same[0]; byPages = true; }
        else if (deps.choose) {
          const chosen = await deps.choose({ pages: doc.pages });
          check();
          picked = resolveTarget(chosen);
        }
        if (!picked) return { kind: "unknown", pages: doc.pages }; // finally closes the PDF
      }
      edition = picked.edition;
      by = edition.fp === fp ? "hash" : byPages ? "pages" : "choice";
      slug = picked.book.slug;
      ed = edition.id;
      if (by !== "hash") {
        // Re-picking a different copy (a page-count match or a book the user chose) of a book that is already
        // unlocked from a recognised edition would overwrite its verified rows with unchecked ones. Refuse it:
        // starting over from this copy is what Lock is for.
        const rec = (await store.getBooks()).find((b) => b.slug === slug);
        if (rec && picked.book.editions.some((e) => e.fp === rec.fp)) return { kind: "refused", book: slug, edition: ed };
      }
      plans = manifest.sections.filter((s) => s.book === slug).map((s) => {
        const fields = fieldsOf(s);
        const pgs = sectionPages(s, fields);
        return { s, fields, last: pgs.length ? Math.max(...pgs) : 0 };
      });
      // A file that ends before the book's last needed page would store a half-read book: refuse it instead. Every
      // shipped edition covers every page its book needs, so this can only fire on a file that is too short.
      const needed = Math.max(0, ...plans.map((p) => p.last));
      if (doc.pages < needed) return { kind: "short", book: slug, pages: doc.pages, needed };
      const prog = await store.getProgress(slug);
      // Resume after the last finished page only when the point is for this same file, book and edition.
      resumeAt = prog && prog.fp === fp && prog.book === slug && prog.edition === ed ? prog.page : 0;
      pending = plans.filter((p) => p.last === 0 || p.last > resumeAt); // a page-less one is (re)stored every run
      results = new Map(pending.map((p) => [p.s.id, new Map()]));
      // Every page has a number ≥ 1 (the manifest's schema) and is ≤ doc.pages (the `needed` guard above).
      pages = [...new Set(plans.flatMap((p) => sectionPages(p.s, p.fields)))].sort((a, b) => a - b);
      if (!deps.confirm) break;
      const read = pages.filter((p) => p > resumeAt).length;
      // Every text-kind field still to read could lack a text layer (a scan), so each is priced as an OCR cell.
      const ocrCells = plans.reduce((sum, pl) => sum + pl.fields.filter((f) =>
        f.page > resumeAt && placed(f, ed) && f.loc!.kind === "text").length, 0);
      check();
      const choice = await deps.confirm({
        book: slug, edition: ed, by, pages: doc.pages, read,
        seconds: Math.round(read * EST_SECONDS_PER_PAGE), bytes: read * EST_BYTES_PER_PAGE,
        ocrSeconds: Math.round(ocrCells * EST_OCR_SECONDS_PER_CELL),
      });
      check();
      ocrFallback = choice?.ocr === true;
      if (!choice?.change || by === "hash") break;            // only a page-count or chosen match can change its book
      target = undefined;
      change = true;
    }
    for (const [k, p] of pages.entries()) {
      check();
      const rot = pageRotation(edition, p);
      const fresh = p > resumeAt;
      if (fresh) {
        const blob = await encode(await doc.render(p, PAGE_SCALE, rot));
        check();
        await store.putPage(slug, p, blob);
      }

      const todo = pending.flatMap((pl) => pl.fields.filter((f) => f.page === p).map((f) => ({ pl, f })));
      if (todo.length) {
        // Text fields need the page image only for the fallback's OCR, so the choice is what makes it render.
        const needImage = todo.some(({ f }) => placed(f, ed) && (f.loc!.kind !== "text" || ocrFallback));
        const img = needImage ? await doc.render(p, RENDER_SCALE, rot) : undefined;
        let items: Promise<TextItem[]> | undefined;
        const reader: PageReader = {
          rot,
          textItems: () => (items ??= doc.textItems(p)),
          image: () => img,
          read: async (box) => (await getOcr()).read(ocrCrop(img!, box)),
        };
        for (const { pl, f } of todo) {
          check();
          alive();
          results.get(pl.s.id)!.set(f.key, await readField(pl.s.id, f, ed, key, reader, stats, ocrFallback, guessable(pl, f)));
        }
      }

      const ready = pending.filter((pl) => pl.last <= p && results.has(pl.s.id));
      if (ready.length) {
        check();
        await store.putSections(ready.map((pl) => rebuildSection(pl.s, ed, results.get(pl.s.id)!)));
        for (const pl of ready) results.delete(pl.s.id);
      }
      if (fresh) {
        check();
        await store.putProgress(slug, { page: p, book: slug, edition: ed, fp });
      }
      deps.onProgress({ phase: "pages", done: k + 1, total: pages.length });
    }
    // The only plans left now are page-less ones: with no page in the loop to trigger them (a book with no
    // locked pages at all) they would otherwise never be stored.
    const rest = pending.filter((pl) => pl.last === 0 && results.has(pl.s.id));
    check();
    if (rest.length) await store.putSections(rest.map((pl) => rebuildSection(pl.s, ed, results.get(pl.s.id)!)));
    check();
    await store.putBook({ slug, edition: ed, fp, key, date: Date.now() });
    check();
    await store.putProgress(slug, { page: 0 });                 // done: a later run starts afresh
  } finally {
    doc.close();
    if (ocr) ocr.then((o) => o.close()).catch(() => {});
  }

  const stored = new Map((await store.getSections()).filter((s) => s.section.book === slug).map((s) => [s.section.id, new Set(s.unverified)]));
  const { rows, verified } = rowCounts(plans.map((p) => p.s), ed, (id) => stored.get(id));
  let available = 0;
  for (const { s } of plans) {
    available += Object.keys(s.title?.h[ed]?.patch ?? {}).length;
    for (const b of s.blocks) if (b.type !== "image") available += Object.keys(b.h[ed]?.patch ?? {}).length;
  }
  return { kind: "done", book: slug, edition: ed, rows, verified, unverified: rows - verified, by,
    // A resumed run only reads the pages after its resume point, so it can't say whether the book has text.
    ...(resumeAt === 0 ? { text: stats.text } : {}),
    patches: { available, tried: stats.tried, hit: stats.hit } };
}
