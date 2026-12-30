import type { SpreadMode } from "@embedpdf/plugin-spread/react";
import type { ZoomLevel } from "@embedpdf/plugin-zoom/react";

export interface SavedTabPosition {
  page: number;
  offsetPx: number | null;
  offsetFraction: number | null;
  pageHeight: number | null;
  zoom: ZoomLevel | null;
  spread: SpreadMode | null;
  rotation: number | null;
}

const MAX_ENTRIES = 100;
const positions = new Map<string, SavedTabPosition>();

export function getSavedTabPosition(rootId: string): SavedTabPosition | null {
  return positions.get(rootId) ?? null;
}

export function saveTabPosition(
  rootId: string,
  position: SavedTabPosition,
): void {
  if (positions.has(rootId)) {
    positions.delete(rootId);
  } else if (positions.size >= MAX_ENTRIES) {
    const oldest = positions.keys().next().value;
    if (oldest !== undefined) positions.delete(oldest);
  }
  positions.set(rootId, position);
}

export function deleteSavedTabPosition(rootId: string): void {
  positions.delete(rootId);
}
