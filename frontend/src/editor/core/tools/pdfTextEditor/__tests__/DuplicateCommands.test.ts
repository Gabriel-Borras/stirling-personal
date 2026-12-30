import { beforeEach, describe, expect, it, vi } from "vitest";
import { DuplicateImageCommand } from "@editor/tools/pdfTextEditor/commands/DuplicateImageCommand";
import { DuplicateShapeCommand } from "@editor/tools/pdfTextEditor/commands/DuplicateShapeCommand";
import type { EditorDocument } from "@editor/tools/pdfTextEditor/model/EditorDocument";
import { ImageObject } from "@editor/tools/pdfTextEditor/model/ImageObject";
import { Page } from "@editor/tools/pdfTextEditor/model/Page";
import { ShapeObject } from "@editor/tools/pdfTextEditor/model/ShapeObject";

const mocks = vi.hoisted(() => ({
  readPixels: vi.fn(),
  embedBitmap: vi.fn(),
}));

vi.mock("@editor/tools/pdfTextEditor/util/imagePixels", () => ({
  readImageObjectPixels: mocks.readPixels,
}));

vi.mock("@editor/utils/pdfiumBitmapUtils", () => ({
  embedBitmapImageOnPage: mocks.embedBitmap,
}));

function makeFakeDoc() {
  const page = new Page({ index: 0, pagePtr: 1, width: 612, height: 792 });
  page.loaded = true;
  const onPage = new Set<number>();
  const heap = new Map<number, number>();
  let nextPtr = 500;
  let nextAddr = 16;

  const paths = new Map<
    number,
    {
      segments: Array<{ x: number; y: number; type: number; close: boolean }>;
      fillMode: number;
      stroke: boolean;
      fill: [number, number, number, number];
      strokeColor: [number, number, number, number];
      strokeWidth: number;
      matrix: number[];
      dx: number;
      dy: number;
    }
  >();

  const module = {
    pdfium: {
      wasmExports: {
        malloc: () => {
          const addr = nextAddr;
          nextAddr += 64;
          return addr;
        },
        free: () => {},
      },
      getValue: (ptr: number) => heap.get(ptr) ?? 0,
      setValue: (ptr: number, value: number) => {
        heap.set(ptr, value);
      },
    },
    FPDFPage_InsertObject: (_p: number, ptr: number) => {
      onPage.add(ptr);
    },
    FPDFPage_RemoveObject: (_p: number, ptr: number) => {
      onPage.delete(ptr);
      return true;
    },
    FPDFImageObj_SetMatrix: vi.fn(() => true),
    FPDFPath_CountSegments: (ptr: number) =>
      paths.get(ptr)?.segments.length ?? 0,
    FPDFPath_GetPathSegment: (ptr: number, idx: number) => ptr * 100 + idx,
    FPDFPathSegment_GetPoint: (seg: number, xPtr: number, yPtr: number) => {
      const ptr = Math.floor(seg / 100);
      const idx = seg % 100;
      const item = paths.get(ptr)?.segments[idx];
      if (!item) return false;
      heap.set(xPtr, item.x);
      heap.set(yPtr, item.y);
      return true;
    },
    FPDFPathSegment_GetType: (seg: number) => {
      const ptr = Math.floor(seg / 100);
      const idx = seg % 100;
      return paths.get(ptr)?.segments[idx]?.type ?? 0;
    },
    FPDFPathSegment_GetClose: (seg: number) => {
      const ptr = Math.floor(seg / 100);
      const idx = seg % 100;
      return paths.get(ptr)?.segments[idx]?.close ?? false;
    },
    FPDFPageObj_CreateNewPath: (x: number, y: number) => {
      const ptr = nextPtr++;
      paths.set(ptr, {
        segments: [{ x, y, type: 2, close: false }],
        fillMode: 0,
        stroke: false,
        fill: [0, 0, 0, 255],
        strokeColor: [0, 0, 0, 255],
        strokeWidth: 1,
        matrix: [1, 0, 0, 1, 0, 0],
        dx: 0,
        dy: 0,
      });
      return ptr;
    },
    FPDFPath_MoveTo: (ptr: number, x: number, y: number) => {
      paths.get(ptr)?.segments.push({ x, y, type: 2, close: false });
      return true;
    },
    FPDFPath_LineTo: (ptr: number, x: number, y: number) => {
      paths.get(ptr)?.segments.push({ x, y, type: 0, close: false });
      return true;
    },
    FPDFPath_BezierTo: () => true,
    FPDFPath_Close: (ptr: number) => {
      const segs = paths.get(ptr)?.segments;
      if (segs && segs.length > 0) segs[segs.length - 1].close = true;
      return true;
    },
    FPDFPath_GetDrawMode: (ptr: number, fillPtr: number, strokePtr: number) => {
      const p = paths.get(ptr);
      if (!p) return false;
      heap.set(fillPtr, p.fillMode);
      heap.set(strokePtr, p.stroke ? 1 : 0);
      return true;
    },
    FPDFPath_SetDrawMode: (ptr: number, fillMode: number, stroke: boolean) => {
      const p = paths.get(ptr);
      if (!p) return false;
      p.fillMode = fillMode;
      p.stroke = stroke;
      return true;
    },
    FPDFPageObj_GetFillColor: (
      ptr: number,
      r: number,
      g: number,
      b: number,
      a: number,
    ) => {
      const p = paths.get(ptr);
      if (!p) return false;
      heap.set(r, p.fill[0]);
      heap.set(g, p.fill[1]);
      heap.set(b, p.fill[2]);
      heap.set(a, p.fill[3]);
      return true;
    },
    FPDFPageObj_SetFillColor: (
      ptr: number,
      r: number,
      g: number,
      b: number,
      a: number,
    ) => {
      const p = paths.get(ptr);
      if (p) p.fill = [r, g, b, a];
      return true;
    },
    FPDFPageObj_GetStrokeColor: (
      ptr: number,
      r: number,
      g: number,
      b: number,
      a: number,
    ) => {
      const p = paths.get(ptr);
      if (!p) return false;
      heap.set(r, p.strokeColor[0]);
      heap.set(g, p.strokeColor[1]);
      heap.set(b, p.strokeColor[2]);
      heap.set(a, p.strokeColor[3]);
      return true;
    },
    FPDFPageObj_SetStrokeColor: (
      ptr: number,
      r: number,
      g: number,
      b: number,
      a: number,
    ) => {
      const p = paths.get(ptr);
      if (p) p.strokeColor = [r, g, b, a];
      return true;
    },
    FPDFPageObj_GetStrokeWidth: (ptr: number, wPtr: number) => {
      const p = paths.get(ptr);
      if (!p) return false;
      heap.set(wPtr, p.strokeWidth);
      return true;
    },
    FPDFPageObj_SetStrokeWidth: (ptr: number, w: number) => {
      const p = paths.get(ptr);
      if (p) p.strokeWidth = w;
      return true;
    },
    FPDFPageObj_GetMatrix: (ptr: number, matPtr: number) => {
      const p = paths.get(ptr);
      if (!p) return false;
      p.matrix.forEach((v, i) => heap.set(matPtr + i * 4, v));
      return true;
    },
    FPDFPageObj_SetMatrix: (ptr: number, matPtr: number) => {
      const p = paths.get(ptr);
      if (!p) return false;
      p.matrix = Array.from(
        { length: 6 },
        (_, i) => heap.get(matPtr + i * 4) ?? 0,
      );
      return true;
    },
    FPDFPageObj_Transform: (
      ptr: number,
      _a: number,
      _b: number,
      _c: number,
      _d: number,
      e: number,
      f: number,
    ) => {
      const p = paths.get(ptr);
      if (p) {
        p.dx += e;
        p.dy += f;
      }
    },
    FPDFPageObj_Destroy: () => {},
  };

  const doc = {
    docPtr: 1,
    module,
    page: () => page,
    loadedPages: () => [page],
  } as unknown as EditorDocument;

  return { doc, page, onPage, paths, module };
}

describe("DuplicateImageCommand and DuplicateShapeCommand", () => {
  beforeEach(() => {
    mocks.readPixels.mockReset();
    mocks.embedBitmap.mockReset();
  });

  it("duplicates an image with offset and reverts/redoes cleanly", () => {
    const { doc, page, onPage, module } = makeFakeDoc();
    page.setImages([
      new ImageObject({
        id: "p0-i0",
        pageIndex: 0,
        pdfiumObjPtr: 10,
        bounds: { x: 100, y: 200, width: 80, height: 60 },
        matrix: { a: 80, b: 0, c: 0, d: 60, e: 100, f: 200 },
      }),
    ]);
    mocks.readPixels.mockReturnValue({
      rgba: new Uint8Array(4),
      width: 1,
      height: 1,
      isRaw: true,
    });
    mocks.embedBitmap.mockReturnValue(222);

    const cmd = new DuplicateImageCommand({ pageIndex: 0, imageId: "p0-i0" });
    cmd.apply(doc);

    expect(cmd.insertedImageId).toBeTruthy();
    expect(page.images).toHaveLength(2);
    expect(page.images[1].bounds).toEqual({
      x: 112,
      y: 188,
      width: 80,
      height: 60,
    });
    expect(module.FPDFImageObj_SetMatrix).toHaveBeenCalledWith(
      222,
      80,
      0,
      0,
      60,
      112,
      188,
    );

    cmd.revert(doc);
    expect(page.images).toHaveLength(1);
    expect(onPage.has(222)).toBe(false);

    cmd.apply(doc);
    expect(page.images).toHaveLength(2);
    expect(onPage.has(222)).toBe(true);
  });

  it("clones a vector shape with path geometry, style, offset, and undo", () => {
    const { doc, page, onPage, paths } = makeFakeDoc();
    paths.set(77, {
      segments: [
        { x: 10, y: 10, type: 2, close: false },
        { x: 50, y: 10, type: 0, close: false },
        { x: 50, y: 40, type: 0, close: true },
      ],
      fillMode: 1,
      stroke: true,
      fill: [10, 20, 30, 255],
      strokeColor: [200, 10, 10, 255],
      strokeWidth: 2,
      matrix: [1, 0, 0, 1, 0, 0],
      dx: 0,
      dy: 0,
    });
    page.setShapes([
      new ShapeObject({
        id: "p0-s0",
        pageIndex: 0,
        pdfiumObjPtr: 77,
        containerPtr: 0,
        bounds: { x: 10, y: 10, width: 40, height: 30 },
      }),
    ]);

    const cmd = new DuplicateShapeCommand({ pageIndex: 0, shapeId: "p0-s0" });
    cmd.apply(doc);

    expect(cmd.insertedShapeId).toBeTruthy();
    expect(page.shapes).toHaveLength(2);
    const clonedShape = page.shapes[1];
    expect(clonedShape.bounds).toEqual({
      x: 22,
      y: -2,
      width: 40,
      height: 30,
    });
    const clonedPath = paths.get(clonedShape.pdfiumObjPtr)!;
    expect(clonedPath.fill).toEqual([10, 20, 30, 255]);
    expect(clonedPath.strokeColor).toEqual([200, 10, 10, 255]);
    expect(clonedPath.strokeWidth).toBe(2);
    expect(clonedPath.dx).toBe(12);
    expect(clonedPath.dy).toBe(-12);
    expect(onPage.has(clonedShape.pdfiumObjPtr)).toBe(true);

    cmd.revert(doc);
    expect(page.shapes).toHaveLength(1);
    expect(onPage.has(clonedShape.pdfiumObjPtr)).toBe(false);

    cmd.apply(doc);
    expect(page.shapes).toHaveLength(2);
    expect(onPage.has(clonedShape.pdfiumObjPtr)).toBe(true);
  });
});
