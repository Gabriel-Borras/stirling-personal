import { Icon } from "@editor/ui/Icon";
import { dispatchAskAgyOpenNote } from "@editor/components/viewer/askAgyEvents";
import {
  getSlideNotesForPage,
  useAskAgyStoreVersion,
} from "@editor/components/viewer/askAgyNotes";

interface AskAgySlidePinProps {
  documentId: string;
  pageIndex: number;
}

/** Discrete top-right slide pin that reopens the saved agy conversation for a page. */
export function AskAgySlidePin({ documentId, pageIndex }: AskAgySlidePinProps) {
  useAskAgyStoreVersion();
  const slideNotes = getSlideNotesForPage(documentId, pageIndex);
  if (slideNotes.length === 0) return null;

  const latest = slideNotes[slideNotes.length - 1];

  return (
    <button
      type="button"
      className="ask-agy-slide-pin"
      title={
        slideNotes.length > 1
          ? `Abrir nota de agy (${slideNotes.length} notas en esta diapositiva)`
          : "Abrir nota de agy de esta diapositiva"
      }
      aria-label="Abrir nota de agy de esta diapositiva"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        dispatchAskAgyOpenNote({ documentId, noteId: latest.id });
      }}
    >
      <Icon name="antigravity" size={14} />
      {slideNotes.length > 1 && (
        <span className="ask-agy-slide-pin-count">{slideNotes.length}</span>
      )}
    </button>
  );
}
