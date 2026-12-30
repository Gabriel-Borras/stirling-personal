import { useEffect, useRef } from "react";
import { useAnnotation } from "@embedpdf/plugin-annotation/react";
import { useRenderCapability } from "@embedpdf/plugin-render/react";
import { PdfAnnotationSubtype, uuidV4 } from "@embedpdf/models";
import { useActiveDocumentId } from "@editor/components/viewer/useActiveDocumentId";
import { useNavigationActions } from "@editor/contexts/NavigationContext";
import { useViewer } from "@editor/contexts/ViewerContext";
import {
  deleteAskAgyNote,
  hydrateAskAgyNoteFromPdf,
  parseAgyNote,
  registerAskAgySlideCapturer,
  setActiveAskAgyDocumentId,
  setAskAgyNoteAnnotationIds,
  serializeAgyNote,
  subscribeAskAgyBridge,
  type AskAgyBridgeCommand,
} from "@editor/components/viewer/askAgyNotes";

const MAX_CAPTURE_WIDTH = 1600;

async function blobToBoundedPngDataUrl(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale =
      bitmap.width > MAX_CAPTURE_WIDTH ? MAX_CAPTURE_WIDTH / bitmap.width : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

/** Syncs Ask Agy notes with real PDF annotations and provides PDFium slide PNG captures. */
export function AskAgyAnnotationBridge() {
  const documentId = useActiveDocumentId();
  const { state, provides } = useAnnotation(documentId ?? "");
  const { provides: renderProvides } = useRenderCapability();
  const { actions: navActions } = useNavigationActions();
  const { applyChanges } = useViewer();
  const applyChangesRef = useRef(applyChanges);
  applyChangesRef.current = applyChanges;
  const autoSaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setActiveAskAgyDocumentId(documentId ?? null);
    return () => {
      setActiveAskAgyDocumentId(null);
    };
  }, [documentId]);

  useEffect(() => {
    if (!documentId || !renderProvides) return;
    const docScope = renderProvides.forDocument?.(documentId) ?? renderProvides;
    return registerAskAgySlideCapturer(documentId, async (pageIndex) => {
      return new Promise<string | null>((resolve) => {
        try {
          const task = docScope.renderPage({
            pageIndex,
            options: {
              scaleFactor: 1.75,
              imageType: "image/png",
              withAnnotations: true,
            },
          });
          task.wait(
            (blob: Blob) => {
              void blobToBoundedPngDataUrl(blob)
                .then(resolve)
                .catch(() => resolve(null));
            },
            () => resolve(null),
          );
        } catch {
          resolve(null);
        }
      });
    });
  }, [documentId, renderProvides]);

  useEffect(() => {
    if (!documentId || !state?.byUid) return;
    for (const tracked of Object.values(state.byUid)) {
      const obj = tracked?.object as
        | {
            id?: string;
            contents?: string;
            strokeColor?: string;
            color?: string;
            pageIndex?: number;
          }
        | undefined;
      if (obj?.id && obj.contents) {
        hydrateAskAgyNoteFromPdf(
          documentId,
          obj.id,
          obj.contents,
          obj.strokeColor ?? obj.color,
          obj.pageIndex,
        );
      }
    }
  }, [documentId, state?.byUid]);

  useEffect(() => {
    if (!documentId || !provides) return;
    return provides.onAnnotationEvent((event) => {
      if (event.type === "loaded") return;
      const obj = event.annotation as
        | {
            id?: string;
            contents?: string;
            strokeColor?: string;
            color?: string;
            pageIndex?: number;
          }
        | undefined;
      if (!obj?.id || !obj.contents) return;
      const parsed = parseAgyNote(obj.contents);
      if (!parsed) return;

      if (event.type === "delete") {
        deleteAskAgyNote(documentId, parsed.id, false);
      } else if (event.type === "create" || event.type === "update") {
        hydrateAskAgyNoteFromPdf(
          documentId,
          obj.id,
          obj.contents,
          obj.strokeColor ?? obj.color,
          obj.pageIndex,
        );
      }
    });
  }, [documentId, provides]);

  useEffect(() => {
    if (!documentId || !provides) return;

    const scheduleAutoSave = () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
      }
      // Wait briefly so EmbedPDF commits the annotation into PDFium before saveAsCopy runs.
      autoSaveTimerRef.current = window.setTimeout(() => {
        autoSaveTimerRef.current = null;
        void applyChangesRef.current?.();
      }, 300);
    };

    const handleCommand = (cmd: AskAgyBridgeCommand) => {
      if (cmd.type === "delete") {
        for (const annId of cmd.note.annotationIds) {
          const targetPage =
            cmd.note.annotationPages?.[annId] ?? cmd.note.pageIndex;
          provides.deleteAnnotation(targetPage, annId);
        }
        navActions?.setHasUnsavedChanges(true);
        scheduleAutoSave();
        return;
      }

      const { note } = cmd;
      const serialized = serializeAgyNote(note);

      if (note.annotationIds.length > 0) {
        for (const annId of note.annotationIds) {
          const targetPage = note.annotationPages?.[annId] ?? note.pageIndex;
          provides.updateAnnotation(targetPage, annId, {
            contents: serialized,
            ...(note.mode === "selection"
              ? { strokeColor: note.color, color: note.color }
              : {}),
          });
        }
        navActions?.setHasUnsavedChanges(true);
        scheduleAutoSave();
        return;
      }

      const createdIds: string[] = [];
      const annotationPages: Record<string, number> = {};
      if (note.mode === "selection" && note.selections?.length) {
        for (const sel of note.selections) {
          const annId = uuidV4();
          provides.createAnnotation(sel.pageIndex, {
            type: PdfAnnotationSubtype.SQUIGGLY,
            strokeColor: note.color,
            color: note.color,
            opacity: 1,
            rect: sel.rect,
            segmentRects: sel.segmentRects,
            pageIndex: sel.pageIndex,
            created: new Date(),
            id: annId,
            contents: serialized,
          });
          createdIds.push(annId);
          annotationPages[annId] = sel.pageIndex;
        }
      } else if (note.mode === "slide") {
        const annId = uuidV4();
        provides.createAnnotation(note.pageIndex, {
          type: PdfAnnotationSubtype.TEXT,
          strokeColor: "#111111",
          color: "#111111",
          opacity: 0.01,
          rect: {
            origin: { x: 12, y: 12 },
            size: { width: 16, height: 16 },
          },
          pageIndex: note.pageIndex,
          created: new Date(),
          id: annId,
          contents: serialized,
        });
        createdIds.push(annId);
        annotationPages[annId] = note.pageIndex;
      }

      if (createdIds.length > 0) {
        setAskAgyNoteAnnotationIds(
          documentId,
          note.id,
          createdIds,
          annotationPages,
        );
        navActions?.setHasUnsavedChanges(true);
        scheduleAutoSave();
      }
    };

    const unsubscribe = subscribeAskAgyBridge(documentId, handleCommand);
    return () => {
      unsubscribe();
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [documentId, provides, navActions]);

  return null;
}
