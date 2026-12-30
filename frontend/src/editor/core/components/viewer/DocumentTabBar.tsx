import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Icon } from "@editor/ui/Icon";
import { useAllFiles, useFileActions } from "@editor/contexts/FileContext";
import { useFileHandler } from "@editor/hooks/useFileHandler";
import { useViewer } from "@editor/contexts/ViewerContext";
import { useNavigationActions } from "@editor/contexts/NavigationContext";
import { openFilesFromDisk } from "@editor/services/openFilesFromDisk";
import { hasUnsavedWork } from "@editor/services/unsavedWork";
import type { FileId } from "@editor/types/file";
import styles from "@editor/components/viewer/DocumentTabBar.module.css";

interface ContextMenuState {
  fileId: FileId;
  x: number;
  y: number;
}

/**
 * Adobe-style horizontal document tab bar shown when 2+ files are open in the viewer.
 * Supports switching, middle-click closing, drag-and-drop reordering, right-click
 * context actions, horizontal wheel scrolling, and Ctrl+Tab / Ctrl+W shortcuts.
 */
export function DocumentTabBar() {
  const { t } = useTranslation();
  const { files: activeFiles } = useAllFiles();
  const { actions: fileActions } = useFileActions();
  const { addFiles } = useFileHandler();
  const { activeFileIndex, setActiveFileId } = useViewer();
  const { actions: navActions } = useNavigationActions();

  const tabListRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draggedId, setDraggedId] = useState<FileId | null>(null);
  const [dragOverId, setDragOverId] = useState<FileId | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const resolvedActiveIndex =
    activeFileIndex >= 0 && activeFileIndex < activeFiles.length
      ? activeFileIndex
      : 0;
  const activeFileId = activeFiles[resolvedActiveIndex]?.fileId ?? null;

  const activateTab = useCallback(
    (fileId: FileId) => {
      setActiveFileId(fileId);
      navActions.setWorkbench("viewer");
    },
    [setActiveFileId, navActions],
  );

  const closeTabs = useCallback(
    async (idsToClose: FileId[]) => {
      if (idsToClose.length === 0) return;
      const closeSet = new Set(idsToClose);

      if (activeFileId && closeSet.has(activeFileId)) {
        const currentIdx = activeFiles.findIndex(
          (f) => f.fileId === activeFileId,
        );
        const remaining = activeFiles.filter((f) => !closeSet.has(f.fileId));
        if (remaining.length > 0) {
          const nextIdx = Math.min(currentIdx, remaining.length - 1);
          setActiveFileId(remaining[Math.max(0, nextIdx)].fileId);
        }
      }

      await fileActions.removeFiles(idsToClose, false);
    },
    [activeFileId, activeFiles, fileActions, setActiveFileId],
  );

  const handleOpenNewFile = useCallback(async () => {
    const picked = await openFilesFromDisk({
      multiple: true,
      onFallbackOpen: () => fileInputRef.current?.click(),
    });
    if (picked.length > 0) {
      const added = await addFiles(picked, { selectFiles: true });
      const last = added[added.length - 1];
      if (last) {
        activateTab(last.fileId);
      }
    }
  }, [addFiles, activateTab]);

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      e.target.value = "";
      if (files.length === 0) return;
      const added = await addFiles(files, { selectFiles: true });
      const last = added[added.length - 1];
      if (last) {
        activateTab(last.fileId);
      }
    },
    [addFiles, activateTab],
  );

  // Scroll active tab into view when it changes.
  useEffect(() => {
    if (!activeFileId || !tabListRef.current) return;
    const activeEl = tabListRef.current.querySelector<HTMLElement>(
      `[data-tab-id="${CSS.escape(activeFileId)}"]`,
    );
    activeEl?.scrollIntoView?.({
      behavior: "smooth",
      inline: "nearest",
      block: "nearest",
    });
  }, [activeFileId]);

  // Dismiss context menu on outside click or Escape.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [contextMenu]);

  // Ctrl+Tab / Ctrl+Shift+Tab to cycle tabs; Ctrl+W to close active tab.
  useEffect(() => {
    if (activeFiles.length < 2) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;

      if (e.key === "Tab") {
        e.preventDefault();
        const delta = e.shiftKey ? -1 : 1;
        const nextIndex =
          (resolvedActiveIndex + delta + activeFiles.length) %
          activeFiles.length;
        const nextFile = activeFiles[nextIndex];
        if (nextFile) activateTab(nextFile.fileId);
        return;
      }

      if (e.key.toLowerCase() === "w" && !e.shiftKey && activeFileId) {
        const target = e.target as HTMLElement | null;
        if (
          target?.tagName === "INPUT" ||
          target?.tagName === "TEXTAREA" ||
          target?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        void closeTabs([activeFileId]);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeFiles, resolvedActiveIndex, activeFileId, activateTab, closeTabs]);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = tabListRef.current;
    if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft += e.deltaY;
    }
  }, []);

  const handleDropOnTab = useCallback(
    (targetId: FileId) => {
      if (!draggedId || draggedId === targetId) {
        setDraggedId(null);
        setDragOverId(null);
        return;
      }
      const ids = activeFiles.map((f) => f.fileId);
      const fromIndex = ids.indexOf(draggedId);
      const toIndex = ids.indexOf(targetId);
      if (fromIndex !== -1 && toIndex !== -1) {
        const nextIds = [...ids];
        const [moved] = nextIds.splice(fromIndex, 1);
        nextIds.splice(toIndex, 0, moved);
        fileActions.reorderFiles(nextIds);
      }
      setDraggedId(null);
      setDragOverId(null);
    },
    [draggedId, activeFiles, fileActions],
  );

  if (activeFiles.length < 2) {
    return null;
  }

  const contextIndex = contextMenu
    ? activeFiles.findIndex((f) => f.fileId === contextMenu.fileId)
    : -1;
  const hasTabsToRight =
    contextIndex !== -1 && contextIndex < activeFiles.length - 1;
  const activeDirty = hasUnsavedWork();

  return (
    <div className={styles.tabBar} role="navigation" aria-label={t("tabs.ariaLabel", "Open documents")}>
      <div
        ref={tabListRef}
        className={styles.tabList}
        role="tablist"
        onWheel={handleWheel}
      >
        {activeFiles.map((file) => {
          const isActive = file.fileId === activeFileId;
          const isDragOver = dragOverId === file.fileId && draggedId !== file.fileId;

          return (
            <div
              key={file.fileId}
              data-tab-id={file.fileId}
              role="tab"
              tabIndex={isActive ? 0 : -1}
              aria-selected={isActive}
              title={file.name}
              draggable
              className={`${styles.tab} ${isActive ? styles.tabActive : ""} ${isDragOver ? styles.tabDragOver : ""}`}
              onClick={() => activateTab(file.fileId)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  activateTab(file.fileId);
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  void closeTabs([file.fileId]);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setContextMenu({
                  fileId: file.fileId,
                  x: Math.min(e.clientX, window.innerWidth - 200),
                  y: Math.min(e.clientY, window.innerHeight - 160),
                });
              }}
              onDragStart={(e) => {
                setDraggedId(file.fileId);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", file.fileId);
              }}
              onDragOver={(e) => {
                if (!draggedId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dragOverId !== file.fileId) {
                  setDragOverId(file.fileId);
                }
              }}
              onDragLeave={() => {
                if (dragOverId === file.fileId) setDragOverId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                handleDropOnTab(file.fileId);
              }}
              onDragEnd={() => {
                setDraggedId(null);
                setDragOverId(null);
              }}
            >
              <span className={styles.tabIcon}>
                <Icon name="file-text" size="0.875rem" />
              </span>
              <span className={styles.tabTitle}>{file.name}</span>
              {isActive && activeDirty && (
                <span
                  className={styles.dirtyDot}
                  aria-label={t("tabs.unsavedChanges", "Unsaved changes")}
                />
              )}
              <button
                type="button"
                className={styles.closeButton}
                aria-label={t("tabs.closeTab", "Close tab")}
                title={t("tabs.closeTab", "Close tab")}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTabs([file.fileId]);
                }}
              >
                <Icon name="x" size="0.8rem" />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className={styles.addButton}
        aria-label={t("tabs.newTab", "Open PDF in new tab")}
        title={t("tabs.newTab", "Open PDF in new tab")}
        onClick={() => void handleOpenNewFile()}
      >
        <Icon name="plus" size="0.95rem" />
      </button>

      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,application/pdf"
        multiple
        className={styles.hiddenInput}
        onChange={(e) => void handleFileInputChange(e)}
      />

      {contextMenu &&
        createPortal(
          <div
            className={styles.contextMenu}
            style={{ left: contextMenu.x, top: contextMenu.y }}
            role="menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className={styles.contextMenuItem}
              onClick={() => {
                const target = contextMenu.fileId;
                setContextMenu(null);
                void closeTabs([target]);
              }}
            >
              {t("tabs.closeTab", "Close tab")}
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.contextMenuItem}
              disabled={activeFiles.length <= 1}
              onClick={() => {
                const target = contextMenu.fileId;
                setContextMenu(null);
                const others = activeFiles
                  .map((f) => f.fileId)
                  .filter((id) => id !== target);
                void closeTabs(others);
              }}
            >
              {t("tabs.closeOthers", "Close other tabs")}
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.contextMenuItem}
              disabled={!hasTabsToRight}
              onClick={() => {
                setContextMenu(null);
                if (contextIndex === -1) return;
                const rightIds = activeFiles
                  .slice(contextIndex + 1)
                  .map((f) => f.fileId);
                void closeTabs(rightIds);
              }}
            >
              {t("tabs.closeToRight", "Close tabs to the right")}
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.contextMenuItem}
              onClick={() => {
                setContextMenu(null);
                void closeTabs(activeFiles.map((f) => f.fileId));
              }}
            >
              {t("tabs.closeAll", "Close all tabs")}
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
