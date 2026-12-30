import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor } from "@testing-library/react";

vi.mock("@editor/contexts/ToolRegistryContext", () => ({
  useToolRegistry: () => ({
    allTools: {
      annotate: { id: "annotate", workbench: "viewer" },
      pdfTextEditor: { id: "pdfTextEditor", workbench: "viewer" },
    },
  }),
}));

import {
  NavigationProvider,
  useNavigation,
  useNavigationState,
} from "@editor/contexts/NavigationContext";
import { __resetUnsavedWork } from "@editor/services/unsavedWork";

let nav: ReturnType<typeof useNavigation>;
let navState: ReturnType<typeof useNavigationState>;

function Harness() {
  nav = useNavigation();
  navState = useNavigationState();
  return null;
}

function renderNav() {
  return render(
    <NavigationProvider>
      <Harness />
    </NavigationProvider>,
  );
}

beforeEach(() => {
  __resetUnsavedWork();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("NavigationContext auto-commit", () => {
  it("auto-applies via requestNavigation without showing the modal", async () => {
    renderNav();
    const onApply = vi.fn().mockResolvedValue(undefined);
    const go = vi.fn();

    act(() => {
      nav.registerNavigationWarningHandlers({ onApplyAndContinue: onApply });
      nav.setHasUnsavedChanges(true);
    });

    act(() => nav.requestNavigation(go));

    await waitFor(() => {
      expect(onApply).toHaveBeenCalledTimes(1);
      expect(go).toHaveBeenCalledTimes(1);
    });
    expect(navState.showNavigationWarning).toBe(false);
    expect(nav.hasUnsavedChanges).toBe(false);
  });

  it("auto-applies on setWorkbench, setToolAndWorkbench, and handleToolSelect", async () => {
    renderNav();
    const onApply = vi.fn().mockResolvedValue(undefined);

    act(() => {
      nav.registerNavigationWarningHandlers({ onApplyAndContinue: onApply });
      nav.setWorkbench("viewer");
      nav.setHasUnsavedChanges(true);
    });
    act(() => nav.setWorkbench("pageEditor"));
    await waitFor(() => {
      expect(onApply).toHaveBeenCalledTimes(1);
      expect(nav.workbench).toBe("pageEditor");
    });
    expect(navState.showNavigationWarning).toBe(false);

    act(() => nav.setHasUnsavedChanges(true));
    act(() => nav.setToolAndWorkbench("annotate", "viewer"));
    await waitFor(() => {
      expect(onApply).toHaveBeenCalledTimes(2);
      expect(nav.workbench).toBe("viewer");
      expect(nav.selectedTool).toBe("annotate");
    });
    expect(navState.showNavigationWarning).toBe(false);

    act(() => nav.setHasUnsavedChanges(true));
    act(() => nav.handleToolSelect("pdfTextEditor"));
    await waitFor(() => {
      expect(onApply).toHaveBeenCalledTimes(3);
      expect(nav.selectedTool).toBe("pdfTextEditor");
    });
    expect(navState.showNavigationWarning).toBe(false);
  });

  it("shows the warning modal when requiresConfirmation returns true", () => {
    renderNav();
    const onApply = vi.fn().mockResolvedValue(undefined);
    const go = vi.fn();

    act(() => {
      nav.registerNavigationWarningHandlers({
        onApplyAndContinue: onApply,
        requiresConfirmation: () => true,
      });
      nav.setHasUnsavedChanges(true);
    });

    act(() => nav.requestNavigation(go));

    expect(onApply).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
    expect(navState.showNavigationWarning).toBe(true);
    expect(nav.pendingNavigation).toBe(go);
  });

  it("shows the warning modal when no onApplyAndContinue handler is registered", () => {
    renderNav();
    const go = vi.fn();

    act(() => nav.setHasUnsavedChanges(true));
    act(() => nav.requestNavigation(go));

    expect(go).not.toHaveBeenCalled();
    expect(navState.showNavigationWarning).toBe(true);
    expect(nav.pendingNavigation).toBe(go);
  });

  it("aborts navigation and preserves dirty state when auto-apply rejects", async () => {
    renderNav();
    const onApply = vi.fn().mockRejectedValue(new Error("Export failed"));
    const go = vi.fn();

    act(() => {
      nav.registerNavigationWarningHandlers({ onApplyAndContinue: onApply });
      nav.setHasUnsavedChanges(true);
    });

    act(() => nav.requestNavigation(go));

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(go).not.toHaveBeenCalled();
    expect(navState.showNavigationWarning).toBe(false);
    expect(nav.hasUnsavedChanges).toBe(true);
  });

  it("ignores re-entrant navigation requests while auto-commit is in flight", async () => {
    renderNav();
    let resolveApply!: () => void;
    const onApply = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveApply = resolve;
        }),
    );
    const firstGo = vi.fn();
    const secondGo = vi.fn();

    act(() => {
      nav.registerNavigationWarningHandlers({ onApplyAndContinue: onApply });
      nav.setHasUnsavedChanges(true);
    });

    act(() => {
      nav.requestNavigation(firstGo);
      nav.requestNavigation(secondGo);
    });

    expect(onApply).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveApply();
    });

    await waitFor(() => expect(firstGo).toHaveBeenCalledTimes(1));
    expect(secondGo).not.toHaveBeenCalled();
  });
});
