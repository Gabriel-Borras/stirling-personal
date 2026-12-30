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
