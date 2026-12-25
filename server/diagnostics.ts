import type { Client } from "@larksuiteoapi/node-sdk";
import type { Route } from "./config.js";

type Scope = { scope_name: string; grant_status: number; scope_type?: string | undefined };
export function permissions(route: Route, scopes?: Scope[]) {
  const checks: [string, string[]][] = [
    ["发送消息", ["im:message:send_as_bot", "im:message"]],
    ["读取消息和附件", ["im:message:readonly", "im:message"]],
  ];
  if (route.chatType === "p2p")
    checks.push(
      ["接收私聊", ["im:message.p2p_msg:readonly", "im:message.p2p_msg", "im:message"]],
      ["私聊表情", ["im:message.reactions:write_only", "im:message"]],
      ["更新进度卡", ["im:message:update", "im:message"]],
    );
  else {
    checks.push(
      [
        "接收群内提及",
        [
          "im:message.group_at_msg:readonly",
          "im:message.group_at_msg.include_bot:readonly",
          "im:message.group_msg",
          "im:message.group_msg.include_bot:read",
        ],
      ],
      ["真人话题续聊", ["im:message.group_msg", "im:message.group_msg.include_bot:read"]],
      [
        "接收机器人提及",
        ["im:message.group_at_msg.include_bot:readonly", "im:message.group_msg.include_bot:read"],
      ],
      ["机器人免提及回复", ["im:message.group_msg.include_bot:read"]],
      ["发现群机器人", ["im:chat.members:read", "im:chat:read", "im:chat:readonly", "im:chat"]],
    );
    if (route.tasks) {
      checks.push(["更新进度卡", ["im:message:update", "im:message"]]);
      if (route.tasks.reactions !== false)
        checks.push(["任务表情", ["im:message.reactions:write_only", "im:message"]]);
      checks.push(["任务文件上传", ["im:resource:upload", "im:resource"]]);
    }
  }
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
