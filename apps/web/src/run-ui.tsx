import { useEffect } from "react";
import { Badge, type BadgeTone } from "@test-bench/ui";
import type { Project, RunStatus } from "./api";
import { useProject } from "./project-context";

const STATUS: Record<RunStatus, [BadgeTone, string]> = {
  queued: ["neutral", "Queued"],
  running: ["accent", "Running"],
  passed: ["success", "Passed"],
  failed: ["danger", "Failed"],
  error: ["warning", "Error"],
  cancelled: ["neutral", "Cancelled"],
};

export function StatusBadge({ status }: { status: RunStatus | "skipped" }) {
  if (status === "skipped") return <Badge>Skipped</Badge>;
  const [tone, label] = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function duration(ms: number) {
  if (ms < 1000) return ms + " ms";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds + " s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + " min " + (seconds % 60) + " s" : Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}

/** Calls `load` every `ms` while `active` and the tab is visible; a page keeps focus because rows keep their keys. */
export function usePolling(active: boolean, reload: () => void, ms = 1500) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), ms);
    // Catch up at once when the tab comes back.
    const onVisible = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => (clearInterval(timer), document.removeEventListener("visibilitychange", onVisible));
  }, [active, reload, ms]);
}

/** The project chosen in the top bar. */
export function useProjectChoice(): [Project[] | undefined, string | null, (id: string) => void, boolean] {
  const { projects, projectId, choose, loading } = useProject();
  return [projects, projectId, choose, loading];
}

/** Short run label for tables and crumbs: the random end of `RUN-<time>-<hex>`. */
export const runTag = (id: string) => "#" + id.slice(-4);

/** "47m ago", "2h ago", "3d ago". */
export function ago(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  return hours < 24 ? hours + "h ago" : Math.round(hours / 24) + "d ago";
}
