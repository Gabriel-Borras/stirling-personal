import type { AskAgySelectionFragment } from "@editor/components/viewer/askAgyNotes";

export type AskAgyMode = "slide" | "selection";

export interface AskAgyAnchor {
  top: number;
  left: number;
}

export interface AskAgyRequestDetail {
  mode: AskAgyMode;
  pageNumber: number;
  selectedText?: string;
  selections?: AskAgySelectionFragment[];
  anchor?: AskAgyAnchor;
  forceNew?: boolean;
}

export interface AskAgyOpenNoteDetail {
  documentId: string;
  noteId: string;
}

export const ASK_AGY_EVENT = "stirling:ask-agy";
export const ASK_AGY_OPEN_NOTE_EVENT = "stirling:ask-agy-open-note";

export function dispatchAskAgy(detail: AskAgyRequestDetail): void {
  window.dispatchEvent(
    new CustomEvent<AskAgyRequestDetail>(ASK_AGY_EVENT, { detail }),
  );
}

export function dispatchAskAgyOpenNote(detail: AskAgyOpenNoteDetail): void {
  window.dispatchEvent(
    new CustomEvent<AskAgyOpenNoteDetail>(ASK_AGY_OPEN_NOTE_EVENT, { detail }),
  );
}

export interface BuildAskAgyPromptParams {
  mode: AskAgyMode;
  userPrompt: string;
  pageNumber: number;
  pdfPath?: string;
  selectedText?: string;
  imagePath?: string;
}

/** Canonical base prompt sent to agy for both selection and full-slide queries. */
export function buildAskAgyBasePrompt({
  mode,
  userPrompt,
  pageNumber,
  pdfPath,
  selectedText,
  imagePath,
}: BuildAskAgyPromptParams): string {
  const question =
    userPrompt.trim() ||
    (mode === "selection"
      ? "Explica con claridad este fragmento."
      : "Explica y resume esta diapositiva.");

  const lines: string[] = [
    "Actúa como un tutor universitario claro, preciso y directo.",
    "Responde en español, con estructura concisa (viñetas cortas y fórmulas legibles si aplican), sin relleno ni rodeos.",
    "",
    "[CONTEXTO DEL DOCUMENTO]",
    `- Archivo PDF: ${pdfPath || "(ruta local no disponible)"}`,
    `- Página actual: ${pageNumber}`,
    "- Si te falta contexto para responder con rigor (definiciones previas, notación o ejercicios anteriores), consulta otras páginas del PDF indicado.",
    "",
  ];

  if (mode === "selection") {
    lines.push(
      "[TEXTO SELECCIONADO POR EL ESTUDIANTE]",
      selectedText?.trim() || "(sin texto)",
      "",
    );
  } else {
    lines.push(
      "[DIAPOSITIVA CAPTURADA]",
      `Lee la imagen de la diapositiva en: ${imagePath || "{IMAGE_PATH}"}`,
      "",
    );
  }

  lines.push("[CONSULTA DEL ESTUDIANTE]", question);
  return lines.join("\n");
}
