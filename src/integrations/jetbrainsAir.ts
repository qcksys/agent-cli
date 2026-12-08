import { renderVscodeMcp } from "../core/renderers.js";
import type { ResolvedMcpServer } from "../types.js";

/**
 * Build the servers JetBrains Air reads inside a JetBrains IDE, from the same definitions
 * the Claude Code integration writes.
 *
 * Air infers the transport from `command` or `url`, so `type` is dropped for stdio and
 * HTTP. A server on any other transport keeps it: the sync refuses that entry by name
 * rather than writing a server Air cannot start. `cwd` is not part of Air's documented
 * format and is left out; the field-support warning says so.
 */
export function buildJetbrainsAirPayload(servers: ResolvedMcpServer[]): {
  payload: { mcpServers: Record<string, unknown> };
  warnings: string[];
} {
  const rendered = renderVscodeMcp(servers);
  const mcpServers: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(rendered.servers)) {
    const { type, cwd: _cwd, ...definition } = entry as Record<string, unknown>;
    mcpServers[name] = type === "stdio" || type === "http" ? definition : entry;
  }
  return {
    payload: { mcpServers },
    warnings: rendered.warnings.map((warning) =>
      warning.replace("VS Code MCP output", "JetBrains Air output"),
    ),
  };
}
