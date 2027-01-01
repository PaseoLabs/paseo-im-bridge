import { commandKey, taskCommand } from "./chat-commands.js";
import { randomUUID } from "node:crypto";
import { DIRECT_CHAT, GROUP_CHAT, stableAgentId, type Config, type Route } from "./config.js";
import { normalizeEvent } from "./inbound.js";
import type { GroupRecord, Store } from "./store.js";

export class AutoGroups {
  private readonly records = new Map<string, GroupRecord>();
  private readonly policy: string;
  private readonly direct = new Set<string>();
  private readonly identity: string;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {
    const defaults = config.groupDefaults;
    this.policy = stableAgentId(JSON.stringify(defaults ?? null));
    this.identity = stableAgentId(
      JSON.stringify([defaults?.ownerId, defaults?.workspaceId, defaults?.cwd, defaults?.profile]),
    );
    const allowed = new Set(defaults?.direct ? [defaults.ownerId, ...defaults.memberIds] : []);
    for (const row of store.sharedDMs(this.identity, allowed)) {
      if (config.routes.some((r) => r.chatId === row.chatId || r.id === row.id)) continue;
      config.routes.push(this.route(row.id, row.chatId, row.sender));
      this.direct.add(row.id);
    }
    for (const row of store.autoGroups()) {
      const manual = config.routes.some((r) => r.chatId === row.chatId || r.id === row.id);
      if (manual && row.state !== "blocked")
        store.putGroup({ ...row, id: this.id(), state: "blocked" });
      if (manual) continue;
      if (!defaults || defaults.disableGroups) {
        // Turning groups off and back on must not silently reactivate old chats.
        if (row.state === "active") store.putGroup({ ...row, id: this.id(), state: "pending" });
        continue;
      }
      // A changed destination or membership must not inherit an older group's approval or context.
      if (row.policy !== this.policy) {
        row.id = this.id();
        row.policy = this.policy;
        if (row.state !== "blocked") row.state = "pending";
        store.putGroup(row);
      }
      this.records.set(row.chatId, row);
      if (row.state === "active") config.routes.push(this.route(row.id, row.chatId));
    }
  }

  private id() {
    return "automatic-" + randomUUID();
  }

  private route(id: string, chatId: string, sender?: string): Route {
    const policy = this.config.groupDefaults!;
    return {
      id,
      chatId,
      chatType: sender ? "p2p" : "group",
      automaticWorkspaceId: policy.workspaceId,
      userIds: sender ? [sender] : [policy.ownerId, ...policy.memberIds],
      botIds: [],
      mentionUserIds: [],
      people: {},
      allowGroupUserReplies: policy.access === "all",
      agent: {
        kind: "per-thread",
        provider: policy.profile?.provider ?? "codex",
        modeId: policy.profile?.provider === "omp" ? "ask" : "auto",
        cwd: policy.cwd,
      },
    };
  }

  normalize(
    event: unknown,
    bot: string,
    resolve?: Parameters<typeof normalizeEvent>[3],
    ignored?: Parameters<typeof normalizeEvent>[4],
    waiting?: Parameters<typeof normalizeEvent>[5],
  ) {
    const policy = this.config.groupDefaults;
    const result = normalizeEvent(
      event,
      this.config,
      bot,
      resolve,
      ignored,
      waiting,
      (chatId, sender, type) => {
        if (!policy || !bot || !/^oc_[\w-]{1,250}$/.test(chatId) || this.records.has(chatId))
          return;
        // Even an open group requires an authorized person to introduce the bot.
        if (sender !== policy.ownerId && !policy.memberIds.includes(sender)) return;
        if (type === "p2p")
          return policy.direct ? this.route(this.id(), chatId, sender) : undefined;
        if (!policy.disableGroups) return this.route(this.id(), chatId);
      },
    );
    if (!result || !policy || !result.route.automaticWorkspaceId) return result;
    const { route, incoming } = result;
    if (
      !/^om_[\w-]{1,250}$/.test(incoming.messageId) ||
      !/^ou_[\w-]{1,250}$/.test(incoming.senderId)
    )
      return;
    if (route.chatType === "p2p") {
      if (!this.direct.has(route.id)) {
        this.store.bindDM(route.chatId, route.id, this.identity, incoming.senderId);
        this.direct.add(route.id);
        this.config.routes.push(route);
      }
      if (result.unresolvedReply) {
        this.store.groupNotice(
          incoming,
          this.config.englishStatus
            ? "I couldn't identify this conversation. Send a new message with the details, or use /tasks to find your task."
            : "无法确认原会话。请在私聊主窗口重新发送问题和相关内容，或用 /tasks 查找任务。",
          "unbound",
        );
        return;
      }
      if (
        !commandKey(route, incoming) &&
        !this.store.independentTask(route.id, incoming.conversation)
      )
        incoming.conversation = DIRECT_CHAT;
      return result;
    }
    const existing = this.records.get(route.chatId);
    if (existing && (existing.state !== "active" || existing.firstMessage === incoming.messageId))
      return;
    if (!existing) {
      // Do not persist content or allocate an agent for pending groups.
      const record: GroupRecord = {
        id: route.id,
        chatId: route.chatId,
        policy: this.policy,
        state: policy.requireConfirmation ? "pending" : "active",
        firstMessage: policy.requireConfirmation ? incoming.messageId : null,
      };
      this.store.putGroup(record);
      this.records.set(route.chatId, record);
      if (record.state === "pending") return;
      this.config.routes.push(route);
    }
    const root = this.store.getJob(incoming.conversation);
    if (root?.routeId === route.id && root.newTask && root.senderId !== incoming.senderId) return;
    if (
      !incoming.threadId &&
      incoming.messageId === incoming.conversation &&
      taskCommand(incoming.text) === undefined
    )
      incoming.conversation = GROUP_CHAT;
    return result;
  }

  list() {
    return [...this.records.values()].map(({ id, chatId, state }) => ({
      id,
      chatId,
      state,
    }));
  }

  change(id: string, action: "approve" | "block" | "restore") {
    const row = [...this.records.values()].find((r) => r.id === id);
    if (
      !row ||
      !["approve", "restore", "block"].includes(action) ||
      (action === "approve" && row.state !== "pending") ||
      (action === "restore" && row.state !== "blocked") ||
      (action === "block" && row.state === "blocked")
    )
      return false;
    if (action === "block") {
      const next: GroupRecord = { ...row, state: "blocked", id: this.id() };
      this.store.putGroup(next);
      this.records.set(row.chatId, next);
      const index = this.config.routes.findIndex((r) => r.id === id);
      if (index !== -1) {
        const [route] = this.config.routes.splice(index, 1);
        route!.userIds = [];
        route!.allowGroupUserReplies = false;
      }
    } else {
      // A stale Reject or confirmation from another screen must not disable a
      // newly approved group. The active route keeps its ID across restarts.
      const next: GroupRecord = { ...row, id: this.id(), state: "active" };
      this.store.putGroup(next);
      this.records.set(row.chatId, next);
      this.config.routes.push(this.route(next.id, next.chatId));
    }
    return true;
  }
}
