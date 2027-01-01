import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { groupTarget, type GroupTarget, type GroupEdit } from "../shared/group-target.js";

import { commandKey, taskCommand } from "./chat-commands.js";
import { DIRECT_CHAT, GROUP_CHAT, stableAgentId, type Config, type Route } from "./config.js";
import { normalizeEvent } from "./inbound.js";
import type { GroupRecord, Store } from "./store.js";

const savedPolicy = z
  .object({ ownerId: z.string(), target: groupTarget, revision: z.string() })
  .strict();
type RecordWithPolicy = GroupRecord & { target: GroupTarget; revision: string };
export function groupSeed(defaults: NonNullable<Config["groupDefaults"]>): GroupTarget {
  const { workspaceId, cwd, profile, access, memberIds } = defaults;
  return { workspaceId, cwd, access, memberIds, ...(profile ? { profile } : {}) };
}
export function encodeGroup(ownerId: string, target: GroupTarget, revision: string = randomUUID()) {
  return JSON.stringify({ ownerId, target, revision });
}

export class AutoGroups {
  private readonly records = new Map<string, RecordWithPolicy>();
  private readonly direct = new Set<string>();
  private readonly identity: string;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {
    const defaults = config.groupDefaults;

    this.identity = stableAgentId(
      JSON.stringify([defaults?.ownerId, defaults?.workspaceId, defaults?.cwd, defaults?.profile]),
    );
    const allowed = new Set(defaults?.direct ? [defaults.ownerId, ...defaults.memberIds] : []);
    for (const row of store.sharedDMs(this.identity, allowed)) {
      if (config.routes.some((r) => r.chatId === row.chatId || r.id === row.id)) continue;
      config.routes.push(this.route(row.id, row.chatId, groupSeed(defaults!), row.sender));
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
      // Only the owner may carry an approval across restarts. Defaults seed new groups once.
      let saved: z.infer<typeof savedPolicy> | undefined;
      try {
        saved = savedPolicy.safeParse(JSON.parse(row.policy)).data;
      } catch {
        // An unreadable approval cannot authorize this chat or take other chats offline.
      }
      if (!saved || saved.ownerId !== defaults.ownerId) {
        row.id = this.id();
        saved = { ownerId: defaults.ownerId, target: groupSeed(defaults), revision: randomUUID() };
        row.policy = encodeGroup(saved.ownerId, saved.target, saved.revision);
        if (row.state !== "blocked") row.state = "pending";
        store.putGroup(row);
      }
      const { target, revision } = saved;
      this.records.set(row.chatId, { ...row, target, revision });
      if (row.state === "active") config.routes.push(this.route(row.id, row.chatId, target));
    }
  }

  private id() {
    return "automatic-" + randomUUID();
  }

  private route(id: string, chatId: string, policy: GroupTarget, sender?: string): Route {
    return {
      id,
      chatId,
      chatType: sender ? "p2p" : "group",
      automaticWorkspaceId: policy.workspaceId,
      automaticProfile: policy.profile,
      userIds: sender ? [sender] : [this.config.groupDefaults!.ownerId, ...policy.memberIds],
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
        const allowed = sender === policy.ownerId || policy.memberIds.includes(sender);
        if (type === "p2p")
          return policy.direct && allowed
            ? this.route(this.id(), chatId, groupSeed(policy), sender)
            : undefined;
        if (policy.disableGroups || (!policy.requireConfirmation && !allowed)) return;
        const draft = this.route(this.id(), chatId, groupSeed(policy));
        // A mention may request approval. It never grants access or dispatches a prompt.
        if (policy.requireConfirmation) draft.userIds = [sender];
        return draft;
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
      const target = groupSeed(policy),
        revision = randomUUID();
      const record: RecordWithPolicy = {
        id: route.id,
        chatId: route.chatId,
        policy: encodeGroup(policy.ownerId, target, revision),
        target,
        revision,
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
    return [...this.records.values()].map(({ id, chatId, state, target, revision }) => ({
      id,
      chatId,
      state,
      target,
      revision,
    }));
  }

  private retire(id: string) {
    const index = this.config.routes.findIndex((r) => r.id === id);
    if (index === -1) return;
    const [old] = this.config.routes.splice(index, 1);
    old!.userIds = [];
    old!.allowGroupUserReplies = false;
  }

  block(id: string, revision: string) {
    const row = [...this.records.values()].find((r) => r.id === id);
    if (!row || row.state === "blocked" || row.revision !== revision) return false;
    const next = { ...row, id: this.id(), state: "blocked" as const };
    this.store.putGroup(next);
    this.records.set(next.chatId, next);
    this.retire(id);
    return true;
  }

  async configure(
    cmd: GroupEdit,
    ensure: (route: Route, known?: string) => Promise<string>,
    available: () => boolean,
  ) {
    const { action, target, id, revision } = cmd;
    const owner = this.config.groupDefaults?.ownerId;
    const row = [...this.records.values()].find((r) => r.id === id);
    if (
      !row ||
      !target ||
      !owner ||
      row.revision !== revision ||
      !isAbsolute(target.cwd) ||
      !groupTarget.safeParse(target).success ||
      target.memberIds.includes(owner) ||
      (action === "approve"
        ? row.state !== "pending"
        : action === "restore"
          ? row.state !== "blocked"
          : action !== "edit" || row.state !== "active") ||
      !available()
    )
      return false;
    const keep =
      action === "edit" &&
      row.target.workspaceId === target.workspaceId &&
      row.target.cwd === target.cwd &&
      row.target.profile?.revision === target.profile?.revision;
    const routeId = keep
      ? id
      : "automatic-" +
        stableAgentId(
          JSON.stringify([id, revision, target.workspaceId, target.cwd, target.profile?.revision]),
        );
    const route = this.route(routeId, row.chatId, target);
    const agentId = await ensure(route, keep ? this.store.session(id, GROUP_CHAT) : undefined);
    if (!available() || this.records.get(row.chatId) !== row) return false;
    const nextRevision = randomUUID();
    const next: RecordWithPolicy = {
      ...row,
      id: routeId,
      state: "active",
      target,
      revision: nextRevision,
      policy: encodeGroup(owner, target, nextRevision),
    };
    this.store.bindGroup(next, agentId);
    this.records.set(row.chatId, next);
    this.retire(id);
    this.config.routes.push(route);
    return true;
  }
}
