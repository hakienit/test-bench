import { request } from "./api";

export const NOTIFICATION_KINDS = ["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "share.conflict"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** Labels of the settings switches, in the order the server lists the kinds (TB-046). */
export const KIND_LABELS: Record<NotificationKind, string> = {
  "run.passed": "Run passed",
  "run.failed": "Run failed",
  "run.error": "Run stopped with an error",
  "repository.cloned": "Repository cloned",
  "repository.failed": "Repository clone or update failed",
  "ai.review": "AI job ready for review",
  "ai.failed": "AI job failed",
  "share.conflict": "Shared folder conflict",
};

export interface NotificationItem {
  id: number;
  kind: NotificationKind;
  projectId: string;
  projectName: string;
  text: string;
  createdAt: string;
  read: boolean;
  /** A hash route without `#/` (render it with `href`); null when the run, job or repository is gone. */
  link: string | null;
}

export interface NotificationSettings {
  kinds: Record<NotificationKind, boolean>;
}

/** Local mode only: a hosted instance answers 404 `not-found` and the web shows no bell. */
export const notificationsApi = {
  /** Newest first, at most 50; with `after`, only newer ones, oldest first. */
  list: (after?: number) => request<{ items: NotificationItem[]; unread: number }>("GET", "/notifications" + (after === undefined ? "" : `?after=${after}`)),
  read: (id: number) => request<{ unread: number }>("POST", `/notifications/${id}/read`),
  readAll: () => request<{ unread: number }>("POST", "/notifications/read-all"),
  settings: () => request<NotificationSettings>("GET", "/notifications/settings"),
  /** Partial: kinds left out keep their value. */
  saveSettings: (input: { kinds: Partial<Record<NotificationKind, boolean>> }) => request<NotificationSettings>("PUT", "/notifications/settings", input),
};
