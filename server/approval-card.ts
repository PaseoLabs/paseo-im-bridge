import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Config, Route } from "./config.js";
import type { Job, Store } from "./store.js";

export interface ApprovalCard {
  token: string;
  summary: string;
  expires: number;
}
type Decision = "allow" | "deny";
interface Pending extends ApprovalCard {
  key: string;
  agent: string;
  anchor: string;
  decision?: Decision;
  submitted?: boolean;
}
const callback = z.object({
  app_id: z.string(),
  tenant_key: z.string(),
  operator: z.object({ open_id: z.string(), tenant_key: z.string().optional() }),
  context: z.object({ open_chat_id: z.string(), open_message_id: z.string() }),
  action: z.object({
    tag: z.literal("button"),
    value: z
      .object({
        action: z.literal("im_bridge.permission"),
        request: z.string(),
        token: z.string().uuid(),
        decision: z.enum(["allow", "deny"]),
      })
      .strict(),
  }),
});

export function approvalContent(id: string, card: ApprovalCard) {
  const plain = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
  const button = (decision: Decision, content: string) => ({
    tag: "button",
    type: decision === "allow" ? "primary" : "default",
    width: "fill",
    text: { tag: "plain_text", content },
    behaviors: [
      {
        type: "callback",
        value: { action: "im_bridge.permission", request: id, token: card.token, decision },
      },
    ],
  });
  return JSON.stringify({
    schema: "2.0",
    config: { update_multi: true },
    body: {
      elements: [
        plain("需要你确认这次操作"),
        plain(card.summary),
        button("allow", "允许一次"),
        button("deny", "拒绝"),
        plain("10 分钟内有效，也可以在 Paseo 处理。"),
      ],
    },
  });
}

// No secrets or approval decisions in SQLite. A reload invalidates outstanding buttons.
// A click only records intent. The next observation must match the live request again.
export class ApprovalCards {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {}
  clear(id: string) {
    this.pending.delete(id);
  }
  card(id: string): ApprovalCard | undefined {
    const p = this.pending.get(id);
    if (!p || p.expires <= Date.now() || p.submitted) return;
    return { token: p.token, summary: p.summary, expires: p.expires };
  }
  offer(job: Job, key: string, summary: string): Decision | undefined {
    if (!job.agentId || !job.anchor || this.store.hasPendingSuccessor(job)) return;
    const old = this.pending.get(job.messageId);
    if (
      old?.key === key &&
      old.anchor === job.anchor &&
      old.agent === job.agentId &&
      old.summary === summary
    ) {
      if (!old.submitted && old.expires > Date.now() && old.decision) {
        old.submitted = true;
        return old.decision;
      }
      return;
    }
    for (const [id, p] of this.pending)
      if (p.agent === job.agentId || p.expires <= Date.now()) this.clear(id);
    this.pending.set(job.messageId, {
      key,
      summary,
      agent: job.agentId,
      anchor: job.anchor,
      token: randomUUID(),
      expires: Date.now() + 600000,
    });
  }
  click(raw: unknown) {
    const parsed = callback.safeParse(raw);
    if (!parsed.success) return;
    const {
      app_id,
      tenant_key,
      operator,
      context,
      action: { value },
    } = parsed.data;
    const invalid = { toast: { type: "info", content: "该操作已处理或失效，请查看最新进度。" } };
    const p = this.pending.get(value.request);
    if (
      !p ||
      p.token !== value.token ||
      p.decision ||
      p.expires <= Date.now() ||
      app_id !== this.config.feishu.appId ||
      tenant_key !== this.config.feishu.tenantKey ||
      (operator.tenant_key !== undefined && operator.tenant_key !== tenant_key)
    )
      return invalid;
    const job = this.store.getJob(value.request);
    const route = this.config.routes.find((r) => r.id === job?.routeId);
    const receipt = this.store.delivery("progress:live:" + value.request);
    if (
      !job ||
      !route ||
      !cardsEnabled(route) ||
      route.chatId !== context.open_chat_id ||
      route.userIds[0] !== operator.open_id ||
      job.senderId !== operator.open_id ||
      job.state !== "permission" ||
      job.agentId !== p.agent ||
      job.anchor !== p.anchor ||
      this.store.session(route.id, job.conversation) !== p.agent ||
      this.store.hasPendingSuccessor(job) ||
      receipt?.state !== "sent" ||
      receipt.source.kind !== "bridge" ||
      receipt.writeUnconfirmed ||
      receipt.error ||
      receipt.routeId !== route.id ||
      receipt.conversation !== job.conversation ||
      receipt.replyTo !== job.messageId ||
      receipt.messageId !== context.open_message_id
    )
      return invalid;
    p.decision = value.decision;
    return { toast: { type: "success", content: "已收到，正在核对当前请求。" } };
  }
}

export function cardsEnabled(route: Route) {
  const p = route.workspaceRouting;
  return !!(
    p &&
    p !== true &&
    p.approvalCards &&
    route.assistant &&
    route.chatType === "p2p" &&
    route.userIds.length === 1
  );
}
