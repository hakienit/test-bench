import { caseChecks, clearFlowLink, createFlow, deleteFlow, getFlow, getFlowLink, listFlows, projectChecks, setFlowLink, updateFlow } from "@test-bench/core";
import { query, type Route } from "./api.ts";
import { readJson } from "./http.ts";

const ID = "([0-9a-f-]{36})";
// A flow at its caps (50 states, 200 transitions with a 300-character action and a 500-character guard) is over the default 128 KiB.
const FLOW_BODY = 1024 * 1024;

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
  // Business flows and a case's step mapping (TB-061b, ADR 0047).
  ["GET", new RegExp(`^/api/v1/projects/${ID}/flows$`), (c, [id]) => listFlows(c.db, id!)],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/flows$`), async (c, [id], r) => createFlow(c.db, id!, await readJson(r, FLOW_BODY)), 201],
  ["GET", new RegExp(`^/api/v1/flows/${ID}$`), (c, [id]) => getFlow(c.db, id!)],
  ["PUT", new RegExp(`^/api/v1/flows/${ID}$`), async (c, [id], r) => updateFlow(c.db, id!, await readJson(r, FLOW_BODY))],
  ["DELETE", new RegExp(`^/api/v1/flows/${ID}$`), (c, [id]) => deleteFlow(c.db, id!), 204],
  ["GET", new RegExp(`^/api/v1/cases/${ID}/flow-link$`), (c, [id]) => getFlowLink(c.db, id!)],
  ["PUT", new RegExp(`^/api/v1/cases/${ID}/flow-link$`), async (c, [id], r) => setFlowLink(c.db, id!, await readJson(r))],
  ["DELETE", new RegExp(`^/api/v1/cases/${ID}/flow-link$`), (c, [id]) => clearFlowLink(c.db, id!), 204],
];
