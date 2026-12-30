import { useCallback, useEffect, useRef } from "react";
import { useFileManagement } from "@editor/contexts/file/fileHooks";

/**
 * Loads local files passed via `?localFile=<id>` on startup and subscribes to
 * `/__local/events` when served from localhost so additional PDFs opened from
 * Windows Explorer land as new tabs in the existing Stirling window.
 */
export function useAppInitialization(): void {
  const { addFiles } = useFileManagement();
  const consumedRef = useRef(false);

  const loadLocalFileIds = useCallback(
    async (localFileIds: string[]) => {
      if (localFileIds.length === 0) return;

      const loadedFiles = (
        await Promise.all(
          localFileIds.map(async (id) => {
            try {
              const response = await fetch(
                `/__local/file/${encodeURIComponent(id)}`,
                { cache: "no-store" },
              );
              if (!response.ok) {
                return null;
              }
              const blob = await response.blob();
              const headerName = response.headers.get("X-Stirling-File-Name");
              const fileName = headerName
                ? decodeURIComponent(headerName)
                : "document.pdf";
              return new File([blob], fileName, {
                type: blob.type || "application/pdf",
              });
            } catch (error) {
              console.error("[LocalOpen] Failed to load local file:", id, error);
              return null;
            }
          }),
        )
      ).filter((file): file is File => Boolean(file));

      if (loadedFiles.length === 0) return;

      const added = await addFiles(loadedFiles, { selectFiles: true });
      const last = added[added.length - 1];
      if (last) {
        window.dispatchEvent(
          new CustomEvent("stirling:local-file-opened", {
            detail: { fileId: last.fileId },
          }),
        );
      }
      window.focus();
    },
    [addFiles],
  );

  useEffect(() => {
    if (consumedRef.current || typeof window === "undefined") {
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const localFileIds = params
      .getAll("localFile")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);

    if (localFileIds.length === 0) {
      return;
    }

    consumedRef.current = true;
    params.delete("localFile");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);

    void loadLocalFileIds(localFileIds);
  }, [loadLocalFileIds]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    ) {
      return;
    }
    const host = window.location.hostname;
    if (host !== "127.0.0.1" && host !== "localhost") {
      return;
    }

    const source = new EventSource("/__local/events");
    const onOpenFile = (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as { id?: string };
        if (data?.id) {
          void loadLocalFileIds([data.id]);
        }
      } catch {
        // Ignore malformed local event payloads
      }
    };

    source.addEventListener("local-file", onOpenFile as EventListener);
    return () => {
      source.removeEventListener("local-file", onOpenFile as EventListener);
      source.close();
    };
  }, [loadLocalFileIds]);
}
