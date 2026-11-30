import {
  InputError,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationSettings,
  setNotificationSettings,
} from "@test-bench/core";
import { query, type Route } from "./api.ts";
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
  ["GET", /^\/api\/v1\/notifications\/settings$/, localOnly((c) => notificationSettings(c.db))],
  ["PUT", /^\/api\/v1\/notifications\/settings$/, localOnly(async (c, _, r) => setNotificationSettings(c.db, await readJson(r)))],
];
