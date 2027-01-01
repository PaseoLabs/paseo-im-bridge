import { shortId } from "./workspaces.js";
import { supportsNewTask } from "./chat-commands.js";
import type { ChannelSnapshot, Diagnosis, GroupEdit } from "../shared/status.js";
import { GROUP_CHAT, DIRECT_CHAT, type Config } from "./config.js";
import type { Log } from "./worker.js";
import { pluginOptions } from "./plugin-config.js";
import { startService, type BridgeService } from "./service.js";
import type { Action } from "./actions.js";
import { executeAction } from "./actions.js";

export type RuntimeState = "starting" | "running" | "retrying" | "stopped";
export interface ChannelRuntime {
  readonly id: string;
  snapshot(): ChannelSnapshot;
  start(): void;
  close(): Promise<void>;
}

// The host must finish loading plugins before its external WebSocket accepts connections.
export class FeishuRuntime implements ChannelRuntime {
  readonly id = "feishu";
  private readonly stop = new AbortController();
  private current?: BridgeService;
  private timer?: NodeJS.Timeout;
  private launching?: Promise<void>;
  private readonly calls = new Set<Promise<void>>();
  private failures = 0;
  state: RuntimeState = "starting";
  fault = "";
  constructor(
    readonly config: Config,
    private path: string,
    private log: Log,
    private readonly isolated = false,
  ) {}

  start() {
    if (this.launching || this.stop.signal.aborted || this.current) return;
    clearTimeout(this.timer);
    this.launching = this.open().finally(() => {
      delete this.launching;
    });
  }

  private async open() {
    try {
      const options = pluginOptions(this.path, this.config, this.isolated);
      const service = await startService(this.config, this.log, {
        ...options,
        signal: this.stop.signal,
      });
      if (this.stop.signal.aborted) {
        await service.close();
        return;
      }
      this.current = service;
      this.state = "running";
      this.fault = "";
    } catch (error) {
      if (this.stop.signal.aborted) return;
      this.state = "retrying";
      this.fault =
        error instanceof Error && "code" in error && error.code === "EADDRINUSE"
          ? "port_in_use"
          : error instanceof Error && /^[a-z][a-z0-9_]{1,70}$/.test(error.message)
            ? error.message
            : "startup_failed";
      const delay = Math.min(60000, 2000 * 2 ** Math.min(5, this.failures++));
      this.log("channel_waiting", { channel: this.id, reason: this.fault, delay });
      this.timer = setTimeout(() => this.start(), delay);
    }
  }

  private readonly groupNames = new Map<string, string | undefined>();
  private displayName(chatId: string) {
    const service = this.current;
    if (service && !this.groupNames.has(chatId)) {
      this.groupNames.set(chatId, undefined);
      void service
        .groupName(chatId)
        .then((name) => this.groupNames.set(chatId, name))
        .catch(() => {});
    }
    return this.groupNames.get(chatId);
  }

  private readonly titles = new Map<string, { title: string | undefined; until: number }>();
  private sessionTitle(id: string) {
    const cached = this.titles.get(id);
    const service = this.current;
    if (service && (!cached || cached.until <= Date.now())) {
      const item = { title: cached?.title, until: Date.now() + 60000 };
      this.titles.set(id, item);
      void service
        .sessionTitle(id)
        .then((title) => {
          item.title = title;
        })
        .catch(() => {});
    }
    return cached?.title;
  }
  snapshot() {
    const ctx = this.current?.context;
    const canArchive = this.current?.canArchiveTasks() ?? false;
    return {
      channel: this.id,
      domain: this.config.feishu.domain,
      botName: this.current?.botName,
      state: this.state,
      fault: this.fault,
      ready: ctx?.ready() ?? false,
      ...(this.config.groupDefaults
        ? {
            groupDefaults: {
              workspace: this.config.groupDefaults.cwd,
              access: this.config.groupDefaults.access,
              requireConfirmation: this.config.groupDefaults.requireConfirmation,
              groups:
                this.current?.groups.list().map((group) => ({
                  ...group,
                  name:
                    group.state === "blocked"
                      ? this.groupNames.get(group.chatId)
                      : this.displayName(group.chatId),
                })) ?? [],
            },
          }
        : {}),
      routes: (ctx?.config.routes ?? this.config.routes).map((route) => {
        const session =
          route.agent?.kind === "existing"
            ? route.agent.agentId
            : route.automaticWorkspaceId
              ? ctx?.store.session(route.id, route.chatType === "group" ? GROUP_CHAT : DIRECT_CHAT)
              : undefined;
        const counts = ctx?.store.counts(route.id) ?? {};
        const issues = ctx?.store.attention(route.id) ?? [];
        return {
          id: route.id,
          type: route.chatType,
          ...(session ? { session, sessionTitle: this.sessionTitle(session) } : {}),
          projects: route.tasks?.projects.length ?? 0,
          users: route.userIds.length,
          ...(route.tasks ? { taskMode: route.tasks.provider + " · " + route.tasks.modeId } : {}),
          active: (counts["inbox.running"] ?? 0) + (counts["inbox.dispatching"] ?? 0),
          queued: (counts["inbox.queued"] ?? 0) + (counts["outbox.queued"] ?? 0),
          attention: issues.length,
          hasActivity: Object.values(counts).some((n) => n > 0),
          canManageTasks: canArchive && supportsNewTask(route),
          issues: issues.slice(0, 5).map((item) => ({
            state: String(item.state),
            direction: String(item.direction),
            code: String(item.error ?? ""),
            ...(item.direction === "inbox" && typeof item.id === "string"
              ? { request: shortId(item.id) }
              : {}),
            agent: item.agentId ? String(item.agentId) : null,
          })),
        };
      }),
    };
  }

  activity(id: string) {
    const ctx = this.current?.context;
    if (!ctx || this.stop.signal.aborted || !ctx.config.routes.some((r) => r.id === id))
      return null;
    return ctx.store
      .activity(id)
      .slice(0, 10)
      .map((row) => ({
        direction: row.direction === "inbox" ? ("inbox" as const) : ("outbox" as const),
        state: String(row.state),
        at: Number(row.createdAt),
        ...(row.direction === "inbox" && typeof row.messageId === "string"
          ? { request: shortId(row.messageId) }
          : {}),
        agent: typeof row.agentId === "string" ? row.agentId : null,
      }));
  }

  private restoring = false;
  async restoreSession(ticket: string) {
    return (await this.lifecycle((service) => service.restoreSession(ticket))) ?? false;
  }
  taskArchive(route: string, tickets?: string[]) {
    return this.lifecycle((service) => service.taskArchive(route, tickets));
  }
  private async lifecycle<T>(action: (service: BridgeService) => Promise<T>) {
    const service = this.current;
    if (!service || this.stop.signal.aborted || this.checking || this.restoring) return null;
    this.restoring = true;
    const pending = Promise.resolve().then(() => action(service));
    const drain = pending.then(
      () => {},
      () => {},
    );
    this.calls.add(drain);
    try {
      return await pending;
    } catch {
      return null;
    } finally {
      this.calls.delete(drain);
      this.restoring = false;
    }
  }

  private checking?: Promise<Diagnosis>;
  async diagnose(): Promise<Diagnosis> {
    if (!this.current || this.stop.signal.aborted || this.restoring)
      return { state: "unavailable" };
    this.checking ??= this.current.diagnose().finally(() => {
      delete this.checking;
    });
    return this.checking;
  }

  groupOptions() {
    return this.lifecycle((service) => service.groupOptions());
  }
  async changeGroup(cmd: GroupEdit) {
    return (
      (await this.lifecycle(async (service) => {
        if (cmd.action === "block") return service.groups.block(cmd.id, cmd.revision);
        return service.groups.configure(
          cmd,
          service.ensureGroup,
          () => !this.stop.signal.aborted && !this.busyRoute(cmd.id),
        );
      })) ?? false
    );
  }

  owns(agentId: string) {
    const store = this.stop.signal.aborted ? undefined : this.current?.context.store;
    return !!(
      store?.automaticRoute(agentId) ||
      store?.reservedPrivateAgent(agentId) ||
      store?.privateWorkspaceRoute(agentId) ||
      this.config.routes.some((r) => r.agent?.kind === "existing" && r.agent.agentId === agentId)
    );
  }

  async invoke(agentId: string, group: string | undefined, action: Action, signal: AbortSignal) {
    const ctx = this.current?.context;
    if (!ctx || this.stop.signal.aborted || signal.aborted)
      return { isError: true, text: "IM Bridge unavailable" };
    const automaticRoute = ctx.store.automaticRoute(agentId);
    if (automaticRoute && (action.kind !== "updates" || group !== automaticRoute))
      return {
        isError: true,
        text: "This agent can only read updates in its original group topic.",
      };
    if (ctx.store.reservedPrivateAgent(agentId))
      return { isError: true, text: "This private Feishu workspace is retired." };
    const privateRoute =
      ctx.store.privateWorkspaceRoute(agentId) ??
      this.config.routes.find(
        (r) => r.chatType === "p2p" && r.agent?.kind === "existing" && r.agent.agentId === agentId,
      )?.id;
    if (privateRoute && (action.kind !== "updates" || group !== privateRoute))
      return { isError: true, text: "This agent is scoped to a private Feishu workspace." };
    const groups = this.config.routes.filter((r) => r.reviewers !== undefined);
    const id = group ?? (groups.length === 1 ? groups[0]?.id : undefined);
    const route = ctx.config.routes.find(
      (r) =>
        r.id === id &&
        (r.reviewers !== undefined ||
          (action.kind === "updates" && r.automaticWorkspaceId && automaticRoute === id) ||
          (action.kind === "updates" &&
            r.chatType === "p2p" &&
            r.agent?.kind === "existing" &&
            (r.agent.agentId === agentId || (supportsNewTask(r) && privateRoute === r.id)))),
    );
    if (!route || !/^[A-Za-z0-9_-]{1,256}$/.test(agentId))
      return { isError: true, text: "Choose an authorized Feishu route." };
    const unknown = {
      isError: true,
      text:
        action.kind === "updates"
          ? "Update check unconfirmed. Do not publish. Retry with the same cursor."
          : "Request unconfirmed. Check delivery with the same idempotency key before retrying.",
    };
    let result = unknown;
    const call = executeAction(ctx, { route, agentId }, action, (code, body) => {
      result = { isError: code >= 400, text: JSON.stringify(body) };
    });
    this.calls.add(call);
    try {
      await call;
      return result;
    } catch {
      return unknown;
    } finally {
      this.calls.delete(call);
    }
  }

  canReconfigure() {
    if (!this.current || this.calls.size || this.checking) return false;
    return this.current.context.config.routes.every((route) => !this.busyRoute(route.id));
  }
  private busyRoute(id: string) {
    const counts = this.current!.context.store.counts(id);
    return [
      "inbox.running",
      "inbox.dispatching",
      "inbox.permission",
      "inbox.queued",
      "outbox.queued",
      "outbox.sending",
    ].some((k) => counts[k]);
  }

  async close() {
    this.state = "stopped";
    clearTimeout(this.timer);
    this.stop.abort();
    await this.launching;
    await this.current?.close(this.calls);
    delete this.current;
  }
}
