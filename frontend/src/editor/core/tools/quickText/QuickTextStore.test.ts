import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickTextStore } from "@editor/tools/quickText/QuickTextStore";
import {
  DEFAULT_FONT_SIZE_PT,
  FONT_SIZE_STEP_PT,
  MAX_FONT_SIZE_PT,
  MIN_FONT_SIZE_PT,
} from "@editor/tools/quickText/types";

describe("QuickTextStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds, edits, formats, and deletes boxes with undo/redo", () => {
    const store = new QuickTextStore();
    const box = store.addBox(0, 0.25, 0.4);

    expect(store.getSnapshot().boxes).toHaveLength(1);
    expect(store.getSnapshot().activeBoxId).toBe(box.id);
    expect(store.getSnapshot().dirty).toBe(false);

    store.updateText(box.id, "Hola mundo");
    expect(store.getSnapshot().dirty).toBe(true);

    store.increaseFontSize(box.id);
    expect(store.getSnapshot().boxes[0].fontSizePt).toBe(
      DEFAULT_FONT_SIZE_PT + FONT_SIZE_STEP_PT,
    );

    store.toggleBold(box.id);
    store.toggleItalic(box.id);
    store.toggleUnderline(box.id);
    store.setColor(box.id, "blue");

    const formatted = store.getSnapshot().boxes[0];
    expect(formatted.bold).toBe(true);
    expect(formatted.italic).toBe(true);
    expect(formatted.underline).toBe(true);
    expect(formatted.color).toBe("blue");

    // Newly added boxes inherit the last chosen formatting defaults.
    const second = store.addBox(1, 0.5, 0.5);
    expect(second.fontSizePt).toBe(DEFAULT_FONT_SIZE_PT + FONT_SIZE_STEP_PT);
    expect(second.bold).toBe(true);
    expect(second.italic).toBe(true);
    expect(second.underline).toBe(true);
    expect(second.color).toBe("blue");

    // Deselecting an empty box prunes it automatically.
    store.selectBox(null);
    expect(store.getSnapshot().boxes).toHaveLength(1);

    // Delete + undo restores the box.
    store.deleteBox(box.id);
    expect(store.getSnapshot().boxes).toHaveLength(0);
    expect(store.getSnapshot().canUndo).toBe(true);

    store.undo();
    expect(store.getSnapshot().boxes).toHaveLength(1);
    expect(store.getSnapshot().canRedo).toBe(true);

    store.redo();
    expect(store.getSnapshot().boxes).toHaveLength(0);
  });

  it("records coalesced undo snapshots for text edits without wiping formatting or the whole box", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const store = new QuickTextStore();
    const box = store.addBox(0, 0.2, 0.2);

    store.updateText(box.id, "Hola");
    vi.advanceTimersByTime(1000);
    store.updateText(box.id, "Hola mundo");

    // First undo reverts only the second burst, keeping "Hola".
    store.undo();
    expect(store.getSnapshot().boxes).toHaveLength(1);
    expect(store.getSnapshot().boxes[0].text).toBe("Hola");

    // Typing after a formatting change creates a separate undo step from the formatting.
    store.toggleBold(box.id);
    store.updateText(box.id, "Hola!");
    store.undo();
    expect(store.getSnapshot().boxes[0].text).toBe("Hola");
    expect(store.getSnapshot().boxes[0].bold).toBe(true);
  });

  it("drops redundant undo snapshots when empty boxes are pruned and keeps cleared boxes undoable", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const store = new QuickTextStore();
    const first = store.addBox(0, 0.1, 0.1);
    store.updateText(first.id, "Persist");

    // Abandon two empty boxes in a row.
    store.addBox(0, 0.3, 0.3);
    store.addBox(0, 0.5, 0.5);
    store.selectBox(null);
    expect(store.getSnapshot().boxes).toHaveLength(1);

    // One undo removes "Persist" immediately instead of hitting stale no-op snapshots.
    store.undo();
    expect(store.getSnapshot().boxes).toHaveLength(0);
    store.redo();
    expect(store.getSnapshot().boxes[0].text).toBe("Persist");

    // Clearing a non-empty box and deselecting still allows Undo to restore it.
    store.selectBox(first.id);
    vi.advanceTimersByTime(1000);
    store.updateText(first.id, "");
    store.selectBox(null);
    expect(store.getSnapshot().boxes).toHaveLength(0);

    store.undo();
    expect(store.getSnapshot().boxes).toHaveLength(1);
    expect(store.getSnapshot().boxes[0].text).toBe("Persist");
  });

  it("clamps font size between min and max bounds", () => {
    const store = new QuickTextStore();
    const box = store.addBox(0, 0.1, 0.1);
    store.updateText(box.id, "Test");

    for (let i = 0; i < 50; i += 1) {
      store.decreaseFontSize(box.id);
    }
    expect(store.getSnapshot().boxes[0].fontSizePt).toBe(MIN_FONT_SIZE_PT);

    for (let i = 0; i < 60; i += 1) {
      store.increaseFontSize(box.id);
    }
    expect(store.getSnapshot().boxes[0].fontSizePt).toBe(MAX_FONT_SIZE_PT);
  });

  it("duplicates the selected box with style and undo support", () => {
    const store = new QuickTextStore();
    const box = store.addBox(0, 0.2, 0.3);
    store.updateText(box.id, "Copy me");
    store.toggleBold(box.id);

    const copy = store.duplicateBox(box.id);
    expect(copy).not.toBeNull();
    expect(store.getSnapshot().boxes).toHaveLength(2);
    expect(copy!.text).toBe("Copy me");
    expect(copy!.bold).toBe(true);
    expect(copy!.xRatio).toBeCloseTo(0.22);
    expect(copy!.yRatio).toBeCloseTo(0.32);
    expect(store.getSnapshot().activeBoxId).toBe(copy!.id);

    store.undo();
    expect(store.getSnapshot().boxes).toHaveLength(1);
    store.redo();
    expect(store.getSnapshot().boxes).toHaveLength(2);
  });
});
