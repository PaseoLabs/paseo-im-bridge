import { randomUUID } from "node:crypto";
import { allowedSender, stableAgentId, type Config, type Route } from "./config.js";
import { supportsNewTask } from "./chat-commands.js";
import { lookupAgent, type HostAgent, type HostClient } from "./host.js";
import type { Store } from "./store.js";
import { permitted, shortId, type WorkspacePin } from "./workspaces.js";

export function workspaceAgentKey(
  config: Config,
  route: Route,
  pin: WorkspacePin,
  separate: boolean,
) {
  return JSON.stringify([
    "private-workspace",
    config.feishu.appId,
    config.feishu.tenantKey,
    route.id,
    route.chatId,
    pin.owner,
    pin.projectId,
    pin.workspaceId,
    ...(separate ? ["task", pin.request] : []),
  ]);
}
export function conversationKey(config: Config, route: Route, root: string) {
  return JSON.stringify([config.feishu.appId, config.feishu.tenantKey, route.id, root]);
}

type Task = ReturnType<Store["finishedTasks"]>[number];
type Preview = { route: string; task: Task; updated: string; expires: number };
type Item = { ticket: string; agent: string; task: string; at: number };
export type ArchiveResult = { items: Item[]; archived: number; skipped: number };

// The host settings page can redeem a short-lived preview. Feishu messages,
// agent tools and client-supplied agent IDs cannot nominate a session.
export class TaskArchive {
  private readonly previews = new Map<string, Preview>();
  readonly busy = new Set<string>();
  constructor(
    private config: Config,
    private store: Store,
    private verified: () => HostClient,
  ) {}

  private supportedClient() {
    const client = this.verified();
    const features = client.getLastServerInfoMessage()?.features;
    return features?.agentMessageQueue && features.unarchiveAgent ? client : undefined;
  }

  supported(): boolean {
    try {
      return !!this.supportedClient();
    } catch {
      // The host can disconnect while the settings page is open.
      return false;
    }
  }

  private owned(route: Route, t: Task, agent: HostAgent) {
    if (
      !this.config.routes.includes(route) ||
      !supportsNewTask(route) ||
      route.reviewers ||
      !allowedSender(route, t.owner, "user") ||
      agent.id !== t.agent ||
      agent.archivedAt ||
      !["idle", "closed"].includes(agent.status) ||
      agent.activeTurn ||
      agent.nextTurnPending ||
      agent.pendingPermissions.length ||
      agent.waitingOn ||
      agent.localWaitingOn ||
      agent.backgroundWork?.count ||
      agent.labels?.["paseo.parent-agent-id"] ||
      agent.labels?.feishuBridge !== this.config.feishu.appId ||
      !agent.updatedAt ||
      this.config.routes.some(
        (r) =>
          (r.agent?.kind === "existing" && r.agent.agentId === t.agent) ||
          r.senders.some((s) => s.agentId === t.agent),
      )
    )
      return false;
    const pin = this.store.workspacePin(route.id, t.root);
    if (route.automaticWorkspaceId) {
      if (
        pin ||
        agent.workspaceId !== route.automaticWorkspaceId ||
        agent.labels.feishuAutomaticGroup !== route.id
      )
        return false;
    } else if (
      !pin ||
      pin.owner !== t.owner ||
      pin.request !== t.root ||
      pin.origin ||
      pin.workspaceId !== agent.workspaceId ||
      !permitted(route, pin.projectId)
    )
      return false;
    const key = pin
      ? workspaceAgentKey(this.config, route, pin, true)
      : conversationKey(this.config, route, t.root);
    return stableAgentId(key) === agent.id && agent.labels.feishuConversation === key;
  }

  private async inspect(client: HostClient, route: Route, t: Task, signal: AbortSignal) {
    signal.throwIfAborted();
    const agent = (await lookupAgent(client, t.agent))?.agent;
    if (!agent || !this.owned(route, t, agent)) return;
    // Paseo can cascade archives. Never let this action reach a child.
    const [children, queue] = await Promise.all([
      client.fetchAgents({
        filter: {
          labels: { "paseo.parent-agent-id": t.agent },
          excludeSubagents: false,
          includeInternal: true,
          includeBackground: true,
        },
        page: { limit: 1 },
      }),
      client.listAgentQueue(t.agent),
    ]);
    if (children.entries.length || children.pageInfo?.hasMore || queue.items.length) return;
    const fresh = (await lookupAgent(client, t.agent))?.agent;
    if (
      !fresh ||
      fresh.updatedAt !== agent.updatedAt ||
      !this.owned(route, t, fresh) ||
      signal.aborted ||
      this.verified() !== client
    )
      return;
    return fresh.updatedAt;
  }

  async run(
    id: string,
    tickets: string[] | undefined,
    signal: AbortSignal,
  ): Promise<ArchiveResult> {
    const route = this.config.routes.find((r) => r.id === id);
    const client = this.supportedClient();
    if (!route || !client || signal.aborted) throw Error("archive_unavailable");
    for (const [key, p] of this.previews) if (p.expires <= Date.now()) this.previews.delete(key);
    const result: ArchiveResult = { items: [], archived: 0, skipped: 0 };
    if (!tickets) {
      for (const task of this.store.finishedTasks(id)) {
        if (result.items.length >= 10) break;
        const updated = await this.inspect(client, route, task, signal);
        if (!updated) continue;
        const ticket = randomUUID();
        if (this.previews.size >= 256) this.previews.delete(this.previews.keys().next().value!);
        this.previews.set(ticket, { task, route: id, updated, expires: Date.now() + 300000 });
        result.items.push({ ticket, agent: task.agent, task: shortId(task.root), at: task.at });
      }
      return result;
    }
    for (const ticket of tickets) {
      const preview = this.previews.get(ticket);
      result.skipped++;
      if (!preview || preview.route !== id) continue;
      this.previews.delete(ticket);
      const { task } = preview;
      if (this.busy.has(task.agent)) continue;
      const updated = await this.inspect(client, route, task, signal);
      const current = this.store.finishedTasks(id, task.root)[0];
      if (
        !current ||
        current.latest !== task.latest ||
        current.agent !== task.agent ||
        preview.expires <= Date.now() ||
        updated !== preview.updated ||
        this.busy.has(task.agent) ||
        signal.aborted ||
        this.verified() !== client
      )
        continue;
      this.busy.add(task.agent);
      try {
        const receipt = await client.archiveAgent(task.agent);
        const after = (await client.fetchAgent(task.agent))?.agent;
        if (
          receipt.archivedAt &&
          after?.id === task.agent &&
          after.archivedAt === receipt.archivedAt
        ) {
          this.store.setTaskArchived(task.root, true);
          result.archived++;
          result.skipped--;
        }
      } catch {
        // An interrupted archive can already have committed. Do not retry the write.
        if (signal.aborted || this.verified() !== client) throw Error("archive_unavailable");
      } finally {
        this.busy.delete(task.agent);
      }
    }
    return result;
  }
}
