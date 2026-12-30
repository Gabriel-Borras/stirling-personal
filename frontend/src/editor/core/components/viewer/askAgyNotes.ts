import { useSyncExternalStore } from "react";
import type { Rect } from "@embedpdf/models";
import type { AskAgyMode } from "@editor/components/viewer/askAgyEvents";

export const AGY_NOTE_PREFIX = "[AGY_NOTE_V1]\n";
export const AGY_DEFAULT_SQUIGGLY_COLOR = "#111111";

const AGY_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function sanitizeAgyColor(color?: string | null): string {
  if (typeof color === "string" && AGY_HEX_COLOR_RE.test(color.trim())) {
    return color.trim();
  }
  return AGY_DEFAULT_SQUIGGLY_COLOR;
}

export const AGY_NOTE_COLORS = [
  { label: "Negro", value: "#111111" },
  { label: "Azul", value: "#2563EB" },
  { label: "Rojo", value: "#DC2626" },
  { label: "Verde", value: "#16A34A" },
  { label: "Ámbar", value: "#D97706" },
] as const;

export interface AskAgySelectionFragment {
  pageIndex: number;
  rect: Rect;
  segmentRects: Rect[];
}

export interface AskAgyNoteMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  captureDeleted?: boolean;
}

export interface AskAgyNote {
  id: string;
  documentId: string;
  conversationId?: string;
  mode: AskAgyMode;
  pageIndex: number;
  pageNumber: number;
  selectedText?: string;
  selections?: AskAgySelectionFragment[];
  color: string;
  messages: AskAgyNoteMessage[];
  annotationIds: string[];
  annotationPages?: Record<string, number>;
  updatedAt: number;
}

interface SerializedAgyNote {
  id: string;
  conversationId?: string;
  mode: AskAgyMode;
  pageIndex: number;
  pageNumber: number;
  selectedText?: string;
  color: string;
  messages: AskAgyNoteMessage[];
  updatedAt: number;
}

export function serializeAgyNote(note: AskAgyNote): string {
  const payload: SerializedAgyNote = {
    id: note.id,
    ...(note.conversationId ? { conversationId: note.conversationId } : {}),
    mode: note.mode,
    pageIndex: note.pageIndex,
    pageNumber: note.pageNumber,
    ...(note.selectedText ? { selectedText: note.selectedText } : {}),
    color: note.color,
    messages: note.messages,
    updatedAt: note.updatedAt,
  };
  return `${AGY_NOTE_PREFIX}${JSON.stringify(payload)}`;
}

export function parseAgyNote(contents?: string | null): SerializedAgyNote | null {
  if (!contents || !contents.startsWith(AGY_NOTE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(contents.slice(AGY_NOTE_PREFIX.length)) as Partial<SerializedAgyNote>;
    if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.messages)) {
      return null;
    }
    const validMessages: AskAgyNoteMessage[] = parsed.messages
      .filter(
        (m): m is AskAgyNoteMessage =>
          Boolean(m) &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string",
      )
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        ...(typeof m.captureDeleted === "boolean"
          ? { captureDeleted: m.captureDeleted }
          : {}),
      }));

    const rawConvId =
      typeof parsed.conversationId === "string"
        ? parsed.conversationId.trim()
        : "";

    return {
      id: parsed.id,
      conversationId:
        rawConvId && AGY_CONVERSATION_ID_RE.test(rawConvId)
          ? rawConvId
          : undefined,
      mode: parsed.mode === "selection" ? "selection" : "slide",
      pageIndex: typeof parsed.pageIndex === "number" ? parsed.pageIndex : 0,
      pageNumber: typeof parsed.pageNumber === "number" ? parsed.pageNumber : 1,
      selectedText: typeof parsed.selectedText === "string" ? parsed.selectedText : undefined,
      color: sanitizeAgyColor(parsed.color),
      messages: validMessages,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export type AskAgyBridgeCommand =
  | { type: "upsert"; note: AskAgyNote }
  | { type: "delete"; note: AskAgyNote };

type StoreListener = () => void;
type BridgeListener = (cmd: AskAgyBridgeCommand) => void;

const notesByDoc = new Map<string, Map<string, AskAgyNote>>();
const storeListeners = new Set<StoreListener>();
const bridgeListeners = new Map<string, Set<BridgeListener>>();
let activeDocumentId: string | null = null;
let activeOpenNoteId: string | null = null;
let storeVersion = 0;

function emitStoreChange() {
  storeVersion += 1;
  for (const listener of storeListeners) {
    listener();
  }
}

function dispatchBridgeCommand(documentId: string, cmd: AskAgyBridgeCommand) {
  const listeners = bridgeListeners.get(documentId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(cmd);
  }
}

export function setActiveAskAgyDocumentId(documentId: string | null): void {
  if (activeDocumentId === documentId) return;
  activeDocumentId = documentId;
  emitStoreChange();
}

export function getActiveAskAgyDocumentId(): string | null {
  return activeDocumentId;
}

export function setActiveOpenAskAgyNoteId(noteId: string | null): void {
  if (activeOpenNoteId === noteId) return;
  activeOpenNoteId = noteId;
  emitStoreChange();
}

export function getActiveOpenAskAgyNoteId(): string | null {
  return activeOpenNoteId;
}

export function subscribeAskAgyBridge(
  documentId: string,
  listener: BridgeListener,
): () => void {
  let set = bridgeListeners.get(documentId);
  if (!set) {
    set = new Set();
    bridgeListeners.set(documentId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      bridgeListeners.delete(documentId);
    }
  };
}

function getDocMap(documentId: string): Map<string, AskAgyNote> {
  let map = notesByDoc.get(documentId);
  if (!map) {
    map = new Map();
    notesByDoc.set(documentId, map);
  }
  return map;
}

export function saveAskAgyNote(note: AskAgyNote, syncPdf = true): AskAgyNote {
  const docMap = getDocMap(note.documentId);
  const existing = docMap.get(note.id);
  const merged: AskAgyNote = {
    ...existing,
    ...note,
    annotationIds:
      note.annotationIds.length > 0
        ? note.annotationIds
        : existing?.annotationIds ?? [],
    annotationPages:
      note.annotationPages && Object.keys(note.annotationPages).length > 0
        ? note.annotationPages
        : existing?.annotationPages,
    updatedAt: Date.now(),
  };
  docMap.set(merged.id, merged);
  emitStoreChange();
  if (syncPdf) {
    dispatchBridgeCommand(merged.documentId, { type: "upsert", note: merged });
  }
  return merged;
}

export function setAskAgyNoteAnnotationIds(
  documentId: string,
  noteId: string,
  annotationIds: string[],
  annotationPages?: Record<string, number>,
): void {
  const existing = notesByDoc.get(documentId)?.get(noteId);
  if (!existing) return;
  notesByDoc.get(documentId)?.set(noteId, {
    ...existing,
    annotationIds,
    annotationPages: annotationPages ?? existing.annotationPages,
  });
  emitStoreChange();
}

export function deleteAskAgyNote(
  documentId: string,
  noteId: string,
  syncPdf = true,
): void {
  const docMap = notesByDoc.get(documentId);
  const existing = docMap?.get(noteId);
  if (!existing) return;
  docMap?.delete(noteId);
  if (activeOpenNoteId === noteId) {
    activeOpenNoteId = null;
  }
  emitStoreChange();
  if (syncPdf) {
    dispatchBridgeCommand(documentId, { type: "delete", note: existing });
  }
}

export function getAskAgyNote(
  documentId: string | null,
  noteId: string,
): AskAgyNote | undefined {
  if (!documentId) return undefined;
  return notesByDoc.get(documentId)?.get(noteId);
}

export function getSlideNotesForPage(
  documentId: string | null,
  pageIndex: number,
): AskAgyNote[] {
  if (!documentId) return [];
  const docMap = notesByDoc.get(documentId);
  if (!docMap) return [];
  const result: AskAgyNote[] = [];
  for (const note of docMap.values()) {
    if (note.mode === "slide" && note.pageIndex === pageIndex) {
      result.push(note);
    }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export function hydrateAskAgyNoteFromPdf(
  documentId: string,
  annotationId: string,
  contents: string,
  fallbackColor?: string,
  pageIndex?: number,
): AskAgyNote | null {
  const parsed = parseAgyNote(contents);
  if (!parsed) return null;
  const docMap = getDocMap(documentId);
  const existing = docMap.get(parsed.id);
  const annotationIds = existing
    ? Array.from(new Set([...existing.annotationIds, annotationId]))
    : [annotationId];
  const resolvedPage =
    typeof pageIndex === "number"
      ? pageIndex
      : existing?.annotationPages?.[annotationId] ?? parsed.pageIndex;
  const annotationPages: Record<string, number> = {
    ...(existing?.annotationPages ?? {}),
    [annotationId]: resolvedPage,
  };

  const hydrated: AskAgyNote = {
    id: parsed.id,
    documentId,
    conversationId: parsed.conversationId ?? existing?.conversationId,
    mode: parsed.mode,
    pageIndex: parsed.pageIndex,
    pageNumber: parsed.pageNumber,
    selectedText: parsed.selectedText,
    color: parsed.color || fallbackColor || AGY_DEFAULT_SQUIGGLY_COLOR,
    messages: parsed.messages,
    annotationIds,
    annotationPages,
    updatedAt: parsed.updatedAt,
  };
  docMap.set(hydrated.id, hydrated);
  emitStoreChange();
  return hydrated;
}

function subscribeStore(listener: StoreListener): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export type AskAgySlideCapturer = (pageIndex: number) => Promise<string | null>;

const slideCapturers = new Map<string, AskAgySlideCapturer>();

export function registerAskAgySlideCapturer(
  documentId: string,
  capturer: AskAgySlideCapturer,
): () => void {
  slideCapturers.set(documentId, capturer);
  return () => {
    if (slideCapturers.get(documentId) === capturer) {
      slideCapturers.delete(documentId);
    }
  };
}

export async function captureAskAgySlidePng(
  documentId: string | null,
  pageIndex: number,
): Promise<string | null> {
  if (!documentId) return null;
  const capturer = slideCapturers.get(documentId);
  if (!capturer) return null;
  return capturer(pageIndex);
}

export function useAskAgyStoreVersion(): number {
  return useSyncExternalStore(
    subscribeStore,
    () => storeVersion,
    () => 0,
  );
}
