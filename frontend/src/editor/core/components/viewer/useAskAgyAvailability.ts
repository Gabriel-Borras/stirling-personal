import { useEffect, useState } from "react";

interface AgyHealthPayload {
  ok?: boolean;
  available?: boolean;
}

const HEALTH_PROBE_TIMEOUT_MS = 2500;

let cachedAvailability: boolean | null = null;
let inflightProbe: Promise<boolean> | null = null;

async function probeAskAgyAvailability(): Promise<boolean> {
  if (cachedAvailability !== null) {
    return cachedAvailability;
  }
  if (inflightProbe) {
    return inflightProbe;
  }
  if (typeof fetch !== "function") {
    cachedAvailability = false;
    return false;
  }

  inflightProbe = (async () => {
    const controller = new AbortController();
    const timeoutId = globalThis.setTimeout(
      () => controller.abort(),
      HEALTH_PROBE_TIMEOUT_MS,
    );
    try {
      const response = await fetch("/__local/agy/health", {
        method: "GET",
        signal: controller.signal,
      });
      if (!response.ok) {
        cachedAvailability = false;
        return false;
      }
      const payload = (await response.json().catch(() => null)) as
        | AgyHealthPayload
        | null;
      const available = payload?.ok === true && payload?.available === true;
      cachedAvailability = available;
      return available;
    } catch {
      cachedAvailability = false;
      return false;
    } finally {
      globalThis.clearTimeout(timeoutId);
      inflightProbe = null;
    }
  })();

  return inflightProbe;
}

/**
 * Probes the optional local agy bridge once per session and caches the result.
 * Starts false until the bridge confirms ok and available.
 */
export function useAskAgyAvailability(): boolean {
  const [isAvailable, setIsAvailable] = useState<boolean>(
    () => cachedAvailability === true,
  );

  useEffect(() => {
    if (cachedAvailability !== null) {
      setIsAvailable(cachedAvailability);
      return;
    }
    let active = true;
    void probeAskAgyAvailability().then((available) => {
      if (active) {
        setIsAvailable(available);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return isAvailable;
}
