import { BROWSER_TOOL } from "./agents.ts";

/** The exact tool list of the browser provider, sorted: the five file tools and Test Bench's browser tool. */
export const BROWSER_TOOLS = ["Edit", "Glob", "Grep", "Read", "Write", BROWSER_TOOL];

/**
 * One stream event of the browser provider: null (nothing to say), "ready" (system/init passed), or the code that ends
 * the job (ADR 0075 decision 2). `--restricted` keeps Bash when `--tools` names it and `--tools` does not limit MCP tools,
 * so the tool list is read from the CLI itself. A user hook has already run when its event shows: this detects it, it
 * cannot prevent it. A field that is missing or not a list fails, so a CLI that stops reporting it is not trusted.
 */
export function browserStartCheck(event: Record<string, unknown>): null | "ready" | "start-check-tools" | "start-check-mcp" | "start-check-plugins" | "start-check-hook" {
  if (event.type !== "system") return null;
  if (typeof event.subtype === "string" && event.subtype.startsWith("hook")) return "start-check-hook";
  if (event.subtype !== "init") return null;
  const { tools, mcp_servers: servers, plugins } = event;
  if (!Array.isArray(tools) || JSON.stringify([...tools].sort()) !== JSON.stringify(BROWSER_TOOLS)) return "start-check-tools";
  if (!Array.isArray(servers) || servers.length !== 1 || servers[0]?.name !== "testbench" || servers[0]?.status !== "connected") return "start-check-mcp";
  if (!Array.isArray(plugins) || !plugins.every((plugin) => plugin?.path === "builtin" && typeof plugin?.source === "string" && plugin.source.endsWith("@builtin")))
    return "start-check-plugins";
  return "ready";
}
