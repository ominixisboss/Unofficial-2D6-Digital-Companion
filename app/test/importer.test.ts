import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as store from "../src/lock/store";
import { lockAll } from "../src/content";
import { ImportCancelled, MAX_PDF_BYTES, MAX_PDF_PAGES, runImport, type ImportPlan } from "../src/lock/importer";
import { rebuildSection } from "../src/lock/rebuild";
import { FILE, FP, FREE_FILE, MANIFEST, S1, S2, TEXT_CELLS_MANIFEST, deps, fakes } from "./importfixture";
// ------------------------------------------------------------------------------------------- localStorage

const g = globalThis as { localStorage?: unknown };
let ls: Record<string, string>;
beforeEach(async () => {
  await store.forgetAll();
  ls = {};
  g.localStorage = {
    getItem: (k: string) => (k in ls ? ls[k] : null),
    setItem: (k: string, v: string) => void (ls[k] = String(v)),
    removeItem: (k: string) => void delete ls[k],
  };
});
afterEach(() => delete g.localStorage);

const bytes = (s: string, n: number) => new TextEncoder().encode(s.repeat(n));

// ------------------------------------------------------------------------------------------- tests
describe("runImport", () => {
  it("reports the free version as free", async () => {
    const f = fakes();
    expect(await runImport(FREE_FILE, deps(f))).toEqual({ kind: "free" });
    expect(f.openPdf).not.toHaveBeenCalled();
  });

  it("reports bytes that are not a PDF as unknown, without storing anything", async () => {
    const f = fakes();
    f.openPdf.mockRejectedValueOnce(new Error("not a pdf"));
    const junk = new Uint8Array(5000).map((_, i) => (i * 7919) & 255);
    expect(await runImport(new Blob([junk]), deps(f))).toEqual({ kind: "unknown" });
    expect(f.openPdf).toHaveBeenCalledTimes(1);
    expect(await store.getBooks()).toEqual([]);
  });

  it("reports a readable PDF whose page count is no edition's as unknown", async () => {
    const f = fakes();
    f.doc.pages = 9;
    expect(await runImport(new Blob([bytes("unrecognised edition ", 3000)]), deps(f))).toEqual({ kind: "unknown", pages: 9 });
    expect(await store.getBooks()).toEqual([]);
  });

  it("imports an unrecognised copy by page count, with every row unverified", async () => {
    const f = fakes();
    const r = await runImport(new Blob([bytes("a different copy of the codex ", 3000)]), deps(f));
    expect(r).toEqual({ kind: "done", book: "codex", edition: "tablet", rows: 4, verified: 0, unverified: 4, by: "pages", text: { tried: 2, read: 2, ocr: 0 }, patches: { available: 1, tried: 0, hit: 0 } });
    const a = (await store.getSections()).find((s) => s.section.id === S1)!;
    // every hashed field, the title included, fails the check: the hashes are keyed to another file's bytes
    expect(a.unverified.sort()).toEqual(["-1:title", "0:0:0", "0:0:1", "0:1:0", "0:1:1", "0:2:0", "0:2:1"]);
    const t = a.section.blocks[0];
    expect(t.type === "table" && t.table.rows).toEqual([["Gold", "1O"], ["Si1ver", "Xyzzy"], ["Hemlet", "5"]]);
    expect((await store.getBooks()).map((x) => [x.slug, x.edition])).toEqual([["codex", "tablet"]]);
  });

  it("falls back to OCR for text that reads nothing, and checks that reading against the hash", async () => {
    const f = fakes();
    f.doc.textItems = async () => [];                                  // the copy is a scan: no text layer at all
    let plan: ImportPlan | undefined;
    const r = await runImport(FILE, {
      ...deps(f), manifest: TEXT_CELLS_MANIFEST,
      confirm: async (p) => { plan = p; return { ocr: true }; },
    });
    expect(plan?.book).toBe("codex");
    // 9 text fields were attempted (a title, seven cells and a heading); OCR read the seven cells.
    expect(r).toMatchObject({ kind: "done", by: "hash", rows: 4, verified: 2, text: { tried: 9, read: 7, ocr: 7 } });
    const a = (await store.getSections()).find((s) => s.section.id === S1)!;
    const t = a.section.blocks[0];
    expect(t.type === "table" && t.table.rows[0]).toEqual(["Gold", "10"]); // OCR read "1O"; the confusion search verified it
    expect(t.type === "table" && t.table.rows[1][0]).toBe("Silver");        // and "Si1ver"
  });

  it("does not OCR a text field that reads nothing unless the fallback was chosen", async () => {
    const f = fakes();
    f.doc.textItems = async () => [];
    const r = await runImport(FILE, { ...deps(f), manifest: TEXT_CELLS_MANIFEST });
    expect(r).toMatchObject({ kind: "done", text: { tried: 9, read: 0, ocr: 0 } });
    expect(f.reads).toEqual([2]);                                      // only the book's own OCR field, never page 1's text
  });

  it("offers the plan before reading, with the book, match, pages and estimates", async () => {
    const f = fakes();
    let plan: ImportPlan | undefined;
    const r = await runImport(FILE, { ...deps(f), confirm: async (p) => { plan = p; } });
    // 2 pages at the rough 3 s and 120 kB per page, plus an upper-bound OCR allowance for the 2 text cells
    // (the title and the heading) at 1.5 s each
    expect(plan).toEqual({ book: "codex", edition: "tablet", by: "hash", pages: 2, read: 2, seconds: 6, ocrSeconds: 3, bytes: 240_000 });
    expect(r.kind).toBe("done");
    expect(f.renders.length).toBeGreaterThan(0);
  });

  it("reads nothing when the plan is declined", async () => {
    const f = fakes();
    await expect(runImport(FILE, { ...deps(f), confirm: async () => { throw new ImportCancelled(); } })).rejects.toBeInstanceOf(ImportCancelled);
    expect(f.renders).toEqual([]);
    expect(await store.getBooks()).toEqual([]);
    expect(await store.getSections()).toEqual([]);
  });

  it("refuses a page-count copy of a book already unlocked from a known edition", async () => {
    const f = fakes();
    await runImport(FILE, deps(f));
    const r = await runImport(new Blob([bytes("a different copy of the codex ", 3000)]), deps(f));
    expect(r).toEqual({ kind: "refused", book: "codex", edition: "tablet" });
    // the recognised import is untouched: its verified rows stay verified
    const a = (await store.getSections()).find((s) => s.section.id === S1)!;
    expect(a.unverified).toEqual(["0:1:1"]);
  });

  it("refuses a file over the size limit without hashing or opening it", async () => {
    const f = fakes();
    const huge = { size: MAX_PDF_BYTES + 1 } as unknown as Blob;
    expect(await runImport(huge, deps(f))).toEqual({ kind: "too-large", bytes: MAX_PDF_BYTES + 1, max: MAX_PDF_BYTES });
    expect(f.openPdf).not.toHaveBeenCalled();
  });

  it("refuses a document over the page limit before reading any page", async () => {
    const f = fakes();
    f.doc.pages = MAX_PDF_PAGES + 1;
    expect(await runImport(FILE, deps(f))).toEqual({ kind: "too-many-pages", pages: MAX_PDF_PAGES + 1, max: MAX_PDF_PAGES });
    expect(await store.getBooks()).toEqual([]);
    expect(f.renders).toEqual([]);
  });

  it("refuses a file that stops before the book's last needed page", async () => {
    const f = fakes();
    const m = {
      ...MANIFEST,
      sections: [...MANIFEST.sections, { id: "codex/p3-1", book: "codex", level: 2, chapter: null, pages: [3], blocks: [] }],
    } as typeof MANIFEST;
    expect(await runImport(FILE, { ...deps(f), manifest: m })).toEqual({ kind: "short", book: "codex", pages: 2, needed: 3 });
    expect(await store.getSections()).toEqual([]);
    expect(await store.getBooks()).toEqual([]);
  });

  it("leaves localStorage alone (the main thread remaps legacy ids)", async () => {
    ls["2d6:bookmarks"] = JSON.stringify(["codex/treasure-table"]);
    await runImport(FILE, deps(fakes()));
    expect(ls["2d6:bookmarks"]).toBe(JSON.stringify(["codex/treasure-table"]));
  });

  it("unlocks a two-page book with the planned verified and unverified rows", async () => {
    const f = fakes();
    const phases: string[] = [];
    const r = await runImport(FILE, deps(f, undefined, (p) => phases.push(p.phase)));
    // Table 1: rows 0 (confusion) and 2 (patch) verify, row 1 ("Xyzzy") does not. Table 2: its dice cell is unlocated.
    expect(r).toEqual({ kind: "done", book: "codex", edition: "tablet", rows: 4, verified: 2, unverified: 2, by: "hash", text: { tried: 2, read: 2, ocr: 0 }, patches: { available: 1, tried: 1, hit: 1 } });
    expect(phases).toContain("hash");
    expect(phases).toContain("pages");
    const got = new Map((await store.getSections()).map((s) => [s.section.id, s]));
    const a = got.get(S1)!, b = got.get(S2)!;
    expect(a.section.title).toBe("Treasure");
    expect(a.unverified).toEqual(["0:1:1"]);
    const t = a.section.blocks[0];
    expect(t.type === "table" && t.table.rows).toEqual([["Gold", "10"], ["Silver", "Xyzzy"], ["Helmet", "5"]]);
    expect(b.section.title).toBe("Chapter Two");
    expect(b.unverified).toEqual(["2:0:0"]);
    expect(b.section.blocks.map((x) => x.type)).toEqual(["heading", "para", "table", "image"]);
    const books = await store.getBooks();
    expect(books.map((x) => [x.slug, x.edition, x.fp])).toEqual([["codex", "tablet", FP]]);
  });

  it("resumes from progress", async () => {
    const f = fakes();
    const ac = new AbortController();
    await expect(runImport(FILE, deps(f, ac.signal, (p) => { if (p.phase === "pages" && p.done === 1) ac.abort(); }))).rejects.toBeInstanceOf(ImportCancelled);
    expect(f.reads.every((p) => p === 1)).toBe(true);
    expect((await store.getSections()).map((s) => s.section.id)).toEqual([S1]);

    const f2 = fakes();
    let plan: ImportPlan | undefined;
    const r = await runImport(FILE, { ...deps(f2), confirm: async (p) => { plan = p; } });
    // only the page it has left to read, with its one text cell (the heading)
    expect(plan).toMatchObject({ pages: 2, read: 1, seconds: 3, ocrSeconds: 2, bytes: 120_000 });
    expect(f2.reads.length).toBeGreaterThan(0);
    expect(f2.reads.every((p) => p === 2)).toBe(true);
    expect(r).toMatchObject({ kind: "done", rows: 4, verified: 2, unverified: 2 });
  });

  it("lock cancels running import", async () => {
    const f = fakes();
    let locked: Promise<void> | undefined;
    f.onRead = (p) => { if (p === 2 && !locked) locked = lockAll(); };
    await expect(runImport(FILE, deps(f))).rejects.toBeInstanceOf(ImportCancelled);
    await locked;
    expect(await store.getSections()).toEqual([]);
    expect(await store.getBooks()).toEqual([]);
  });

  it("stores page images", async () => {
    const f = fakes();
    await runImport(FILE, deps(f));
    expect(await store.getPage("codex", 1)).toBeInstanceOf(Blob);
    expect(await store.getPage("codex", 2)).toBeInstanceOf(Blob);
    // each page rendered once for its image (scale 1.5)
    expect(f.renders.filter((x) => x.scale === 1.5).map((x) => x.page)).toEqual([1, 2]);
  });
});

describe("rebuildSection", () => {
  it("takes the title from the first heading, else the first table's title, and flags unverified keys", () => {
    const skel = MANIFEST.sections[1];
    const cells = new Map([
      ["0:heading", { text: "Chapter Two", ok: true }],
      ["1:para", { text: "The emd.", ok: false }],
      ["2:0:0", { text: "", ok: false }],
      ["2:0:1", { text: "Nothing", ok: true }],
    ]);
    const s = rebuildSection(skel, "tablet", cells);
    expect(s.section.title).toBe("Chapter Two");
    expect(s.unverified.sort()).toEqual(["1:para", "2:0:0"]);
    expect(s.section.blocks[1]).toEqual({ type: "para", page: 2, text: "The emd." });
    const t = s.section.blocks[2];
    expect(t.type === "table" && t.table).toMatchObject({ dice: "1D6", columns: ["", ""], rows: [["", "Nothing"]] });

    const noHeading = { ...skel, blocks: [{ ...skel.blocks[2] }] } as typeof skel;
    const t2 = rebuildSection(noHeading, "tablet", new Map([["0:title", { text: "Roll Table", ok: true }]]));
    expect(t2.section.title).toBe("Roll Table");
  });
});

describe("a section with no pages", () => {
  const EMPTY = "codex/p9-1";
  const withEmpty = () => ({
    ...MANIFEST,
    sections: [...MANIFEST.sections, { id: EMPTY, book: "codex", level: 2, chapter: null, pages: [], blocks: [] }],
  }) as typeof MANIFEST;

  it("is stored once the run's pages are done", async () => {
    const r = await runImport(FILE, { ...deps(fakes()), manifest: withEmpty() });
    expect(r.kind).toBe("done");
    expect((await store.getSections()).map((s) => s.section.id)).toContain(EMPTY);
  });

  it("is stored by a resumed run too", async () => {
    const ac = new AbortController();
    await runImport(FILE, { ...deps(fakes(), ac.signal, (p) => { if (p.phase === "pages" && p.done === 1) ac.abort(); }), manifest: withEmpty() }).catch(() => {});
    await runImport(FILE, { ...deps(fakes()), manifest: withEmpty() });
    expect((await store.getSections()).map((s) => s.section.id)).toContain(EMPTY);
  });
});

describe("the heartbeat", () => {
  it("calls onAlive once the OCR has started and from the field loop", async () => {
    const alive: number[] = [];
    await runImport(FILE, { ...deps(fakes()), onAlive: () => alive.push(Date.now()) });
    expect(alive.length).toBeGreaterThanOrEqual(2);              // the OCR start, and the field loop's first beat
  });
});
