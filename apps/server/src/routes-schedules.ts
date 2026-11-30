import { getSchedule, getSuite, saveSchedule } from "@test-bench/core";
import type { Route } from "./api.ts";
import { readJson } from "./http.ts";
import { localOnly } from "./share.ts";

const ID = "([0-9a-f-]{36})";

// Scheduled runs (TB-078, ADR 0065): local mode only, so every handler answers 404 on a hosted instance.
export const scheduleRoutes: Route[] = [
  ["GET", new RegExp(`^/api/v1/suites/${ID}/schedule$`), localOnly((c, [id]) => ({ schedule: getSchedule(c.db, id!) }))],
  [
    "PUT",
    new RegExp(`^/api/v1/suites/${ID}/schedule$`),
    // An unknown suite is 404 before the body is read.
    localOnly(async (c, [id], r) => (getSuite(c.db, id!), { schedule: saveSchedule(c.db, id!, await readJson(r)) })),
  ],
];
