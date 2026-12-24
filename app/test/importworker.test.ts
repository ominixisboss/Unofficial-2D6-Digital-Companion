// The import Web Worker's message protocol, with the pdf.js and Tesseract adapters replaced by the shared fakes.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FromWorker, ImportPaths, ToWorker } from "../src/lock/import.worker";
import { FILE, MANIFEST, fakes } from "./importfixture";

const adapters = vi.hoisted(() => ({ openPdf: vi.fn(), createOcr: vi.fn() }));
vi.mock("../src/lock/pdf", async (original) => ({
  ...(await original<typeof import("../src/lock/pdf")>()), openPdf: adapters.openPdf,
}));
vi.mock("../src/lock/ocr", async (original) => ({
  ...(await original<typeof import("../src/lock/ocr")>()), createOcr: adapters.createOcr,
}));

const PATHS: ImportPaths = { pdfWorker: "/p.mjs", standardFonts: "/f/", ocrWorker: "/o.js", ocrCore: "/o/", ocrLang: "/o/lang" };

const COPY = new Blob([new TextEncoder().encode("a different copy of the codex ".repeat(3000))]);
const BOOKS = {
  ...MANIFEST,
  books: [...MANIFEST.books, { slug: "companions", name: "Animal Companions", free: false, editions: [{ id: "v1", fp: "2".repeat(64), pages: 44 }] }],
  sections: [...MANIFEST.sections, { id: "companions/p1-1", book: "companions", level: 2, chapter: null, pages: [1], blocks: [] }],
} as typeof MANIFEST;
/** The same manifest with Codex needing page 3, so the two-page copy is too short for it. */
const SHORT = {
  ...BOOKS,
  sections: [...BOOKS.sections, { id: "codex/p3-1", book: "codex", level: 2, chapter: null, pages: [3], blocks: [] }],
} as typeof MANIFEST;

// The Worker encodes page images with OffscreenCanvas; Node has neither it nor ImageData.
class StubCanvas {
  getContext() { return { putImageData() {} }; }
  convertToBlob() { return Promise.resolve(new Blob([new Uint8Array(4)], { type: "image/webp" })); }
}
class StubImageData {
  constructor(_data: Uint8ClampedArray, _width: number, _height: number) {}
}

type WorkerSelf = { onmessage: ((e: { data: ToWorker }) => void) | null; postMessage(m: FromWorker): void };

const g = globalThis as Record<string, unknown>;
let saved: Record<string, unknown>;
let posted: FromWorker[];
let send: (m: ToWorker) => void;
let store: typeof import("../src/lock/store");

/** Waits for a message of `type`; fails if the Worker posts an error first. */
async function waitFor<T extends FromWorker["type"]>(type: T): Promise<Extract<FromWorker, { type: T }>> {
  for (let i = 0; i < 1000; i++) {
    const hit = posted.find((m) => m.type === type);
    if (hit) return hit as Extract<FromWorker, { type: T }>;
    const err = posted.find((m) => m.type === "error");
    if (err && type !== "error") throw new Error(`worker posted ${JSON.stringify(err)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no ${type} message; got: ${posted.map((m) => m.type).join(", ")}`);
}

const types = () => posted.map((m) => m.type);
const clearPosted = () => void (posted.length = 0);

beforeEach(async () => {
  saved = { self: g.self, OffscreenCanvas: g.OffscreenCanvas, ImageData: g.ImageData };
  posted = [];
  const ctx: WorkerSelf = { onmessage: null, postMessage: (m) => void posted.push(m) };
  g.self = ctx;
  g.OffscreenCanvas = StubCanvas;
  g.ImageData = StubImageData;
  adapters.openPdf.mockReset();
  adapters.createOcr.mockReset();
  vi.resetModules();
  store = await import("../src/lock/store");
  await store.forgetAll();
  await import("../src/lock/import.worker");
  send = (m) => ctx.onmessage?.({ data: m });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

const fakeDoc = () => {
  const f = fakes();
  adapters.openPdf.mockImplementation(async () => f.doc);
  adapters.createOcr.mockImplementation(async () => f.ocr);
};

/** Answers the picker with a book that is not Codex, confirms its plan, and checks the report. */
async function pickCompanions() {
  expect(await waitFor("choose")).toEqual({ type: "choose", pages: 2 });
  expect(types()).not.toContain("plan");
  send({ type: "pick", book: "companions", edition: "v1" });
  expect((await waitFor("plan")).plan).toMatchObject({ book: "companions", edition: "v1", by: "choice", pages: 2 });
  send({ type: "go", ocr: false });
  expect((await waitFor("report")).report).toMatchObject({ kind: "done", book: "companions", edition: "v1", by: "choice" });
}

describe("import Worker: the start message's change flag", () => {
  it("asks which book on a page-count match when started with change: true", async () => {
    fakeDoc();
    send({ type: "start", file: COPY, manifest: BOOKS, paths: PATHS, change: true });
    await pickCompanions();
    expect((await store.getBooks()).map((x) => [x.slug, x.edition])).toEqual([["companions", "v1"]]);
  });

  it("uses the page-count match when started without change", async () => {
    fakeDoc();
    send({ type: "start", file: COPY, manifest: BOOKS, paths: PATHS });
    expect((await waitFor("plan")).plan).toMatchObject({ book: "codex", edition: "tablet", by: "pages", pages: 2 });
    expect(types()).not.toContain("choose");
    send({ type: "go", ocr: false });
    expect((await waitFor("report")).report).toMatchObject({ kind: "done", book: "codex", edition: "tablet", by: "pages" });
  });

  it("asks again with change: true on a new start after a refused report", async () => {
    fakeDoc();
    // First unlock Codex from its recognised file, so the copy below is refused.
    send({ type: "start", file: FILE, manifest: BOOKS, paths: PATHS });
    expect((await waitFor("plan")).plan).toMatchObject({ book: "codex", edition: "tablet", by: "hash" });
    send({ type: "go", ocr: false });
    expect((await waitFor("report")).report).toMatchObject({ kind: "done", book: "codex", edition: "tablet", by: "hash" });
    clearPosted();
    // The copy matches by page count, so the Worker refuses it without asking.
    send({ type: "start", file: COPY, manifest: BOOKS, paths: PATHS });
    expect((await waitFor("report")).report).toEqual({ kind: "refused", book: "codex", edition: "tablet" });
    expect(types()).not.toContain("plan");
    clearPosted();
    // Change book starts again with change: true: the picker opens and another book is read.
    send({ type: "start", file: COPY, manifest: BOOKS, paths: PATHS, change: true });
    await pickCompanions();
  });

  it("asks again with change: true on a new start after a short report", async () => {
    fakeDoc();
    send({ type: "start", file: COPY, manifest: SHORT, paths: PATHS });
    expect((await waitFor("report")).report).toEqual({ kind: "short", book: "codex", pages: 2, needed: 3 });
    expect(types()).not.toContain("plan");
    clearPosted();
    send({ type: "start", file: COPY, manifest: SHORT, paths: PATHS, change: true });
    await pickCompanions();
  });
});
