import {
  InputError,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationSettings,
  type NotificationSettings,
  setNotificationSettings,
} from "@test-bench/core";
import { type ApiContext, query, type Route } from "./api.ts";
import { readJson } from "./http.ts";
import { localOnly } from "./share.ts";

// In-app notifications (TB-046, ADR 0023): local mode only, so every handler answers 404 on a hosted instance.
export const notificationRoutes: Route[] = [
  [
    "GET",
    /^\/api\/v1\/notifications$/,
    localOnly((c, _, r) => {
      const after = query(r).get("after");
      if (after !== null && !/^[0-9]{1,15}$/.test(after)) throw new InputError("after", "invalid");
      return listNotifications(c.db, after === null ? {} : { after: Number(after) });
    }),
  ],
  ["POST", /^\/api\/v1\/notifications\/([0-9]{1,15})\/read$/, localOnly((c, [id]) => ({ unread: markNotificationRead(c.db, Number(id)) }))],
  ["POST", /^\/api\/v1\/notifications\/read-all$/, localOnly((c) => ({ unread: markAllNotificationsRead(c.db) }))],
  ["GET", /^\/api\/v1\/notifications\/settings$/, localOnly((c) => settings(c, notificationSettings(c.db)))],
  ["PUT", /^\/api\/v1\/notifications\/settings$/, localOnly(async (c, _, r) => settings(c, setNotificationSettings(c.db, await readJson(r))))],
];

/** TB-047: `desktop.available` is true only under the desktop shell (the same channel that gives the folder picker). */
const settings = (c: ApiContext, { kinds, desktop }: NotificationSettings) => ({ kinds, desktop: { available: Boolean(c.pickFolder), on: desktop } });
