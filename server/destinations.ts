import { isAbsolute } from "node:path";
import type { HostClient } from "./host.js";
import { visible } from "./workspaces.js";

export async function privateAgents(client: HostClient) {
  const agents = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.fetchAgents({
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of page.entries) {
      if (!agent.archivedAt && !agent.labels?.feishuBridge && !agent.labels?.feishuAssistant)
        agents.push({
          id: agent.id,
          label: (agent.title || agent.provider).slice(0, 100) + " · " + agent.id.slice(0, 8),
        });
    }
    cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    if (cursor && cursors.has(cursor)) throw new Error("invalid_cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return agents;
}

export async function groupWorkspaces(client: HostClient) {
  const workspaces = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.fetchWorkspaces({
      filter: { includeInternal: false, includeBackground: false },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const row of page.entries) {
      if (!visible(row) || !row.workspaceDirectory || !isAbsolute(row.workspaceDirectory)) continue;
      workspaces.push({
        id: row.id,
        label: [
          row.projectCustomName || row.projectDisplayName,
          row.title || row.name,
          row.workspaceDirectory,
        ]
          .filter(Boolean)
          .join(" · "),
        cwd: row.workspaceDirectory,
      });
    }
    cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    if (cursor && cursors.has(cursor)) throw new Error("invalid_cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return workspaces;
}
