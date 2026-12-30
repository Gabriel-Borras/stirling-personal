import { useEffect, useMemo } from "react";
import EmbedPdfViewer from "@editor/components/viewer/EmbedPdfViewer";
import type { EmbedPdfViewerProps } from "@editor/components/viewer/EmbedPdfViewer";
import {
  NonPdfViewerWrapper,
  type ViewerProps,
} from "@editor/components/viewer/NonPdfViewer";
import { AttachmentSidebar } from "@editor/components/viewer/AttachmentSidebar";
import { AskAgyPanel } from "@editor/components/viewer/AskAgyPanel";
import { usePortfolioSession } from "@editor/components/viewer/hooks/usePortfolioSession";
import { useAllFiles } from "@editor/contexts/FileContext";
import { useViewer } from "@editor/contexts/ViewerContext";
import { isStirlingFile } from "@editor/types/fileContext";
import { isPdfFile } from "@editor/utils/fileUtils";

export type { ViewerProps };

// Signature-overlay props live on EmbedPdfViewerProps; Viewer passes them through
// so callers can drive the overlay. They don't apply to the non-PDF viewer.
type SignatureOverlayPassThrough = Pick<
  EmbedPdfViewerProps,
  | "signaturePreviews"
  | "readOnlySignaturePreviews"
  | "signaturePreviewsReadOnly"
  | "signaturePlacementMode"
  | "signaturePlacementData"
  | "signaturePlacementType"
  | "onSignaturePreviewsChange"
  | "signatureOverlayApiRef"
>;

const Viewer = (props: ViewerProps & SignatureOverlayPassThrough) => {
  const { files: activeFiles } = useAllFiles();
  const {
    activeFileId,
    isAttachmentSidebarVisible,
    toggleAttachmentSidebar,
    isThumbnailSidebarVisible,
    isBookmarkSidebarVisible,
  } = useViewer();

  // Determine the active file — previewFile takes priority, then look up by stable ID
  const activeFile = useMemo(() => {
    if (props.previewFile) return props.previewFile;
    const byId = activeFileId
      ? activeFiles.find((f) => isStirlingFile(f) && f.fileId === activeFileId)
      : null;
    return byId ?? activeFiles[0] ?? null;
  }, [props.previewFile, activeFiles, activeFileId]);

  // A portfolio stays pinned while its members are read, so the panel below
  // outlives the viewer swap that opening a non-PDF member causes.
  const { session, activeMemberName } = usePortfolioSession(
    activeFile instanceof File ? activeFile : null,
  );

  useEffect(() => {
    if (session && !isAttachmentSidebarVisible && !activeMemberName) {
      toggleAttachmentSidebar();
    }
    // Keyed on the portfolio alone: opening a member must not reopen a panel the
    // reader has closed, and switching portfolios should offer it again.
  }, [session?.file]);

  const portfolio = useMemo(
    () => (session ? { ...session, activeMemberName } : null),
    [session, activeMemberName],
  );

  const viewer =
    activeFile && !isPdfFile(activeFile) ? (
      <NonPdfViewerWrapper {...props} />
    ) : (
      <EmbedPdfViewer {...props} portfolioPinned={portfolio !== null} />
    );

  return (
    <div className="ask-agy-viewer-layout">
      <div
        className="ask-agy-viewer-main"
        style={portfolio ? { contain: "content" } : undefined}
      >
        {viewer}
        {portfolio && (
          <AttachmentSidebar
            visible={isAttachmentSidebarVisible}
            thumbnailVisible={isThumbnailSidebarVisible}
            bookmarkVisible={isBookmarkSidebarVisible}
            portfolio={portfolio}
          />
        )}
      </div>
      <AskAgyPanel fileName={activeFile?.name} />
    </div>
  );
};

export default Viewer;
