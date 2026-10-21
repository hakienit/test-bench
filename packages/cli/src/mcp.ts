// Local MCP server over stdio: read-only tools on projects, runs, cases and traceability, so any
// agent can use Test Bench data without it leaving this computer. JSON-RPC 2.0, one message per line.
import { createInterface } from "node:readline";
import {
  compareRun,
  type Db,
  flakyCases,
  getRun,
  listCases,
  listProjects,
  listResults,
  listRuns,
  listSuites,
  traceability,
} from "@test-bench/core";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type Args = Record<string, unknown>;

interface Tool {
  description: string;
  properties: Record<string, { type: string; description: string }>;
  required: string[];
  run: (db: Db, args: Args) => unknown;
}

function projectId(db: Db, value: unknown): string {
  const wanted = String(value ?? "").toLowerCase();
  const project = listProjects(db).find((item) => item.id === wanted || item.name.toLowerCase() === wanted);
  if (!project) throw new Error("No project named " + JSON.stringify(value));
  return project.id;
}

const project = { type: "string", description: "Project name or ID" };

export const TOOLS: Record<string, Tool> = {
  list_projects: { description: "List Test Bench projects.", properties: {}, required: [], run: (db) => listProjects(db) },
  list_suites: {
    description: "List a project's test suites (tool, targets).",
    properties: { project },
    required: ["project"],
    run: (db, args) => listSuites(db, projectId(db, args.project)).map(({ id, name, kind, targets }) => ({ id, name, kind, targets })),
  },
  list_runs: {
    description: "Newest runs of a project with their pass/fail counts.",
    properties: {
      project,
      status: { type: "string", description: "Optional: passed, failed, error, cancelled, queued, running" },
      limit: { type: "number", description: "At most 50" },
    },
    required: ["project"],
    run: (db, args) =>
      listRuns(db, {
        projectId: projectId(db, args.project),
        status: typeof args.status === "string" ? args.status : undefined,
        limit: Math.min(Number(args.limit ?? 20) || 20, 50),
      }).items,
  },
  get_run: {
    description: "One run: summary, failed cases with messages, and what changed since the previous run.",
    properties: { runId: { type: "string", description: "RUN-... ID" } },
    required: ["runId"],
    run: (db, args) => ({
      run: getRun(db, String(args.runId)),
      failed: listResults(db, String(args.runId), { status: "failed", limit: 100 }).items,
      comparison: compareRun(db, String(args.runId)),
    }),
  },
  list_cases: {
    description: "Search a project's test cases by key or title.",
    properties: { project, search: { type: "string", description: "Optional text" } },
    required: ["project"],
    run: (db, args) =>
      listCases(db, projectId(db, args.project), { search: typeof args.search === "string" ? args.search : undefined })
        .slice(0, 200)
        .map(({ key, title, folder, priority, status, version, requirementKeys }) => ({ key, title, folder, priority, status, version, requirementKeys })),
  },
  get_case: {
    description: "One test case with its steps, by key.",
    properties: { project, key: { type: "string", description: "Case key, e.g. L01" } },
    required: ["project", "key"],
    run: (db, args) => {
      const found = listCases(db, projectId(db, args.project), { search: String(args.key) }).find((item) => item.key === args.key);
      if (!found) throw new Error("No case " + JSON.stringify(args.key));
      return found;
    },
  },
  flaky_cases: {
    description: "Cases of a suite that both passed and failed recently, or passed only on retry.",
    properties: { project, suite: { type: "string", description: "Suite name" } },
    required: ["project", "suite"],
    run: (db, args) => {
      const suite = listSuites(db, projectId(db, args.project)).find((item) => item.name.toLowerCase() === String(args.suite).toLowerCase());
      if (!suite) throw new Error("No suite " + JSON.stringify(args.suite));
      return flakyCases(db, suite.id);
    },
  },
  traceability: {
    description: "Requirements with their cases, latest automated and manual results and defects.",
    properties: { project },
    required: ["project"],
    run: (db, args) => traceability(db, projectId(db, args.project)),
  },
};

export function handleMessage(db: Db, message: { id?: number | string; method?: string; params?: Record<string, unknown> }) {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize": {
      const asked = String(message.params?.protocolVersion ?? "");
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "test-bench", version: "0.1.0" },
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: Object.entries(TOOLS).map(([name, tool]) => ({
          name,
          description: tool.description,
          inputSchema: { type: "object", properties: tool.properties, required: tool.required },
        })),
      });
    case "tools/call": {
      const tool = TOOLS[String(message.params?.name)];
      if (!tool) return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } };
      try {
        const result = tool.run(db, (message.params?.arguments ?? {}) as Args);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (error) {
        return reply({ content: [{ type: "text", text: error instanceof Error ? error.message : "Failed" }], isError: true });
      }
    }
    default:
      // Notifications (no id) get no answer.
      return message.id === undefined ? null : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
  }
}

export function serveMcp(db: Db) {
  const lines = createInterface({ input: process.stdin, terminal: false });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    // null, 5 or [] would throw at message.method inside this listener and kill the server.
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }) + "\n");
      return;
    }
    const answer = handleMessage(db, message);
    if (answer) process.stdout.write(JSON.stringify(answer) + "\n");
  });
  lines.on("close", () => db.close());
}
