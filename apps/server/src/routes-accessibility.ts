import { a11yDetail, a11yMatrix, pinA11yTarget, saveA11yResult } from "@test-bench/core";
import { FileStream, query, type Route } from "./api.ts";
import { openA11yEvidence, removeA11yEvidence, storeA11yEvidence } from "./artifacts.ts";
import { readJson } from "./http.ts";

// Accessibility criterion matrix (TB-080b, ADR 0071). Reads are view-internal, the pin settings.manage, results and
// evidence manual.execute (access.ts); the conformance report lives with the other reports (routes-reports.ts). The
// evidence file routes check that the row belongs to the path's project, since the access rule only checked that one.

const ID = "([0-9a-f-]{36})";
const P = `^/api/v1/projects/${ID}/accessibility`;

export const accessibilityRoutes: Route[] = [
  ["GET", new RegExp(`${P}$`), (c, [id]) => a11yMatrix(c.db, id!)],
  ["PUT", new RegExp(`${P}/target$`), async (c, [id], r) => pinA11yTarget(c.db, id!, await readJson(r))],
  ["GET", new RegExp(`${P}/detail$`), (c, [id], r) => a11yDetail(c.db, id!, query(r).get("criterion"))],
  ["POST", new RegExp(`${P}/results$`), async (c, [id], r) => saveA11yResult(c.db, id!, await readJson(r)), 201],
  ["POST", new RegExp(`${P}/evidence$`), (c, [id], r) => storeA11yEvidence(c, id!, r), 201],
  [
    "GET",
    new RegExp(`${P}/evidence/${ID}$`),
    async (c, [id, evidenceId]) => {
      const { row, handle, size } = await openA11yEvidence(c, id!, evidenceId!);
      return new FileStream(handle, size, row.type, row.name, /^image\//.test(row.type));
    },
  ],
  ["DELETE", new RegExp(`${P}/evidence/${ID}$`), (c, [id, evidenceId]) => removeA11yEvidence(c, id!, evidenceId!), 204],
];
