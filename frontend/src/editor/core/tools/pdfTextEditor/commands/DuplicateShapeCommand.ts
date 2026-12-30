import type { WrappedPdfiumModule } from "@embedpdf/pdfium";
import type { Command } from "@editor/tools/pdfTextEditor/commands/Command";
import { liftFormToPage } from "@editor/tools/pdfTextEditor/commands/liftFromForm";
import type { EditorDocument } from "@editor/tools/pdfTextEditor/model/EditorDocument";
import { ShapeObject } from "@editor/tools/pdfTextEditor/model/ShapeObject";
import {
  readObjFill,
  readObjStroke,
} from "@editor/tools/pdfTextEditor/pdfium/PdfiumObjectColour";
import type { PageRect } from "@editor/tools/pdfTextEditor/types";
import { transformObject } from "@editor/tools/pdfTextEditor/util/objectTransform";

const OFFSET = 12;
const SEG_LINETO = 0;
const SEG_BEZIERTO = 1;
const SEG_MOVETO = 2;

interface MatrixSetterModule {
  FPDFPageObj_SetMatrix?: (obj: number, matrix: number) => boolean;
}

/** Clone a vector path shape on the page at a fixed (+12, -12) PDF-point offset. */
export class DuplicateShapeCommand implements Command {
  readonly type = "duplicate-shape";
  private readonly pageIndex: number;
  private readonly shapeId: string;
  private createdShapeId: string | null = null;
  private createdObjPtr = 0;
  private bounds: PageRect | null = null;

  constructor(opts: { pageIndex: number; shapeId: string }) {
    this.pageIndex = opts.pageIndex;
    this.shapeId = opts.shapeId;
  }

  get insertedShapeId(): string | null {
    return this.createdShapeId;
  }

  apply(doc: EditorDocument): void {
    const page = doc.page(this.pageIndex);
    const m = doc.module;
    if (this.createdObjPtr && this.createdShapeId && this.bounds) {
      m.FPDFPage_InsertObject(page.pagePtr, this.createdObjPtr);
      page.setShapes([
        ...page.shapes,
        new ShapeObject({
          id: this.createdShapeId,
          pageIndex: page.index,
          pdfiumObjPtr: this.createdObjPtr,
          containerPtr: 0,
          bounds: { ...this.bounds },
        }),
      ]);
      page.markDirty();
      page.markNeedsGenerate();
      return;
    }

    const src = page.findShape(this.shapeId);
    if (!src || !src.pdfiumObjPtr) return;
    if (src.containerPtr && !liftFormToPage(doc, page, src.containerPtr)) {
      return;
    }
    const newPtr = clonePathObject(m, src.pdfiumObjPtr);
    if (!newPtr) return;

    transformObject(m, newPtr, 1, 0, 0, 1, OFFSET, -OFFSET);
    m.FPDFPage_InsertObject(page.pagePtr, newPtr);

    const bounds: PageRect = {
      x: src.bounds.x + OFFSET,
      y: src.bounds.y - OFFSET,
      width: src.bounds.width,
      height: src.bounds.height,
    };
    const id = `p${page.index}-dup-shape-${page.shapes.length}-${newPtr}`;
    page.setShapes([
      ...page.shapes,
      new ShapeObject({
        id,
        pageIndex: page.index,
        pdfiumObjPtr: newPtr,
        containerPtr: 0,
        bounds,
      }),
    ]);
    this.createdShapeId = id;
    this.createdObjPtr = newPtr;
    this.bounds = bounds;
    page.markDirty();
    page.markNeedsGenerate();
  }

  revert(doc: EditorDocument): void {
    if (!this.createdObjPtr || !this.createdShapeId) return;
    const page = doc.page(this.pageIndex);
    doc.module.FPDFPage_RemoveObject(page.pagePtr, this.createdObjPtr);
    page.setShapes(page.shapes.filter((s) => s.id !== this.createdShapeId));
    page.markDirty();
    page.markNeedsGenerate();
  }
}

function clonePathObject(m: WrappedPdfiumModule, srcPtr: number): number {
  const count = m.FPDFPath_CountSegments(srcPtr);
  if (count <= 0) return 0;

  const xPtr = m.pdfium.wasmExports.malloc(4);
  const yPtr = m.pdfium.wasmExports.malloc(4);
  const fillPtr = m.pdfium.wasmExports.malloc(4);
  const strokePtr = m.pdfium.wasmExports.malloc(4);
  const matPtr = m.pdfium.wasmExports.malloc(6 * 4);
  const strokeWPtr = m.pdfium.wasmExports.malloc(4);

  let newPtr = 0;
  try {
    const readPt = (
      idx: number,
    ): { x: number; y: number; type: number; close: boolean } | null => {
      const seg = m.FPDFPath_GetPathSegment(srcPtr, idx);
      if (!seg || !m.FPDFPathSegment_GetPoint(seg, xPtr, yPtr)) return null;
      return {
        x: m.pdfium.getValue(xPtr, "float"),
        y: m.pdfium.getValue(yPtr, "float"),
        type: m.FPDFPathSegment_GetType(seg),
        close: Boolean(m.FPDFPathSegment_GetClose(seg)),
      };
    };

    const first = readPt(0);
    if (!first) return 0;
    newPtr = m.FPDFPageObj_CreateNewPath(first.x, first.y);
    if (!newPtr) return 0;

    let i = first.type === SEG_MOVETO ? 1 : 0;
    while (i < count) {
      const pt = readPt(i);
      if (!pt) {
        m.FPDFPageObj_Destroy(newPtr);
        return 0;
      }
      if (pt.type === SEG_MOVETO) {
        m.FPDFPath_MoveTo(newPtr, pt.x, pt.y);
        i += 1;
      } else if (pt.type === SEG_LINETO) {
        m.FPDFPath_LineTo(newPtr, pt.x, pt.y);
        if (pt.close) m.FPDFPath_Close(newPtr);
        i += 1;
      } else if (pt.type === SEG_BEZIERTO && i + 2 < count) {
        const c2 = readPt(i + 1);
        const end = readPt(i + 2);
        if (!c2 || !end) {
          m.FPDFPageObj_Destroy(newPtr);
          return 0;
        }
        m.FPDFPath_BezierTo(newPtr, pt.x, pt.y, c2.x, c2.y, end.x, end.y);
        if (end.close) m.FPDFPath_Close(newPtr);
        i += 3;
      } else {
        i += 1;
      }
    }

    if (m.FPDFPath_GetDrawMode(srcPtr, fillPtr, strokePtr)) {
      const fillMode = m.pdfium.getValue(fillPtr, "i32");
      const stroke = m.pdfium.getValue(strokePtr, "i32") !== 0;
      m.FPDFPath_SetDrawMode(newPtr, fillMode, stroke);
    }

    const fill = readObjFill(m, srcPtr);
    if (fill)
      m.FPDFPageObj_SetFillColor(newPtr, fill.r, fill.g, fill.b, fill.a);
    const stroke = readObjStroke(m, srcPtr);
    if (stroke) {
      m.FPDFPageObj_SetStrokeColor(
        newPtr,
        stroke.r,
        stroke.g,
        stroke.b,
        stroke.a,
      );
    }
    if (m.FPDFPageObj_GetStrokeWidth(srcPtr, strokeWPtr)) {
      const sw = m.pdfium.getValue(strokeWPtr, "float");
      if (Number.isFinite(sw) && sw > 0)
        m.FPDFPageObj_SetStrokeWidth(newPtr, sw);
    }
    const setMatrix = (m as unknown as MatrixSetterModule)
      .FPDFPageObj_SetMatrix;
    if (setMatrix && m.FPDFPageObj_GetMatrix(srcPtr, matPtr)) {
      setMatrix(newPtr, matPtr);
    }
    return newPtr;
  } finally {
    m.pdfium.wasmExports.free(xPtr);
    m.pdfium.wasmExports.free(yPtr);
    m.pdfium.wasmExports.free(fillPtr);
    m.pdfium.wasmExports.free(strokePtr);
    m.pdfium.wasmExports.free(matPtr);
    m.pdfium.wasmExports.free(strokeWPtr);
  }
}
