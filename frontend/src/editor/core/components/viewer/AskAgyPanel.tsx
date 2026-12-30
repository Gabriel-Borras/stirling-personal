import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { Icon } from "@editor/ui/Icon";
import { useViewer } from "@editor/contexts/ViewerContext";
import {
  ASK_AGY_EVENT,
  ASK_AGY_OPEN_NOTE_EVENT,
  dispatchAskAgy,
  type AskAgyAnchor,
  type AskAgyMode,
  type AskAgyOpenNoteDetail,
  type AskAgyRequestDetail,
} from "@editor/components/viewer/askAgyEvents";
import {
  AGY_DEFAULT_SQUIGGLY_COLOR,
  AGY_NOTE_COLORS,
  captureAskAgySlidePng,
  deleteAskAgyNote,
  getActiveAskAgyDocumentId,
  getAskAgyNote,
  getSlideNotesForPage,
  sanitizeAgyColor,
  saveAskAgyNote,
  setActiveOpenAskAgyNoteId,
  useAskAgyStoreVersion,
  type AskAgyNote,
  type AskAgyNoteMessage,
  type AskAgySelectionFragment,
} from "@editor/components/viewer/askAgyNotes";
import { useAskAgyAvailability } from "@editor/components/viewer/useAskAgyAvailability";
import "@editor/components/viewer/AskAgyPanel.css";

interface AskAgyPanelProps {
  fileName?: string;
}

type PanelStage = "closed" | "prompt" | "loading" | "response";
type ResizeDir = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

interface PopupRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_POPUP_WIDTH = 300;
const MIN_POPUP_HEIGHT = 240;
const MIN_DOCKED_WIDTH = 300;
const MAX_DOCKED_WIDTH = 680;
const DOCK_SNAP_THRESHOLD = 56;
const VIEWPORT_MARGIN = 16;
const PREFS_STORAGE_KEY = "stirling_ask_agy_prefs";
const DEFAULT_AUTO_PROMPTS = new Set([
  "Explícame este fragmento",
  "Explícame esta diapositiva",
]);

function normalizeLatexDelimiters(markdown: string): string {
  return markdown
    .replace(/\\\[([\s\S]*?)\\\]/g, (_match, expr: string) => `$$${expr}$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_match, expr: string) => `$${expr}$`);
}

interface AskAgyPrefs {
  isDocked: boolean;
  dockedWidth: number;
  defaultColor: string;
}

function loadAskAgyPrefs(): AskAgyPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        isDocked: false,
        dockedWidth: 400,
        defaultColor: AGY_DEFAULT_SQUIGGLY_COLOR,
      };
    }
    const parsed = JSON.parse(raw) as Partial<AskAgyPrefs>;
    return {
      isDocked: Boolean(parsed.isDocked),
      dockedWidth:
        typeof parsed.dockedWidth === "number"
          ? Math.min(MAX_DOCKED_WIDTH, Math.max(MIN_DOCKED_WIDTH, parsed.dockedWidth))
          : 400,
      defaultColor: sanitizeAgyColor(parsed.defaultColor),
    };
  } catch {
    return {
      isDocked: false,
      dockedWidth: 400,
      defaultColor: AGY_DEFAULT_SQUIGGLY_COLOR,
    };
  }
}

function saveAskAgyPrefs(prefs: AskAgyPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private-mode failures
  }
}

function getDefaultPopupRect(): PopupRect {
  const width = Math.min(420, window.innerWidth - 32);
  const height = Math.min(480, window.innerHeight - 110);
  return {
    x: Math.max(VIEWPORT_MARGIN, window.innerWidth - width - 20),
    y: Math.max(VIEWPORT_MARGIN, window.innerHeight - height - 72),
    width,
    height,
  };
}

function clampPopupRect(rect: PopupRect): PopupRect {
  const maxWidth = Math.max(MIN_POPUP_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  const maxHeight = Math.max(MIN_POPUP_HEIGHT, window.innerHeight - VIEWPORT_MARGIN * 2);
  const width = Math.min(maxWidth, Math.max(MIN_POPUP_WIDTH, rect.width));
  const height = Math.min(maxHeight, Math.max(MIN_POPUP_HEIGHT, rect.height));
  const x = Math.max(
    VIEWPORT_MARGIN,
    Math.min(window.innerWidth - width - VIEWPORT_MARGIN, rect.x),
  );
  const y = Math.max(
    VIEWPORT_MARGIN,
    Math.min(window.innerHeight - height - VIEWPORT_MARGIN, rect.y),
  );
  return { x, y, width, height };
}

interface AgyAskApiResponse {
  ok?: boolean;
  response?: string;
  conversationId?: string;
  captureDeleted?: boolean;
  error?: string;
}

interface ClampedSelectionAnchor {
  top: number;
  left: number;
  placement: "above" | "below";
}

function clampSelectionAnchor(
  anchor: AskAgyAnchor | undefined,
): ClampedSelectionAnchor | null {
  if (
    !anchor ||
    !Number.isFinite(anchor.top) ||
    !Number.isFinite(anchor.left) ||
    (anchor.top <= 0 && anchor.left <= 0)
  ) {
    return null;
  }
  const halfWidth = Math.min(470, window.innerWidth - VIEWPORT_MARGIN * 2) / 2;
  const left = Math.max(
    halfWidth + VIEWPORT_MARGIN,
    Math.min(window.innerWidth - halfWidth - VIEWPORT_MARGIN, anchor.left),
  );
  if (anchor.top < 84) {
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(window.innerHeight - 68, anchor.top + 44),
    );
    return { top, left, placement: "below" };
  }
  const top = Math.max(
    76,
    Math.min(window.innerHeight - VIEWPORT_MARGIN, anchor.top - 12),
  );
  return { top, left, placement: "above" };
}

function drawTetherCanvas(
  canvas: HTMLCanvasElement,
  popupEl: HTMLElement,
  noteId: string,
  color: string,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(vw * dpr);
  const targetH = Math.round(vh * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
    canvas.style.width = `${vw}px`;
    canvas.style.height = `${vh}px`;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vw, vh);

  const escapedId =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(noteId)
      : noteId.replace(/["\\]/g, "\\$&");
  const nodes = document.querySelectorAll<HTMLElement>(
    `[data-ask-agy-note-id="${escapedId}"]`,
  );
  if (nodes.length === 0) return;

  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const node of nodes) {
    const r = node.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.left < minLeft) minLeft = r.left;
    if (r.top < minTop) minTop = r.top;
    if (r.right > maxRight) maxRight = r.right;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }

  if (
    !Number.isFinite(minLeft) ||
    maxRight <= 0 ||
    minLeft >= vw ||
    maxBottom <= 0 ||
    minTop >= vh
  ) {
    return;
  }

  const popupRect = popupEl.getBoundingClientRect();
  if (popupRect.width === 0 && popupRect.height === 0) return;

  const textCenterX = (minLeft + maxRight) / 2;
  const textCenterY = Math.max(8, Math.min(vh - 8, (minTop + maxBottom) / 2));

  let startX: number;
  let startY: number;
  let endX: number;
  let endY: number;
  let cp1X: number;
  let cp1Y: number;
  let cp2X: number;
  let cp2Y: number;

  if (popupRect.left >= maxRight - 8) {
    startX = maxRight;
    startY = textCenterY;
    endX = popupRect.left;
    endY = Math.max(
      popupRect.top + 28,
      Math.min(popupRect.bottom - 28, textCenterY),
    );
    const dx = Math.max(40, Math.abs(endX - startX) * 0.45);
    cp1X = startX + dx;
    cp1Y = startY;
    cp2X = endX - dx;
    cp2Y = endY;
  } else if (popupRect.right <= minLeft + 8) {
    startX = minLeft;
    startY = textCenterY;
    endX = popupRect.right;
    endY = Math.max(
      popupRect.top + 28,
      Math.min(popupRect.bottom - 28, textCenterY),
    );
    const dx = Math.max(40, Math.abs(endX - startX) * 0.45);
    cp1X = startX - dx;
    cp1Y = startY;
    cp2X = endX + dx;
    cp2Y = endY;
  } else if (popupRect.top >= maxBottom - 8) {
    startX = Math.max(8, Math.min(vw - 8, textCenterX));
    startY = maxBottom;
    endX = Math.max(
      popupRect.left + 28,
      Math.min(popupRect.right - 28, textCenterX),
    );
    endY = popupRect.top;
    const dy = Math.max(36, Math.abs(endY - startY) * 0.45);
    cp1X = startX;
    cp1Y = startY + dy;
    cp2X = endX;
    cp2Y = endY - dy;
  } else if (popupRect.bottom <= minTop + 8) {
    startX = Math.max(8, Math.min(vw - 8, textCenterX));
    startY = minTop;
    endX = Math.max(
      popupRect.left + 28,
      Math.min(popupRect.right - 28, textCenterX),
    );
    endY = popupRect.bottom;
    const dy = Math.max(36, Math.abs(endY - startY) * 0.45);
    cp1X = startX;
    cp1Y = startY - dy;
    cp2X = endX;
    cp2Y = endY + dy;
  } else {
    return;
  }

  ctx.save();
  ctx.globalAlpha = 0.58;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.setLineDash([4, 4]);

  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.bezierCurveTo(cp1X, cp1Y, cp2X, cp2Y, endX, endY);
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(startX, startY, 3.5, 0, Math.PI * 2);
  ctx.fill();

  const angle = Math.atan2(endY - cp2Y, endX - cp2X);
  const headLen = 7;
  const spread = Math.PI / 6;
  ctx.beginPath();
  ctx.moveTo(
    endX - headLen * Math.cos(angle - spread),
    endY - headLen * Math.sin(angle - spread),
  );
  ctx.lineTo(endX, endY);
  ctx.lineTo(
    endX - headLen * Math.cos(angle + spread),
    endY - headLen * Math.sin(angle + spread),
  );
  ctx.stroke();
  ctx.restore();
}

export function AskAgyPanel({ fileName }: AskAgyPanelProps) {
  useAskAgyStoreVersion();
  const { scrollActions } = useViewer();
  const activeDocId = getActiveAskAgyDocumentId();
  const isAgyAvailable = useAskAgyAvailability();
  const isAgyAvailableRef = useRef(isAgyAvailable);
  isAgyAvailableRef.current = isAgyAvailable;
  const initialPrefsRef = useRef<AskAgyPrefs | null>(null);
  if (!initialPrefsRef.current) {
    initialPrefsRef.current = loadAskAgyPrefs();
  }

  const [stage, setStage] = useState<PanelStage>("closed");
  const [mode, setMode] = useState<AskAgyMode>("slide");
  const [pageNumber, setPageNumber] = useState(1);
  const [selectedText, setSelectedText] = useState<string | undefined>(
    undefined,
  );
  const [selections, setSelections] = useState<
    AskAgySelectionFragment[] | undefined
  >(undefined);
  const [anchor, setAnchor] = useState<AskAgyAnchor | undefined>(undefined);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | undefined>(
    undefined,
  );
  const [noteColor, setNoteColor] = useState<string>(
    initialPrefsRef.current.defaultColor,
  );
  const [draft, setDraft] = useState("");
  const [showFollowUp, setShowFollowUp] = useState(false);
  const [messages, setMessages] = useState<AskAgyNoteMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [popupRect, setPopupRect] = useState<PopupRect>(() =>
    getDefaultPopupRect(),
  );
  const [isExpanded, setIsExpanded] = useState(false);
  const [hasManualHeight, setHasManualHeight] = useState(false);
  const [isDocked, setIsDocked] = useState(initialPrefsRef.current.isDocked);
  const [dockedWidth, setDockedWidth] = useState(
    initialPrefsRef.current.dockedWidth,
  );
  const [dockPreview, setDockPreview] = useState(false);

  const prevRectBeforeExpandRef = useRef<PopupRect | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const timersRef = useRef<number[]>([]);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const followupInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLElement | null>(null);
  const tetherCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const clearTimers = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    for (const id of timersRef.current) {
      window.clearTimeout(id);
      window.clearInterval(id);
    }
    timersRef.current = [];
    setIsStreaming(false);
  }, []);

  const openExistingNote = useCallback(
    (note: AskAgyNote) => {
      clearTimers();
      setActiveNoteId(note.id);
      setConversationId(note.conversationId);
      setMode(note.mode);
      setPageNumber(note.pageNumber);
      setSelectedText(note.selectedText);
      setSelections(note.selections);
      setNoteColor(note.color || AGY_DEFAULT_SQUIGGLY_COLOR);
      setMessages(note.messages);
      setErrorMessage(null);
      setDraft("");
      setShowFollowUp(false);
      setIsExpanded(false);
      setHasManualHeight(false);
      setPopupRect((prev) => clampPopupRect(prev));
      setStage("response");
      if (isAgyAvailableRef.current) {
        const focusId = window.setTimeout(
          () => followupInputRef.current?.focus(),
          0,
        );
        timersRef.current.push(focusId);
      }
    },
    [clearTimers],
  );

  useEffect(() => {
    const onAskAgy = (event: Event) => {
      if (!isAgyAvailableRef.current) return;
      const detail = (event as CustomEvent<AskAgyRequestDetail>).detail;
      if (!detail) return;
      clearTimers();

      const pageNum = detail.pageNumber || 1;
      const pageIdx = Math.max(0, pageNum - 1);
      const docId = getActiveAskAgyDocumentId();

      if (detail.mode === "slide" && !detail.forceNew && docId) {
        const existingSlideNotes = getSlideNotesForPage(docId, pageIdx);
        if (existingSlideNotes.length > 0) {
          openExistingNote(existingSlideNotes[existingSlideNotes.length - 1]);
          return;
        }
      }

      setActiveNoteId(null);
      setConversationId(undefined);
      setErrorMessage(null);
      setMode(detail.mode);
      setPageNumber(pageNum);
      setSelectedText(detail.selectedText?.trim() || undefined);
      setSelections(detail.selections);
      setAnchor(detail.anchor);
      setNoteColor(initialPrefsRef.current?.defaultColor ?? AGY_DEFAULT_SQUIGGLY_COLOR);
      setDraft("");
      setMessages([]);
      setStage("prompt");
      const focusId = window.setTimeout(() => promptInputRef.current?.focus(), 0);
      timersRef.current.push(focusId);
    };

    const onOpenNote = (event: Event) => {
      const detail = (event as CustomEvent<AskAgyOpenNoteDetail>).detail;
      if (!detail) return;
      const note = getAskAgyNote(detail.documentId, detail.noteId);
      if (note) {
        openExistingNote(note);
      }
    };

    window.addEventListener(ASK_AGY_EVENT, onAskAgy);
    window.addEventListener(ASK_AGY_OPEN_NOTE_EVENT, onOpenNote);
    return () => {
      window.removeEventListener(ASK_AGY_EVENT, onAskAgy);
      window.removeEventListener(ASK_AGY_OPEN_NOTE_EVENT, onOpenNote);
      clearTimers();
    };
  }, [clearTimers, openExistingNote]);

  useEffect(() => {
    if (stage !== "prompt") return;
    const rafId = window.requestAnimationFrame(() => {
      promptInputRef.current?.focus();
    });
    const timeoutId = window.setTimeout(() => {
      promptInputRef.current?.focus();
    }, 40);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timeoutId);
    };
  }, [stage]);

  useEffect(() => {
    setActiveOpenAskAgyNoteId(stage === "response" ? activeNoteId : null);
    return () => {
      setActiveOpenAskAgyNoteId(null);
    };
  }, [stage, activeNoteId]);

  useEffect(() => {
    const showTether =
      stage === "response" && mode === "selection" && Boolean(activeNoteId);
    if (!showTether || !activeNoteId) return;

    let rafId = 0;
    const scheduleDraw = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        const canvas = tetherCanvasRef.current;
        const popupEl = popupRef.current;
        if (!canvas || !popupEl) return;
        drawTetherCanvas(canvas, popupEl, activeNoteId, noteColor);
      });
    };

    scheduleDraw();
    window.addEventListener("scroll", scheduleDraw, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", scheduleDraw, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && popupRef.current) {
      observer = new ResizeObserver(scheduleDraw);
      observer.observe(popupRef.current);
    }

    return () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("scroll", scheduleDraw, true);
      window.removeEventListener("resize", scheduleDraw);
      observer?.disconnect();
    };
  }, [
    stage,
    mode,
    activeNoteId,
    noteColor,
    popupRect,
    isDocked,
    dockedWidth,
    isExpanded,
  ]);

  useEffect(() => {
    const onResize = () => {
      setPopupRect((prev) => clampPopupRect(prev));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (stage === "closed") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clearTimers();
        setStage("closed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stage, clearTimers]);

  useEffect(() => {
    saveAskAgyPrefs({
      isDocked,
      dockedWidth,
      defaultColor: noteColor,
    });
    if (initialPrefsRef.current) {
      initialPrefsRef.current = { isDocked, dockedWidth, defaultColor: noteColor };
    }
  }, [isDocked, dockedWidth, noteColor]);

  // Reset open thread when switching PDF tabs (in-place auto-save keeps the same activeDocId).
  const prevDocIdRef = useRef(activeDocId);
  useEffect(() => {
    if (prevDocIdRef.current !== activeDocId) {
      prevDocIdRef.current = activeDocId;
      clearTimers();
      setActiveNoteId(null);
      setShowFollowUp(false);
      setMessages([]);
      setStage("closed");
    }
  }, [activeDocId, clearTimers]);

  useEffect(() => {
    const activeDockWidth =
      stage === "response" && isDocked ? `${dockedWidth}px` : "0px";
    document.documentElement.style.setProperty(
      "--ask-agy-dock-width",
      activeDockWidth,
    );
    return () => {
      document.documentElement.style.removeProperty("--ask-agy-dock-width");
    };
  }, [stage, isDocked, dockedWidth]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleHeaderDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();

    const startX = e.clientX;
    const startY = e.clientY;
    const startedDocked = isDocked;
    let currentlyDocked = startedDocked;
    const actualHeight =
      popupRef.current?.getBoundingClientRect().height ?? popupRect.height;
    let origin = { ...popupRect, height: actualHeight };
    let willDock = false;

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;

      if (currentlyDocked) {
        if (startX - moveEvent.clientX > 36) {
          currentlyDocked = false;
          setIsDocked(false);
          setIsExpanded(false);
          const floatRect = clampPopupRect({
            x: moveEvent.clientX - Math.round(origin.width / 2),
            y: Math.max(VIEWPORT_MARGIN, moveEvent.clientY - 20),
            width: origin.width,
            height: origin.height,
          });
          origin = {
            ...floatRect,
            x: floatRect.x - dx,
            y: floatRect.y - dy,
          };
          setPopupRect(floatRect);
        }
        return;
      }

      const nextRect = clampPopupRect({
        ...origin,
        x: origin.x + dx,
        y: origin.y + dy,
      });
      setPopupRect((prev) => ({
        ...nextRect,
        height: hasManualHeight ? nextRect.height : prev.height,
      }));

      const nearRightEdge =
        moveEvent.clientX >= window.innerWidth - DOCK_SNAP_THRESHOLD ||
        nextRect.x + nextRect.width >= window.innerWidth - VIEWPORT_MARGIN - 4;
      willDock = nearRightEdge;
      setDockPreview(nearRightEdge);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDockPreview(false);
      if (!currentlyDocked && willDock) {
        setIsExpanded(false);
        setIsDocked(true);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleDockedResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const startWidth = dockedWidth;

    const onMove = (moveEvent: PointerEvent) => {
      const maxW = Math.min(MAX_DOCKED_WIDTH, window.innerWidth - 160);
      const next = Math.min(
        maxW,
        Math.max(MIN_DOCKED_WIDTH, startWidth + (startX - moveEvent.clientX)),
      );
      setDockedWidth(next);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleToggleDock = () => {
    if (isDocked) {
      setIsDocked(false);
      setPopupRect((prev) => clampPopupRect(prev));
    } else {
      setIsExpanded(false);
      setIsDocked(true);
    }
  };

  const handleResizeStart =
    (dir: ResizeDir) => (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startY = e.clientY;
      const actualHeight =
        popupRef.current?.getBoundingClientRect().height ?? popupRect.height;
      const origin = { ...popupRect, height: actualHeight };
      setIsExpanded(false);
      if (dir.includes("n") || dir.includes("s")) {
        setHasManualHeight(true);
      }

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;

        let { x, y, width, height } = origin;

        if (dir.includes("e")) {
          width = Math.max(MIN_POPUP_WIDTH, origin.width + dx);
        }
        if (dir.includes("s")) {
          height = Math.max(MIN_POPUP_HEIGHT, origin.height + dy);
        }
        if (dir.includes("w")) {
          const nextWidth = Math.max(MIN_POPUP_WIDTH, origin.width - dx);
          x = origin.x + (origin.width - nextWidth);
          width = nextWidth;
        }
        if (dir.includes("n")) {
          const nextHeight = Math.max(MIN_POPUP_HEIGHT, origin.height - dy);
          y = origin.y + (origin.height - nextHeight);
          height = nextHeight;
        }

        setPopupRect(clampPopupRect({ x, y, width, height }));
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

  const handleToggleExpand = () => {
    if (isExpanded) {
      setIsExpanded(false);
      setHasManualHeight(false);
      if (prevRectBeforeExpandRef.current) {
        setPopupRect(clampPopupRect(prevRectBeforeExpandRef.current));
      } else {
        setPopupRect(getDefaultPopupRect());
      }
      return;
    }

    prevRectBeforeExpandRef.current = popupRect;
    const width = Math.min(760, window.innerWidth - 48);
    const height = Math.min(700, window.innerHeight - 96);
    setIsExpanded(true);
    setHasManualHeight(true);
    setPopupRect(
      clampPopupRect({
        x: Math.round((window.innerWidth - width) / 2),
        y: Math.round((window.innerHeight - height) / 2),
        width,
        height,
      }),
    );
  };

  const sendMessage = useCallback(
    async (isFollowUp: boolean) => {
      if (isStreaming || !isAgyAvailableRef.current) return;
      const effectiveFollowUp = isFollowUp && Boolean(conversationId);
      const trimmed = draft.trim();
      const effectivePrompt =
        trimmed ||
        (mode === "selection"
          ? "Explícame este fragmento"
          : "Explícame esta diapositiva");

      const currentDocId = getActiveAskAgyDocumentId();
      const nextNoteId = activeNoteId ?? `agy-${Date.now()}`;
      const baseMessages = isFollowUp ? messages : [];
      const userId = `u-${Date.now()}`;
      const assistantId = `a-${Date.now() + 1}`;

      setDraft("");
      setShowFollowUp(false);
      setErrorMessage(null);
      setIsStreaming(true);

      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (!isFollowUp) {
        setStage("loading");
      } else {
        setMessages([
          ...baseMessages,
          { id: userId, role: "user", content: effectivePrompt },
          { id: assistantId, role: "assistant", content: "" },
        ]);
      }

      try {
        let imageDataUrl: string | undefined;
        if (mode === "slide" && !effectiveFollowUp) {
          const captured = await captureAskAgySlidePng(
            currentDocId,
            Math.max(0, pageNumber - 1),
          );
          if (!captured) {
            throw new Error("No se pudo capturar la diapositiva actual.");
          }
          imageDataUrl = captured;
        }

        const res = await fetch("/__local/agy/ask", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            mode,
            userPrompt: effectivePrompt,
            pageNumber,
            fileName,
            selectedText,
            imageDataUrl,
            conversationId,
            isFollowUp: effectiveFollowUp,
            stream: true,
          }),
        });

        const contentType = res.headers.get("content-type") || "";
        let finalResponseText = "";
        let nextConvId = conversationId;
        let captureDeleted = false;

        if (res.ok && contentType.includes("text/event-stream") && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let sseBuffer = "";
          let streamedText = "";
          let doneReceived = false;

          const updateStreamBubble = (text: string) => {
            setMessages([
              ...baseMessages,
              { id: userId, role: "user", content: effectivePrompt },
              { id: assistantId, role: "assistant", content: text },
            ]);
            setPopupRect((prev) => clampPopupRect(prev));
            setStage("response");
          };

          const handleSseBlock = (block: string) => {
            const dataLines = block
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) return;
            let evt: {
              type?: string;
              delta?: string;
              response?: string;
              conversationId?: string;
              captureDeleted?: boolean;
              error?: string;
            };
            try {
              evt = JSON.parse(dataLines.join("\n"));
            } catch {
              return;
            }
            if (evt.type === "init" && evt.conversationId) {
              nextConvId = evt.conversationId;
              setConversationId(nextConvId);
              return;
            }
            if (evt.type === "delta" && typeof evt.delta === "string") {
              streamedText += evt.delta;
              updateStreamBubble(streamedText);
              return;
            }
            if (evt.type === "done") {
              doneReceived = true;
              finalResponseText =
                (typeof evt.response === "string" && evt.response.trim()) ||
                streamedText.trim();
              if (evt.conversationId) {
                nextConvId = evt.conversationId;
              }
              captureDeleted = Boolean(evt.captureDeleted);
              return;
            }
            if (evt.type === "error") {
              throw new Error(evt.error || "Error ejecutando agy.");
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            let sepIdx: number;
            while ((sepIdx = sseBuffer.indexOf("\n\n")) !== -1) {
              const block = sseBuffer.slice(0, sepIdx);
              sseBuffer = sseBuffer.slice(sepIdx + 2);
              handleSseBlock(block);
            }
          }
          if (sseBuffer.trim()) {
            handleSseBlock(sseBuffer);
          }
          if (!doneReceived && !finalResponseText) {
            finalResponseText = streamedText.trim();
          }
          if (!finalResponseText) {
            throw new Error("agy no devolvió ninguna respuesta.");
          }
        } else {
          const payload = (await res.json().catch(() => null)) as
            | AgyAskApiResponse
            | null;

          if (!res.ok || !payload?.ok || typeof payload.response !== "string") {
            const reason =
              payload?.error ||
              (res.status === 404
                ? "Puente local de agy no disponible (abre Stirling-PDF con tu lanzador local)."
                : `Error del servidor local (HTTP ${res.status}).`);
            throw new Error(reason);
          }

          finalResponseText = payload.response;
          nextConvId = payload.conversationId || conversationId;
          captureDeleted = Boolean(payload.captureDeleted);
        }

        const finalMessages: AskAgyNoteMessage[] = [
          ...baseMessages,
          { id: userId, role: "user", content: effectivePrompt },
          {
            id: assistantId,
            role: "assistant",
            content: finalResponseText,
            captureDeleted,
          },
        ];

        setConversationId(nextConvId);
        setMessages(finalMessages);
        setPopupRect((prev) => clampPopupRect(prev));
        setStage("response");

        if (currentDocId) {
          const existing = getAskAgyNote(currentDocId, nextNoteId);
          saveAskAgyNote({
            id: nextNoteId,
            documentId: currentDocId,
            conversationId: nextConvId,
            mode,
            pageIndex: Math.max(0, pageNumber - 1),
            pageNumber,
            selectedText,
            selections: existing?.selections ?? selections,
            color: noteColor,
            messages: finalMessages,
            annotationIds: existing?.annotationIds ?? [],
            updatedAt: Date.now(),
          });
          setActiveNoteId(nextNoteId);
        }

        const focusId = window.setTimeout(
          () => followupInputRef.current?.focus(),
          0,
        );
        timersRef.current.push(focusId);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : "Error inesperado consultando a agy.";
        setErrorMessage(msg);
        if (!isFollowUp) {
          setMessages([{ id: userId, role: "user", content: effectivePrompt }]);
          setPopupRect((prev) => clampPopupRect(prev));
          setStage("response");
        } else {
          setMessages(baseMessages);
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setIsStreaming(false);
      }
    },
    [
      activeNoteId,
      conversationId,
      draft,
      fileName,
      isStreaming,
      messages,
      mode,
      noteColor,
      pageNumber,
      selectedText,
      selections,
    ],
  );

  const handleColorChange = (color: string) => {
    setNoteColor(color);
    const docId = getActiveAskAgyDocumentId();
    if (!docId || !activeNoteId) return;
    const existing = getAskAgyNote(docId, activeNoteId);
    if (!existing) return;
    saveAskAgyNote({ ...existing, color });
  };

  const docId = getActiveAskAgyDocumentId();
  const pageIndex = Math.max(0, pageNumber - 1);
  const slideNotes =
    mode === "slide" && docId ? getSlideNotesForPage(docId, pageIndex) : [];
  const activeSlideNoteIndex = activeNoteId
    ? slideNotes.findIndex((n) => n.id === activeNoteId)
    : -1;

  const handleCycleSlideNote = (delta: -1 | 1) => {
    if (slideNotes.length <= 1) return;
    const current = activeSlideNoteIndex >= 0 ? activeSlideNoteIndex : 0;
    const nextIdx = (current + delta + slideNotes.length) % slideNotes.length;
    openExistingNote(slideNotes[nextIdx]);
  };

  const handleDeleteNote = () => {
    if (docId && activeNoteId) {
      const remaining =
        mode === "slide"
          ? slideNotes.filter((n) => n.id !== activeNoteId)
          : [];
      deleteAskAgyNote(docId, activeNoteId);
      if (remaining.length > 0) {
        openExistingNote(remaining[remaining.length - 1]);
        return;
      }
    }
    clearTimers();
    setActiveNoteId(null);
    setMessages([]);
    setStage("closed");
  };

  const handleNewSlideNote = () => {
    dispatchAskAgy({
      mode: "slide",
      pageNumber,
      forceNew: true,
    });
  };

  const handleClose = () => {
    clearTimers();
    setShowFollowUp(false);
    setStage("closed");
  };

  const handleToggleFollowUp = () => {
    setShowFollowUp((prev) => {
      const next = !prev;
      if (next) {
        window.requestAnimationFrame(() => {
          followupInputRef.current?.focus();
        });
      }
      return next;
    });
  };

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      const idTimer = window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1400);
      timersRef.current.push(idTimer);
    });
  };

  if (stage === "closed") return null;

  if (stage === "prompt" || stage === "loading") {
    const clamped =
      mode === "selection" ? clampSelectionAnchor(anchor) : null;
    const shellPlacementClass = clamped
      ? clamped.placement === "below"
        ? "ask-agy-pill-shell--selection-below"
        : "ask-agy-pill-shell--selection"
      : "ask-agy-pill-shell--center";

    return createPortal(
      <div
        className={`ask-agy-pill-shell ${shellPlacementClass}`}
        style={clamped ? { top: clamped.top, left: clamped.left } : undefined}
        onKeyDown={(e) => {
          if (e.key !== "Escape") {
            e.stopPropagation();
          }
        }}
        onKeyUp={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="ask-agy-pill-bar">
          <span className="ask-agy-pill-icon">
            <Icon name="antigravity" size={18} />
          </span>

          {stage === "loading" ? (
            <span className="ask-agy-pill-status">
              {mode === "slide"
                ? `Enviando diapositiva ${pageNumber} a agy…`
                : "Consultando a agy…"}
            </span>
          ) : (
            <input
              ref={promptInputRef}
              autoFocus
              type="text"
              className="ask-agy-pill-input"
              placeholder={
                mode === "selection"
                  ? "Añade un comentario o pulsa Enter…"
                  : `Pregunta sobre la diapositiva ${pageNumber} (o Enter)…`
              }
              value={draft}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  sendMessage(false);
                }
              }}
            />
          )}

          {stage === "loading" ? (
            <button
              type="button"
              className="ask-agy-pill-submit ask-agy-pill-submit--stop"
              onClick={handleClose}
              aria-label="Cancelar"
              title="Cancelar"
            >
              <Icon name="square" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="ask-agy-pill-submit"
              onClick={() => sendMessage(false)}
              aria-label="Enviar a agy"
              title="Enviar"
            >
              <Icon name="send" size={15} />
            </button>
          )}

          <button
            type="button"
            className="ask-agy-pill-close"
            onClick={handleClose}
            aria-label="Cerrar"
            title="Cerrar"
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      </div>,
      document.body,
    );
  }

  const popupNode = (
    <aside
      ref={popupRef}
      className={`ask-agy-popup${isDocked ? " ask-agy-popup--docked" : ""}`}
      aria-label="Respuesta de agy"
      style={
        isDocked
          ? { width: dockedWidth }
          : {
              left: popupRect.x,
              top: popupRect.y,
              width: popupRect.width,
              ...(hasManualHeight
                ? { height: popupRect.height }
                : { height: "auto", maxHeight: popupRect.height }),
            }
      }
    >
        {isDocked ? (
          <div
            className="ask-agy-resize ask-agy-resize--w"
            onPointerDown={handleDockedResizeStart}
          />
        ) : (
          <>
            <div className="ask-agy-resize ask-agy-resize--n" onPointerDown={handleResizeStart("n")} />
            <div className="ask-agy-resize ask-agy-resize--s" onPointerDown={handleResizeStart("s")} />
            <div className="ask-agy-resize ask-agy-resize--e" onPointerDown={handleResizeStart("e")} />
            <div className="ask-agy-resize ask-agy-resize--w" onPointerDown={handleResizeStart("w")} />
            <div className="ask-agy-resize ask-agy-resize--nw" onPointerDown={handleResizeStart("nw")} />
            <div className="ask-agy-resize ask-agy-resize--ne" onPointerDown={handleResizeStart("ne")} />
            <div className="ask-agy-resize ask-agy-resize--sw" onPointerDown={handleResizeStart("sw")} />
            <div className="ask-agy-resize ask-agy-resize--se" onPointerDown={handleResizeStart("se")} />
          </>
        )}

      <div
        className="ask-agy-popup-header"
        onPointerDown={handleHeaderDragStart}
      >
        <div className="ask-agy-popup-title">
          <Icon name="antigravity" size={15} />
          <span>agy</span>
          <span className="ask-agy-popup-sub">
            {mode === "selection"
              ? `Selección · pág. ${pageNumber}`
              : `Diapositiva ${pageNumber}`}
          </span>

          {mode === "slide" && slideNotes.length > 1 && (
            <div className="ask-agy-note-nav" role="group" aria-label="Cambiar nota de la diapositiva">
              <button
                type="button"
                className="ask-agy-note-nav-btn"
                onClick={() => handleCycleSlideNote(-1)}
                title="Nota anterior"
                aria-label="Nota anterior"
              >
                <Icon name="chevron-left" size={13} />
              </button>
              <span className="ask-agy-note-nav-count">
                {(activeSlideNoteIndex >= 0 ? activeSlideNoteIndex : 0) + 1}/{slideNotes.length}
              </span>
              <button
                type="button"
                className="ask-agy-note-nav-btn"
                onClick={() => handleCycleSlideNote(1)}
                title="Nota siguiente"
                aria-label="Nota siguiente"
              >
                <Icon name="chevron-right" size={13} />
              </button>
            </div>
          )}
        </div>

        <div className="ask-agy-popup-actions">
          {mode === "selection" && (
            <div className="ask-agy-swatches" role="group" aria-label="Color de subrayado">
              {AGY_NOTE_COLORS.map((swatch) => (
                <button
                  key={swatch.value}
                  type="button"
                  className={`ask-agy-swatch${
                    noteColor === swatch.value ? " ask-agy-swatch--active" : ""
                  }`}
                  style={{ backgroundColor: swatch.value }}
                  title={`Subrayado ${swatch.label.toLowerCase()}`}
                  aria-label={`Subrayado ${swatch.label.toLowerCase()}`}
                  aria-pressed={noteColor === swatch.value}
                  onClick={() => handleColorChange(swatch.value)}
                />
              ))}
            </div>
          )}

          {isAgyAvailable && (
            <button
              type="button"
              className={`ask-agy-icon-btn${
                showFollowUp ? " ask-agy-icon-btn--active" : ""
              }`}
              onClick={handleToggleFollowUp}
              title="Seguir preguntando"
              aria-label="Seguir preguntando"
              aria-pressed={showFollowUp}
            >
              <Icon name="corner-down-right" size={14} />
            </button>
          )}

          {mode === "slide" && isAgyAvailable && (
            <button
              type="button"
              className="ask-agy-icon-btn"
              onClick={handleNewSlideNote}
              title="Nueva nota en esta diapositiva"
              aria-label="Nueva nota en esta diapositiva"
            >
              <Icon name="plus" size={15} />
            </button>
          )}

          {activeNoteId && (
            <button
              type="button"
              className="ask-agy-icon-btn ask-agy-icon-btn--danger"
              onClick={handleDeleteNote}
              title="Borrar nota"
              aria-label="Borrar nota"
            >
              <Icon name="trash" size={14} />
            </button>
          )}

          <button
            type="button"
            className="ask-agy-icon-btn"
            onClick={handleToggleDock}
            title={isDocked ? "Desacoplar a ventana flotante" : "Acoplar a barra lateral derecha"}
            aria-label={isDocked ? "Desacoplar a ventana flotante" : "Acoplar a barra lateral derecha"}
          >
            <Icon name={isDocked ? "app-window" : "panel-right"} size={14} />
          </button>

          {!isDocked && (
            <button
              type="button"
              className="ask-agy-icon-btn"
              onClick={handleToggleExpand}
              title={isExpanded ? "Restaurar tamaño" : "Ampliar ventana"}
              aria-label={isExpanded ? "Restaurar tamaño" : "Ampliar ventana"}
            >
              <Icon name={isExpanded ? "chevrons-down-up" : "maximize-2"} size={14} />
            </button>
          )}

          <button
            type="button"
            className="ask-agy-icon-btn"
            onClick={handleClose}
            title="Cerrar"
            aria-label="Cerrar"
          >
            <Icon name="x" size={15} />
          </button>
        </div>
      </div>

      {mode === "selection" && selectedText && (
        <div
          className="ask-agy-quote-banner"
          style={{ borderLeftColor: noteColor }}
        >
          <span className="ask-agy-quote-text" title={selectedText}>
            {selectedText}
          </span>
          <button
            type="button"
            className="ask-agy-quote-jump"
            onClick={() => scrollActions.scrollToPage(pageNumber, "smooth")}
            title={`Ir a la página ${pageNumber}`}
            aria-label={`Ir a la página ${pageNumber}`}
          >
            pág. {pageNumber} ↗
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="ask-agy-error" role="alert">
          {errorMessage}
        </div>
      )}

      <div className="ask-agy-messages">
        {messages.map((msg, idx) => {
          const isDefaultPrompt =
            idx === 0 &&
            msg.role === "user" &&
            DEFAULT_AUTO_PROMPTS.has(msg.content.trim());
          if (isDefaultPrompt) return null;

          if (msg.role === "user") {
            return (
              <div key={msg.id} className="ask-agy-note-question">
                <Icon name="corner-down-right" size={12} />
                <span>{msg.content}</span>
              </div>
            );
          }

          return (
            <div key={msg.id} className="ask-agy-note-entry">
              <div className="ask-agy-note-body">
                {msg.content ? (
                  <div className="ask-agy-markdown">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm, remarkMath]}
                      rehypePlugins={[rehypeKatex]}
                    >
                      {normalizeLatexDelimiters(msg.content)}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <span className="ask-agy-note-thinking">Pensando…</span>
                )}
              </div>
              {msg.content && (
                <div className="ask-agy-msg-footer">
                  <span>
                    {msg.captureDeleted
                      ? "Nota guardada"
                      : activeNoteId
                        ? "Nota guardada"
                        : ""}
                  </span>
                  <button
                    type="button"
                    className="ask-agy-copy-btn"
                    onClick={() => handleCopy(msg.id, msg.content)}
                  >
                    <Icon
                      name={copiedId === msg.id ? "check" : "copy"}
                      size={12}
                    />
                    <span>{copiedId === msg.id ? "Copiado" : "Copiar"}</span>
                  </button>
                </div>
              )}
            </div>
          );
        })}
        <div ref={messagesEndRef} />
      </div>

      {isAgyAvailable ? (
        (showFollowUp || isStreaming) && (
          <div className="ask-agy-followup">
            <input
              ref={followupInputRef}
              type="text"
              className="ask-agy-followup-input"
              placeholder="Añadir pregunta a esta nota…"
              value={draft}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShowFollowUp(false);
                } else if (e.key === "Enter" && draft.trim()) {
                  e.preventDefault();
                  sendMessage(true);
                }
              }}
            />
            {isStreaming ? (
              <button
                type="button"
                className="ask-agy-pill-submit ask-agy-pill-submit--stop"
                onClick={clearTimers}
                aria-label="Cancelar"
                title="Cancelar"
              >
                <Icon name="square" size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="ask-agy-pill-submit"
                disabled={!draft.trim()}
                onClick={() => void sendMessage(true)}
                aria-label="Enviar seguimiento"
                title="Enviar"
              >
                <Icon name="send" size={15} />
              </button>
            )}
          </div>
        )
      ) : (
        <div className="ask-agy-readonly-notice">
          Modo solo lectura · puente local de agy no disponible
        </div>
      )}
    </aside>
  );

  return (
    <>
      {dockPreview && (
        <div
          className="ask-agy-dock-preview"
          style={{ width: dockedWidth }}
          aria-hidden="true"
        />
      )}
      {isDocked ? popupNode : createPortal(popupNode, document.body)}
      {mode === "selection" &&
        activeNoteId &&
        createPortal(
          <canvas
            ref={tetherCanvasRef}
            className="ask-agy-tether-canvas"
            aria-hidden="true"
          />,
          document.body,
        )}
    </>
  );
}
