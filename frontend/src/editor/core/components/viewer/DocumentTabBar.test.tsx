import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DocumentTabBar } from "@editor/components/viewer/DocumentTabBar";
import type { FileId } from "@editor/types/file";

const mockSetActiveFileId = vi.fn();
const mockSetWorkbench = vi.fn();
const mockRemoveFiles = vi.fn().mockResolvedValue(undefined);
const mockReorderFiles = vi.fn();
const mockAddFiles = vi.fn().mockResolvedValue([]);

let mockFiles: Array<{ fileId: FileId; name: string }> = [];
let mockActiveFileIndex = 0;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock("@editor/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));

vi.mock("@editor/contexts/FileContext", () => ({
  useAllFiles: () => ({
    files: mockFiles,
    fileIds: mockFiles.map((f) => f.fileId),
  }),
  useFileActions: () => ({
    actions: {
      removeFiles: mockRemoveFiles,
      reorderFiles: mockReorderFiles,
    },
  }),
}));

vi.mock("@editor/hooks/useFileHandler", () => ({
  useFileHandler: () => ({ addFiles: mockAddFiles }),
}));

vi.mock("@editor/contexts/ViewerContext", () => ({
  useViewer: () => ({
    activeFileIndex: mockActiveFileIndex,
    setActiveFileId: mockSetActiveFileId,
  }),
}));

vi.mock("@editor/contexts/NavigationContext", () => ({
  useNavigationActions: () => ({
    actions: { setWorkbench: mockSetWorkbench },
  }),
}));

vi.mock("@editor/services/openFilesFromDisk", () => ({
  openFilesFromDisk: vi.fn().mockResolvedValue([]),
}));

vi.mock("@editor/services/unsavedWork", () => ({
  hasUnsavedWork: () => false,
}));

describe("DocumentTabBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFiles = [
      { fileId: "f1" as FileId, name: "Tema1.pdf" },
      { fileId: "f2" as FileId, name: "Tema2.pdf" },
      { fileId: "f3" as FileId, name: "Tema3.pdf" },
    ];
    mockActiveFileIndex = 0;
  });

  it("renders nothing when fewer than 2 files are open", () => {
    mockFiles = [{ fileId: "f1" as FileId, name: "Solo.pdf" }];
    const { container } = render(<DocumentTabBar />);
    expect(container.firstChild).toBeNull();
  });

  it("renders tabs and switches active tab on click", () => {
    render(<DocumentTabBar />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.click(tabs[1]);
    expect(mockSetActiveFileId).toHaveBeenCalledWith("f2");
    expect(mockSetWorkbench).toHaveBeenCalledWith("viewer");
  });

  it("closes active tab and selects adjacent tab", () => {
    render(<DocumentTabBar />);
    const closeButtons = screen.getAllByRole("button", { name: "Close tab" });
    fireEvent.click(closeButtons[0]);

    expect(mockSetActiveFileId).toHaveBeenCalledWith("f2");
    expect(mockRemoveFiles).toHaveBeenCalledWith(["f1"], false);
  });

  it("closes a tab on middle-click", () => {
    render(<DocumentTabBar />);
    const tabs = screen.getAllByRole("tab");
    fireEvent(
      tabs[2],
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(mockRemoveFiles).toHaveBeenCalledWith(["f3"], false);
  });

  it("reorders tabs on drag and drop", () => {
    render(<DocumentTabBar />);
    const tabs = screen.getAllByRole("tab");
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };

    fireEvent.dragStart(tabs[0], { dataTransfer });
    fireEvent.dragOver(tabs[2], { dataTransfer });
    fireEvent.drop(tabs[2], { dataTransfer });

    expect(mockReorderFiles).toHaveBeenCalledWith(["f2", "f3", "f1"]);
  });

  it("supports right-click context menu close others and close to right", () => {
    render(<DocumentTabBar />);
    const tabs = screen.getAllByRole("tab");

    fireEvent.contextMenu(tabs[0], { clientX: 100, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(mockRemoveFiles).toHaveBeenCalledWith(["f2", "f3"], false);

    mockRemoveFiles.mockClear();
    fireEvent.contextMenu(tabs[1], { clientX: 100, clientY: 50 });
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Close tabs to the right" }),
    );
    expect(mockRemoveFiles).toHaveBeenCalledWith(["f3"], false);
  });
});
