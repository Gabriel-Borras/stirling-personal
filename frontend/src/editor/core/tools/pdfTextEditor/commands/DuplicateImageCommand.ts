import type { WrappedPdfiumModule } from "@embedpdf/pdfium";
import type { Command } from "@editor/tools/pdfTextEditor/commands/Command";
import type { EditorDocument } from "@editor/tools/pdfTextEditor/model/EditorDocument";
import { ImageObject } from "@editor/tools/pdfTextEditor/model/ImageObject";
import { imageMatrixBounds } from "@editor/tools/pdfTextEditor/model/affine";
import type { Affine, PageRect } from "@editor/tools/pdfTextEditor/types";
import { readImageObjectPixels } from "@editor/tools/pdfTextEditor/util/imagePixels";
import {
  SCRATCH,
  scratchPtr,
} from "@editor/tools/pdfTextEditor/util/wasmScratch";
import { embedBitmapImageOnPage } from "@editor/utils/pdfiumBitmapUtils";

const OFFSET = 12;

interface ImageMatrixModule {
  FPDFImageObj_SetMatrix?: (
    obj: number,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ) => boolean;
  FPDFPageObj_SetMatrix?: (obj: number, matrix: number) => boolean;
}

/** Clone an image object on the page at a fixed (+12, -12) PDF-point offset. */
export class DuplicateImageCommand implements Command {
  readonly type = "duplicate-image";
  private readonly pageIndex: number;
  private readonly imageId: string;
  private createdImageId: string | null = null;
  private createdObjPtr = 0;
  private applied: { matrix: Affine; bounds: PageRect } | null = null;

  constructor(opts: { pageIndex: number; imageId: string }) {
    this.pageIndex = opts.pageIndex;
    this.imageId = opts.imageId;
  }

  get insertedImageId(): string | null {
    return this.createdImageId;
  }

  apply(doc: EditorDocument): void {
    const page = doc.page(this.pageIndex);
    const m = doc.module;
    if (this.createdObjPtr && this.createdImageId && this.applied) {
      m.FPDFPage_InsertObject(page.pagePtr, this.createdObjPtr);
      page.setImages([
        ...page.images,
        new ImageObject({
          id: this.createdImageId,
          pageIndex: page.index,
          pdfiumObjPtr: this.createdObjPtr,
          bounds: { ...this.applied.bounds },
          matrix: { ...this.applied.matrix },
        }),
      ]);
      page.markDirty();
      page.markNeedsGenerate();
      return;
    }

    const src = page.findImage(this.imageId);
    if (!src || !src.pdfiumObjPtr) return;
    const pixels = readImageObjectPixels(doc, page.index, src.pdfiumObjPtr, {
      preferRaw: true,
    });
    if (!pixels) return;

    const fallbackRect: PageRect = {
      x: src.bounds.x + OFFSET,
      y: src.bounds.y - OFFSET,
      width: src.bounds.width,
      height: src.bounds.height,
    };
    const newPtr = embedBitmapImageOnPage(
      m,
      doc.docPtr,
      page.pagePtr,
      pixels,
      fallbackRect.x,
      fallbackRect.y,
      fallbackRect.width,
      fallbackRect.height,
    );
    if (!newPtr) return;

    const matrix: Affine = pixels.isRaw
      ? {
          ...src.matrix,
          e: src.matrix.e + OFFSET,
          f: src.matrix.f - OFFSET,
        }
      : {
          a: fallbackRect.width,
          b: 0,
          c: 0,
          d: fallbackRect.height,
          e: fallbackRect.x,
          f: fallbackRect.y,
        };
    if (pixels.isRaw) setImageMatrix(m, newPtr, matrix);
    const bounds = pixels.isRaw ? imageMatrixBounds(matrix) : fallbackRect;

    const id = `p${page.index}-dup-img-${page.images.length}-${newPtr}`;
    page.setImages([
      ...page.images,
      new ImageObject({
        id,
        pageIndex: page.index,
        pdfiumObjPtr: newPtr,
        bounds: { ...bounds },
        matrix: { ...matrix },
      }),
    ]);
    this.createdImageId = id;
    this.createdObjPtr = newPtr;
    this.applied = { matrix, bounds };
    page.markDirty();
    page.markNeedsGenerate();
  }

  revert(doc: EditorDocument): void {
    if (!this.createdObjPtr || !this.createdImageId) return;
    const page = doc.page(this.pageIndex);
    doc.module.FPDFPage_RemoveObject(page.pagePtr, this.createdObjPtr);
    page.setImages(page.images.filter((i) => i.id !== this.createdImageId));
    page.markDirty();
    page.markNeedsGenerate();
  }
}

function setImageMatrix(
  m: WrappedPdfiumModule,
  objPtr: number,
  matrix: Affine,
): void {
  const mod = m as unknown as ImageMatrixModule;
  if (typeof mod.FPDFImageObj_SetMatrix === "function") {
    try {
      const ok = mod.FPDFImageObj_SetMatrix.call(
        m,
        objPtr,
        matrix.a,
        matrix.b,
        matrix.c,
        matrix.d,
        matrix.e,
        matrix.f,
      );
      if (ok) return;
    } catch {
      /* fall through to FS_MATRIX setter */
    }
  }
  const ptr = scratchPtr(m, SCRATCH.imageMatrix, 6 * 4);
  if (!ptr || !mod.FPDFPageObj_SetMatrix) return;
  const values = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
  values.forEach((v, i) => m.pdfium.setValue(ptr + i * 4, v, "float"));
  mod.FPDFPageObj_SetMatrix(objPtr, ptr);
}
