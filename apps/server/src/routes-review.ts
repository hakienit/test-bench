import { caseChecks, projectChecks } from "@test-bench/core";
import { query, type Route } from "./api.ts";

const ID = "([0-9a-f-]{36})";

// The automatic case review (TB-061, ADR 0046): computed on read from current rows, nothing written.
export const reviewRoutes: Route[] = [
  ["GET", new RegExp(`^/api/v1/cases/${ID}/checks$`), (c, [id], r) => caseChecks(c.db, id!, { group: query(r).get("group") ?? undefined })],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/checks$`),
    (c, [id], r) => {
      const params = query(r);
      return projectChecks(c.db, id!, {
        folder: params.get("folder") ?? undefined,
        requirement: params.get("requirement") ?? undefined,
        group: params.get("group") ?? undefined,
      });
    },
  ],
];
