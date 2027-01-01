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
export function dedicatedDM(route: Route) {
  return (
    route.chatType === "p2p" &&
    route.agent?.kind === "existing" &&
    route.userIds.length === 1 &&
    !route.botIds.length
  );
}
export function routingPolicy(route: Route) {
  return createHash("sha256")
    .update(JSON.stringify([route.id, route.chatId, route.userIds, route.tasks?.projects]))
    .digest("hex")
    .slice(0, 24);
}
export function shortId(id: string) {
  return "#" + createHash("sha256").update(id).digest("hex").slice(0, 8);
}
