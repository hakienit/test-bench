import type { Tracker } from "@test-bench/core";
import { HttpError } from "./http.ts";

/**
 * Opens an issue in GitLab or Jira. Tokens come from the vault for this call only and are never
 * forwarded on a redirect; the answer is reduced to the issue key and URL.
 */
export async function createIssue(
  tracker: Tracker,
  credentials: { token: string; user?: string },
  issue: { title: string; description: string },
): Promise<{ key: string; url: string }> {
  const request: RequestInit = { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000) };
  let response: Response;
  try {
    if (tracker.kind === "gitlab") {
      response = await fetch(`${tracker.baseUrl}/api/v4/projects/${encodeURIComponent(tracker.projectKey)}/issues`, {
        ...request,
        headers: { "PRIVATE-TOKEN": credentials.token, "Content-Type": "application/json" },
        body: JSON.stringify({ title: issue.title, description: issue.description, labels: "bug,test-bench" }),
      });
    } else {
      response = await fetch(`${tracker.baseUrl}/rest/api/2/issue`, {
        ...request,
        headers: {
          Authorization: "Basic " + Buffer.from(`${credentials.user ?? ""}:${credentials.token}`).toString("base64"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          fields: {
            project: { key: tracker.projectKey },
            summary: issue.title,
            description: issue.description,
            issuetype: { name: "Bug" },
          },
        }),
      });
    }
  } catch {
    throw new HttpError(502, "tracker-unreachable");
  }
  if (!response.ok) throw new HttpError(502, response.status === 401 || response.status === 403 ? "tracker-denied" : "tracker-failed");
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (tracker.kind === "gitlab" && typeof body.iid === "number" && typeof body.web_url === "string")
    return { key: `${tracker.projectKey}#${body.iid}`, url: body.web_url };
  if (tracker.kind === "jira" && typeof body.key === "string") return { key: body.key, url: `${tracker.baseUrl}/browse/${body.key}` };
  throw new HttpError(502, "tracker-failed");
}
