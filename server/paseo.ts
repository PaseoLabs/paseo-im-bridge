import { TaskArchive, conversationKey, workspaceAgentKey } from "./task-archive.js";
import { groupWorkspaces } from "./destinations.js";
import { profiles, type Binding, resolveProfile } from "./profiles.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createHostClient, lookupAgent } from "./host.js";
import type { HostClient, HostAgent } from "./host.js";
import {
  GROUP_CHAT,
  showProgressDetails,
  stableAgentId,
  type Config,
  type Route,
} from "./config.js";
import { interruption, preflightInterruption } from "./recovery.js";
import { privateAnswer, privateMilestone, toolActivity } from "./progress.js";
import { Store } from "./store.js";
import { dedicatedDM, shortId, visible, type WorkspacePin, type Workspace } from "./workspaces.js";
import { taskTitle, type TaskTarget } from "./tasks.js";
import { DeliveryError } from "./worker.js";
import type { AgentPort, Observation, Log, PrivateMedia, TaskFile, TurnAccess } from "./worker.js";
import {
  anchorSchema,
  cooperativeDeliveryEnd,
  ownedPrompt,
  verifyReviewerTurns,
  selectResponse,
  TurnAccessChanged,
  type TurnAnchor,
} from "./timeline.js";
import { DestinationUnavailableError, type AgentIdentity } from "./source.js";

type Terminal = Parameters<Store["recordTerminal"]>[2];
const subscriptionIdleMs = 60_000;
interface Subscription {
  readonly ready: Promise<void>;
  release(): Promise<void>;
}
function stateAccess(agent: HostAgent): Exclude<TurnAccess, "steer"> {
  if (agent.pendingPermissions.length) return "permission";
  return !agent.activeTurn && (agent.status === "idle" || agent.status === "closed")
    ? "idle"
    : "wait";
}
export class Paseo implements AgentPort {
  readonly taskArchive: TaskArchive;
  archiving(id: string) {
    return this.taskArchive.busy.has(id);
  }
  private readonly reviewerProofs = new Set<string>();
  private client: HostClient | undefined;
  private readonly subscriptions = new Map<string, { handle: Subscription; lastUse: number }>();
  // Keep uncommitted evidence across a reconnect. A different event for the same
  // turn must still produce a conflict, even if the first write failed.
  private readonly unrecorded = new Map<string, Map<string, Set<Terminal>>>();
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly log: Log,
    private readonly password?: string,
  ) {
    this.taskArchive = new TaskArchive(config, store, () => this.verified());
  }
  async connect(): Promise<void> {
    if (this.client?.isConnected) {
      this.verified();
      return;
    }
    await this.close();
    // Reconnect is bridge-owned. No RPC may queue while an unverified new server is handshaking.
    this.client = createHostClient(this.config.paseo.url, {
      clientId: `feishu-${this.config.feishu.appId}`,
      clientType: "mcp",
      ...(this.password ? { password: this.password } : {}),
      reconnect: { enabled: false },
      connectTimeoutMs: 15000,
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => this.log("paseo_sdk_warning", {}),
        error: () => this.log("paseo_sdk_error", {}),
      },
    });
    await this.client.connect();
    this.verified();
  }
  capabilities(): { connected: boolean } {
    const info = this.client?.getLastServerInfoMessage();
    return {
      connected: Boolean(this.client?.isConnected && info?.serverId === this.config.paseo.serverId),
    };
  }
  private verified(): HostClient {
    const client = this.client;
    if (!client?.isConnected) throw new Error("paseo_connection_not_verified");
    const info = client.getLastServerInfoMessage();
    if (info?.serverId !== this.config.paseo.serverId)
      throw new Error("paseo_server_identity_mismatch");
    return client;
  }
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.recovery.clear();
    this.subscriptions.clear();
    if (client) await client.close();
  }
  releaseIdle(inUse: (agentId: string) => boolean) {
    const cutoff = Date.now() - subscriptionIdleMs;
    for (const [agentId, watch] of this.subscriptions) {
      if (watch.lastUse > cutoff || inUse(agentId)) continue;
      this.subscriptions.delete(agentId);
      void watch.handle
        .release()
        .catch(() => this.log("paseo_timeline_release_failed", { agentId }));
    }
    for (const id of this.unrecorded.keys()) {
      if (!this.subscriptions.has(id) && !inUse(id)) this.unrecorded.delete(id);
    }
  }

  private record(agentId: string, turnId: string, state: Terminal) {
    try {
      this.store.recordTerminal(agentId, turnId, state);
    } catch {
      const turns = this.unrecorded.get(agentId) ?? new Map<string, Set<Terminal>>();
      const pending = turns.get(turnId) ?? new Set<Terminal>();
      pending.add(state);
      turns.set(turnId, pending);
      this.unrecorded.set(agentId, turns);
      this.log("paseo_terminal_persistence_failed", { agentId });
    }
  }

  private terminal(agentId: string, turnId: string) {
    const turns = this.unrecorded.get(agentId);
    const pending = turns?.get(turnId);
    if (turns && pending) {
      try {
        for (const state of pending) this.store.recordTerminal(agentId, turnId, state);
      } catch {
        return "unconfirmed";
      }
      turns.delete(turnId);
      if (!turns.size) this.unrecorded.delete(agentId);
    }
    return this.store.terminal(agentId, turnId);
  }

  private async watch(agentId: string): Promise<void> {
    const client = this.verified();
    let watch = this.subscriptions.get(agentId);
    if (!watch) {
      const handle = client.subscribeAgentTimeline(agentId, (message) => {
        if (!watch || this.subscriptions.get(agentId) !== watch || this.client !== client) return;
        if (message.type === "agent.timeline.error") {
          // The SDK releases a failed subscription. Forget only this generation.
          this.subscriptions.delete(agentId);
          return;
        }
        if (
          message.type !== "agent_stream" ||
          message.payload.agentId !== agentId ||
          !this.capabilities().connected
        )
          return;
        const event = message.payload.event;
        if (
          (event.type === "turn_completed" ||
            event.type === "turn_failed" ||
            event.type === "turn_canceled") &&
          event.turnId
        ) {
          this.record(
            agentId,
            event.turnId,
            event.type === "turn_completed"
              ? "completed"
              : event.type === "turn_failed"
                ? (interruption(event.code) ?? "failed")
                : "canceled",
          );
        }
      });
      watch = { handle, lastUse: Date.now() };
      this.subscriptions.set(agentId, watch);
    }
    watch.lastUse = Date.now();
    try {
      await watch.handle.ready;
    } catch (error) {
      if (this.subscriptions.get(agentId) === watch) this.subscriptions.delete(agentId);
      throw error;
    }
    if (this.subscriptions.get(agentId) !== watch) throw new Error("timeline_connection_lost");
  }
  async sessionTitle(id: string) {
    const client = this.verified();
    const result = await lookupAgent(client, id);
    if (this.verified() !== client || result?.agent.id !== id) return;
    return result.agent.title?.trim().slice(0, 128) || undefined;
  }
  async groupOptions() {
    const client = this.verified();
    const [workspaces, roles] = await Promise.all([groupWorkspaces(client), profiles(client)]);
    if (this.verified() !== client) throw Error("paseo_connection_changed");
    const reserved = this.store.reservedPrivateWorkspaces();
    return {
      workspaces: workspaces.filter((w) => !reserved.has(w.id)),
      profiles: roles.map((p) => p.ref),
    };
  }
  async sharedTargetAvailable(id: string, cwd: string, ref?: Binding) {
    return (
      (await this.groupWorkspaceAvailable(id, cwd)) &&
      (!ref || !!(await resolveProfile(this.verified(), ref)))
    );
  }
  async groupWorkspaceAvailable(id: string, cwd: string) {
    const client = this.verified();
    const workspace = await client.fetchWorkspace(id);
    if (this.verified() !== client) throw new Error("paseo_connection_changed");
    return (
      !!workspace &&
      workspace.id === id &&
      !this.store.reservedPrivateWorkspaces().has(id) &&
      visible(workspace) &&
      workspace.workspaceDirectory === cwd
    );
  }
  async describe(
    agentId: string,
    projectId?: string,
    selected?: Pick<Workspace, "id" | "projectId">,
  ): Promise<AgentIdentity> {
    const { workspace, identity } = await this.resolveWorkspace(agentId);
    if (
      selected &&
      (!visible(workspace) ||
        workspace.id !== selected.id ||
        workspace.projectId !== selected.projectId)
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    if (projectId && (workspace.projectId !== projectId || workspace.workspaceKind !== "worktree"))
      throw new DestinationUnavailableError("agent_not_authorized");
    return identity;
  }
  async describeTaskWorkspace(agentId: string, workspaceId: string, projectId: string) {
    const { workspace, identity, directory } = await this.localWorkspace(agentId, workspaceId);
    if (workspace.projectId !== projectId || workspace.workspaceKind !== "worktree")
      throw new DestinationUnavailableError("agent_not_authorized");
    return { identity, directory };
  }
  async localWorkspace(agentId: string, workspaceId: string) {
    const endpoint = new URL(this.config.paseo.url);
    const client = this.verified();
    if (
      !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) ||
      (
        await readFile(
          join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "server-id"),
          "utf8",
        )
      ).trim() !== this.config.paseo.serverId
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    const { workspace, identity } = await this.resolveWorkspace(agentId, client);
    if (
      workspace.id !== workspaceId ||
      !workspace.workspaceDirectory ||
      !isAbsolute(workspace.workspaceDirectory)
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    return { workspace, identity, directory: workspace.workspaceDirectory };
  }
  private async resolveWorkspace(agentId: string, client = this.verified()) {
    const found = await lookupAgent(client, agentId);
    if (!found || found.agent.id !== agentId || found.agent.archivedAt)
      throw new DestinationUnavailableError("agent_unavailable");
    return this.findWorkspace(found.agent, client);
  }
  private async findWorkspace(agent: HostAgent, client: HostClient) {
    const agentId = agent.id;
    if (!agent.workspaceId) throw new DestinationUnavailableError("agent_unavailable");
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const workspaces = await client.fetchWorkspaces({
        includeBackground: true,
        filter: {
          idPrefix: agent.workspaceId,
          includeBackground: true,
          includeInternal: true,
        },
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      });
      const workspace = workspaces.entries.find((entry) => entry.id === agent.workspaceId);
      if (workspace) {
        if (workspace.archivingAt) throw new DestinationUnavailableError("agent_unavailable");
        if (this.verified() !== client) throw new Error("paseo_connection_changed");
        const identity: AgentIdentity = {
          serverId: this.config.paseo.serverId,
          agentId,
          agentName: agent.title || agentId,
          workspaceId: workspace.id,
          workspaceName: workspace.title || workspace.name,
        };
        return { identity, workspace };
      }
      const next = workspaces.pageInfo?.hasMore ? workspaces.pageInfo.nextCursor : null;
      if (!next) break;
      if (visited.has(next)) throw new Error("workspace_pagination_stalled");
      visited.add(next);
      cursor = next;
    } while (cursor);
    throw new DestinationUnavailableError("agent_unavailable");
  }

  // A confirmation names one observed archive event. Never take an arbitrary agent ID from the UI.
  private readonly recovery = new Map<
    string,
    { ticket: string; expires: number; workspace: string; archivedAt: string; route: string }
  >();
  private fixedPrivateRoute(id: string) {
    return this.config.routes.find(
      (r) => r.chatType === "p2p" && r.agent?.kind === "existing" && r.agent.agentId === id,
    );
  }

  private async fixedTarget(id: string, client: HostClient) {
    const agent = (await lookupAgent(client, id))?.agent;
    if (!agent || agent.id !== id || !agent.workspaceId)
      throw new DestinationUnavailableError("agent_unavailable");
    const route = this.fixedPrivateRoute(id);
    if (route) {
      if (
        agent.labels?.feishuBridge ||
        agent.labels?.feishuAssistant ||
        agent.labels?.feishuConversation ||
        this.store.reservedPrivateAgent(id)
      )
        throw new DestinationUnavailableError("agent_identity_collision");
    }
    const { workspace } = await this.findWorkspace(agent, client);
    return { agent, workspace, route };
  }

  async checkSession(id: string) {
    this.recovery.delete(id);
    const client = this.verified();
    const { agent, workspace, route } = await this.fixedTarget(id, client);
    if (!agent.archivedAt) return;
    const label =
      (agent.title || agent.provider || "Paseo").replace(/[\r\n]+/g, " ").slice(0, 80) +
      " · " +
      id.slice(0, 8);
    if (!route || client.getLastServerInfoMessage()?.features?.unarchiveAgent !== true)
      return { label };
    const ticket = randomUUID();
    this.recovery.set(id, {
      ticket,
      workspace: workspace.id,
      archivedAt: agent.archivedAt,
      route: route.id,
      expires: Date.now() + 300000,
    });
    return { label, ticket };
  }

  async restoreSession(ticket: string, signal: AbortSignal) {
    const entry = [...this.recovery].find(([, record]) => record.ticket === ticket);
    if (!entry) return false;
    const [id, record] = entry;
    this.recovery.delete(id);
    if (signal.aborted || Date.now() >= record.expires) return false;
    const client = this.verified();
    const { agent, workspace, route } = await this.fixedTarget(id, client);
    if (
      !route ||
      route.id !== record.route ||
      workspace.id !== record.workspace ||
      agent.archivedAt !== record.archivedAt ||
      signal.aborted ||
      Date.now() >= record.expires ||
      client.getLastServerInfoMessage()?.features?.unarchiveAgent !== true ||
      this.verified() !== client
    )
      return false;
    await client.unarchiveAgent(id, { timeout: 6000 });
    const current = await this.fixedTarget(id, client);
    return !current.agent.archivedAt && current.workspace.id === record.workspace;
  }

  private async taskDestination(route: Route) {
    if (!dedicatedDM(route) || route.agent?.kind !== "existing") return;
    const client = this.verified();
    const parent = (await lookupAgent(client, route.agent.agentId))?.agent;
    if (
      !parent ||
      parent.archivedAt ||
      parent.id !== route.agent.agentId ||
      !parent.workspaceId ||
      this.verified() !== client
    )
      return;
    const entry = await client.fetchWorkspace(parent.workspaceId);
    if (
      !entry ||
      entry.id !== parent.workspaceId ||
      !visible(entry) ||
      !entry.projectId ||
      this.store.reservedPrivateWorkspaces().has(entry.id) ||
      this.verified() !== client
    )
      return;
    return { parent, entry, client };
  }

  async taskWorkspace(route: Route): Promise<Workspace | undefined> {
    const destination = await this.taskDestination(route);
    if (!destination?.entry.projectId) return;
    return { id: destination.entry.id, projectId: destination.entry.projectId };
  }

  private async ensurePinned(route: Route, pin: WorkspacePin, knownId?: string): Promise<string> {
    if (route.userIds[0] !== pin.owner)
      throw new DestinationUnavailableError("agent_not_authorized");
    const destination = await this.taskDestination(route);
    if (
      !destination ||
      destination.entry.id !== pin.workspaceId ||
      destination.entry.projectId !== pin.projectId
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    const { parent, entry, client } = destination;
    const provider = parent.provider === "omp" ? "omp" : "codex";
    if (!this.store.independentTask(route.id, pin.request) || pin.origin)
      throw new DestinationUnavailableError("agent_not_authorized");
    const key = workspaceAgentKey(this.config, route, pin);
    const agentId = stableAgentId(key);
    if (knownId && knownId !== agentId)
      throw new DestinationUnavailableError("agent_identity_collision");
    let agent = (await lookupAgent(client, agentId))?.agent;
    if (!agent && !knownId) {
      if (
        !entry.workspaceDirectory ||
        !isAbsolute(entry.workspaceDirectory) ||
        (entry.setupStatus && entry.setupStatus !== "completed") ||
        this.verified() !== client
      )
        throw new DestinationUnavailableError("agent_unavailable");
      let launch = {};
      if (parent.provider === provider)
        launch = {
          ...(parent.model ? { model: parent.model } : {}),
          ...(parent.thinkingOptionId ? { thinkingOptionId: parent.thinkingOptionId } : {}),
        };
      agent = await client.createAgent({
        agentId,
        ...launch,
        workspaceId: entry.id,
        cwd: entry.workspaceDirectory,
        provider,
        modeId: provider === "omp" ? "ask" : "auto",
        ...(provider === "codex"
          ? {
              providerOptions: { sandbox_mode: "read-only", approval_policy: "on-request" },
            }
          : {}),
        title:
          "Feishu · " + (entry.title || entry.name).slice(0, 64) + " · " + shortId(pin.request),
        idempotencyKey: "feishu:" + agentId,
        labels: { feishuBridge: this.config.feishu.appId, feishuConversation: key },
      });
    }
    if (agent?.archivedAt && knownId) throw new DestinationUnavailableError("task_archived");
    if (!agent || agent.archivedAt) throw new DestinationUnavailableError("agent_unavailable");
    if (
      agent.id !== agentId ||
      agent.workspaceId !== entry.id ||
      agent.provider !== provider ||
      (provider === "codex" &&
        (agent.options?.sandbox_mode !== "read-only" ||
          agent.options.approval_policy !== "on-request")) ||
      (provider === "omp" && agent.currentModeId !== "ask") ||
      agent.labels.feishuConversation !== key ||
      agent.labels.feishuBridge !== this.config.feishu.appId
    )
      throw new DestinationUnavailableError("agent_identity_collision");
    return agentId;
  }

  async ensure(
    route: Route,
    conversation: string,
    knownId?: string,
    target?: TaskTarget,
  ): Promise<string> {
    const pin = this.store.workspacePin(route.id, conversation);
    if (pin) return this.ensurePinned(route, pin, knownId);
    const client = this.verified();
    const key = conversationKey(this.config, route, conversation);
    if (target) {
      const agentId = stableAgentId(key);
      const attempt = this.store.task(route.id, conversation)?.workspaceAttempt ?? 0;
      const workspaceKey = attempt ? `${key}:workspace:${attempt}` : key;
      const workspaceId =
        "wks_" + createHash("sha256").update(workspaceKey).digest("hex").slice(0, 16);
      if (knownId && knownId !== agentId)
        throw new DestinationUnavailableError("agent_identity_collision");
      let agent = (await lookupAgent(client, agentId))?.agent;
      if (!agent && !knownId && route.tasks) {
        const title = await taskTitle(this.store.getJob(conversation)?.text ?? "", target);
        const source = { kind: "worktree" as const, projectId: target.project.projectId };
        const created = await client.createWorkspace({
          workspaceId,
          title,
          idempotencyKey: "feishu-workspace:" + agentId + (attempt ? ":" + attempt : ""),
          source: target.pr
            ? {
                ...source,
                action: "checkout",
                checkoutSource: { kind: "change_request", forge: "github", number: target.pr },
              }
            : { ...source, action: "branch-off", branchName: "feishu/" + agentId },
        });
        if (
          created.error ||
          !created.workspace ||
          created.workspace.id !== workspaceId ||
          created.workspace.projectId !== target.project.projectId
        )
          throw new DestinationUnavailableError("workspace_create_failed");
        agent = await client.createAgent({
          agentId,
          workspaceId,
          cwd: created.workspace.workspaceDirectory,
          title,
          provider: route.tasks.provider,
          modeId: route.tasks.modeId,
          idempotencyKey: "feishu:" + agentId,
          labels: { feishuBridge: this.config.feishu.appId, feishuConversation: key },
        });
      }
      if (!agent || agent.archivedAt) throw new DestinationUnavailableError("agent_unavailable");
      if (
        agent.id !== agentId ||
        agent.workspaceId !== workspaceId ||
        agent.labels.feishuConversation !== key ||
        agent.labels.feishuBridge !== this.config.feishu.appId
      )
        throw new DestinationUnavailableError("agent_identity_collision");
      return agentId;
    }
    const defaultId =
      route.agent?.kind === "existing"
        ? route.agent.agentId
        : route.agent
          ? stableAgentId(key)
          : undefined;
    if (knownId && knownId !== defaultId && !route.reviewers)
      throw new DestinationUnavailableError("agent_not_authorized");
    const agentId = knownId ?? defaultId;
    if (!agentId) throw new DestinationUnavailableError("agent_not_authorized");
    if (
      route.automaticWorkspaceId &&
      (route.agent?.kind !== "per-thread" ||
        !(await this.groupWorkspaceAvailable(route.automaticWorkspaceId, route.agent.cwd)) ||
        this.verified() !== client)
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    const ref = route.automaticProfile;
    const launch = ref ? await resolveProfile(client, ref) : undefined;
    if (ref && (!launch || this.verified() !== client))
      throw new DestinationUnavailableError("agent_not_authorized");
    let found = await lookupAgent(client, agentId);
    if (!found && !knownId && route.agent?.kind === "per-thread") {
      const agent = await client.createAgent({
        agentId,
        provider: route.agent.provider,
        cwd: route.agent.cwd,
        modeId: route.agent.modeId,
        // Codex exposes read-only through provider options, not the Paseo mode picker.
        ...(route.automaticWorkspaceId
          ? {
              workspaceId: route.automaticWorkspaceId,
              ...launch,
              ...(ref?.provider === "omp"
                ? {}
                : {
                    providerOptions: { sandbox_mode: "read-only", approval_policy: "on-request" },
                  }),
            }
          : {}),
        title: route.automaticWorkspaceId
          ? `飞书 · ${route.chatId.slice(-6)} · ${conversation === GROUP_CHAT ? "群聊" : conversation.slice(-6)}`
          : `Feishu ${route.id}`,
        idempotencyKey: `feishu:${agentId}`,
        labels: {
          feishuBridge: this.config.feishu.appId,
          feishuConversation: key,
          ...(ref ? { feishuProfile: ref.revision } : {}),
          ...(route.automaticWorkspaceId ? { feishuAutomaticGroup: route.id } : {}),
        },
      });
      found = { agent, project: null };
    }
    if (found?.agent.archivedAt && knownId && this.store.independentTask(route.id, conversation))
      throw new DestinationUnavailableError("task_archived");
    if (!found || found.agent.archivedAt)
      throw new DestinationUnavailableError("agent_unavailable");
    if (
      route.automaticWorkspaceId &&
      (found.agent.workspaceId !== route.automaticWorkspaceId ||
        route.agent?.kind !== "per-thread" ||
        found.agent.provider !== route.agent.provider ||
        found.agent.currentModeId !== route.agent.modeId ||
        found.agent.labels.feishuProfile !== ref?.revision ||
        (!!launch?.model && found.agent.model !== launch.model) ||
        (!!launch?.thinkingOptionId && found.agent.thinkingOptionId !== launch.thinkingOptionId) ||
        (ref?.provider !== "omp" &&
          (found.agent.options?.sandbox_mode !== "read-only" ||
            found.agent.options?.approval_policy !== "on-request")) ||
        found.agent.labels.feishuAutomaticGroup !== route.id ||
        found.agent.cwd !== route.agent.cwd)
    )
      throw new DestinationUnavailableError("agent_not_authorized");
    if (route.reviewers) return agentId;
    if (
      route.agent?.kind === "per-thread" &&
      (found.agent.labels.feishuBridge !== this.config.feishu.appId ||
        found.agent.labels.feishuConversation !== key)
    )
      throw new DestinationUnavailableError("agent_identity_collision");
    // Existing documented fetch path loads a closed persisted session without submitting a prompt.
    const loaded = await client.fetchAgentTimeline(agentId, { limit: 1 });
    if (loaded.error) throw new Error("agent_initialization_failed");
    return agentId;
  }
  async anchor(agentId: string, messageId: string): Promise<string> {
    await this.watch(agentId);
    const client = this.verified();
    const page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 1 });
    if (
      page.error ||
      !page.epoch ||
      page.agentId !== agentId ||
      page.agent?.id !== agentId ||
      page.agent.archivedAt
    )
      throw new Error("timeline_anchor_unavailable");
    // The daemon builds the agent snapshot before querying timeline rows. Require
    // idleness after that cursor too, so a foreign turn cannot straddle our cut.
    if (
      stateAccess(page.agent) !== "idle" ||
      page.hasNewer ||
      page.gap ||
      page.staleCursor ||
      page.reset ||
      (await this.turnAccess(agentId, null)) !== "idle" ||
      this.verified() !== client
    )
      throw new TurnAccessChanged();
    const anchor: TurnAnchor = {
      agentId,
      messageId,
      epoch: page.epoch,
      seq: page.window.nextSeq - 1,
      since: Date.now(),
      idleBoundary: true,
    };
    return JSON.stringify(anchorSchema.parse(anchor));
  }
  private async history(client: HostClient, agentId: string, anchor: TurnAnchor) {
    const page = await client.fetchAgentTimeline(agentId, {
      direction: "after",
      cursor: { epoch: anchor.epoch, seq: anchor.seq },
      limit: 0,
      wholeTurns: true,
    });
    if (
      page.error ||
      page.agentId !== agentId ||
      page.agent?.id !== agentId ||
      page.agent.archivedAt ||
      this.verified() !== client
    )
      throw new Error("timeline_observation_unavailable");
    if (page.window.minSeq > anchor.seq + 1) return { ...page, agent: page.agent, gap: true };
    return { ...page, agent: page.agent };
  }
  private async observationPage(
    client: HostClient,
    agentId: string,
    anchor: TurnAnchor,
    encodedAnchor?: string,
  ) {
    const history = await this.history(client, agentId, anchor);
    const route = this.fixedPrivateRoute(agentId);
    const job = route && this.store.getJob(anchor.messageId);
    const privateServerId =
      route &&
      job &&
      job.routeId === route.id &&
      job.agentId === agentId &&
      job.anchor === encodedAnchor &&
      job.senderType === "user" &&
      route.userIds.length === 1 &&
      route.userIds[0] === job.senderId
        ? this.config.paseo.serverId
        : undefined;
    const ownerDelivery =
      !!privateServerId && !!job?.privateReceipt && !!route && dedicatedDM(route);
    const page = privateServerId
      ? await verifyReviewerTurns(
          history,
          anchor,
          privateServerId,
          (id) => client.fetchAgentTimeline(id, { direction: "tail", limit: 40, wholeTurns: true }),
          this.reviewerProofs,
        ).catch((error) => {
          // A collaborator may already be gone. Keep the unverified history
          // for final delivery only. Access checks still require proof.
          if (!ownerDelivery) throw error;
          return history;
        })
      : history;
    if (this.verified() !== client) throw new Error("timeline_observation_unavailable");
    return { page, route, job, privateServerId, ownerDelivery };
  }
  private async liveOwner(agentId: string, anchor: TurnAnchor, readAnchor?: string) {
    const client = this.verified();
    const { page, privateServerId } = await this.observationPage(
      client,
      agentId,
      anchor,
      readAnchor,
    );
    const { agent } = page;
    const access = stateAccess(agent);
    if (access === "idle") return { access: await this.idleQueue(client, agentId) };
    if (
      access !== "wait" ||
      agent.status !== "running" ||
      !agent.activeTurn ||
      !agent.capabilities.supportsToolInvocations ||
      !agent.capabilities.supportsMcpServers
    )
      return { access };
    const own = ownedPrompt(page, anchor, privateServerId);
    if (
      !("turnId" in own) ||
      own.turnId !== agent.activeTurn.turnId ||
      this.terminal(agentId, own.turnId)
    )
      return { access };
    const latest = (await client.fetchAgent(agentId))?.agent;
    if (!latest || latest.id !== agentId || latest.archivedAt || this.verified() !== client)
      throw new Error("live_agent_unavailable");
    if (latest.pendingPermissions.length) return { access: "permission" as const };
    if (
      latest.status !== "running" ||
      latest.activeTurn?.turnId !== own.turnId ||
      latest.provider !== agent.provider ||
      !latest.capabilities.supportsToolInvocations ||
      !latest.capabilities.supportsMcpServers
    )
      return { access: "wait" as const };
    return { access: "steer" as const, page, turnId: own.turnId };
  }
  private async idleQueue(client: HostClient, agentId: string): Promise<"idle" | "wait"> {
    const features = client.getLastServerInfoMessage()?.features;
    if (!features?.nonAgentMessageQueue || !features.agentMessageQueue) return "wait";
    const queue = await client.listAgentQueue(agentId);
    return !queue.held && !queue.items.length ? "idle" : "wait";
  }
  async turnAccess(
    agentId: string,
    ownerAnchor: string | null,
    checkUpdates = false,
  ): Promise<TurnAccess> {
    if (ownerAnchor) {
      const anchor = anchorSchema.parse(JSON.parse(ownerAnchor));
      if (anchor.agentId !== agentId) return "wait";
      // Only the read check accepts proven child receipts. Steering and approvals
      // independently require the original strict ownership check.
      return (await this.liveOwner(agentId, anchor, checkUpdates ? ownerAnchor : undefined)).access;
    }
    const client = this.verified();
    const found = await client.fetchAgent(agentId);
    if (!found || found.agent.id !== agentId || found.agent.archivedAt)
      throw new DestinationUnavailableError("agent_unavailable");
    const access = stateAccess(found.agent);
    return access === "idle" ? this.idleQueue(client, agentId) : access;
  }
  async correctionAnchor(
    agentId: string,
    messageId: string,
    ownerAnchor: string,
  ): Promise<string | null> {
    const anchor = anchorSchema.parse(JSON.parse(ownerAnchor));
    if (anchor.agentId !== agentId) return null;
    await this.watch(agentId);
    const live = await this.liveOwner(agentId, anchor);
    if (
      live.access !== "steer" ||
      (anchor.cooperative &&
        cooperativeDeliveryEnd(live.page, anchor.cooperative, anchor.messageId) === undefined)
    )
      return null;
    return JSON.stringify({
      ...anchor,
      messageId,
      since: Date.now(),
      cooperative: {
        rootId: anchor.cooperative?.rootId ?? anchor.messageId,
        turnId: live.turnId,
        afterSeq: live.page.window.nextSeq - 1,
        receipt: randomUUID(),
      },
    } satisfies TurnAnchor);
  }
  async uploadFile(file: TaskFile) {
    const client = this.verified();
    const uploaded = await client.uploadFile(file).catch(() => null);
    if (
      !uploaded?.file ||
      uploaded.error ||
      uploaded.file.size !== file.bytes.length ||
      this.verified() !== client
    )
      throw new DeliveryError("permanent", "upload_unavailable");
    return uploaded.file;
  }
  async send(
    agentId: string,
    messageId: string,
    text: string,
    images?: PrivateMedia["images"],
    files?: Awaited<ReturnType<Paseo["uploadFile"]>>[],
  ): Promise<void | "queued"> {
    let client: HostClient;
    try {
      client = this.verified();
      if ((await this.turnAccess(agentId, null)) !== "idle" || this.verified() !== client)
        throw new TurnAccessChanged();
    } catch (error) {
      // No send RPC has been issued, unlike a rejected transport/ACK below.
      throw new TurnAccessChanged(preflightInterruption(error));
    }
    // Even if an unrelated turn starts after preflight, queue admission cannot
    // steer, deny its permissions or replace it. The unguarded stop/steer RPCs can.
    const result = await client.sendAgentMessage(agentId, text, {
      messageId,
      activeTurnBehavior: "queue",
      ...(images?.length ? { images } : {}),
      ...(files?.length ? { attachments: files } : {}),
    });
    if (result.messageId && result.messageId !== messageId)
      throw new Error("unexpected_queue_receipt");
    return result.deliveryStatus;
  }
  async observe(agentId: string, encodedAnchor: string, stop = false): Promise<Observation> {
    const anchor = anchorSchema.parse(JSON.parse(encodedAnchor));
    if (anchor.agentId !== agentId)
      return { state: "unknown", code: "stored_agent_identity_mismatch" };
    await this.watch(agentId);
    const client = this.verified();
    let successfulTerminalObserved = false;
    const readResponse = async (): Promise<Observation> => {
      const { page, route, job, privateServerId, ownerDelivery } = await this.observationPage(
        client,
        agentId,
        anchor,
        encodedAnchor,
      );
      const agent = page.agent;
      const observed = selectResponse(
        page,
        anchor,
        {
          privateServerId,
          ownerDelivery,
          status: agent.status,
          activeTurnId: agent.activeTurn?.turnId ?? null,
          pendingPermissions: agent.pendingPermissions.length > 0,
        },
        (turnId) => {
          const terminal = this.terminal(agentId, turnId);
          if (terminal === "completed") successfulTerminalObserved = true;
          return terminal;
        },
        Date.now(),
        stop,
      );
      if (observed.state === "running" || observed.state === "permission") {
        const strict = ownedPrompt(page, anchor);
        const own = "turnId" in strict ? strict : ownedPrompt(page, anchor, privateServerId);
        if ("turnId" in own) {
          this.store.observeActivity(
            anchor.messageId,
            page.window.nextSeq,
            observed.state === "permission" ? "permission" : null,
          );
          // Corrections share a turn. Attribute only work after the agent actually read this input.
          const after = anchor.cooperative
            ? cooperativeDeliveryEnd(page, anchor.cooperative, anchor.messageId)
            : own.promptEnd;
          if (agent.activeTurn?.turnId === own.turnId && after !== undefined) {
            // Child completions move the final-answer boundary, not the start of this run.
            const boundary = page.entries.find(
              (e) =>
                e.turnId === own.turnId &&
                (anchor.cooperative
                  ? e.seqEnd === after
                  : e.item.type === "user_message" && e.item.clientMessageId === anchor.messageId),
            );
            const since = Date.parse(boundary?.timestamp ?? "");
            this.store.matchProgress(
              anchor.messageId,
              Number.isFinite(since) ? Math.max(since, anchor.since) : null,
              agent.workspaceId,
              toolActivity(page.entries, own.turnId, after, this.config.englishStatus),
              privateServerId && route && showProgressDetails(this.config, route)
                ? privateMilestone(page.entries, own.turnId, after)
                : null,
            );
          }
        }
      }
      if (
        privateServerId &&
        job &&
        job.state === "running" &&
        !anchor.cooperative &&
        (observed.state === "running" || observed.state === "completed")
      ) {
        const q = this.store.pendingQuestion(job);
        if (q) {
          const own = ownedPrompt(page, anchor, privateServerId);
          if (
            "turnId" in own &&
            (observed.state === "completed" || agent.activeTurn?.turnId === own.turnId)
          ) {
            const reply = privateAnswer(page.entries, own.turnId, own.promptEnd, q.receipt);
            if (reply) return { ...observed, sideReply: reply };
          }
        }
      }
      // A single turn can wait on several distinct permissions. Never put the tool request in the notice.
      const request = agent.pendingPermissions[0];
      if (observed.state === "permission" && request?.id)
        return {
          ...observed,
          permissionKey: createHash("sha256").update(request.id).digest("hex").slice(0, 32),
        };
      return observed;
    };
    let result = await readResponse();
    if (
      !anchor.cooperative &&
      result.state === "unknown" &&
      result.code === "submitted_prompt_not_identifiable" &&
      client.getLastServerInfoMessage()?.features?.agentMessageQueue
    ) {
      const queue = await client.listAgentQueue(agentId);
      if (queue.items.some((item) => item.id === anchor.messageId)) {
        this.store.observeActivity(anchor.messageId, null, "queued");
        return { state: "running" };
      }
      // Admission may have moved it from the queue into history between snapshots.
      result = await readResponse();
    }
    // Completion may arrive while an older history RPC is in flight. Only a subsequent snapshot
    // can contain the final answer; never finalize the pre-completion page using a newer terminal.
    return successfulTerminalObserved ? readResponse() : result;
  }
}
