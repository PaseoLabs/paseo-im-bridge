import type { Paseo } from "./paseo.js";
import type { Feishu } from "./feishu.js";
import { DestinationUnavailableError } from "./source.js";
import type { Client } from "@larksuiteoapi/node-sdk";
import type { Config, Route } from "./config.js";

type Scope = { scope_name: string; grant_status: number; scope_type?: string | undefined };
type Rule = [string, string[]];
const send: Rule = ["发送消息", ["im:message:send_as_bot", "im:message"]];
const readMessages: Rule = ["读取消息和附件", ["im:message:readonly", "im:message"]];
const dm: Rule = ["接收私聊", ["im:message.p2p_msg:readonly", "im:message.p2p_msg", "im:message"]];
const update: Rule = ["更新进度卡", ["im:message:update", "im:message"]];
const mention: Rule = [
  "接收群内提及",
  [
    "im:message.group_at_msg:readonly",
    "im:message.group_at_msg.include_bot:readonly",
    "im:message.group_msg",
    "im:message.group_msg.include_bot:read",
  ],
];
export function permissions(route: Route, scopes?: Scope[]) {
  const checks: Rule[] = [send, readMessages];
  if (route.chatType === "p2p")
    checks.push(dm, ["私聊表情", ["im:message.reactions:write_only", "im:message"]], update);
  else {
    checks.push(
      mention,
      ["真人话题续聊", ["im:message.group_msg", "im:message.group_msg.include_bot:read"]],
      [
        "接收机器人提及",
        ["im:message.group_at_msg.include_bot:readonly", "im:message.group_msg.include_bot:read"],
      ],
      ["机器人免提及回复", ["im:message.group_msg.include_bot:read"]],
      ["发现群机器人", ["im:chat.members:read", "im:chat:read", "im:chat:readonly", "im:chat"]],
    );
    if (route.tasks) {
      checks.push(update);
      if (route.tasks.reactions !== false)
        checks.push(["任务表情", ["im:message.reactions:write_only", "im:message"]]);
      checks.push(["任务文件上传", ["im:resource:upload", "im:resource"]]);
    }
  }
  return evaluate(checks, scopes);
}
function evaluate(checks: Rule[], scopes?: Scope[]) {
  const granted = new Set(
    scopes?.filter((s) => s.scope_type !== "user" && s.grant_status === 1).map((s) => s.scope_name),
  );
  return checks.map(([feature, alternatives]) => ({
    feature,
    scope: alternatives.find((s) => granted.has(s)) ?? alternatives[0]!,
    status: !scopes ? "unknown" : alternatives.some((s) => granted.has(s)) ? "granted" : "missing",
  }));
}

type BotPage = {
  code?: number;
  data?: {
    items?: { bot_id?: string; bot_name?: string }[];
    has_more?: boolean;
    page_token?: string;
  };
};
export async function inspectFeishu(client: Client, route: Route, self: string) {
  const response = await client.application.v6.scope.list({}).catch(() => undefined);
  const checks = permissions(route, response?.code === 0 ? response.data?.scopes : undefined);
  const bots = new Map<string, { name: string; openId: string; authorized: boolean }>();
  const result = (discovery: string) => ({ checks, discovery, bots: [...bots.values()] });
  if (route.chatType !== "group") return result("not_applicable");
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(route.chatId) || !self) return result("unknown");
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const data = await client
      .request<BotPage>({
        method: "GET",
        timeout: 10000,
        url: "/open-apis/im/v1/chats/" + route.chatId + "/members/bots",
        ...(cursor ? { params: { page_token: cursor } } : {}),
      })
      .catch(() => undefined);
    if (data?.code !== 0 || !Array.isArray(data.data?.items))
      return result(page ? "partial" : "unknown");
    for (const bot of data.data.items) {
      const id = bot.bot_id;
      if (!id || !/^ou_[a-zA-Z0-9_-]+$/.test(id) || id === self) continue;
      bots.set(id, {
        name: String(bot.bot_name ?? "").slice(0, 100),
        openId: id,
        authorized: route.reviewers
          ? Object.values(route.reviewers).includes(id)
          : route.botIds.includes(id),
      });
    }
    if (!data.data.has_more) {
      const check = checks.find((c) => c.feature === "发现群机器人");
      if (check && check.status !== "granted") {
        check.status = "granted";
        check.scope = "群机器人查询已成功";
      }
      return result("complete");
    }
    if (!data.data.page_token || data.data.page_token === cursor) break;
    cursor = data.data.page_token;
  }
  return result("partial");
}

type Probe = "ok" | "failed" | "unknown";

function workspaceProbe(host: boolean, available: boolean | undefined): Probe {
  return !host || available === undefined ? "unknown" : available ? "ok" : "failed";
}

// Each read has its own deadline so a stalled API cannot hide other results.
async function read<T>(query: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      query(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function diagnoseConnection(
  config: Config,
  messages: Pick<Feishu, "client" | "botOpenId" | "status">,
  agent: Pick<Paseo, "capabilities" | "checkSession" | "groupWorkspaceAvailable"> &
    Partial<Pick<Paseo, "sharedTargetAvailable">>,
  timeout = 6000,
) {
  const groups =
    (!!config.groupDefaults && !config.groupDefaults.disableGroups) ||
    config.routes.some((r) => r.chatType === "group");
  const direct = !!config.groupDefaults?.direct || config.routes.some((r) => r.chatType === "p2p");
  const rules: Rule[] = [send, readMessages];
  if (direct) rules.push(dm);
  if (groups) rules.push(mention);
  if (direct || config.groupDefaults || config.routes.some((r) => r.tasks)) rules.push(update);
  const ids = new Set(
    config.routes.flatMap((r) => (r.agent?.kind === "existing" ? [r.agent.agentId] : [])),
  );
  const shared = config.groupDefaults;
  const targets = config.routes.flatMap((r) =>
    r.automaticWorkspaceId && r.agent?.kind === "per-thread"
      ? [{ workspaceId: r.automaticWorkspaceId, cwd: r.agent.cwd, profile: r.automaticProfile }]
      : [],
  );
  if (shared && (shared.direct || !targets.length || !shared.requireConfirmation))
    targets.push({ workspaceId: shared.workspaceId, cwd: shared.cwd, profile: shared.profile });
  const connected = agent.capabilities().connected;
  const [identity, auth, sessions, workspace] = await Promise.all([
    read(
      () =>
        messages.client.request<{ code?: number; bot?: { open_id?: string } }>({
          method: "GET",
          url: "/open-apis/bot/v3/info",
          timeout,
        }),
      timeout,
    ),
    read(() => messages.client.application.v6.scope.list({}), timeout),
    connected && ids.size
      ? read(async () => {
          const deadline = Date.now() + timeout;
          const archived: { label: string; ticket?: string }[] = [];
          let state: Probe = "ok";
          for (const id of ids) {
            if (Date.now() >= deadline) return;
            try {
              const issue = await agent.checkSession(id);
              if (issue) archived.push(issue);
            } catch (error) {
              if (error instanceof DestinationUnavailableError) state = "failed";
              else if (state !== "failed") state = "unknown";
            }
          }
          return { state, archived };
        }, timeout)
      : undefined,
    connected && targets.length
      ? read(async () => {
          const seen = new Set<string>();
          for (const t of targets) {
            const key = JSON.stringify([t.workspaceId, t.cwd, t.profile?.revision]);
            if (seen.has(key)) continue;
            seen.add(key);
            if (
              !(await (agent.sharedTargetAvailable?.(t.workspaceId, t.cwd, t.profile) ??
                agent.groupWorkspaceAvailable(t.workspaceId, t.cwd)))
            )
              return false;
          }
          return true;
        }, timeout)
      : undefined,
  ]);
  const scopes =
    auth?.code === 0 && Array.isArray(auth.data?.scopes) ? auth.data.scopes : undefined;
  const missing = evaluate(rules, scopes)
    .filter((c) => c.status === "missing")
    .map((c) => c.scope);
  const host = agent.capabilities().connected;
  return {
    state: "checked",
    host: host ? "ok" : "failed",
    socket: messages.status() === "connected" ? "ok" : "failed",
    bot:
      identity?.code === 0 && identity.bot?.open_id
        ? identity.bot.open_id === messages.botOpenId
          ? "ok"
          : "failed"
        : "unknown",
    permissions: !scopes ? "unknown" : missing.length ? "failed" : "ok",
    missing,
    groups,
    ...(ids.size
      ? {
          sessions:
            !host || !sessions
              ? ("unknown" as const)
              : sessions.archived.length
                ? ("failed" as const)
                : sessions.state,
        }
      : {}),
    ...(host && sessions?.archived.length
      ? { archived: sessions.archived, otherSessions: sessions.state }
      : {}),
    ...(shared ? { workspace: workspaceProbe(host, workspace) } : {}),
  } as const;
}
