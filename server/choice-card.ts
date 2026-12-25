import { z } from "zod";
import type { Config } from "./config.js";
import type { Store } from "./store.js";
import { automaticRouting, permitted, routingPolicy, workspaceIntent } from "./workspaces.js";

const click = z.object({
  app_id: z.string(),
  tenant_key: z.string(),
  operator: z.object({ open_id: z.string(), tenant_key: z.string().optional() }),
  context: z.object({ open_chat_id: z.string(), open_message_id: z.string() }),
  action: z.object({
    tag: z.literal("button"),
    value: z
      .object({
        action: z.literal("im_bridge.choose"),
        request: z.string().min(1),
        index: z.number().int().min(0).max(7),
      })
      .strict(),
  }),
});

export function choiceCard(request: string, labels: string[], heading = "你指的是哪个任务？") {
  return JSON.stringify({
    schema: "2.0",
    config: { update_multi: true },
    body: {
      elements: [
        { tag: "div", text: { tag: "plain_text", content: heading } },
        ...labels.map((content, index) => ({
          tag: "button",
          type: "default",
          width: "fill",
          text: { tag: "plain_text", content },
          behaviors: [{ type: "callback", value: { action: "im_bridge.choose", request, index } }],
        })),
        {
          tag: "div",
          text: {
            tag: "plain_text",
            content: "点选后直接处理 · 10 分钟内有效",
            text_size: "notation",
            text_color: "grey",
          },
        },
      ],
    },
  });
}

// The WebSocket ACK must not wait for a catalog fetch. The worker rechecks
// the live target and policy before it can create an agent or submit a prompt.
export function handleChoice(config: Config, store: Store, raw: unknown) {
  const invalid = { toast: { type: "info", content: "这张卡片已失效或已处理。" } };
  const parsed = click.safeParse(raw);
  if (!parsed.success) return invalid;
  const {
    app_id,
    tenant_key,
    operator,
    context,
    action: { value },
  } = parsed.data;
  const route = config.routes.find((r) => r.chatId === context.open_chat_id);
  if (
    app_id !== config.feishu.appId ||
    tenant_key !== config.feishu.tenantKey ||
    (operator.tenant_key !== undefined && operator.tenant_key !== tenant_key) ||
    !route ||
    !route.assistant ||
    route.chatType !== "p2p" ||
    route.agent?.kind !== "existing" ||
    !route.userIds.includes(operator.open_id)
  )
    return invalid;
  const job = store.getJob(value.request);
  if (!job || job.routeId !== route.id || job.senderId !== operator.open_id) return invalid;
  if (job.state === "routed" && workspaceIntent(job.text, route)?.kind === "background") {
    const selected = store.cardOptions(job)?.[value.index];
    if (
      !selected ||
      !permitted(route, selected.projectId) ||
      !store.chooseBackground(job, routingPolicy(route), context.open_message_id, value.index)
    )
      return invalid;
    return { toast: { type: "success", content: "已选择，正在处理" } };
  }
  if (!automaticRouting(route) || job.agentId !== route.agent.agentId || job.state !== "completed")
    return invalid;
  const target = store.cardOptions(job)?.[value.index];
  if (
    !target ||
    !permitted(route, target.projectId) ||
    !store.handoff(job, target, job.assistantQuestion, context.open_message_id)
  )
    return invalid;
  return { toast: { type: "success", content: "已选择，正在处理" } };
}
