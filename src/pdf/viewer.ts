import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { SyncBox } from "../backend/api";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export type ZoomMode = "fit-width" | "fit-page" | number;

export interface PdfViewerCallbacks {
  /** Ctrl+click on the page: a point in PDF points from the top-left. */
  onInverseSync(page: number, x: number, y: number): void;
}

interface PageSlot {
  el: HTMLDivElement;
  canvas: HTMLCanvasElement | null;
  /** Page size in PDF points. */
  width: number;
  height: number;
  /** The document version and scale this slot's canvas shows. */
  renderedVersion: number;
  renderedScale: number;
  task: RenderTask | null;
}

const PANE_PADDING = 32;
const PAGE_GAP = 16;
const FILTER_ID = "overleafy-pdf-theme";

/**
 * The live PDF preview. A new PDF is rendered off screen first and swapped
 * in page by page once ready, keeping the scroll position, so updates never
 * flash. Pages far from the viewport render lazily. The page colours come
 * from the --pdf-page and --pdf-text tokens through an SVG filter, which
 * inverts the page in dark mode.
 */
export class PdfViewer {
  readonly el: HTMLDivElement;
  private pagesEl: HTMLDivElement;
  private emptyEl: HTMLDivElement;
  private doc: PDFDocumentProxy | null = null;
  private slots: PageSlot[] = [];
  private version = 0;
  private zoom: ZoomMode = "fit-width";
  private scale = 1;
  private observer: IntersectionObserver;
  private visible = new Set<number>();
  private highlightTimer = 0;

  constructor(
    parent: HTMLElement,
    private callbacks: PdfViewerCallbacks,
  ) {
    this.el = document.createElement("div");
    this.el.className = "pdf-pane";
    this.el.tabIndex = -1;
    this.el.setAttribute("aria-label", "PDF preview");
    this.pagesEl = document.createElement("div");
    this.pagesEl.className = "pdf-pages";
    this.emptyEl = document.createElement("div");
    this.emptyEl.className = "pdf-empty";
    this.emptyEl.textContent = "The PDF appears here after the first compile.";
    this.el.append(this.emptyEl, this.pagesEl);
    parent.append(this.el);

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const index = Number((entry.target as HTMLElement).dataset.index);
          if (entry.isIntersecting) this.visible.add(index);
          else this.visible.delete(index);
        }
        this.renderVisible();
      },
      { root: this.el, rootMargin: "100% 0px" },
    );

    new ResizeObserver(() => {
      if (typeof this.zoom === "string") this.relayout();
    }).observe(this.el);

    this.pagesEl.addEventListener("click", (event) => this.handleClick(event));
    this.ensureFilter();
  }

  get pageCount(): number {
    return this.slots.length;
  }

  setEmptyMessage(text: string): void {
    this.emptyEl.textContent = text;
  }

  /** Drops the current PDF, e.g. when another project opens. */
  clear(): void {
    this.version++;
    const old = this.doc;
    this.doc = null;
    this.syncSlots([]);
    this.emptyEl.hidden = false;
    if (old) void old.loadingTask.destroy();
  }

  /** Shows a new PDF without a flash. */
  async load(data: Uint8Array): Promise<void> {
    const version = ++this.version;
    const doc = await pdfjs.getDocument({ data }).promise;
    if (version !== this.version) {
      void doc.loadingTask.destroy();
      return;
    }
    const sizes: { width: number; height: number }[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale: 1 });
      sizes.push({ width: viewport.width, height: viewport.height });
    }
    if (version !== this.version) {
      void doc.loadingTask.destroy();
      return;
    }

    const old = this.doc;
    this.doc = doc;
    this.emptyEl.hidden = true;
    this.syncSlots(sizes);
    this.computeScale();
    this.applySizes();
    // Render what is on screen before releasing the old document, so its
    // canvases stay up until the new ones are ready.
    await this.renderVisible(true);
    if (old) void old.loadingTask.destroy();
  }

  /** Adds or removes page slots to match the new page count. */
  private syncSlots(sizes: { width: number; height: number }[]): void {
    while (this.slots.length > sizes.length) {
      const slot = this.slots.pop()!;
      slot.task?.cancel();
      this.observer.unobserve(slot.el);
      slot.el.remove();
      this.visible.delete(this.slots.length);
    }
    sizes.forEach((size, index) => {
      let slot = this.slots[index];
      if (!slot) {
        const el = document.createElement("div");
        el.className = "pdf-page";
        el.dataset.index = String(index);
        this.pagesEl.append(el);
        slot = { el, canvas: null, width: 0, height: 0, renderedVersion: 0, renderedScale: 0, task: null };
        this.slots.push(slot);
        this.observer.observe(el);
        // New slots start visible-unknown; treat the first pages as visible.
        if (index < 2) this.visible.add(index);
      }
      slot.width = size.width;
      slot.height = size.height;
    });
  }

  private computeScale(): void {
    if (!this.slots.length) return;
    const widest = Math.max(...this.slots.map((s) => s.width));
    const first = this.slots[0];
    const availableWidth = Math.max(this.el.clientWidth - PANE_PADDING * 2, 100);
    const availableHeight = Math.max(this.el.clientHeight - PANE_PADDING * 2, 100);
    if (this.zoom === "fit-width") this.scale = availableWidth / widest;
    else if (this.zoom === "fit-page") this.scale = Math.min(availableWidth / widest, availableHeight / first.height);
    else this.scale = this.zoom;
  }

  private applySizes(): void {
    this.pagesEl.style.gap = `${PAGE_GAP}px`;
    this.pagesEl.style.padding = `${PANE_PADDING}px`;
    for (const slot of this.slots) {
      slot.el.style.width = `${Math.floor(slot.width * this.scale)}px`;
      slot.el.style.height = `${Math.floor(slot.height * this.scale)}px`;
    }
  }

  /** Re-renders after a zoom or pane resize, keeping the same spot in view. */
  private relayout(): void {
    if (!this.doc) return;
    const anchor = this.el.scrollHeight ? this.el.scrollTop / this.el.scrollHeight : 0;
    this.computeScale();
    this.applySizes();
    this.el.scrollTop = anchor * this.el.scrollHeight;
    void this.renderVisible();
  }

  private async renderVisible(swap = false): Promise<void> {
    const doc = this.doc;
    if (!doc) return;
    const version = this.version;
    const jobs: Promise<void>[] = [];
    for (const index of this.visible) {
      const slot = this.slots[index];
      if (!slot) continue;
      if (slot.renderedVersion === version && slot.renderedScale === this.scale) continue;
      jobs.push(this.renderPage(doc, index, slot, version));
    }
    await Promise.all(jobs);
    if (swap) {
      // Pages that are off screen keep their old canvas until scrolled to.
      for (const slot of this.slots) if (slot.renderedVersion !== version) slot.renderedScale = 0;
    }
  }

  private async renderPage(doc: PDFDocumentProxy, index: number, slot: PageSlot, version: number): Promise<void> {
    slot.task?.cancel();
    const scale = this.scale;
    let page: PDFPageProxy;
    try {
      page = await doc.getPage(index + 1);
    } catch {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const viewport = page.getViewport({ scale: scale * dpr });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.className = "pdf-canvas";
    const task = page.render({ canvas, viewport });
    slot.task = task;
    try {
      await task.promise;
    } catch {
      return; // cancelled by a newer render
    } finally {
      if (slot.task === task) slot.task = null;
    }
    if (version !== this.version || scale !== this.scale) return;
    // The swap: replace the old canvas only once the new one is fully drawn.
    if (slot.canvas) slot.canvas.replaceWith(canvas);
    else slot.el.prepend(canvas);
    slot.canvas = canvas;
    slot.renderedVersion = version;
    slot.renderedScale = scale;
  }

  setZoom(zoom: ZoomMode): void {
    this.zoom = typeof zoom === "number" ? Math.min(Math.max(zoom, 0.25), 5) : zoom;
    this.relayout();
  }

  zoomBy(factor: number): void {
    this.setZoom(this.scale * factor);
  }

  get zoomMode(): ZoomMode {
    return this.zoom;
  }

  /** Highlights SyncTeX boxes and scrolls the first one into view. */
  showSync(raw: SyncBox[]): void {
    this.clearHighlights();
    const boxes = mergeSyncBoxes(raw);
    if (!boxes.length) return;
    for (const box of boxes) {
      const slot = this.slots[box.page - 1];
      if (!slot) continue;
      const mark = document.createElement("div");
      mark.className = "pdf-sync";
      mark.style.left = `${box.x * this.scale - 4}px`;
      mark.style.top = `${box.y * this.scale - 2}px`;
      mark.style.width = `${Math.max(box.width * this.scale, 8) + 8}px`;
      mark.style.height = `${Math.max(box.height * this.scale, 8) + 4}px`;
      slot.el.append(mark);
    }
    const first = boxes[0];
    const slot = this.slots[first.page - 1];
    if (slot) {
      const top = slot.el.offsetTop + first.y * this.scale - this.el.clientHeight / 3;
      this.el.scrollTo({ top: Math.max(top, 0), behavior: "auto" });
    }
    window.clearTimeout(this.highlightTimer);
    this.highlightTimer = window.setTimeout(() => this.clearHighlights(), 4000);
  }

  private clearHighlights(): void {
    for (const mark of this.pagesEl.querySelectorAll(".pdf-sync")) mark.remove();
  }

  private handleClick(event: MouseEvent): void {
    if (!(event.ctrlKey || event.metaKey)) return;
    const pageEl = (event.target as HTMLElement).closest<HTMLElement>(".pdf-page");
    if (!pageEl) return;
    event.preventDefault();
    const rect = pageEl.getBoundingClientRect();
    const index = Number(pageEl.dataset.index);
    this.callbacks.onInverseSync(index + 1, (event.clientX - rect.left) / this.scale, (event.clientY - rect.top) / this.scale);
  }

  scrollBy(pixels: number): void {
    this.el.scrollBy({ top: pixels });
  }

  /**
   * Builds the SVG filter that maps paper white to --pdf-page and ink black
   * to --pdf-text. In dark mode the hue is rotated first so that colours in
   * figures keep their hue after the lightness flip.
   */
  ensureFilter(): void {
    const style = getComputedStyle(document.documentElement);
    const page = parseColor(style.getPropertyValue("--pdf-page")) ?? [1, 1, 1];
    const text = parseColor(style.getPropertyValue("--pdf-text")) ?? [0, 0, 0];
    const invert = style.getPropertyValue("--pdf-invert").trim() === "1";

    let svg = document.getElementById(`${FILTER_ID}-svg`) as Element | null;
    if (!svg) {
      const created = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      created.id = `${FILTER_ID}-svg`;
      created.setAttribute("aria-hidden", "true");
      created.setAttribute("style", "position:absolute;width:0;height:0");
      document.body.append(created);
      svg = created;
    }
    const channel = (name: string, i: number) =>
      `<feFunc${name} type="linear" slope="${(page[i] - text[i]).toFixed(4)}" intercept="${text[i].toFixed(4)}"/>`;
    svg.innerHTML = `
      <filter id="${FILTER_ID}" color-interpolation-filters="sRGB">
        ${invert ? '<feColorMatrix type="hueRotate" values="180"/>' : ""}
        <feComponentTransfer>${channel("R", 0)}${channel("G", 1)}${channel("B", 2)}</feComponentTransfer>
      </filter>`;
    this.el.style.setProperty("--pdf-filter", `url(#${FILTER_ID})`);
  }
}

/** A line of body text is about this tall, in PDF points. */
const LINE_HEIGHT_PT = 12;
/** Merged boxes taller than this are page-level records, not one line. */
const MAX_MERGED_HEIGHT_PT = 120;

/**
 * SyncTeX reports several thin boxes per source line, some with zero width
 * or height. Merge them into one rectangle per page, giving zero-height
 * boxes the height of a text line; if the union is implausibly tall (a
 * line matching page furniture), keep only the first box.
 */
export function mergeSyncBoxes(boxes: SyncBox[]): SyncBox[] {
  const byPage = new Map<number, SyncBox[]>();
  for (const box of boxes) {
    const height = box.height > 0 ? box.height : LINE_HEIGHT_PT;
    const y = box.height > 0 ? box.y : box.y - LINE_HEIGHT_PT * 0.8;
    const list = byPage.get(box.page) ?? [];
    list.push({ ...box, y, height });
    byPage.set(box.page, list);
  }
  const merged: SyncBox[] = [];
  for (const [page, list] of byPage) {
    const left = Math.min(...list.map((b) => b.x));
    const top = Math.min(...list.map((b) => b.y));
    const right = Math.max(...list.map((b) => b.x + b.width));
    const bottom = Math.max(...list.map((b) => b.y + b.height));
    if (bottom - top > MAX_MERGED_HEIGHT_PT) merged.push(list[0]);
    else merged.push({ page, x: left, y: top, width: right - left, height: bottom - top });
  }
  return merged;
}

function parseColor(value: string): [number, number, number] | null {
  const hex = value.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
}
