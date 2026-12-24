// Settings → Books: each book's status, "Unlock a book…" (the owner's PDF, read on this device by the import
// Worker), progress with Cancel, the report, and Lock / forget my books.
import { settingsSection } from "./settingsnav";
import { LockedDuringImport, addUnlocked, bookInfo, bookName, forgetBook, hasFreeEdition, devOpen, lockAll, lockGeneration, manifest, onContentChange, storeAvailable, unlockedRows } from "../content";
import type { ImportPlan, ImportProgress, ImportReport, ImportTarget } from "../lock/importer";
import { remapLegacy } from "../lock/legacy";
import type { FromWorker, ImportPaths, ToWorker } from "../lock/import.worker";
import { rowCounts, sectionPages } from "../lock/rebuild";
import { StoreError, getBooks, getProgress, getSections, persist } from "../lock/store";
import { applyPack, makeTodo, validatePack, type PackItem, type TodoScope } from "../lock/todo";
import { ValidationError } from "../lock/validate";
import { gameId } from "../games";
import { bus } from "../shell/events";
import { button } from "./components";
import { toolsOfBook } from "../tools/common";
import { html, type Raw, setHTML } from "./html";
import { supportNoteBody } from "./supportnote";
import { here, isDesktop } from "../shell/platform";

/** The part of a Worker the Books UI uses (a fake one in tests). */
export interface WorkerLike {
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onmessageerror?: ((e: MessageEvent) => void) | null;
  postMessage(m: ToWorker): void;
  terminate(): void;
}

interface Job {
  worker: WorkerLike;
  progress: ImportProgress | null;
  /** Lock was pressed: nothing more of this run may reach the store or the gateway. */
  locking: boolean;
  /** The report being finished on the main thread (remap, addUnlocked), once one has arrived. */
  finishing: Promise<void> | null;
  settled: Promise<void>;
  /** lockGeneration() when the run started: its sections are refused if a Lock happened since. */
  since: number;
  /** Stops the stall watchdog (and its visibility listener). */
  quiet(): void;
  /** The user confirmed the plan: let the run read, and restart the stall watchdog. */
  go(ocr: boolean): void;
  /** The user chose the book and edition for an unrecognised PDF: let the run continue. */
  pick(book: string, edition: string): void;
  /** The user declined to choose a book for an unrecognised PDF: stop with nothing read. */
  unpick(): void;
  /** The plan's "Change book": ask which book this PDF should be read as. */
  change(): void;
}

let job: Job | null = null;
/** The last outcome. */
let report: Raw | string = ""; // markup, or plain text (escaped where it is shown)
/** The book an Unlock… button asked for, until an import starts. */
let hint: string | null = null;
/** Edition per finished book (from its BookRecord), and whether its PDF matched an edition's fingerprint. */
let editions = new Map<string, { ed: string; byHash: boolean }>();
/** Books with a stored resume point but no BookRecord: a run stopped part-way. */
let partial = new Set<string>();
/** The refused non-fingerprint copy, the book it would replace and that edition, until the user decides. */
let refused: { file: Blob; book: string; edition: string } | null = null;
/** The PDF behind a short report, kept so Change book can ask for another book for it. */
let shortFile: Blob | null = null;
/** The plan of the run waiting for its Start reading, if one is. */
let planned: ImportPlan | null = null;
/** The page count of a PDF waiting for the user to choose its book, if one is. */
let picking: number | null = null;
/** The plan's OCR fallback choice: OCR text that reads nothing. Off by default because it is much slower. */
let planOcr = false;
const redraws = new Set<() => void>();
const redraw = () => { for (const fn of [...redraws]) fn(); };

/** Development only (Dungeon): unlock every addon book from the local whole-book build, no PDFs needed. */
const devUnlockButton = (canStore: boolean): Raw | "" =>
  import.meta.env.DEV && gameId() === "dungeon"
    ? button("Unlock all books (dev)", { icon: "key-round", variant: "ghost", attrs: html`data-books="dev-unlock"${job || !canStore ? " disabled" : ""} title="Development only: unlocks every book from pipeline/work, as if each PDF were imported"` })
    : "";
async function devUnlockAll(): Promise<void> {
  try {
    const r = await fetch("dev/unlock.json");
    if (!r.ok) throw new Error(await r.text());
    const list = (await r.json()) as Parameters<typeof addUnlocked>[0];
    await addUnlocked(list);
    report = `Dev: unlocked ${list.length} sections from the local build. "Lock / forget my books" locks them again.`;
  } catch (e) {
    report = `Dev unlock failed (needs pipeline/work/library-full.json and id-map.json): ${e instanceof Error ? e.message : String(e)}`;
  }
  await refreshBookState();
  redraw();
}

/** Reloads what the status lines need from the device store (BookRecords and resume points). */
export async function refreshBookState(): Promise<void> {
  try {
    const recs = await getBooks();
    editions = new Map(recs.map((b) => {
      const e = manifest().books.find((x) => x.slug === b.slug)?.editions.find((x) => x.id === b.edition);
      return [b.slug, { ed: b.edition, byHash: !e || e.fp === b.fp }];
    }));
    const next = new Set<string>();
    for (const b of manifest().books) {
      if (b.free || editions.has(b.slug)) continue;
      const p = await getProgress(b.slug);
      // Only a resume point that this book and edition would use counts as "partly read".
      if (p && p.page > 0 && p.book === b.slug && b.editions.some((e) => e.id === p.edition)) next.add(b.slug);
    }
    partial = next;
  } catch {
    /* store unavailable: the statuses fall back to what the gateway knows */
  }
  redraw();
}

/** Called by the locked cards' Unlock… button: open Books with this book noted. */
export function noteUnlock(book: string | undefined): void {
  hint = book ?? null;
  settingsSection("books"); // Settings shows one section at a time
  redraw();
  // Settings may still be opening: try for a few frames. The visible Settings page's card wins.
  let tries = 20;
  const scroll = () => {
    settingsSection("books"); // a Settings page that was opening has drawn by now
    const el = [...document.querySelectorAll<HTMLElement>("#books")].find((x) => x.offsetParent !== null);
    if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
    else if (--tries > 0) requestAnimationFrame(scroll);
  };
  requestAnimationFrame(scroll);
}

const pagePaths = (): ImportPaths => {
  const u = (p: string) => new URL(p, document.baseURI).href;
  return { pdfWorker: u("pdfjs/pdf.worker.min.mjs"), standardFonts: u("pdfjs/standard_fonts/"), ocrWorker: u("ocr/worker.min.js"), ocrCore: u("ocr/"), ocrLang: u("ocr/lang") };
};
const moduleWorker = (): WorkerLike =>
  new Worker(new URL("../lock/import.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike;

const n = (x: number) => x.toLocaleString("en-GB");
const nameOf = (slug: string) => bookName(slug);

function reportHtml(r: ImportReport): Raw {
  if (r.kind === "free") return html`That's the free version of the book. Its tables are already included, so there is nothing to unlock.`;
  if (r.kind === "unknown")
    return html`That PDF${r.pages ? html` (${n(r.pages)} pages)` : ""} wasn't matched to a book and no book was chosen, so nothing was read from it.`;
  if (r.kind === "short")
    return html`That PDF has ${n(r.pages)} pages, but <em>${nameOf(r.book)}</em>'s tables need ${n(r.needed)}. Nothing was read from it. Press <strong>Change book</strong> to pick another book for this PDF.`;
  if (r.kind === "refused")
    return html`Nothing was read: <em>${nameOf(r.book)}</em> is already unlocked from a recognised edition, and <strong class="warn">this copy would replace its verified rows with unchecked ones.</strong> Replace just that book below to use this copy instead, or press <strong>Change book</strong> to pick another book for this PDF.`;
  if (r.kind === "too-large")
    return html`That file is too big to read here (${n(Math.round(r.bytes / 1_000_000))} MB; the limit is ${n(Math.round(r.max / 1_000_000))} MB). Nothing was read from it.`;
  if (r.kind === "too-many-pages")
    return html`That PDF has ${n(r.pages)} pages; the importer reads at most ${n(r.max)}. Nothing was read from it.`;
  // A copy that is not the edition's own file, of a book printed as scans: not one of its text-kind fields read
  // anything (whatever text it holds was OCR'd), so there are no rows to check. Saying "312 need checking" would
  // promise a comparison the copy's text can't support; the page images are all there is.
  const noText = r.by !== "hash" && r.text !== undefined && r.text.tried > 0 && r.text.read === 0;
  const need = noText ? "" : r.unverified ? `${n(r.unverified)} need checking` : "all of them verified";
  // How much of the book's own text the run could read, and how much of that needed the OCR fallback.
  const readable = r.text && r.text.ocr > 0
    ? html`<br>Readable: ${n(r.text.read)} of ${n(r.text.tried)} text fields (${n(r.text.ocr)} needed OCR).`
    : "";
  const warn = r.by === "hash" ? ""
    : r.by === "pages"
      ? noText
        ? html`<br><strong class="warn nowrap">⚠ No readable text:</strong> this copy matched <em>${nameOf(r.book)}</em> by page count only, and its pages carry no text where the book's cells sit, so no row could be read from it. Its page images are saved instead: compare a table with its page before you trust it.`
        : html`<br><strong class="warn nowrap">⚠ Not hash-verified:</strong> this PDF matched <em>${nameOf(r.book)}</em> by page count only, so none of its rows could be checked against the book. The page images are saved beside the rows: compare a table with its page before you trust it.`
      : noText
        ? html`<br><strong class="warn nowrap">⚠ No readable text:</strong> this copy was imported as <em>${nameOf(r.book)}</em> because you chose it, and its pages carry no text where the book's cells sit, so no row could be read from it. Its page images are saved instead: compare a table with its page before you trust it.`
        : html`<br><strong class="warn nowrap">⚠ Not hash-verified:</strong> this copy was imported as <em>${nameOf(r.book)}</em> because you chose it, so none of its rows could be checked against the book. The page images are saved beside the rows: compare a table with its page before you trust it.`;
  return html`<strong><em>${nameOf(r.book)}</em> unlocked:</strong> ${n(r.verified)} of ${n(r.rows)} rows verified${need ? `; ${need}` : ""}.${warn}${readable}`;
}

export function errorHtml(m: Extract<FromWorker, { type: "error" }>): Raw {
  if (m.cancelled) return html`Cancelled. Choose the same PDF again to carry on where it stopped.`;
  const text = m.kind === "quota" ? "This device is out of storage space for the book."
    : m.kind === "unavailable" ? `${isDesktop() ? "This app" : "This browser"} can't save books (storage unavailable).`
    : m.name === "PdfWorkerError" ? `The PDF reader could not start in ${here()}.`
    : "The PDF could not be read.";
  const name = m.name ?? "";
  return name ? html`${text} <small class="muted">(${name})</small>` : html`${text}`;
}

/**
 * The main thread's part of a finished run: remap legacy ids (the only call site: the Worker has no
 * localStorage), then hand the book's sections to the gateway. `j.locking` is checked after every await,
 * so a Lock pressed meanwhile stops it before anything more is shown or written.
 */
async function finish(r: ImportReport, j: Job): Promise<void> {
  if (r.kind !== "done" || j.locking) return;
  const rec = (await getBooks()).find((b) => b.slug === r.book);
  if (j.locking || !rec) return;
  // Before addUnlocked, so it applies the remapped fixes.
  const moved = await remapLegacy(rec.key, rec.edition, manifest());
  if (j.locking) return;
  if (moved) {
    bus.emit("bookmarks:changed", { source: "books" });
    bus.emit("journal:changed", { source: "books" });
  }
  const list = (await getSections()).filter((s) => s.section.book === r.book);
  if (j.locking) return;
  try {
    await addUnlocked(list, { since: j.since });
  } catch (e) {
    if (e instanceof LockedDuringImport) return;
    throw e;
  }
  await refreshBookState();
}

/** How long the import Worker may go without a progress, report or error message before the run is ended. */
export const STALL_MS = 120_000;
export const STALLED = "The import stopped responding.";

/** Starts an import of `file` in the module Worker. Resolves when the run has ended and its report is set. */
export function startImport(file: Blob, o: { worker?: () => WorkerLike; paths?: ImportPaths; stallMs?: number; target?: ImportTarget; change?: boolean } = {}): Promise<void> {
  if (job) return job.settled;
  if (!manifest().books.some((b) => !b.free && bookInfo(b.slug).unlocked)) void persist(); // the first unlock
  hint = null;
  shortFile = null;
  refused = null;
  planned = null;
  picking = null;
  planOcr = false;
  report = "";
  const worker = (o.worker ?? moduleWorker)();
  let settle = () => {};
  const settled = new Promise<void>((res) => (settle = res));
  // The watchdog: a Worker that hangs (or dies without an error event) must not leave the run open for ever.
  // Progress and "alive" messages feed it. It is paused while the page is hidden (a background tab's timers and
  // Worker may be throttled) and starts afresh when the page is shown again.
  let stall: ReturnType<typeof setTimeout> | undefined;
  let feeding = true;                                              // until the report arrives
  let planning = false;                                            // waiting for the user's confirmation
  const doc = typeof document === "undefined" ? undefined : document;
  const clear = () => { clearTimeout(stall); stall = undefined; };
  const watch = () => {
    clear();
    if (feeding && !planning && !doc?.hidden) stall = setTimeout(() => end(STALLED), o.stallMs ?? STALL_MS);
  };
  const onVisibility = () => watch();
  doc?.addEventListener("visibilitychange", onVisibility);
  const quiet = () => {
    feeding = false;
    clear();
    doc?.removeEventListener("visibilitychange", onVisibility);
  };
  const j: Job = { worker, progress: null, locking: false, finishing: null, settled, since: lockGeneration(), quiet,
    go: (ocr) => { planning = false; watch(); worker.postMessage({ type: "go", ocr }); },
    pick: (book, edition) => { planning = false; picking = null; watch(); redraw(); worker.postMessage({ type: "pick", book, edition }); },
    unpick: () => { planning = false; picking = null; watch(); redraw(); worker.postMessage({ type: "unpick" }); },
    change: () => { worker.postMessage({ type: "change" }); } };
  job = j;
  let ended = false;
  const end = (h: Raw | string) => {
    if (ended) return;
    ended = true;
    planned = null;
    picking = null;
    quiet();
    if (!j.locking) report = h;
    void refreshBookState(); // a stall or a Worker error leaves pages in the store too: show "partly read", not "locked"
    worker.terminate();
    if (job === j) job = null;
    settle();
    redraw();
  };
  worker.onmessage = (e) => {
    // Only our own protocol counts. Anything else (pdf.js's "ready" handshake, should its code ever run in
    // this Worker's scope) is ignored and never ends the run.
    const m = e.data as FromWorker | null | undefined;
    if (!m || typeof m !== "object") return;
    if (m.type === "alive") watch();
    else if (m.type === "choose") {
      planning = true;                                             // a user choosing a book is not a stalled run
      planned = null;
      picking = m.pages;
      watch();
      redraw();
    } else if (m.type === "plan") {
      planning = true;                                             // a user deciding is not a stalled run
      picking = null;
      planned = m.plan;
      watch();
      redraw();
    } else if (m.type === "progress") {
      watch();
      j.progress = { phase: m.phase, done: m.done, total: m.total };
      redraw();
    } else if (m.type === "report") {
      quiet();                                                     // the Worker is done; the rest is ours
      refused = m.report.kind === "refused" ? { file, book: m.report.book, edition: m.report.edition } : null;
      shortFile = m.report.kind === "short" ? file : null;
      j.finishing = finish(m.report, j).then(
        () => end(reportHtml(m.report)),
        (err) => end(err instanceof StoreError && err.kind === "quota" ? "This device is out of storage space for the book." : "The book could not be saved on this device."),
      );
    } else if (m.type === "error") {
      void refreshBookState();
      end(errorHtml(m));
    }
  };
  worker.onerror = () => end(j.progress ? `The import stopped unexpectedly in ${here()}. Pick the PDF again to carry on from where it stopped.` : `The import could not start in ${here()}.`);
  worker.onmessageerror = () => end(`The import stopped: ${here()} could not pass the reader's messages.`);
  watch();
  worker.postMessage({
    type: "start", file, manifest: manifest(), paths: o.paths ?? pagePaths(), game: gameId(),
    ...(o.target ? { target: o.target } : {}),
    ...(o.change ? { change: true } : {}),
  });
  redraw();
  return settled;
}

function cancel(): void {
  job?.worker.postMessage({ type: "cancel" });
}

export const LOCK_FAILED = "Couldn't lock your books: storage isn't available. Try again or clear this site's data.";
export const REPLACE_FAILED = "Couldn't replace the book: storage isn't available. Nothing was changed.";
export const RESET_FAILED = "Couldn't reset the book: storage isn't available. Nothing was changed.";

/** Pack imports in flight: they hold a lock generation from before a forget, so it waits for them. */
const waitPacks = async (): Promise<void> => { while (packRuns.size) await Promise.allSettled([...packRuns]); };

/**
 * The answer to a refused non-fingerprint copy: forget that one book (text, page images, resume point) and leave
 * every other book unlocked. "replace" then reads the refused copy instead; "reset" leaves the book locked.
 * Resolves with the file to import, or null when declined or when there is nothing to read.
 */
async function dropRefused(what: "replace" | "reset", ask: (q: string) => boolean): Promise<Blob | null> {
  const r = refused;
  if (!r) return null;
  const name = bookName(r.book);
  const q = what === "replace"
    ? `Replace ${name}? Its saved text and page images are deleted from this device and this copy is read instead. Your other books are not touched.`
    : `Reset ${name}? Its saved text and page images are deleted from this device and the book goes back to locked. Your other books are not touched.`;
  if (!ask(q)) return null;
  refused = null;
  try {
    await forgetBook(r.book, waitPacks);          // a lock for that book: no write begun earlier can restore it
  } catch {
    refused = r;                                  // nothing was deleted: keep the choice on screen
    report = what === "replace" ? REPLACE_FAILED : RESET_FAILED;
    redraw();
    return null;
  }
  await refreshBookState();
  return what === "replace" ? r.file : null;
}

export const replaceRefused = (ask: (q: string) => boolean = (q) => confirm(q)): Promise<Blob | null> => dropRefused("replace", ask);
/** Forgets the refused book and leaves it locked, without reading the refused copy. */
export const resetRefused = (ask: (q: string) => boolean = (q) => confirm(q)): Promise<Blob | null> => dropRefused("reset", ask);

/**
 * Lock: confirm, stop a running import and any pack import, then forget. lockAll() bumps the lock generation
 * first, so nothing begun before the click can still be added. The Worker gets 5 s to stop after Cancel (then
 * it is ended). A report already being finished on the main thread, and a pack import in flight, are awaited
 * with no timeout: their addUnlocked is refused once the generation has moved. Never rejects: a store that
 * can't be cleared is reported to the user, and nothing claims the books were locked.
 */
export async function lockBooks(ask: (q: string) => boolean = (q) => confirm(q)): Promise<void> {
  if (!ask("Lock your books? This deletes the unlocked text and page images saved on this device. You can unlock them again from your PDFs.")) return;
  try {
    await lockAll(async () => {
      const j = job;
      if (j) {
        j.locking = true;
        cancel();
        if (!j.finishing) await Promise.race([j.settled, new Promise((r) => setTimeout(r, 5000))]);
        if (j.finishing) await j.finishing.catch(() => {});        // a report that arrived meanwhile, too
        j.quiet();
        j.worker.terminate();
        if (job === j) job = null;
      }
      await waitPacks();
    });
  } catch {
    report = LOCK_FAILED;
    return;
  } finally {
    pending = null;
    leftAsIs = [];
    claudeNote = "";
    refused = null;
    shortFile = null;
    planned = null;
    picking = null;
    redraw();
  }
  report = "Books locked. Their saved text and page images were deleted from this device.";
  await refreshBookState();
}

/** A book's status line: Free, Locked, Partly read, or (Partly) Unlocked with its verified-row figures. */
export function bookStatus(slug: string): string {
  const b = manifest().books.find((x) => x.slug === slug);
  if (!b || b.free) return "Free · included";
  if (partial.has(slug)) return "Partly read: pick the PDF again to finish";
  const sections = manifest().sections.filter((s) => s.book === slug);
  // only what the owner's PDF unlocked: in development the local library opens a locked book's sections too
  const open = sections.filter((s) => unlockedRows(s.id)).length;
  if (!open) return sections.some((s) => devOpen(s.id)) ? "🔒 Locked · readable here from the development library" : "🔒 Locked";
  const part = open < sections.length ? "Partly unlocked" : "Unlocked";
  const info = editions.get(slug);
  if (!info) return part;
  const { rows, verified } = rowCounts(sections, info.ed, unlockedRows);
  // A copy that is not the edition's own file (page-count match or chosen by the user): no row can be verified.
  const notHash = info.byHash ? "" : " · ⚠ not hash-verified (not a recognised edition file)";
  return `${part} · ${n(verified)} of ${n(rows)} rows verified${notHash}`;
}

/** The status line, with "not hash-verified" held on one line (its hyphen is a break opportunity at narrow widths). */
function statusHtml(slug: string): Raw {
  const s = bookStatus(slug);
  const keep = "⚠ not hash-verified";
  const at = s.indexOf(keep);
  if (at < 0) return html`${s}`;
  return html`${s.slice(0, at)}<span class="nowrap">${keep}</span>${s.slice(at + keep.length)}`;
}

/** The estimate offered before a run starts: what it will read, how it was recognised, and roughly what it costs. */
function planHtml(p: ImportPlan): Raw {
  const secs = p.seconds + (planOcr ? p.ocrSeconds : 0);             // the OCR allowance is only paid if chosen
  const mins = secs < 90 ? "about a minute" : `about ${n(Math.round(secs / 60))} minutes`;
  const time = planOcr ? `up to ${mins} with OCR` : mins;            // every text cell may need OCR: an upper bound
  const mb = Math.round(p.bytes / 1_000_000);
  const space = mb < 1 ? "under 1 MB" : `about ${n(mb)} MB`;
  const match = p.by === "hash"
    ? "matched by fingerprint, so its rows can be verified"
    : p.by === "pages"
      ? "matched by page count only, so its rows will be saved unverified"
      : "chosen by you, so its rows will be saved unverified";
  const change = p.by === "hash" ? "" : button("Change book", { icon: "book-open", variant: "ghost", attrs: html`data-books="change"` });
  return html`<div class="books-plan" role="status"><p><strong>Read <em>${nameOf(p.book)}</em> (${p.edition} edition)?</strong></p><p class="muted">${n(p.read)} of ${n(p.pages)} pages \u00b7 ${match} \u00b7 ${time} \u00b7 ${space} on this device.</p><p class="muted"><label><input type="checkbox" data-books="ocr"${planOcr ? " checked" : ""}> Also OCR cells with no text layer (much slower; needed for a scanned copy)</label></p><div class="step-actions">${button("Start reading", { icon: "key-round", variant: "primary", attrs: html`data-books="go"` })}${change}${button("Cancel", { icon: "x", variant: "ghost", attrs: html`data-books="cancel"` })}</div></div>`;
}

/** The pages a book's tables need at most: the last page any of its sections needs (the importer's short-file limit). */
function neededPages(slug: string): number {
  return manifest().sections.filter((s) => s.book === slug).reduce((max, s) => Math.max(max, ...sectionPages(s)), 0);
}

/** The chooser offered when the PDF matched no single known edition: the user picks the book (its rows are saved unverified). */
function pickHtml(): Raw | "" {
  if (picking === null) return "";
  const pages = picking;
  const options = manifest().books.filter((b) => !b.free).flatMap((b) => {
    const need = neededPages(b.slug);
    return b.editions.map((e) => {
      const fit = need > pages ? " · needs more pages than this PDF" : e.pages === pages ? " · same page count as this PDF" : "";
      return html`<li>${button(`${nameOf(b.slug)} — ${e.id} edition (${n(e.pages)} pages)${fit}`, { icon: "key-round", variant: "ghost", size: "sm", attrs: html`data-books="choose" data-book="${b.slug}" data-edition="${e.id}"` })}</li>`;
    });
  });
  return html`<div class="books-plan" role="status"><p><strong>Pick the book for this PDF?</strong></p><p class="muted">It has ${n(pages)} pages. Pick the book and edition to read it as. Its rows will be saved unverified: compare them with the page images.</p><p class="muted">Compare page counts: an edition with the same page count as the PDF is the most likely. One with fewer pages also works; one marked <em>needs more pages than this PDF</em> will be refused as too short.</p><ul class="books-choose">${options}</ul><div class="step-actions">${button("Cancel", { icon: "x", variant: "ghost", attrs: html`data-books="unpick"` })}</div></div>`;
}

function progressHtml(p: ImportProgress | null): Raw {
  if (!p) return html`<span>Starting…</span>`;
  const label = p.phase === "hash" ? "Checking the file" : `Reading page ${n(p.done)} of ${n(p.total)}`;
  return html`<progress max="${p.total || 1}" value="${p.done}"></progress><span>${label}</span>`;
}


// ------------------------------------------------------------------------------- Claude-assisted import

/** What the Claude import last did (plain text), and the rows still waiting for "Keep anyway". */
let claudeNote = ""; // plain text
const SAVE_FAILED = "Couldn't save the checked rows. Nothing was changed.";
/** A reset or a Lock began while the pack ran: the gateway refused its write, so it is reported, not dropped. */
const PACK_STALE = "That checked-rows file wasn't applied: a book was replaced on this device while it ran. Nothing was changed; import it again.";
const KEEP_STALE = "That row wasn't kept: a book was replaced on this device while it ran. Nothing was changed.";
/** Rows of the last import that were already verified and so left as they were (ids). */
let leftAsIs: string[] = [];
/** Scope choice per book, kept across redraws. */
const scopes = new Map<string, TodoScope>();
let pending: { book: string; edition: string; key: Uint8Array; items: PackItem[] } | null = null;
/** The book an "Import checked rows" click asked for, until its file arrives. */
let importFor: string | null = null;

const NEEDS_UNLOCK = "Unlock this book from its PDF first";
const BY_PAGES = "That book's PDF is not the recognised edition file, so its rows can't be checked against the book. Compare them with the saved page images instead.";
/** False for a book whose PDF is not the edition's own file (matched by page count or chosen by the user): its text can never be confirmed. */
const byHash = (slug: string): boolean => editions.get(slug)?.byHash !== false;
const MAX_PACK_BYTES = 40_000_000;

/** The to-do file's JSON for a book, or a note when the book has no key on this device yet. */
export async function exportTodo(slug: string, scope: TodoScope): Promise<{ json: string; count: number } | { note: string }> {
  const rec = (await getBooks()).find((b) => b.slug === slug);
  if (!rec) return { note: NEEDS_UNLOCK };
  if (!byHash(slug)) return { note: BY_PAGES };
  const todo = makeTodo(slug, rec.edition, scope);
  return { json: JSON.stringify(todo), count: todo.items.length };
}

/** Pack imports and "Keep anyway" writes in flight: Lock waits for them. */
const packRuns = new Set<Promise<unknown>>();
function track<T>(p: Promise<T>): Promise<T> {
  packRuns.add(p);
  const done = () => void packRuns.delete(p);
  p.then(done, done);
  return p;
}

/** Reads a pack file for a book and applies it; sets the note and the rows to confirm. Returns the note. */
export function importPackFile(slug: string, file: Blob): Promise<string> {
  return track(importPack(slug, file, lockGeneration()));
}

async function importPack(slug: string, file: Blob, since: number): Promise<string> {
  pending = null;
  leftAsIs = [];
  const rec = (await getBooks()).find((b) => b.slug === slug);
  if (!rec) return (claudeNote = NEEDS_UNLOCK);
  if (!byHash(slug)) return (claudeNote = BY_PAGES);
  let pack;
  try {
    if (file.size > MAX_PACK_BYTES) throw new ValidationError("size");
    pack = validatePack(JSON.parse(await file.text()));
  } catch {
    return (claudeNote = "That file isn't a valid pack for this app. Nothing was changed.");
  }
  if (pack.book !== slug || pack.edition !== rec.edition) {
    return (claudeNote = "That pack is for a different book or edition. Nothing was changed.");
  }
  let r;
  try {
    r = await applyPack(pack, rec.key, [], { since });
  } catch (e) {
    return (claudeNote = e instanceof LockedDuringImport ? PACK_STALE : SAVE_FAILED); // a Lock clears the note itself
  }
  leftAsIs = r.alreadyVerified;
  if (r.mismatched.length) pending = { book: slug, edition: rec.edition, key: rec.key, items: r.mismatched };
  const bits = [`${n(r.accepted)} ${r.accepted === 1 ? "row" : "rows"} checked and verified`];
  if (r.mismatched.length) bits.push(`${n(r.mismatched.length)} did not match`);
  if (r.alreadyVerified.length) bits.push(`${n(r.alreadyVerified.length)} already checked, left as is`);
  if (r.unknown) bits.push(`${n(r.unknown)} named no row to check`);
  claudeNote = `${bits.join("; ")}.`;
  await refreshBookState();
  return claudeNote;
}

/** "Keep anyway": stores one mismatched row as it is, still flagged unverified. */
export function keepAnyway(id: string): Promise<void> {
  return track(keep(id, lockGeneration()));
}

async function keep(id: string, since: number): Promise<void> {
  const p = pending;
  const it = p?.items.find((x) => x.id === id);
  if (!p || !it) return;
  try {
    await applyPack({ book: p.book, edition: p.edition, items: [it] }, p.key, [id], { since });
  } catch (e) {
    claudeNote = e instanceof LockedDuringImport ? KEEP_STALE : SAVE_FAILED;
    return;
  }
  p.items = p.items.filter((x) => x.id !== id);
  if (!p.items.length) pending = null;
  await refreshBookState();
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function claudeHtml(): Raw {
  const books = manifest().books.filter((b) => !b.free);
  const rows = html`${books.map((b) => {
    const slug = b.slug;
    // The hashes are keyed to the edition's own bytes, so a copy that is not the edition's own file can never
    // confirm text: a checked pack would come back mismatched row for row. Point at the saved page images instead.
    if (!byHash(slug))
      return html`<p class="muted set-note" data-claude-book="${slug}"><em>${bookName(slug)}</em>: its PDF is not the recognised edition file, so no row can be checked against the book. Compare each unverified row with its page image instead.</p>`;
    return html`<div class="step-actions" data-claude-book="${slug}"><span><em>${bookName(b.slug)}</em></span><label class="muted">Rows <select data-claude="scope" aria-label="Rows to export for ${b.name}"><option value="unverified"${scopes.get(b.slug) !== "all" ? " selected" : ""}>Unverified</option><option value="all"${scopes.get(b.slug) === "all" ? " selected" : ""}>All</option></select></label>${button("Export rows to check", { icon: "download", variant: "ghost", size: "sm", attrs: html`data-claude="export" data-book="${slug}"` })}${button("Import checked rows", { icon: "upload", variant: "ghost", size: "sm", attrs: html`data-claude="import" data-book="${slug}"` })}</div>`;
  })}`;
  const list = pending?.items.length
    ? html`<ul class="claude-mismatch">${pending.items.map((it) =>
        html`<li><code>${it.id}</code> <span class="claude-text">${it.text}</span> ${button("Keep anyway", { variant: "ghost", size: "sm", attrs: html`data-claude="keep" data-id="${it.id}"` })}</li>`)}</ul>`
    : "";
  const left = leftAsIs.length
    ? html`<ul class="claude-left">${leftAsIs.map((id) => html`<li><code>${id}</code> <span class="muted">already checked, left as is</span></li>`)}</ul>`
    : "";
  return html`<h3>Check rows with Claude</h3><p class="muted set-note">Export a to-do file with no book text in it, let your own Claude Code fill it in from your PDF (see <code>claude-import/</code>), then import the result. Only rows that match are kept as verified.</p><input type="file" accept=".json,application/json" data-claude="file" hidden>${rows}${claudeNote ? html`<p class="books-report" role="status">${claudeNote}</p>` : ""}${list}${left}`;
}

async function claudeClick(host: HTMLElement, el: HTMLElement): Promise<void> {
  const act = el.dataset.claude;
  const slug = el.dataset.book ?? "";
  if (act === "export") {
    const scope = (el.closest("[data-claude-book]")?.querySelector<HTMLSelectElement>('[data-claude="scope"]')?.value === "all" ? "all" : "unverified") as TodoScope;
    scopes.set(slug, scope);
    const r = await exportTodo(slug, scope);
    if ("note" in r) claudeNote = r.note;
    else {
      download("book-todo.json", r.json);
      claudeNote = `Exported ${n(r.count)} ${r.count === 1 ? "row" : "rows"} to check as book-todo.json. It holds no book text.`;
    }
    redraw();
  } else if (act === "import") {
    if (!(await getBooks()).some((b) => b.slug === slug)) {
      claudeNote = NEEDS_UNLOCK;
      redraw();
      return;
    }
    importFor = slug;
    host.querySelector<HTMLInputElement>('[data-claude="file"]')?.click();
  } else if (act === "keep" && el.dataset.id) {
    await keepAnyway(el.dataset.id);
    redraw();
  }
}

/** Draws Settings → Books into `host` and keeps it current; returns its dispose function. */
export function renderBooks(host: HTMLElement): () => void {
  const draw = () => {
    const books = manifest().books;
    const canStore = storeAvailable();
    const asked = hint ? books.find((b) => b.slug === hint) : undefined;
    // the Codex is two entries: "Codex Free" (built in, shown until the full book is unlocked) and "Codex Full"
    const freeRows = books.filter((b) => hasFreeEdition(b.slug) && !bookInfo(b.slug).unlocked).map((b) => html`<li data-book="${b.slug}-free"><strong>Codex Free</strong> <span class="muted">Free · included</span></li>`);
    setHTML(host, html`${supportNoteBody()}<ul class="book-status">${freeRows}${books.map((b) =>
        html`<li data-book="${b.slug}"${asked?.slug === b.slug ? html` class="is-asked"` : ""}><strong>${bookName(b.slug)}</strong> <span class="muted">${statusHtml(b.slug)}${toolsOfBook(b.slug).length ? ` · adds ${toolsOfBook(b.slug).join(", ")}` : ""}</span></li>`)}</ul>${(asked ? html`<p class="books-hint">🔒 Open your <em>${bookName(asked.slug)}</em> PDF to unlock</p>` : "")}<input type="file" accept=".pdf,application/pdf" data-books="file" hidden><div class="step-actions">${button("Unlock a book…", { icon: "key-round", variant: "primary", attrs: html`data-books="pick"${job || !canStore ? " disabled" : ""}` })}${button("Lock / forget my books", { icon: "trash", variant: "danger", attrs: html`data-books="lock"` })}${devUnlockButton(canStore)}</div>${(picking !== null ? pickHtml() : planned ? planHtml(planned) : "")}${(job && !planned && picking === null ? html`<div class="books-progress" role="status">${progressHtml(job.progress)}${button("Cancel", { icon: "x", variant: "ghost", size: "sm", attrs: html`data-books="cancel"` })}</div>` : "")}${(report ? html`<p class="books-report" role="status">${report}</p>` : "")}${(refused || shortFile ? html`<div class="step-actions">${refused ? html`${button(`Replace ${bookName(refused.book)} with this copy`, { icon: "trash", variant: "danger", attrs: html`data-books="replace"` })}${button(`Just reset ${bookName(refused.book)}`, { icon: "x", variant: "ghost", attrs: html`data-books="reset"` })}` : ""}${button("Change book", { icon: "book-open", variant: "ghost", attrs: html`data-books="change"` })}</div>` : "")}${(canStore ? "" : html`<p class="muted set-note">Saved books can't be read in this browser mode, so nothing can be unlocked here.</p>`)}${claudeHtml()}<p class="muted set-note">Your PDF is read on this device only: it is never uploaded. Once a book is unlocked the app keeps what it needs, so the PDF isn't needed again.</p>`);
  };
  const onClick = (e: Event) => {
    const c = (e.target as HTMLElement).closest<HTMLElement>("[data-claude]");
    if (c && c.dataset.claude !== "scope" && c.dataset.claude !== "file") {
      void claudeClick(host, c).catch(() => { claudeNote = SAVE_FAILED; redraw(); });
      return;
    }
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-books]");
    if (!b) return;
    const act = b.dataset.books;
    if (act === "pick") host.querySelector<HTMLInputElement>('[data-books="file"]')?.click();
    else if (act === "choose") {
      const book = b.dataset.book, edition = b.dataset.edition;
      if (book && edition) job?.pick(book, edition);
    }
    else if (act === "unpick") job?.unpick();
    else if (act === "cancel") cancel();
    else if (act === "go") { planned = null; redraw(); job?.go(planOcr); }
    else if (act === "change") {
      if (job) { planned = null; redraw(); job.change(); }
      else { const f = refused?.file ?? shortFile; if (f) void startImport(f, { change: true }); }
    }
    else if (act === "lock") void lockBooks();
    else if (act === "replace") {
      const target = refused ? { book: refused.book, edition: refused.edition } : undefined;
      void replaceRefused().then((f) => { if (f) void startImport(f, { target }); }).catch(() => { report = REPLACE_FAILED; redraw(); });
    }
    else if (act === "reset") void resetRefused().then(() => void redraw()).catch(() => { report = RESET_FAILED; redraw(); });
    else if (import.meta.env.DEV && act === "dev-unlock") void devUnlockAll();
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.books === "ocr") {
      planOcr = el.checked;
      redraw();                                                    // the estimate prices the choice in
      return;
    }
    if (el.dataset.claude === "scope") {
      const slug = el.closest<HTMLElement>("[data-claude-book]")?.dataset.claudeBook;
      if (slug) scopes.set(slug, el.value === "all" ? "all" : "unverified");
      return;
    }
    if (el.dataset.claude === "file") {
      const f = el.files?.[0], slug = importFor;
      el.value = "";
      importFor = null;
      if (f && slug) void importPackFile(slug, f).catch(() => { claudeNote = SAVE_FAILED; }).then(redraw);
      return;
    }
    if (el.dataset.books !== "file") return;
    const f = el.files?.[0];
    el.value = "";
    if (f) void startImport(f);
  };
  host.addEventListener("click", onClick);
  host.addEventListener("change", onChange);
  redraws.add(draw);
  const off = onContentChange(draw);
  draw();
  void refreshBookState();
  return () => {
    redraws.delete(draw);
    off();
    host.removeEventListener("click", onClick);
    host.removeEventListener("change", onChange);
  };
}
