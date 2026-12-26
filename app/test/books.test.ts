import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/lock/store";
import { LockedDuringImport, addUnlocked, forgetBook, getContent, initContent, isLocked, lockGeneration } from "../src/content";
import { runImport, type ImportReport } from "../src/lock/importer";
import type { FromWorker, ImportPaths, ToWorker } from "../src/lock/import.worker";
import { bookStatus, importPackFile, lockBooks, refreshBookState, renderBooks, replaceRefused, resetRefused, startImport, type WorkerLike } from "../src/ui/books";
import { bus } from "../src/shell/events";
import { remapAfterStart } from "../src/library";
import { FILE, MANIFEST, OLD1, S1, TEXT_CELLS_MANIFEST, deps, fakes } from "./importfixture";

const PATHS: ImportPaths = { pdfWorker: "/p.mjs", standardFonts: "/f/", ocrWorker: "/o.js", ocrCore: "/o/", ocrLang: "/o/lang" };
const fetchJson = async (p: string) =>
  structuredClone(p.endsWith("manifest.json") ? MANIFEST : { books: [{ slug: "core", title: "Core Rules", missing_pages: [], page_images: [], free: true }], sections: [] });

function fakeWorker() {
  const w: WorkerLike & { send(m: FromWorker): void } = {
    onmessage: null,
    onerror: null,
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessageerror: null,
    send(m) { w.onmessage?.({ data: m } as MessageEvent<FromWorker>); },
  };
  return w;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What Settings → Books shows right now (drawn into a stand-in host: no DOM in these tests). */
function shown(): string {
  const host = { innerHTML: "", addEventListener() {}, removeEventListener() {} };
  const dispose = renderBooks(host as unknown as HTMLElement);
  const out = host.innerHTML;
  dispose();
  return out;
}
const lastReport = () => (/<p class="books-report" role="status">(.*?)<\/p>/.exec(shown())?.[1] ?? "").replace(/&#39;/g, "'");

/** The Books card plus a way to press its [data-books] buttons (the fake host has no DOM to click). */
function card(): { html: () => string; fileClick: ReturnType<typeof vi.fn>; press(act: string, data?: Record<string, string>): void; change(act: string, on: boolean): void; close(): void } {
  const on: Record<string, ((e: unknown) => void)[]> = {};
  const fileClick = vi.fn();
  const host = {
    innerHTML: "",
    addEventListener(t: string, fn: (e: unknown) => void) { (on[t] ??= []).push(fn); },
    removeEventListener() {},
    querySelector(sel: string) { return sel === '[data-books="file"]' ? { click: fileClick } : null; },
  };
  const close = renderBooks(host as unknown as HTMLElement);
  return {
    html: () => host.innerHTML,
    fileClick,
    press(act, data = {}) {
      const el = { dataset: { books: act, ...data }, closest: (sel: string) => (sel === "[data-books]" ? el : null) } as unknown as HTMLElement;
      for (const fn of on.click ?? []) fn({ target: el });
    },
    change(act, checked) {
      const el = { dataset: { books: act }, checked } as unknown as HTMLInputElement;
      for (const fn of on.change ?? []) fn({ target: el });
    },
    close,
  };
}

const g = globalThis as { localStorage?: unknown };
let ls: Record<string, string>;
beforeEach(async () => {
  ls = {};
  g.localStorage = {
    getItem: (k: string) => (k in ls ? ls[k] : null),
    setItem: (k: string, v: string) => void (ls[k] = String(v)),
    removeItem: (k: string) => void delete ls[k],
  };
  await store.forgetAll();
  await initContent(fetchJson);
});
afterEach(() => delete g.localStorage);

/** What the Worker does before it posts its report: the whole import, into the shared store. */
const workerRun = () => runImport(FILE, deps(fakes())) as Promise<ImportReport>;

describe("Books: finishing an import on the main thread", () => {
  it("adds the book and remaps legacy ids (the one remapLegacy call site)", async () => {
    ls["2d6:bookmarks"] = JSON.stringify([OLD1, "core-intro"]);
    ls["2d6:fixes"] = JSON.stringify([{ s: OLD1, b: 0, f: "cell", r: 0, c: 0, from: "a", to: "b" }, { s: "other", b: 0, f: "text", from: "a", to: "b" }]);
    const r = await workerRun();
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: r });
    await done;
    expect(JSON.parse(ls["2d6:bookmarks"])).toEqual([S1, "core-intro"]);
    expect(JSON.parse(ls["2d6:fixes"]).map((x: { s: string }) => x.s)).toEqual([S1, "other"]);
    expect(getContent(S1)?.ok).toBe(true);
    expect(lastReport()).toContain("2 of 4 rows verified");
    await refreshBookState();
    expect(bookStatus("codex")).toBe("Unlocked · 2 of 4 rows verified");
  });

  /** A copy of the codex that matched its edition by page count only, imported and so now unlocked here. */
  async function unlockByPages(): Promise<void> {
    const copy = new Blob([new TextEncoder().encode("a different copy of the codex ".repeat(3000))]);
    const r = await runImport(copy, deps(fakes())) as ImportReport;
    expect(r.kind).toBe("done");
    const w = fakeWorker();
    const done = startImport(copy, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: r });
    await done;
    await refreshBookState();
  }

  it("hides the Claude row check for a book whose PDF matched by page count only", async () => {
    await unlockByPages();
    expect(bookStatus("codex")).toContain("not hash-verified");
    // The buttons would only ever produce mismatches: the card points at the saved page images instead.
    expect(shown()).toContain("not the recognised edition file");
    expect(shown()).not.toContain("Export rows to check");
  });

  it("keeps \"not hash-verified\" in its own nowrap span for a book that matched by page count only", async () => {
    await unlockByPages();
    // An explicit hyphen is a break opportunity, so at narrow widths the phrase used to split as "not hash-" /
    // "verified". The status line must wrap it (with its warning sign) in .nowrap, which CSS keeps on one line
    // (styles/settings.css).
    expect(shown()).toContain('<span class="nowrap">⚠ not hash-verified</span>');
    expect(bookStatus("codex")).toContain("⚠ not hash-verified");          // the plain status text is unchanged
  });

  it("keeps the import report's \"Not hash-verified:\" warning on one line too", async () => {
    await unlockByPages();
    // Same hyphen, same break opportunity: the report's warning is nowrap as well (styles/settings.css keys
    // the rule on both .book-status and .books-report).
    expect(lastReport()).toContain('<strong class="warn nowrap">⚠ Not hash-verified:</strong> this PDF matched');
    expect(lastReport()).toContain("4 need checking");                 // its text was readable, so the check is a real one
  });

  it("says a page-count copy has no readable text instead of promising its rows can be checked", async () => {
    const f = fakes();
    f.doc.textItems = async () => [];                                  // a pure scan: nothing under the text locs
    const copy = new Blob([new TextEncoder().encode("a scan of the codex ".repeat(3000))]);
    const r = (await runImport(copy, deps(f))) as ImportReport;
    expect(r).toMatchObject({ kind: "done", by: "pages", text: { tried: 2, read: 0, ocr: 0 } });
    const w = fakeWorker();
    const done = startImport(copy, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: r });
    await done;
    const report = lastReport();
    expect(report).toContain('<strong class="warn nowrap">⚠ No readable text:</strong> this copy matched');
    expect(report).toContain("0 of 4 rows verified.");
    expect(report).not.toContain("need checking");
    expect(report).toContain("Its page images are saved instead");
  });

  it("reports how much text the OCR fallback made readable", async () => {
    const f = fakes();
    f.doc.textItems = async () => [];                                  // a scanned copy: only OCR can read it
    const r = (await runImport(FILE, { ...deps(f), manifest: TEXT_CELLS_MANIFEST, confirm: async () => ({ ocr: true }) })) as ImportReport;
    expect(r).toMatchObject({ kind: "done", text: { tried: 9, read: 7, ocr: 7 } });
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: r });
    await done;
    const report = lastReport();
    expect(report).toContain("Readable: 7 of 9 text fields (7 needed OCR).");
    expect(report).not.toContain("No readable text");
  });

  /** A recognised import, then a refused page-count copy of that book: the state both buttons answer. */
  async function unlockThenRefuse(): Promise<Blob> {
    const w = fakeWorker();
    const first = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: await workerRun() });
    await first;
    await refreshBookState();
    expect(bookStatus("codex")).toContain("2 of 4 rows verified");
    const copy = new Blob([new TextEncoder().encode("a different copy of the codex ".repeat(3000))]);
    const refusal = (await runImport(copy, deps(fakes()))) as ImportReport;
    expect(refusal).toEqual({ kind: "refused", book: "codex", edition: "tablet" });
    const w2 = fakeWorker();
    const second = startImport(copy, { worker: () => w2, paths: PATHS });
    w2.send({ type: "report", report: refusal });
    await second;
    return copy;
  }

  it("asks before a long import starts, and starts only on Go", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "hash", pages: 144, read: 144, seconds: 432, ocrSeconds: 864, bytes: 17_280_000 } });
    const c = card();
    expect(c.html()).toContain("Start reading");
    expect(c.html()).toContain("about 7 minutes");
    expect(c.html()).toContain("about 17 MB");
    expect(c.html()).toContain("matched by fingerprint");
    expect(c.html()).toContain("Also OCR cells with no text layer");
    expect(c.html()).not.toContain('data-books="ocr" checked');         // offered, off by default: it is slow
    expect(c.html()).not.toContain("with OCR");                          // so the estimate matches what it will do
    // Ticking it prices the fallback in (an upper bound from the text cells), rather than only warning that it adds time.
    c.change("ocr", true);
    expect(c.html()).toContain("up to about 22 minutes with OCR");        // one figure: the most the choice can cost
    expect(w.postMessage).not.toHaveBeenCalledWith({ type: "go" });   // nothing is read until asked
    w.send({ type: "report", report: await workerRun() });
    await done;
    c.close();
    expect(bookStatus("codex")).toContain("2 of 4 rows verified");
  });

  it("is not a stall while the plan waits, and Go resumes it to the end", async () => {
    const report = await workerRun();                                   // what the Worker posts when it finishes
    const posted: string[] = [];
    const w: WorkerLike & { send(m: FromWorker): void } = {
      onmessage: null, onerror: null, onmessageerror: null,
      postMessage: vi.fn((m: ToWorker) => void posted.push(m.type)),
      terminate: vi.fn(),
      send(m) { w.onmessage?.({ data: m } as MessageEvent<FromWorker>); },
    };
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 60 });
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "hash", pages: 2, read: 2, seconds: 6, ocrSeconds: 12, bytes: 240_000 } });
    const c = card();
    expect(c.html()).toContain("Start reading");

    // Longer than the watchdog's limit: a user deciding must not be taken for a stalled run.
    await wait(160);
    expect(c.html()).toContain("Start reading");
    expect(c.html()).not.toContain("stopped responding");
    expect(posted).toEqual(["start"]);                                 // nothing has begun

    c.change("ocr", true);                                             // the choice is the user's
    expect(c.html()).toContain("up to about a minute with OCR");         // the upper bound is in the estimate, not a caveat
    c.press("go");
    expect(posted).toEqual(["start", "go"]);
    expect(w.postMessage).toHaveBeenCalledWith({ type: "go", ocr: true });
    expect(c.html()).not.toContain("Start reading");                   // the plan gives way to the progress line
    w.send({ type: "report", report });
    await done;
    c.close();
    expect(bookStatus("codex")).toContain("2 of 4 rows verified");
  });

  it("asks which book an unrecognised PDF is, and is not a stall while it waits", async () => {
    const posted: string[] = [];
    const w: WorkerLike & { send(m: FromWorker): void } = {
      onmessage: null, onerror: null, onmessageerror: null,
      postMessage: vi.fn((m: ToWorker) => void posted.push(m.type)),
      terminate: vi.fn(),
      send(m) { w.onmessage?.({ data: m } as MessageEvent<FromWorker>); },
    };
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 60 });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    expect(c.html()).toContain("Pick the book for this PDF?");
    expect(c.html()).toContain("It has 9 pages. Pick the book and edition to read it as.");
    expect(c.html()).toContain('data-books="choose" data-book="codex" data-edition="tablet"');
    expect(c.html()).toContain('data-books="unpick"');

    // Longer than the watchdog's limit: a user choosing the book must not be taken for a stalled run.
    await wait(160);
    expect(c.html()).toContain("Pick the book for this PDF?");
    expect(c.html()).not.toContain("stopped responding");
    expect(posted).toEqual(["start"]);                                 // nothing has begun

    c.press("choose", { book: "codex", edition: "tablet" });
    expect(posted).toEqual(["start", "pick"]);
    expect(w.postMessage).toHaveBeenCalledWith({ type: "pick", book: "codex", edition: "tablet" });
    expect(c.html()).not.toContain("Pick the book for this PDF?");     // the picker gives way to the plan
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "choice", pages: 9, read: 2, seconds: 6, ocrSeconds: 3, bytes: 240_000 } });
    expect(c.html()).toContain("chosen by you, so its rows will be saved unverified");
    w.send({ type: "report", report: { kind: "unknown", pages: 9 } });
    await done;
    c.close();
  });

  it("offers Change book only on an unverified plan, and it opens the picker again", async () => {
    const posted: string[] = [];
    const w: WorkerLike & { send(m: FromWorker): void } = {
      onmessage: null, onerror: null, onmessageerror: null,
      postMessage: vi.fn((m: ToWorker) => void posted.push(m.type)),
      terminate: vi.fn(),
      send(m) { w.onmessage?.({ data: m } as MessageEvent<FromWorker>); },
    };
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "pages", pages: 2, read: 2, seconds: 6, ocrSeconds: 3, bytes: 240_000 } });
    const c = card();
    expect(c.html()).toContain('data-books="change"');
    expect(c.html()).toContain("Change book");
    c.press("change");
    expect(w.postMessage).toHaveBeenCalledWith({ type: "change" });
    expect(posted).toEqual(["start", "change"]);
    expect(c.html()).not.toContain("Start reading");                     // the plan gives way to the picker
    w.send({ type: "choose", pages: 2 });
    expect(c.html()).toContain("Pick the book for this PDF?");
    c.press("choose", { book: "companions", edition: "v1" });
    expect(w.postMessage).toHaveBeenCalledWith({ type: "pick", book: "companions", edition: "v1" });
    w.send({ type: "plan", plan: { book: "companions", edition: "v1", by: "choice", pages: 2, read: 1, seconds: 3, ocrSeconds: 0, bytes: 120_000 } });
    expect(c.html()).toContain("chosen by you, so its rows will be saved unverified");
    expect(c.html()).toContain('data-books="change"');
    w.send({ type: "report", report: { kind: "unknown", pages: 2 } });
    await done;
    c.close();
  });

  it("shows no Change book button on a fingerprint plan", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "hash", pages: 2, read: 2, seconds: 6, ocrSeconds: 3, bytes: 240_000 } });
    const c = card();
    expect(c.html()).toContain("Start reading");
    expect(c.html()).not.toContain('data-books="change"');
    w.send({ type: "report", report: { kind: "unknown", pages: 2 } });
    await done;
    c.close();
  });

  it("leaves the picker with nothing read when Cancel is pressed", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    expect(c.html()).toContain("Pick the book for this PDF?");
    c.press("unpick");
    expect(w.postMessage).toHaveBeenCalledWith({ type: "unpick" });
    expect(c.html()).not.toContain("Pick the book for this PDF?");
    w.send({ type: "report", report: { kind: "unknown", pages: 9 } });
    await done;
    c.close();
  });

  it("lists every non-free edition in the picker and no free one", async () => {
    const multi = {
      ...MANIFEST,
      books: [
        { slug: "core", name: "Core Rules", free: true, editions: [{ id: "core-v1", fp: "a".repeat(64), pages: 2 }] },
        { slug: "codex", name: "Tables Codex", free: false, editions: [{ id: "tablet", fp: "b".repeat(64), pages: 2 }, { id: "backers", fp: "c".repeat(64), pages: 145 }], freeFp: ["d".repeat(64)] },
        { slug: "realm", name: "Realm", free: false, editions: [{ id: "v1", fp: "e".repeat(64), pages: 266 }] },
      ],
    };
    await initContent(async (p: string) => structuredClone(p.endsWith("manifest.json") ? multi
      : { books: [{ slug: "core", title: "Core Rules", missing_pages: [], page_images: [], free: true }], sections: [] }));
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    expect(c.html()).toContain('data-books="choose" data-book="codex" data-edition="tablet"');
    expect(c.html()).toContain("Codex Full — tablet edition (2 pages)");
    expect(c.html()).toContain('data-books="choose" data-book="codex" data-edition="backers"');
    expect(c.html()).toContain("Codex Full — backers edition (145 pages)");
    expect(c.html()).toContain('data-books="choose" data-book="realm" data-edition="v1"');
    expect(c.html()).toContain("Realm — v1 edition (266 pages)");
    expect(c.html()).not.toContain('data-books="choose" data-book="core"');       // free books cannot be picked
    w.send({ type: "report", report: { kind: "unknown", pages: 9 } });
    await done;
    c.close();
  });

  it("guides the picker by page count: marks a matching edition and one that needs more pages than the PDF", async () => {
    const guided = {
      ...MANIFEST,
      books: [
        { slug: "core", name: "Core Rules", free: true, editions: [] },
        { slug: "codex", name: "Tables Codex", free: false, editions: [{ id: "tablet", fp: "b".repeat(64), pages: 2 }], freeFp: ["d".repeat(64)] },
        { slug: "realm", name: "Realm", free: false, editions: [{ id: "v1", fp: "e".repeat(64), pages: 266 }] },
      ],
      sections: [
        ...MANIFEST.sections,
        { id: "realm/p1-1", book: "realm", level: 2, chapter: null, pages: [1, 2, 3], blocks: [] },
      ],
    };
    await initContent(async (p: string) => structuredClone(p.endsWith("manifest.json") ? guided
      : { books: [{ slug: "core", title: "Core Rules", missing_pages: [], page_images: [], free: true }], sections: [] }));
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "choose", pages: 2 });
    const c = card();
    expect(c.html()).toContain("Compare page counts: an edition with the same page count as the PDF is the most likely.");
    expect(c.html()).toContain("Codex Full — tablet edition (2 pages) · same page count as this PDF");
    expect(c.html()).toContain("Realm — v1 edition (266 pages) · needs more pages than this PDF");
    w.send({ type: "report", report: { kind: "unknown", pages: 2 } });
    await done;
    c.close();
  });

  it("shows a chosen copy as not hash-verified in the status and Claude panel", async () => {
    const copy = new Blob([new TextEncoder().encode("a chosen codex copy ".repeat(3000))]);
    const f = fakes();
    f.doc.pages = 9;
    const r = (await runImport(copy, { ...deps(f), choose: async () => ({ book: "codex", edition: "tablet" }) })) as ImportReport;
    expect(r).toMatchObject({ kind: "done", by: "choice" });
    const w = fakeWorker();
    const done = startImport(copy, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report: r });
    await done;
    await refreshBookState();
    expect(bookStatus("codex")).toContain("0 of 4 rows verified");
    expect(bookStatus("codex")).toContain("⚠ not hash-verified (not a recognised edition file)");
    expect(shown()).toContain("is not the recognised edition file");
    expect(shown()).not.toContain("Export rows to check");
  });

  it("restarts the watchdog after the book is chosen", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 40 });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    c.press("choose", { book: "codex", edition: "tablet" });
    await done;
    expect(w.terminate).toHaveBeenCalled();
    expect(c.html()).toContain("The import stopped responding.");
    c.close();
  });

  it("restarts the watchdog after the picker is cancelled", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 40 });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    c.press("unpick");
    await done;
    expect(w.terminate).toHaveBeenCalled();
    expect(c.html()).toContain("The import stopped responding.");
    c.close();
  });

  it("says nothing was read when the book picker is cancelled", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "choose", pages: 9 });
    const c = card();
    c.press("unpick");
    w.send({ type: "report", report: { kind: "unknown", pages: 9 } });
    await done;
    expect(lastReport()).toContain("That PDF (9 pages) wasn't matched to a book and no book was chosen, so nothing was read from it.");
    c.close();
  });

  it("shows no plan and picker together, and choose clears a planned plan", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "plan", plan: { book: "codex", edition: "tablet", by: "hash", pages: 2, read: 2, seconds: 6, ocrSeconds: 12, bytes: 240_000 } });
    const c = card();
    expect(c.html()).toContain("Start reading");
    w.send({ type: "choose", pages: 9 });
    expect(c.html()).toContain("Pick the book for this PDF?");
    expect(c.html()).not.toContain("Start reading");
    w.send({ type: "report", report: { kind: "unknown", pages: 9 } });
    await done;
    c.close();
  });

  it("keeps the main Unlock button opening the file input", () => {
    const c = card();
    c.press("pick");
    expect(c.fileClick).toHaveBeenCalledTimes(1);
    c.close();
  });

  it("says a chosen copy was not hash-verified because the user chose its book", async () => {
    const report: ImportReport = { kind: "done", book: "codex", edition: "tablet", rows: 4, verified: 0, unverified: 4, by: "choice", text: { tried: 2, read: 2, ocr: 0 }, patches: { available: 1, tried: 0, hit: 0 } };
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report });
    await done;
    const r = lastReport();
    expect(r).toContain("this copy was imported as <em>Codex Full</em> because you chose it");
    expect(r).toContain('<strong class="warn nowrap">⚠ Not hash-verified:</strong>');
    expect(r).not.toContain("matched by page count only");
    expect(r).toContain("0 of 4 rows verified");
  });

  it("says a chosen scan has no readable text, not that its rows can be checked", async () => {
    const report: ImportReport = { kind: "done", book: "codex", edition: "tablet", rows: 4, verified: 0, unverified: 4, by: "choice", text: { tried: 2, read: 0, ocr: 0 }, patches: { available: 1, tried: 0, hit: 0 } };
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "report", report });
    await done;
    const r = lastReport();
    expect(r).toContain('<strong class="warn nowrap">⚠ No readable text:</strong>');
    expect(r).toContain("because you chose it");
    expect(r).not.toContain("matched by page count only");
    expect(r).not.toContain("need checking");
  });

  it("replaces only the refused book, and only when asked", async () => {
    const copy = await unlockThenRefuse();
    expect(shown()).toContain("Replace Codex Full with this copy");
    expect(bookStatus("codex")).toContain("2 of 4 rows verified");            // nothing changes until asked

    expect(await replaceRefused(() => false)).toBeNull();
    expect(await store.getBooks()).toHaveLength(1);
    expect(await store.getSections()).toHaveLength(2);

    expect(await replaceRefused(() => true)).toBe(copy);
    expect(await store.getBooks()).toEqual([]);                                // this book's record only
    expect(await store.getSections()).toEqual([]);                             // and its sections
    expect(bookStatus("codex")).toContain("Locked");
  });

  it("can just reset the refused book and leave it locked", async () => {
    await unlockThenRefuse();
    expect(await resetRefused(() => true)).toBeNull();                          // no copy is read
    expect(await store.getBooks()).toEqual([]);
    expect(await store.getSections()).toEqual([]);
    expect(bookStatus("codex")).toContain("Locked");
    expect(shown()).not.toContain("Replace Codex Full");                        // the choice is gone with the book
    expect(shown()).not.toContain('data-books="change"');
  });

  it("posts a chosen target in the Worker start message, and none when not given", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, target: { book: "codex", edition: "tablet" } });
    expect(w.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "start", target: { book: "codex", edition: "tablet" } }));
    w.send({ type: "report", report: { kind: "unknown", pages: 2 } });
    await done;

    const w2 = fakeWorker();
    const done2 = startImport(FILE, { worker: () => w2, paths: PATHS });
    const start = (w2.postMessage as ReturnType<typeof vi.fn>).mock.calls
      .map(([m]) => m as Record<string, unknown>).find((m) => m.type === "start");
    expect(start).toBeDefined();
    expect(start).not.toHaveProperty("target");
    expect(start).not.toHaveProperty("change");
    w2.send({ type: "report", report: { kind: "unknown", pages: 2 } });
    await done2;
  });

  it("restarts a refused copy as the same book and edition when Replace is pressed", async () => {
    const g2 = globalThis as Record<string, unknown>;
    const saved = { document: g2.document, confirm: g2.confirm, Worker: g2.Worker };
    const workers: { postMessage: ReturnType<typeof vi.fn>; send(m: FromWorker): void }[] = [];
    class FakeWorker {
      onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() { workers.push(this); }
      send(m: FromWorker) { this.onmessage?.({ data: m } as MessageEvent<FromWorker>); }
    }
    g2.document = { baseURI: "http://localhost/", hidden: false, addEventListener() {}, removeEventListener() {} };
    g2.confirm = () => true;
    g2.Worker = FakeWorker;
    try {
      const w = fakeWorker();
      const done = startImport(FILE, { worker: () => w, paths: PATHS });
      w.send({ type: "report", report: { kind: "refused", book: "codex", edition: "tablet" } });
      await done;
      const c = card();
      expect(c.html()).toContain("Replace Codex Full with this copy");
      c.press("replace");
      for (let i = 0; i < 100 && workers.length === 0; i++) await tick();
      expect(workers).toHaveLength(1);
      expect(workers[0].postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "start", target: { book: "codex", edition: "tablet" } }));
      workers[0].send({ type: "report", report: { kind: "unknown", pages: 2 } });
      await tick();
      await tick();
      c.close();
    } finally {
      if (saved.document === undefined) delete g2.document; else g2.document = saved.document;
      if (saved.confirm === undefined) delete g2.confirm; else g2.confirm = saved.confirm;
      if (saved.Worker === undefined) delete g2.Worker; else g2.Worker = saved.Worker;
    }
  });

  /** Starts an import, ends it with `report`, presses Change book, and returns the card and the new start message. */
  async function changeAfter(report: ImportReport): Promise<{ html: string; start: Record<string, unknown> }> {
    const workers: ReturnType<typeof fakeWorker>[] = [];
    vi.stubGlobal("Worker", function Worker() { const w = fakeWorker(); workers.push(w); return w; });
    vi.stubGlobal("document", { baseURI: "http://localhost/", hidden: false, addEventListener() {}, removeEventListener() {} });
    try {
      const done = startImport(FILE, { paths: PATHS });
      workers[0].send({ type: "report", report });
      await done;
      const c = card();
      const html = c.html();
      expect(html).toContain('data-books="change"');
      c.press("change");
      expect(workers).toHaveLength(2);
      const start = (workers[1].postMessage as ReturnType<typeof vi.fn>).mock.calls
        .map(([m]) => m as Record<string, unknown>).find((m) => m.type === "start");
      expect(start).toBeDefined();
      workers[1].send({ type: "report", report: { kind: "unknown", pages: 2 } });
      await tick();
      await tick();
      c.close();
      return { html, start: start! };
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("offers Change book, Replace and Just reset on a refused report, and Change book reads the same PDF as another book", async () => {
    const { html, start } = await changeAfter({ kind: "refused", book: "codex", edition: "tablet" });
    expect(html).toContain('data-books="replace"');
    expect(html).toContain('data-books="reset"');
    expect(start).toMatchObject({ type: "start", change: true, file: FILE });
    expect(start).not.toHaveProperty("target");
  });

  it("offers only Change book on a short report, and it reads the same PDF as another book", async () => {
    const { html, start } = await changeAfter({ kind: "short", book: "codex", pages: 2, needed: 3 });
    expect(html).not.toContain('data-books="replace"');
    expect(html).not.toContain('data-books="reset"');
    expect(start).toMatchObject({ type: "start", change: true, file: FILE });
    expect(start).not.toHaveProperty("target");
  });

  it("refuses a write that began before a per-book reset", async () => {
    await unlockThenRefuse();
    const stale = lockGeneration();
    const sections = await store.getSections();
    await forgetBook("codex");
    await expect(addUnlocked(sections, { since: stale })).rejects.toBeInstanceOf(LockedDuringImport);
    expect(await store.getSections()).toEqual([]);                             // the book stays gone
  });

  for (const delay of [0, 1, 2, 4, 8]) {
    it(`Lock pressed while the report is being finished leaves nothing (after ${delay} ticks)`, async () => {
      const r = await workerRun();
      const w = fakeWorker();
      const done = startImport(FILE, { worker: () => w, paths: PATHS });
      w.send({ type: "report", report: r });
      for (let i = 0; i < delay; i++) await tick();
      await lockBooks(() => true);
      await done;
      expect(await store.getSections()).toEqual([]);
      expect(await store.getBooks()).toEqual([]);
      expect(isLocked(S1)).toBe(true);
      expect(getContent(S1)?.ok).toBe(false);
    });
  }

  it("Lock pressed exactly mid-finish (between the remap and addUnlocked) leaves nothing", async () => {
    ls["2d6:bookmarks"] = JSON.stringify([OLD1]);
    const r = await workerRun();
    const w = fakeWorker();
    let locked: Promise<void> | undefined;
    const off = bus.on("bookmarks:changed", () => { locked ??= lockBooks(() => true); });
    try {
      const done = startImport(FILE, { worker: () => w, paths: PATHS });
      w.send({ type: "report", report: r });
      await done;
      expect(locked).toBeDefined();
      await locked;
    } finally {
      off();
    }
    expect(await store.getSections()).toEqual([]);
    expect(isLocked(S1)).toBe(true);
    expect(lastReport()).toContain("Books locked");
  });

  it("Lock pressed while finish reads the sections back leaves nothing", async () => {
    const r = await workerRun();
    const w = fakeWorker();
    let locked: Promise<void> | undefined;
    const orig = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore["getAll"]>) {
      const req = orig.apply(this, a);
      if (this.name === "2d6:content") req.addEventListener("success", () => { locked ??= lockBooks(() => true); });
      return req;
    };
    try {
      const done = startImport(FILE, { worker: () => w, paths: PATHS });
      w.send({ type: "report", report: r });
      await done;
      await locked;
    } finally {
      IDBObjectStore.prototype.getAll = orig;
    }
    expect(locked).toBeDefined();
    expect(await store.getSections()).toEqual([]);
    expect(isLocked(S1)).toBe(true);
  });

  it("shows a generic error with only the error's name", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "error", cancelled: false, name: "InvalidPDFException" });
    await done;
    expect(lastReport()).toContain("The PDF could not be read.");
    expect(lastReport()).toContain("InvalidPDFException");
  });

  it("ignores messages outside its protocol (pdf.js's worker handshake) and keeps the run going", async () => {
    const w = fakeWorker();
    let ended = false;
    const done = startImport(FILE, { worker: () => w, paths: PATHS }).then(() => void (ended = true));
    const stray = (d: unknown) => w.onmessage?.({ data: d } as MessageEvent<FromWorker>);
    stray({ sourceName: "worker", targetName: "main", action: "ready", data: null });
    stray(null);
    stray("ready");
    stray({ type: "something-else" });
    await tick();
    expect(ended).toBe(false);
    expect(w.terminate).not.toHaveBeenCalled();
    w.send({ type: "progress", phase: "pages", done: 1, total: 3 });
    await tick();
    expect(ended).toBe(false);
    w.send({ type: "error", cancelled: false, name: "InvalidPDFException" });
    await done;
    expect(w.terminate).toHaveBeenCalled();
    expect(lastReport()).toContain("InvalidPDFException");
  });

  it("a run that stopped part-way reads as Partly read, without row figures", async () => {
    const ac = new AbortController();
    await runImport(FILE, deps(fakes(), ac.signal, (p) => { if (p.phase === "pages" && p.done === 1) ac.abort(); })).catch(() => {});
    await initContent(fetchJson);
    await refreshBookState();
    expect(isLocked(S1)).toBe(true);
    expect(bookStatus("codex")).toBe("Partly read: pick the PDF again to finish");
    expect(bookStatus("core")).toBe("Free · included");
  });

  it("a locked book the development library opens still reads as Locked", async () => {
    const section = { id: S1, book: "codex", title: "T", level: 1, chapter: null, pages: [1], blocks: [] };
    await initContent(async (p: string) =>
      structuredClone(p.endsWith("manifest.json") ? MANIFEST : { books: [], sections: [section] }));
    await refreshBookState();
    expect(getContent(S1)?.ok).toBe(true);
    expect(bookStatus("codex")).toBe("🔒 Locked · readable here from the development library");
  });
});

describe("Books: Lock covers the Claude pack path, and says when it fails", () => {
  const packFile = (items: { id: string; text: string }[]) =>
    new Blob([JSON.stringify({ book: "codex", edition: "tablet", items })]);
  const unlock = async () => {
    await workerRun();
    await initContent(fetchJson);
    expect(getContent(S1)?.ok).toBe(true);
  };

  it("Lock pressed mid-importPackFile leaves the store empty and the book locked", async () => {
    await unlock();
    let locked: Promise<void> | undefined;
    const orig = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore["getAll"]>) {
      const req = orig.apply(this, a);
      if (this.name === "2d6:content") req.addEventListener("success", () => { locked ??= lockBooks(() => true); });
      return req;
    };
    let note: string;
    try {
      note = await importPackFile("codex", packFile([{ id: `${S1}#cell:0:1:1`, text: "Shield" }]));
      await locked;
    } finally {
      IDBObjectStore.prototype.getAll = orig;
    }
    expect(locked).toBeDefined();
    expect(note).not.toContain("checked and verified");
    expect(await store.getSections()).toEqual([]);
    expect(isLocked(S1)).toBe(true);
    expect(getContent(S1)?.ok).toBe(false);
    expect(lastReport()).toContain("Books locked");
  });

  it("Lock waits for a pack import in flight, then clears its mismatch rows and note", async () => {
    await unlock();
    const note = await importPackFile("codex", packFile([{ id: `${S1}#cell:0:1:1`, text: "Wrong" }]));
    expect(note).toContain("did not match");
    expect(shown()).toContain("claude-mismatch");
    expect(shown()).toContain("Wrong");
    await lockBooks(() => true);
    expect(shown()).not.toContain("claude-mismatch");
    expect(shown()).not.toContain("did not match");
    expect(shown()).not.toContain("Wrong");
  });

  it("a lock that can't clear the store says so and does not claim success", async () => {
    await unlock();
    const orig = IDBObjectStore.prototype.clear;
    IDBObjectStore.prototype.clear = function () { throw new Error("no storage"); };
    try {
      await expect(lockBooks(() => true)).resolves.toBeUndefined();
    } finally {
      IDBObjectStore.prototype.clear = orig;
    }
    expect(lastReport()).toContain("Couldn't lock your books: storage isn't available. Try again or clear this site's data.");
    expect(lastReport()).not.toContain("Books locked");
  });
});

describe("Books: a stalled or broken import ends", () => {
  it("ends with \"The import stopped responding.\" when the Worker goes quiet, and terminates it", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 40 });
    await wait(20);
    w.send({ type: "progress", phase: "pages", done: 1, total: 3 });   // resets the watchdog
    await wait(25);
    expect(w.terminate).not.toHaveBeenCalled();
    await done;
    expect(w.terminate).toHaveBeenCalled();
    expect(lastReport()).toContain("The import stopped responding.");
  });

  it("the watchdog stops once the report has arrived", async () => {
    const r = await workerRun();
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 5 });
    w.send({ type: "report", report: r });
    await done;
    await wait(15);
    expect(lastReport()).toContain("2 of 4 rows verified");
  });

  it("ends when a Worker message can't be read (messageerror)", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.onmessageerror?.({} as MessageEvent);
    await done;
    expect(w.terminate).toHaveBeenCalled();
    expect(lastReport()).toContain("The import stopped: this browser could not pass the reader's messages.");
  });

  it("names a pdf.js worker that can't start, not the PDF", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS });
    w.send({ type: "error", cancelled: false, name: "PdfWorkerError" });
    await done;
    expect(lastReport()).toContain("The PDF reader could not start in this browser.");
    expect(lastReport()).not.toContain("The PDF could not be read.");
  });
});

describe("legacy ids are remapped at startup too", () => {
  it("remaps bookmarks and fixes that arrived after the unlock, applies the fixes, and is idempotent", async () => {
    await workerRun();
    await initContent(fetchJson);
    ls["2d6:bookmarks"] = JSON.stringify([OLD1]);
    ls["2d6:fixes"] = JSON.stringify([{ s: OLD1, b: 0, f: "cell", r: 0, c: 0, from: "Gold", to: "Gilt" }]);
    const seen = vi.fn();
    const off = bus.on("bookmarks:changed", seen);
    try {
      expect(await remapAfterStart()).toBeGreaterThan(0);
    } finally {
      off();
    }
    expect(JSON.parse(ls["2d6:bookmarks"])).toEqual([S1]);
    expect(JSON.parse(ls["2d6:fixes"])[0].s).toBe(S1);
    const c = getContent(S1);
    const t = c?.ok ? c.section.blocks[0] : undefined;
    expect(t?.type === "table" && t.table.rows[0][0]).toBe("Gilt");
    expect(seen).toHaveBeenCalled();
    expect(await remapAfterStart()).toBe(0);
  });

  it("does nothing (and does not throw) without stored books or storage", async () => {
    expect(await remapAfterStart()).toBe(0);
    const orig = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function () { throw new Error("no storage"); };
    try {
      expect(await remapAfterStart()).toBe(0);
    } finally {
      IDBObjectStore.prototype.getAll = orig;
    }
  });
});

describe("Books: the watchdog is fed and paused", () => {
  it("an alive heartbeat resets the watchdog without ending the run", async () => {
    const w = fakeWorker();
    const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 40 });
    await wait(25);
    w.send({ type: "alive" });
    await wait(25);
    expect(w.terminate).not.toHaveBeenCalled();
    await done;
    expect(lastReport()).toContain("The import stopped responding.");
  });

  it("pauses while the page is hidden and restarts when it is shown", async () => {
    const ls = new Set<() => void>();
    const doc = { hidden: true, addEventListener: (_t: string, fn: () => void) => void ls.add(fn), removeEventListener: (_t: string, fn: () => void) => void ls.delete(fn) };
    vi.stubGlobal("document", doc);
    try {
      const w = fakeWorker();
      const done = startImport(FILE, { worker: () => w, paths: PATHS, stallMs: 20 });
      await wait(50);
      expect(w.terminate).not.toHaveBeenCalled();
      doc.hidden = false;
      for (const fn of [...ls]) fn();
      await done;
      expect(w.terminate).toHaveBeenCalled();
      expect(ls.size).toBe(0);                                     // the listener is removed when the run ends
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
