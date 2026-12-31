import { randomUUID } from "node:crypto";
import { stableAgentId, type Config, type Route } from "./config.js";
import { normalizeEvent } from "./inbound.js";
import type { GroupRecord, Store } from "./store.js";

export class AutoGroups {
  private readonly records = new Map<string, GroupRecord>();
  private readonly policy: string;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {
    const defaults = config.groupDefaults;
    this.policy = stableAgentId(JSON.stringify(defaults ?? null));
    for (const row of store.autoGroups()) {
      const manual = config.routes.some((r) => r.chatId === row.chatId || r.id === row.id);
      if (manual && row.state !== "blocked")
        store.putGroup({ ...row, id: this.id(), state: "blocked" });
      if (manual) continue;
      if (!defaults) {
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

  private route(id: string, chatId: string): Route {
    const policy = this.config.groupDefaults!;
    return {
      id,
      chatId,
      chatType: "group",
      automaticWorkspaceId: policy.workspaceId,
      userIds: [policy.ownerId, ...policy.memberIds],
      botIds: [],
      senders: [],
      mentionUserIds: [],
      people: {},
      allowGroupUserReplies: policy.access === "all",
      agent: { kind: "per-thread", provider: "codex", modeId: "auto", cwd: policy.cwd },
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
      (chatId, sender) => {
        if (!policy || !bot || !/^oc_[\w-]{1,250}$/.test(chatId) || this.records.has(chatId))
          return;
        // Even an open group requires an authorized person to introduce the bot.
        if (sender !== policy.ownerId && !policy.memberIds.includes(sender)) return;
        return this.route(this.id(), chatId);
      },
    );
    if (!result || !policy || !result.route.automaticWorkspaceId) return result;
    const { route, incoming } = result;
    if (
      !/^om_[\w-]{1,250}$/.test(incoming.messageId) ||
      !/^ou_[\w-]{1,250}$/.test(incoming.senderId)
    )
      return;
    const existing = this.records.get(route.chatId);
    if (existing)
      return existing.state === "active" && existing.firstMessage !== incoming.messageId
        ? result
        : undefined;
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
    return result;
  }

  list() {
    return [...this.records.values()].map(({ id, chatId, state }) => ({ id, chatId, state }));
  }

  change(id: string, action: "approve" | "block" | "restore") {
    const row = [...this.records.values()].find((r) => r.id === id);
    if (
      !row ||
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
      const next: GroupRecord = { ...row, state: "active" };
      this.store.putGroup(next);
      this.records.set(row.chatId, next);
      this.config.routes.push(this.route(row.id, row.chatId));
    }
    return true;
  }
}
