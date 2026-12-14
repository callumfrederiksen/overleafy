import { describe, expect, it, vi } from "vitest";

vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {} }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "" }));

const { mergeSyncBoxes } = await import("./viewer");

describe("mergeSyncBoxes", () => {
  it("merges a line's boxes into one rectangle", () => {
    // Real synctex output for an equation line: one zero-height hbox and two zero-width boxes.
    const merged = mergeSyncBoxes([
      { page: 1, x: 125.8, y: 323.5, width: 358.7, height: 0 },
      { page: 1, x: 280.9, y: 323.5, width: 0, height: 13.5 },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].x).toBeCloseTo(125.8);
    expect(merged[0].width).toBeCloseTo(358.7);
    expect(merged[0].height).toBeGreaterThan(10);
    expect(merged[0].height).toBeLessThan(30);
  });

  it("falls back to the first box when the union spans the page", () => {
    const merged = mergeSyncBoxes([
      { page: 1, x: 100, y: 80, width: 50, height: 10 },
      { page: 1, x: 100, y: 700, width: 300, height: 10 },
    ]);
    expect(merged).toEqual([{ page: 1, x: 100, y: 80, width: 50, height: 10 }]);
  });
});
