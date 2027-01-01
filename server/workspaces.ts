import { createHash } from "node:crypto";
import type { Route } from "./config.js";
import type { HostClient } from "./host.js";

export interface WorkspacePin {
  owner: string;
  projectId: string;
  workspaceId: string;
  origin: string | null;
  request: string;
  dispatch: string;
}
export type Workspace = { id: string; projectId: string };
type Entry = Awaited<ReturnType<HostClient["fetchWorkspaces"]>>["entries"][number];
export function visible(entry: Entry) {
  return !!entry.projectId && !entry.archivingAt && !entry.internal && !entry.background;
}
export function permitted(route: Route, projectId: string) {
  const setting = route.workspaceRouting;
  if (!setting) return false;
  return setting.projectIds === "all" || setting.projectIds.includes(projectId);
}
export function routingPolicy(route: Route) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        route.id,
        route.chatId,
        route.userIds,
        route.workspaceRouting,
        route.tasks?.projects,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}
export async function workspaceCatalog(client: HostClient, route: Route): Promise<Workspace[]> {
  const workspaces = new Map<string, Workspace>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.fetchWorkspaces({
      filter: { includeInternal: false, includeBackground: false },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of page.entries) {
      if (!entry.projectId || !visible(entry) || !permitted(route, entry.projectId)) continue;
      workspaces.set(entry.id, { id: entry.id, projectId: entry.projectId });
    }
    if (!page.pageInfo?.hasMore) break;
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor) || cursors.size >= 100)
      throw new Error("workspace_pagination_stalled");
    cursors.add(cursor);
  } while (cursor);
  return [...workspaces.values()];
}
export function shortId(id: string) {
  return "#" + createHash("sha256").update(id).digest("hex").slice(0, 8);
}
