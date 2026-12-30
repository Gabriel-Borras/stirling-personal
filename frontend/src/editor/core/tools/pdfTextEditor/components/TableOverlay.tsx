import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Tooltip } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { Icon } from "@editor/ui/Icon";
import type { DisplayTransform } from "@editor/tools/pdfTextEditor/model/DisplayTransform";
import type {
  PageRect,
  PageSnapshot,
  RGBA,
  TableCellStyle,
  TableSnapshot,
} from "@editor/tools/pdfTextEditor/types";
import type { EditorStore } from "@editor/tools/pdfTextEditor/store/EditorStore";
import { overlaps } from "@editor/tools/pdfTextEditor/util/tableAdoption";
import { detectTables } from "@editor/tools/pdfTextEditor/util/tableDetection";
import { ModifyTableCommand } from "@editor/tools/pdfTextEditor/commands/ModifyTableCommand";
import { FillTableCellCommand } from "@editor/tools/pdfTextEditor/commands/FillTableCellCommand";
import { cellTextDrawable } from "@editor/tools/pdfTextEditor/commands/tableHelpers";
import { alert } from "@editor/components/toast";
import type { TableResize } from "@editor/tools/pdfTextEditor/commands/ResizeTableCommand";
import { ResizeTableCommand } from "@editor/tools/pdfTextEditor/commands/ResizeTableCommand";
import { MaterialiseTableCommand } from "@editor/tools/pdfTextEditor/commands/MaterialiseTableCommand";
import { CompositeCommand } from "@editor/tools/pdfTextEditor/commands/CompositeCommand";
import type { Command } from "@editor/tools/pdfTextEditor/commands/Command";
import {
  pageCanvas,
  sampleTableColors,
} from "@editor/tools/pdfTextEditor/util/scanSampling";
import { MIN_TRACK } from "@editor/tools/pdfTextEditor/util/tableGeometry";
import "@editor/tools/pdfTextEditor/components/TableOverlay.css";

// Edge handles live wholly OUTSIDE the grid, in a margin strip below it
// (columns) or left of it (rows), the way a spreadsheet puts them in its
// headers. A handle laid over the grid covers the cells and swallows the clicks
// that open one for typing.
/** Depth of the margin strip the handles occupy, in CSS px. */
const MARGIN = 12;
/** Grab length of an edge handle along the edge it moves. */
const GRAB = 13;

/** Selection accent, matching the image handle's outline. */
const ACCENT = "var(--c-accent-fg)";
const OUTLINE =
  "1px dotted color-mix(in srgb, var(--c-accent-fg) 45%, transparent)";
const GRID_LINE =
  "1px solid color-mix(in srgb, var(--c-accent-fg) 25%, transparent)";
/** Reach around the table and its chip that still counts as over them, so crossing the gap between the two does not flicker the chip. */
const HOVER_SLACK = 6;
/** Gap between the table edge (or its handle strip) and the editing toolbar. */
const TOOLBAR_GAP = 6;
/** Step size in PDF points for toolbar column/row size buttons. */
const TRACK_STEP_PT = 10;
/** Max grab thickness along column/row dividers inside the grid, in CSS px. */
const DIVIDER_GRAB = 8;
/** Minimum adjacent track size (CSS px) to expose an inside-grid divider strip. */
const DIVIDER_INSIDE_MIN_PX = 20;

// The controls sit over page content, so they need to read as a floating
// toolbar rather than as loose buttons tangled in the text behind them.
const toolbarStyle: React.CSSProperties = {
  position: "absolute",
  display: "flex",
  alignItems: "center",
  gap: 2,
  padding: 2,
  background: "var(--c-surface)",
  border: "1px solid var(--c-border)",
  borderRadius: 6,
  boxShadow: "0 1px 4px rgba(0,0,0,0.18)",
  pointerEvents: "auto",
  zIndex: 30,
  whiteSpace: "nowrap",
};

interface TableOverlayProps {
  page: PageSnapshot;
  transform: DisplayTransform;
  scale: number;
  store: EditorStore;
  /** A recognized table shows its affordances while any of its text is selected. */
  selectedRunIds?: readonly string[];
}

interface CssRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

// Map a PDF-space rect (y-up, origin bottom-left) to CSS px, honouring the
// page's display transform (matches ImageHandle's projection).
function rectToCss(
  rect: PageRect,
  transform: DisplayTransform,
  scale: number,
  pageHeight: number,
): CssRect {
  const corners = [
    transform.apply(rect.x, rect.y),
    transform.apply(rect.x + rect.width, rect.y),
    transform.apply(rect.x, rect.y + rect.height),
    transform.apply(rect.x + rect.width, rect.y + rect.height),
  ];
  const minX = Math.min(...corners.map((c) => c.x));
  const maxX = Math.max(...corners.map((c) => c.x));
  const minY = Math.min(...corners.map((c) => c.y));
  const maxY = Math.max(...corners.map((c) => c.y));
  return {
    left: minX * scale,
    top: (pageHeight - maxY) * scale,
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
  };
}

/** Draws recognized + inserted tables and their editing affordances. */
export function TableOverlay({
  page,
  transform,
  scale,
  store,
  selectedRunIds = [],
}: TableOverlayProps) {
  const detected = useMemo(
    () => detectTables(page.runs, page.pageIndex, {}, page.rules ?? []),
    [page.runs, page.pageIndex, page.rules],
  );
  const synthetic = page.tables ?? [];
  // A detected table that overlaps an inserted one is the inserted one's own
  // cells being re-recognized - drop it so we don't draw two grids.
  const detectedFiltered = detected.filter(
    (d) => !synthetic.some((s) => overlaps(d.bounds, s.bounds)),
  );

  if (detectedFiltered.length === 0 && synthetic.length === 0) return null;

  return (
    <>
      {detectedFiltered.map((table) => (
        <RecognizedTable
          key={table.id}
          table={table}
          page={page}
          transform={transform}
          scale={scale}
          store={store}
          selected={table.cells.some((c) =>
            c.runIds.some((id) => selectedRunIds.includes(id)),
          )}
        />
      ))}
      {synthetic.map((table) => (
        <EditableTable
          key={table.id}
          table={table}
          page={page}
          transform={transform}
          scale={scale}
          store={store}
        />
      ))}
    </>
  );
}

// The style a cell will be written in, mirroring TableModel.styleFor for the
// snapshot the overlay renders from.
function styleForCell(
  table: TableSnapshot,
  row: number,
  col: number,
): TableCellStyle {
  const column = table.columnStyles[col] ?? null;
  if (row === 0 && table.headerStyle) {
    return { ...table.headerStyle, align: column?.align ?? "left" };
  }
  return (
    column ?? {
      family: "Helvetica",
      fontSize: 11,
      fill: { r: 0, g: 0, b: 0, a: 255 },
      align: "left",
      sourceFontId: "base14:Helvetica",
    }
  );
}

// Base-14 PostScript names map onto the browser's generic families closely
// enough for a faithful preview.
function cssFontFamily(family: string): string {
  if (/^Times/i.test(family)) return "Times New Roman, Times, serif";
  if (/^Courier/i.test(family)) return "Courier New, Courier, monospace";
  return "Helvetica, Arial, sans-serif";
}

function cssColour(fill: RGBA): string {
  return `rgba(${fill.r}, ${fill.g}, ${fill.b}, ${fill.a / 255})`;
}

function justifyFor(align: TableCellStyle["align"]): string {
  if (align === "right") return "flex-end";
  if (align === "center") return "center";
  return "flex-start";
}

// A grid recognized from ordinary text. The page is the user's document, so
// nothing is drawn over it until the pointer is over the table or its text is
// selected; the chip stays focusable while hidden and shows on keyboard focus.
// Structural edits need the tracked geometry that only inserted tables carry.
function RecognizedTable({
  table,
  page,
  transform,
  scale,
  store,
  selected,
}: {
  table: TableSnapshot;
  page: PageSnapshot;
  transform: DisplayTransform;
  scale: number;
  store: EditorStore;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const box = rectToCss(table.bounds, transform, scale, page.height);
  const runIds = table.cells.flatMap((c) => c.runIds);
  const ref = useRef<HTMLDivElement | null>(null);
  const chipRef = useRef<HTMLDivElement | null>(null);
  const hovered = usePointerOver(ref, chipRef);
  const shown = hovered || selected;

  return (
    <div
      ref={ref}
      data-testid={`pdf-editor-recognized-table-${table.id}`}
      data-shown={shown}
      style={{
        position: "absolute",
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        border: shown ? OUTLINE : "1px solid transparent",
        borderRadius: 2,
        pointerEvents: "none",
        boxSizing: "border-box",
      }}
    >
      <div
        ref={chipRef}
        className="pdf-editor-table-chip"
        data-shown={shown}
        data-testid={`pdf-editor-recognized-table-chip-${table.id}`}
      >
        <Tooltip
          label={t(
            "pdfTextEditor.table.editHint",
            "Edit as a table - type in cells, add or remove rows and columns",
          )}
        >
          <button
            type="button"
            onClick={() => store.adoptTable(table)}
            data-testid={`pdf-editor-recognized-table-edit-${table.id}`}
          >
            <Icon name="table" size={13} />
            {t("pdfTextEditor.table.editTable", "Edit table")}
          </button>
        </Tooltip>
        <span className="pdf-editor-table-chip-divider" />
        <Tooltip
          label={t(
            "pdfTextEditor.table.recognizedHint",
            "Recognized table - click to select all its text",
          )}
        >
          <button
            type="button"
            onClick={() => store.selection.selectMany(runIds)}
            data-testid={`pdf-editor-recognized-table-select-${table.id}`}
          >
            {table.rows}×{table.cols}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

// Whether the pointer is over `target` or `extra`, read from the document: the
// run overlays above the table and the page canvas below it take the pointer,
// so the table's own box (pointer-events: none) never sees it.
function usePointerOver(
  target: React.RefObject<HTMLElement | null>,
  extra: React.RefObject<HTMLElement | null>,
): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const doc = target.current?.ownerDocument;
    if (!doc) return;
    const inside = (el: HTMLElement | null, x: number, y: number) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return (
        x >= r.left - HOVER_SLACK &&
        x <= r.right + HOVER_SLACK &&
        y >= r.top - HOVER_SLACK &&
        y <= r.bottom + HOVER_SLACK
      );
    };
    const onMove = (e: MouseEvent) =>
      setOver(
        inside(target.current, e.clientX, e.clientY) ||
          inside(extra.current, e.clientX, e.clientY),
      );
    const onLeave = () => setOver(false);
    doc.addEventListener("pointermove", onMove, { passive: true });
    doc.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      doc.removeEventListener("pointermove", onMove);
      doc.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, [target, extra]);
  return over;
}

// Internal separators for a table, positioned relative to the outer box.
function gridLines(table: TableSnapshot, box: CssRect) {
  const w = table.bounds.width;
  const h = table.bounds.height;
  if (w <= 0 || h <= 0) return null;
  const lines: React.ReactNode[] = [];
  for (let i = 1; i < table.cols; i++) {
    const fx = (table.colEdges[i] - table.bounds.x) / w;
    lines.push(
      <div
        key={`v${i}`}
        style={{
          position: "absolute",
          left: fx * box.width,
          top: 0,
          bottom: 0,
          borderLeft: GRID_LINE,
        }}
      />,
    );
  }
  for (let i = 1; i < table.rows; i++) {
    // rowEdges descend in y; top of the box is rowEdges[0].
    const fy = (table.rowEdges[0] - table.rowEdges[i]) / h;
    lines.push(
      <div
        key={`h${i}`}
        style={{
          position: "absolute",
          top: fy * box.height,
          left: 0,
          right: 0,
          borderTop: GRID_LINE,
        }}
      />,
    );
  }
  return lines;
}

function centredIn(r: PageRect, bounds: PageRect): boolean {
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  return (
    x >= bounds.x &&
    x <= bounds.x + bounds.width &&
    y >= bounds.y &&
    y <= bounds.y + bounds.height
  );
}

type ToolbarPlacement = "above" | "below";

// Above the table unless that covers text or leaves the page, then below its
// handle strip, each tried at the left edge and then the right; where every
// spot covers something, above at the left if it stays on the page.
function placeToolbar(
  box: CssRect,
  toolbar: { width: number; height: number },
  blockers: readonly CssRect[],
  pageHeightPx: number,
): { placement: ToolbarPlacement; top: number; left: number } {
  const above = box.top - toolbar.height - TOOLBAR_GAP;
  const below = box.top + box.height + MARGIN + TOOLBAR_GAP;
  const lefts = [box.left - 1, box.left + box.width + 1 - toolbar.width];
  const clear = (top: number, left: number) =>
    !blockers.some(
      (r) =>
        r.left < left + toolbar.width &&
        r.left + r.width > left &&
        r.top < top + toolbar.height &&
        r.top + r.height > top,
    );
  const aboveFits = above >= 0;
  const belowFits = below + toolbar.height <= pageHeightPx;
  const spots: Array<{ placement: ToolbarPlacement; top: number }> = [];
  if (aboveFits) spots.push({ placement: "above", top: above });
  if (belowFits) spots.push({ placement: "below", top: below });
  for (const spot of spots)
    for (const left of lefts)
      if (clear(spot.top, left)) return { ...spot, left };
  return aboveFits || !belowFits
    ? { placement: "above", top: above, left: lefts[0] }
    : { placement: "below", top: below, left: lefts[0] };
}

// An inserted table with tracked geometry: supports add/remove row & column and
// click-to-type empty cells.
function EditableTable({
  table,
  page,
  transform,
  scale,
  store,
}: {
  table: TableSnapshot;
  page: PageSnapshot;
  transform: DisplayTransform;
  scale: number;
  store: EditorStore;
}) {
  const { t } = useTranslation();
  const box = rectToCss(table.bounds, transform, scale, page.height);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const [sizeEditor, setSizeEditor] = useState<"col" | "row" | null>(null);

  // Client-space pointer delta -> raw-PDF delta. invert() is affine, so the
  // translation cancels and the handler needs no container origin.
  const toPdfDelta = (dx: number, dy: number) => {
    const o = transform.invert(0, 0);
    const p = transform.invert(dx / scale, -dy / scale);
    return { x: p.x - o.x, y: p.y - o.y };
  };

  // A scanned table is a picture with invisible OCR text over it, so a
  // structural edit moves text nobody can see and the page looks unchanged.
  // Rebuild it as real objects first, in the SAME undo step, so one press of
  // undo puts the scan back rather than stranding a half-built table.
  const mutate = (cmd: Command): void => {
    if (!table.scanned || table.ruled) {
      store.dispatch(cmd);
      return;
    }
    const canvas = pageCanvas(page.pageIndex);
    const colors = canvas ? sampleTableColors(canvas, table, transform) : null;
    store.dispatch(
      new CompositeCommand([
        new MaterialiseTableCommand({ tableId: table.id, colors }),
        cmd,
      ]),
    );
  };

  const commitDrag = (d: DragState) => {
    const delta = toPdfDelta(d.dx, d.dy);
    let edit: TableResize;
    if (d.kind === "col") {
      if (d.index === 0) {
        edit = { kind: "col-start", x: table.colEdges[0] + delta.x };
      } else {
        const x = table.colEdges[d.index] + delta.x;
        // Alt trades width with the neighbour at a fixed table size; the plain
        // drag resizes just this column and the table grows or shrinks with it.
        edit = d.alt
          ? { kind: "col-edge", index: d.index, x }
          : { kind: "col-size", index: d.index, x };
      }
    } else if (d.kind === "row") {
      if (d.index === 0) {
        edit = { kind: "row-start", y: table.rowEdges[0] + delta.y };
      } else {
        const y = table.rowEdges[d.index] + delta.y;
        edit = d.alt
          ? { kind: "row-edge", index: d.index, y }
          : { kind: "row-size", index: d.index, y };
      }
    } else if (d.kind === "move") {
      edit = { kind: "move", dx: delta.x, dy: delta.y };
    } else {
      edit = {
        kind: "scale",
        width: table.bounds.width + delta.x,
        height: table.bounds.height - delta.y,
      };
    }
    mutate(new ResizeTableCommand({ tableId: table.id, edit }));
  };

  const dragProps = (kind: DragState["kind"], index: number) => ({
    active: drag?.kind === kind && drag.index === index,
    onStart: (x: number, y: number, alt: boolean) => {
      origin.current = { x, y };
      const next: DragState = { kind, index, dx: 0, dy: 0, alt };
      dragRef.current = next;
      setDrag(next);
    },
    onMove: (x: number, y: number) => {
      const start = origin.current;
      if (!start) return;
      const next: DragState = {
        kind,
        index,
        dx: x - start.x,
        dy: y - start.y,
        alt: dragRef.current?.alt ?? false,
      };
      dragRef.current = next;
      setDrag(next);
    },
    onEnd: () => {
      const latest = dragRef.current;
      dragRef.current = null;
      origin.current = null;
      setDrag(null);
      if (latest && (latest.dx !== 0 || latest.dy !== 0)) commitDrag(latest);
    },
  });

  const trackDragPreview = (
    kind: "col" | "row",
    index: number,
    deltaCss: number,
    alt: boolean,
  ) => {
    const sign = kind === "col" ? 1 : -1;
    const v = (kind === "col" ? table.colEdges : table.rowEdges).map(
      (edge) => edge * sign,
    );
    const raw =
      (kind === "col" ? toPdfDelta(deltaCss, 0).x : toPdfDelta(0, deltaCss).y) *
      sign;
    let clamped = raw;
    if (index === 0) {
      clamped = Math.min(raw, v[1] - v[0] - MIN_TRACK);
    } else if (alt && index < v.length - 1) {
      const minDelta = v[index - 1] + MIN_TRACK - v[index];
      const maxDelta = v[index + 1] - MIN_TRACK - v[index];
      clamped = Math.min(Math.max(raw, minDelta), maxDelta);
    } else {
      const minDelta = v[index - 1] + MIN_TRACK - v[index];
      clamped = Math.max(raw, minDelta);
    }
    const offset = raw === 0 ? 0 : deltaCss * (clamped / raw);
    const sizePt =
      index === 0 ? v[1] - (v[0] + clamped) : v[index] + clamped - v[index - 1];
    return { offset, badge: `${Math.round(sizePt)} pt` };
  };

  const setTrackSize = (kind: "col" | "row", index: number, size: number) => {
    mutate(
      new ResizeTableCommand({
        tableId: table.id,
        edit:
          kind === "col"
            ? { kind: "col-width", index, width: size }
            : { kind: "row-height", index, height: size },
      }),
    );
  };

  const equalizeTracks = (kind: "col" | "row") => {
    mutate(
      new ResizeTableCommand({
        tableId: table.id,
        edit: { kind: kind === "col" ? "col-equalize" : "row-equalize" },
      }),
    );
  };

  const modify = (op: "add-row" | "delete-row" | "add-col" | "delete-col") => {
    const index =
      op === "add-row"
        ? table.rows
        : op === "delete-row"
          ? table.rows - 1
          : op === "add-col"
            ? table.cols
            : table.cols - 1;
    if ((op === "delete-row" || op === "delete-col") && index < 1) return;
    mutate(new ModifyTableCommand({ tableId: table.id, op, index }));
  };

  const emptyCells = table.cells.filter((c) => c.runIds.length === 0);

  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [toolbarSize, setToolbarSize] = useState({ width: 260, height: 28 });
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const next = { width: el.offsetWidth, height: el.offsetHeight };
    if (next.width === 0 || next.height === 0) return;
    setToolbarSize((prev) =>
      prev.width === next.width && prev.height === next.height ? prev : next,
    );
  });
  const ownRuns = new Set(table.cells.flatMap((c) => c.runIds));
  const blockers = page.runs
    .filter((r) => !ownRuns.has(r.id) && !centredIn(r.bounds, table.bounds))
    .map((r) => rectToCss(r.bounds, transform, scale, page.height));
  const toolbarAt = placeToolbar(
    box,
    toolbarSize,
    blockers,
    page.height * scale,
  );

  useEffect(() => {
    if (!sizeEditor) return;
    const onPointerDown = (e: PointerEvent) => {
      if (toolbarRef.current?.contains(e.target as Node)) return;
      setSizeEditor(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSizeEditor(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [sizeEditor]);

  const minScaleW = Math.max(10, MIN_TRACK * table.cols * scale);
  const minScaleH = Math.max(10, MIN_TRACK * table.rows * scale);
  const scalePreviewW =
    drag?.kind === "scale"
      ? Math.max(minScaleW, box.width + drag.dx)
      : box.width;
  const scalePreviewH =
    drag?.kind === "scale"
      ? Math.max(minScaleH, box.height + drag.dy)
      : box.height;

  return (
    <>
      <div
        data-testid={`pdf-editor-table-${table.id}`}
        style={{
          position: "absolute",
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
          pointerEvents: "none",
          boxSizing: "border-box",
          // Outline what is being edited, but only draw cell separators the
          // page does not already draw - dashes on top of printed rules are
          // just fuzz over lines the reader can already see.
          border: OUTLINE,
        }}
      >
        {!table.ruled && !table.pageRuled && gridLines(table, box)}
        {emptyCells.map((cell) => {
          const cell01 = rectToCss(cell.rect, transform, scale, page.height);
          const style = styleForCell(table, cell.row, cell.col);
          return (
            <div
              key={`c${cell.row}-${cell.col}`}
              data-testid={`pdf-editor-table-cell-${table.id}-${cell.row}-${cell.col}`}
              contentEditable
              suppressContentEditableWarning
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  (e.target as HTMLElement).blur();
                }
              }}
              onBlur={(e) => {
                const input = e.currentTarget;
                const text = input.textContent?.trim() ?? "";
                if (!text) return;
                const cmd = cellTextDrawable(text)
                  ? new FillTableCellCommand({
                      tableId: table.id,
                      row: cell.row,
                      col: cell.col,
                      text,
                    })
                  : null;
                if (cmd) mutate(cmd);
                if (!cmd?.insertedRunId) {
                  alert({
                    alertType: "warning",
                    title: t(
                      "pdfTextEditor.table.cellNoGlyphs",
                      "This text has characters the table's fonts can't draw. Change or remove them to fill the cell.",
                    ),
                    expandable: false,
                  });
                  return;
                }
                input.textContent = "";
                store.selection.selectOne(cmd.insertedRunId);
              }}
              style={{
                position: "absolute",
                left: cell01.left - box.left,
                top: cell01.top - box.top,
                width: cell01.width,
                height: cell01.height,
                boxSizing: "border-box",
                padding: 2,
                // Type in the style the cell will actually be written in, so
                // what you see while typing is what the PDF ends up with.
                display: "flex",
                alignItems: "center",
                justifyContent: justifyFor(style.align),
                textAlign: style.align,
                fontFamily: cssFontFamily(style.family),
                fontWeight: /bold/i.test(style.family) ? 700 : 400,
                fontStyle: /italic|oblique/i.test(style.family)
                  ? "italic"
                  : "normal",
                fontSize: Math.max(8, style.fontSize * scale),
                color: cssColour(style.fill),
                outline: "none",
                cursor: "text",
                pointerEvents: "auto",
              }}
            />
          );
        })}

        {table.bounds.width > 0 &&
          Array.from({ length: table.cols + 1 }, (_, i) => i).map((i) => {
            const fx =
              (table.colEdges[i] - table.bounds.x) / table.bounds.width;
            const leftPx =
              i > 0
                ? ((table.colEdges[i] - table.colEdges[i - 1]) /
                    table.bounds.width) *
                  box.width
                : Infinity;
            const rightPx =
              i < table.cols
                ? ((table.colEdges[i + 1] - table.colEdges[i]) /
                    table.bounds.width) *
                  box.width
                : Infinity;
            const minColPx = Math.min(leftPx, rightPx);
            const spanInside = minColPx >= DIVIDER_INSIDE_MIN_PX;
            const grabW = spanInside
              ? Math.max(4, Math.min(DIVIDER_GRAB, Math.floor(minColPx / 2)))
              : Math.max(6, Math.min(GRAB, Math.floor(minColPx)));
            const d = dragProps("col", i);
            const preview =
              d.active && drag
                ? trackDragPreview("col", i, drag.dx, drag.alt)
                : { offset: 0, badge: null };
            return (
              <DragArea
                key={`ch${i}`}
                testid={`pdf-editor-table-col-handle-${table.id}-${i}`}
                label={
                  i === 0
                    ? t(
                        "pdfTextEditor.table.resizeFirstColumn",
                        "Drag to resize first column",
                      )
                    : t(
                        "pdfTextEditor.table.resizeColumn",
                        "Drag to resize this column (Alt: share with the next)",
                      )
                }
                cursor="col-resize"
                orientation="vertical"
                fullGuide={spanInside}
                offset={preview.offset}
                badge={preview.badge}
                guide={box.height}
                grabSize={grabW}
                style={{
                  left: fx * box.width - grabW / 2,
                  top: spanInside ? 0 : box.height,
                  width: grabW,
                  height: spanInside ? box.height + MARGIN : MARGIN,
                }}
                {...d}
              />
            );
          })}

        {table.bounds.height > 0 &&
          Array.from({ length: table.rows + 1 }, (_, i) => i).map((i) => {
            const fy =
              (table.rowEdges[0] - table.rowEdges[i]) / table.bounds.height;
            const abovePx =
              i > 0
                ? ((table.rowEdges[i - 1] - table.rowEdges[i]) /
                    table.bounds.height) *
                  box.height
                : Infinity;
            const belowPx =
              i < table.rows
                ? ((table.rowEdges[i] - table.rowEdges[i + 1]) /
                    table.bounds.height) *
                  box.height
                : Infinity;
            const minRowPx = Math.min(abovePx, belowPx);
            const spanInside = minRowPx >= DIVIDER_INSIDE_MIN_PX;
            const grabH = spanInside
              ? Math.max(4, Math.min(DIVIDER_GRAB, Math.floor(minRowPx / 2)))
              : Math.max(6, Math.min(GRAB, Math.floor(minRowPx)));
            const d = dragProps("row", i);
            const preview =
              d.active && drag
                ? trackDragPreview("row", i, drag.dy, drag.alt)
                : { offset: 0, badge: null };
            return (
              <DragArea
                key={`rh${i}`}
                testid={`pdf-editor-table-row-handle-${table.id}-${i}`}
                label={
                  i === 0
                    ? t(
                        "pdfTextEditor.table.resizeFirstRow",
                        "Drag to resize first row",
                      )
                    : t(
                        "pdfTextEditor.table.resizeRow",
                        "Drag to resize this row (Alt: share with the next)",
                      )
                }
                cursor="row-resize"
                orientation="horizontal"
                fullGuide={spanInside}
                offset={preview.offset}
                badge={preview.badge}
                guide={box.width}
                grabSize={grabH}
                style={{
                  top: fy * box.height - grabH / 2,
                  left: -MARGIN,
                  width: spanInside ? box.width + MARGIN : MARGIN,
                  height: grabH,
                }}
                {...d}
              />
            );
          })}

        {drag?.kind === "move" && (
          <div
            style={{
              position: "absolute",
              left: drag.dx,
              top: drag.dy,
              width: box.width,
              height: box.height,
              border: `1px dashed ${ACCENT}`,
              pointerEvents: "none",
            }}
          />
        )}

        <DragArea
          testid={`pdf-editor-table-scale-handle-${table.id}`}
          label={t(
            "pdfTextEditor.table.resizeTable",
            "Drag to resize the whole table",
          )}
          cursor="nwse-resize"
          orientation="grip"
          offset={0}
          guide={0}
          style={{
            left: scalePreviewW + MARGIN,
            top: scalePreviewH + MARGIN,
            width: 11,
            height: 11,
          }}
          {...dragProps("scale", 0)}
        />

        {drag?.kind === "scale" && (
          <div
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: scalePreviewW,
              height: scalePreviewH,
              border: `1px dashed ${ACCENT}`,
              pointerEvents: "none",
            }}
          />
        )}
      </div>
      <div
        ref={toolbarRef}
        style={{ ...toolbarStyle, left: toolbarAt.left, top: toolbarAt.top }}
        data-testid={`pdf-editor-table-controls-${table.id}`}
        data-placement={toolbarAt.placement}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <DragArea
          testid={`pdf-editor-table-move-handle-${table.id}`}
          label={t(
            "pdfTextEditor.table.moveTable",
            "Drag to move the whole table",
          )}
          cursor="move"
          orientation="grip"
          offset={0}
          guide={0}
          style={{ position: "relative", zIndex: "auto" }}
          content={
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 2,
                padding: "2px 6px",
                fontSize: 11,
                lineHeight: "18px",
                color: "var(--c-text)",
              }}
            >
              <Icon name="move" size={13} />
              {t("pdfTextEditor.table.move", "Move")}
            </span>
          }
          {...dragProps("move", 0)}
        />
        <TableControl
          label={t("pdfTextEditor.table.addRow", "Add row")}
          testid={`pdf-editor-table-add-row-${table.id}`}
          icon={<Icon name="plus" size={13} />}
          text={t("pdfTextEditor.table.row", "Row")}
          onClick={() => modify("add-row")}
        />
        <TableControl
          label={t("pdfTextEditor.table.deleteRow", "Delete row")}
          testid={`pdf-editor-table-del-row-${table.id}`}
          icon={<Icon name="minus" size={13} />}
          text={t("pdfTextEditor.table.row", "Row")}
          disabled={table.rows < 2}
          onClick={() => modify("delete-row")}
        />
        <TableControl
          label={t("pdfTextEditor.table.addColumn", "Add column")}
          testid={`pdf-editor-table-add-col-${table.id}`}
          icon={<Icon name="plus" size={13} />}
          text={t("pdfTextEditor.table.column", "Col")}
          onClick={() => modify("add-col")}
        />
        <TableControl
          label={t("pdfTextEditor.table.deleteColumn", "Delete column")}
          testid={`pdf-editor-table-del-col-${table.id}`}
          icon={<Icon name="minus" size={13} />}
          text={t("pdfTextEditor.table.column", "Col")}
          disabled={table.cols < 2}
          onClick={() => modify("delete-col")}
        />
        <TableControl
          label={t("pdfTextEditor.table.columnSizesHint", "Edit column widths")}
          testid={`pdf-editor-table-col-sizes-toggle-${table.id}`}
          icon={<Icon name="sliders-horizontal" size={13} />}
          text={t("pdfTextEditor.table.columnSizes", "Width")}
          active={sizeEditor === "col"}
          onClick={() => setSizeEditor((cur) => (cur === "col" ? null : "col"))}
        />
        <TableControl
          label={t("pdfTextEditor.table.rowSizesHint", "Edit row heights")}
          testid={`pdf-editor-table-row-sizes-toggle-${table.id}`}
          icon={<Icon name="arrow-up-down" size={13} />}
          text={t("pdfTextEditor.table.rowSizes", "Height")}
          active={sizeEditor === "row"}
          onClick={() => setSizeEditor((cur) => (cur === "row" ? null : "row"))}
        />
        {table.adopted && (
          <TableControl
            label={t(
              "pdfTextEditor.table.doneHint",
              "Stop editing this as a table",
            )}
            testid={`pdf-editor-table-done-${table.id}`}
            icon={<Icon name="check" size={13} />}
            text={t("pdfTextEditor.table.done", "Done")}
            onClick={() => store.releaseTable(page.pageIndex, table.id)}
          />
        )}
        {sizeEditor && (
          <TrackSizePopover
            key={sizeEditor}
            kind={sizeEditor}
            table={table}
            placement={toolbarAt.placement}
            onSetSize={(index, size) => setTrackSize(sizeEditor, index, size)}
            onEqualize={() => equalizeTracks(sizeEditor)}
          />
        )}
      </div>
    </>
  );
}

function TableControl({
  label,
  testid,
  icon,
  text,
  disabled,
  active,
  onClick,
}: {
  label: string;
  testid: string;
  icon: React.ReactNode;
  text: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={active}
        onClick={onClick}
        data-testid={testid}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 2,
          padding: "2px 6px",
          fontSize: 11,
          lineHeight: "18px",
          color: disabled ? "var(--c-text-muted)" : "var(--c-text)",
          background: active ? "var(--c-hover)" : "transparent",
          border: "none",
          borderRadius: 4,
          cursor: disabled ? "default" : "pointer",
        }}
      >
        {icon}
        {text}
      </button>
    </Tooltip>
  );
}

function TrackSizePopover({
  kind,
  table,
  placement,
  onSetSize,
  onEqualize,
}: {
  kind: "col" | "row";
  table: TableSnapshot;
  placement: ToolbarPlacement;
  onSetSize: (index: number, size: number) => void;
  onEqualize: () => void;
}) {
  const { t } = useTranslation();
  const isCol = kind === "col";
  const count = isCol ? table.cols : table.rows;
  const sizes = Array.from({ length: count }, (_, i) =>
    isCol
      ? table.colEdges[i + 1] - table.colEdges[i]
      : table.rowEdges[i] - table.rowEdges[i + 1],
  );
  const [drafts, setDrafts] = useState<string[]>(() =>
    sizes.map((s) => String(Math.round(s))),
  );
  const signature = `${kind}:${sizes.map((s) => Math.round(s * 10)).join(",")}`;

  useEffect(() => {
    setDrafts(sizes.map((s) => String(Math.round(s))));
  }, [signature]);

  const commitDraft = (index: number) => {
    const parsed = Number(drafts[index]);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDrafts((prev) => {
        const next = [...prev];
        next[index] = String(Math.round(sizes[index]));
        return next;
      });
      return;
    }
    const clamped = Math.max(MIN_TRACK, parsed);
    if (Math.abs(clamped - sizes[index]) >= 0.5) {
      onSetSize(index, clamped);
    } else {
      setDrafts((prev) => {
        const next = [...prev];
        next[index] = String(Math.round(sizes[index]));
        return next;
      });
    }
  };

  const posStyle: React.CSSProperties =
    placement === "above"
      ? { top: "calc(100% + 4px)" }
      : { bottom: "calc(100% + 4px)" };

  const prefix = isCol
    ? t("pdfTextEditor.table.columnShort", "C")
    : t("pdfTextEditor.table.rowShort", "R");
  const title = isCol
    ? t("pdfTextEditor.table.columnWidthsTitle", "Column widths (pt)")
    : t("pdfTextEditor.table.rowHeightsTitle", "Row heights (pt)");
  const decLabel = isCol
    ? t("pdfTextEditor.table.decreaseColumnWidth", "Decrease column width")
    : t("pdfTextEditor.table.decreaseRowHeight", "Decrease row height");
  const incLabel = isCol
    ? t("pdfTextEditor.table.increaseColumnWidth", "Increase column width")
    : t("pdfTextEditor.table.increaseRowHeight", "Increase row height");
  const eqLabel = isCol
    ? t("pdfTextEditor.table.equalizeColumns", "Equalize")
    : t("pdfTextEditor.table.equalizeRows", "Equalize");
  const eqHint = isCol
    ? t(
        "pdfTextEditor.table.equalizeColumnsHint",
        "Make all columns the same width",
      )
    : t(
        "pdfTextEditor.table.equalizeRowsHint",
        "Make all rows the same height",
      );

  return (
    <div
      className="pdf-editor-table-col-popover"
      style={posStyle}
      data-testid={`pdf-editor-table-${kind}-sizes-${table.id}`}
    >
      <div className="pdf-editor-table-col-popover-header">
        <span>{title}</span>
        {count > 1 && (
          <Tooltip label={eqHint}>
            <button
              type="button"
              className="pdf-editor-table-col-equalize"
              data-testid={`pdf-editor-table-${kind}-equalize-${table.id}`}
              onClick={onEqualize}
            >
              {eqLabel}
            </button>
          </Tooltip>
        )}
      </div>
      {sizes.map((s, i) => (
        <div key={i} className="pdf-editor-table-col-row">
          <span className="pdf-editor-table-col-label">
            {prefix}
            {i + 1}
          </span>
          <div className="pdf-editor-table-col-stepper">
            <button
              type="button"
              className="pdf-editor-table-col-btn"
              title={decLabel}
              aria-label={`${decLabel} ${prefix}${i + 1}`}
              disabled={s <= MIN_TRACK + 0.05}
              data-testid={`pdf-editor-table-${kind}-dec-${table.id}-${i}`}
              onClick={() =>
                onSetSize(i, Math.max(MIN_TRACK, Math.round(s) - TRACK_STEP_PT))
              }
            >
              <Icon name="minus" size={11} />
            </button>
            <input
              type="number"
              min={MIN_TRACK}
              step={1}
              className="pdf-editor-table-col-input"
              aria-label={`${prefix}${i + 1} pt`}
              data-testid={`pdf-editor-table-${kind}-input-${table.id}-${i}`}
              value={drafts[i] ?? String(Math.round(s))}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDrafts((prev) => {
                  const next = [...prev];
                  next[i] = value;
                  return next;
                });
              }}
              onBlur={() => commitDraft(i)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitDraft(i);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setDrafts((prev) => {
                    const next = [...prev];
                    next[i] = String(Math.round(s));
                    return next;
                  });
                  e.currentTarget.blur();
                }
              }}
            />
            <span className="pdf-editor-table-col-unit">pt</span>
            <button
              type="button"
              className="pdf-editor-table-col-btn"
              title={incLabel}
              aria-label={`${incLabel} ${prefix}${i + 1}`}
              data-testid={`pdf-editor-table-${kind}-inc-${table.id}-${i}`}
              onClick={() => onSetSize(i, Math.round(s) + TRACK_STEP_PT)}
            >
              <Icon name="plus" size={11} />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

interface DragState {
  kind: "col" | "row" | "scale" | "move";
  /** Alt held: make the two neighbouring tracks trade instead of resizing one. */
  alt: boolean;
  index: number;
  /** Pointer travel since the press, in CSS px. */
  dx: number;
  dy: number;
}

// Pointer-capturing grab area for one resize gesture. Draws its own indicator
// so an edge that is only a hairline in the PDF still reads as draggable.
function DragArea({
  testid,
  label,
  cursor,
  guide,
  content,
  orientation,
  fullGuide,
  grabSize = GRAB,
  badge,
  offset,
  style,
  active,
  onStart,
  onMove,
  onEnd,
}: {
  testid: string;
  label: string;
  cursor: string;
  /** Length of the alignment guide drawn back across the grid while active. */
  guide: number;
  /** Rendered instead of the grip/tick, for a handle that lives in the bar. */
  content?: React.ReactNode;
  orientation: "vertical" | "horizontal" | "grip";
  /** True when the handle already spans the full grid + margin strip. */
  fullGuide?: boolean;
  grabSize?: number;
  badge?: string | null;
  offset: number;
  style: React.CSSProperties;
  active: boolean;
  onStart: (x: number, y: number, alt: boolean) => void;
  onMove: (x: number, y: number) => void;
  onEnd: () => void;
}) {
  const [hover, setHover] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const onMoveRef = useRef(onMove);
  const onEndRef = useRef(onEnd);
  onMoveRef.current = onMove;
  onEndRef.current = onEnd;

  useEffect(() => () => cleanupRef.current?.(), []);

  const lit = hover || active;
  const shift =
    orientation === "vertical"
      ? `translateX(${offset}px)`
      : `translateY(${offset}px)`;
  const linePos = grabSize / 2 - 1;
  return (
    <div
      data-testid={testid}
      title={label}
      aria-label={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        // The stage clears the selection on any press that reaches it.
        e.stopPropagation();
        cleanupRef.current?.();
        onStart(e.clientX, e.clientY, e.altKey);
        const onWindowMove = (ev: PointerEvent) => {
          onMoveRef.current(ev.clientX, ev.clientY);
        };
        const finish = () => {
          cleanupRef.current?.();
          cleanupRef.current = null;
          onEndRef.current();
        };
        window.addEventListener("pointermove", onWindowMove);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
        window.addEventListener("blur", finish);
        cleanupRef.current = () => {
          window.removeEventListener("pointermove", onWindowMove);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", finish);
          window.removeEventListener("blur", finish);
        };
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        position: "absolute",
        pointerEvents: "auto",
        // Above the page's run overlays, which otherwise swallow the press.
        zIndex: 30,
        cursor,
        touchAction: "none",
        ...style,
      }}
    >
      {content ??
        (orientation === "grip" ? (
          <div
            style={{
              width: "100%",
              height: "100%",
              background: lit
                ? ACCENT
                : "color-mix(in srgb, var(--c-accent-fg) 70%, transparent)",
              border: "1px solid var(--c-surface)",
              borderRadius: 2,
              boxSizing: "border-box",
            }}
          />
        ) : fullGuide ? (
          <>
            <div
              style={{
                position: "absolute",
                ...(orientation === "vertical"
                  ? { left: linePos, bottom: 0, width: 2, height: MARGIN }
                  : { top: linePos, left: 0, width: MARGIN, height: 2 }),
                transform: shift,
                background: ACCENT,
                opacity: lit ? 1 : 0.55,
              }}
            />
            {lit && (
              <div
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  ...(orientation === "vertical"
                    ? { left: linePos, top: 0, width: 2, height: "100%" }
                    : { top: linePos, left: 0, width: "100%", height: 2 }),
                  transform: shift,
                  background: ACCENT,
                }}
              />
            )}
            {active && badge && (
              <div
                className={
                  orientation === "vertical"
                    ? "pdf-editor-table-drag-badge pdf-editor-table-drag-badge-col"
                    : "pdf-editor-table-drag-badge pdf-editor-table-drag-badge-row"
                }
                style={{
                  transform:
                    orientation === "vertical"
                      ? `translateX(calc(-50% + ${offset}px))`
                      : `translateY(calc(-50% + ${offset}px))`,
                }}
              >
                {badge}
              </div>
            )}
          </>
        ) : (
          <>
            <div
              style={{
                position: "absolute",
                ...(orientation === "vertical"
                  ? { left: linePos, top: 0, width: 2, height: "100%" }
                  : { top: linePos, left: 0, height: 2, width: "100%" }),
                transform: shift,
                background: ACCENT,
                opacity: lit ? 1 : 0.5,
              }}
            />
            {lit && (
              <div
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  ...(orientation === "vertical"
                    ? {
                        left: linePos,
                        bottom: "100%",
                        width: 2,
                        height: guide,
                      }
                    : {
                        top: linePos,
                        left: "100%",
                        height: 2,
                        width: guide,
                      }),
                  transform: shift,
                  background: ACCENT,
                }}
              />
            )}
          </>
        ))}
    </div>
  );
}
