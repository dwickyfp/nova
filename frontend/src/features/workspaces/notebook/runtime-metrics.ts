import { useEffect, useState } from "react";
import { notebookApi } from "./api";

/** CPU percent and memory in MiB, used and the runtime's limit. */
export type RuntimeMetrics = { cpu: number; used: number; total: number };

/** CPU and memory of a ready runtime, read every 10 s for the status bar and the runtime popover. */
export function useRuntimeMetrics(notebookId: string, active: boolean) {
  const [metrics, setMetrics] = useState<RuntimeMetrics | null>(null);
  useEffect(() => {
    if (!active) {
      setMetrics(null);
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const response = await notebookApi.metrics(notebookId);
        if (!cancelled && response.metrics) {
          setMetrics({
            cpu: response.metrics.cpu_percent,
            used: response.metrics.memory_used_mib,
            total: response.metrics.memory_total_mib,
          });
        }
      } catch {
        // Metrics are a convenience; the runtime state comes from events.
      }
    };
    void read();
    const timer = window.setInterval(read, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, notebookId]);
  return metrics;
}

export function memoryLabel(mib: number) {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GB` : `${Math.round(mib)} MB`;
}
