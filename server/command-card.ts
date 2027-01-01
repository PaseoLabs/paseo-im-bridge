import { randomUUID } from "node:crypto";
import { z } from "zod";
import { commandKey, type QueryCard, type ViewName } from "./chat-commands.js";
import type { Config, Route } from "./config.js";
import type { Job, Store } from "./store.js";

const click = z.object({
  app_id: z.string(),
  tenant_key: z.string(),
  operator: z.object({ open_id: z.string(), tenant_key: z.string().optional() }),
  context: z.object({ open_chat_id: z.string(), open_message_id: z.string() }),
  action: z.object({
    tag: z.literal("button"),
    value: z
      .object({
        action: z.literal("im_bridge.query"),
        request: z.string().min(1),
        token: z.string().uuid(),
        op: z.enum(["help", "status", "tasks", "queue", "result", "stop", "confirm"]),
        page: z.number().int().min(0).max(39),
        target: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
  }),
});
type Operation = z.infer<typeof click>["action"]["value"]["op"];
type Confirmation = { target: string; token: string; expires: number };

export function queryContent(
  request: string,
  view: QueryCard,
  english = false,
  confirmation?: Confirmation,
) {
  const tr = (zh: string, en: string) => (english ? en : zh);
  const names = {
    help: tr("快捷操作", "Shortcuts"),
    status: tr("当前状态", "Status"),
    tasks: tr("我的任务", "My tasks"),
    queue: tr("排队列表", "Queue"),
    result: tr("最近结果", "Last result"),
    stop: tr("请求停止", "Stop"),
    confirm: tr("确认停止", "Confirm stop"),
  };
  const token = confirmation?.token ?? randomUUID();
  const button = (op: Operation, content: string = names[op], page = 0) => ({
    tag: "button",
    type: op === "confirm" ? "danger" : "default",
    width: "fill",
    text: { tag: "plain_text", content },
    behaviors: [
      {
        type: "callback",
        value: {
          action: "im_bridge.query",
          request,
          op,
          page,
          token,
          ...(op === "stop" || op === "confirm" ? { target: view.stop?.target } : {}),
        },
      },
    ],
  });
  const row = (...buttons: ReturnType<typeof button>[]) => ({
    tag: "column_set",
    flex_mode: "none",
    columns: buttons.map((b) => ({ tag: "column", width: "weighted", weight: 1, elements: [b] })),
  });
  const page = view.page ?? 0,
    pages = view.pages ?? 1;
  const heading = confirmation
    ? tr("确认停止这项任务？", "Stop this task?")
    : names[view.name] + (pages > 1 ? " · " + (page + 1) + "/" + pages : "");
  const text = confirmation
    ? view.stop!.label +
      "\n" +
      tr(
        "60 秒内确认。只请求停止这项任务，不撤回已发送的消息。",
        "Confirm within 60 seconds. Sent messages will remain visible.",
      )
    : view.text;
  const controls = confirmation
    ? [row(button("status", tr("取消", "Cancel")), button("confirm"))]
    : view.name === "help"
      ? [row(button("status"), button("tasks")), row(button("queue"), button("result"))]
      : [
          row(
            button(view.name, tr("刷新", "Refresh"), page),
            button(view.name === "tasks" ? "status" : "tasks"),
            button(view.name === "queue" ? "help" : "queue"),
          ),
          ...(pages > 1
            ? [
                row(
                  ...(page > 0 ? [button(view.name, tr("上一页", "Previous"), page - 1)] : []),
                  ...(page + 1 < pages ? [button(view.name, tr("下一页", "Next"), page + 1)] : []),
                ),
              ]
            : []),
          ...(view.stop ? [row(button("stop"))] : []),
        ];
  return JSON.stringify({
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "grey", title: { tag: "plain_text", content: heading } },
    body: { elements: [{ tag: "div", text: { tag: "plain_text", content: text } }, ...controls] },
  });
}

export function cardReceipt(store: Store, route: Route, job: Job) {
  const key = commandKey(route, job);
  const sent = key && store.delivery(key);
  if (
    !sent ||
    sent.resultFormat !== "interactive" ||
    !sent.messageId ||
    sent.state !== "sent" ||
    sent.writeUnconfirmed ||
    sent.error ||
    sent.source.kind !== "bridge" ||
    sent.routeId !== route.id ||
    sent.conversation !== job.messageId ||
    sent.replyTo !== job.messageId ||
    job.conversation !== job.messageId ||
    job.state !== "routed" ||
    !job.detached
  )
    return;
  return sent;
}

export class CommandCards {
  private readonly updating = new Set<string>();
  private readonly confirmations = new Map<string, Confirmation>();
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly render: (
      route: Route,
      job: Job,
      view: ViewName,
      page: number,
    ) => Promise<QueryCard | string>,
    private readonly patch: (card: string, content: string) => Promise<void>,
    private readonly stop: (route: Route, job: Job, target: string) => boolean,
    private readonly track: (work: Promise<void>) => void,
  ) {}
  click(raw: unknown) {
    const event = click.safeParse(raw);
    if (!event.success) return;
    const {
      app_id,
      tenant_key,
      operator,
      context,
      action: { value },
    } = event.data;
    const tr = (zh: string, en: string) => (this.config.englishStatus ? en : zh);
    const toast = (content: string, type = "info") => ({ toast: { type, content } });
    const invalid = toast(tr("操作已失效，请重新查询。", "Action expired. Request a new card."));
    const job = this.store.getJob(value.request);
    const route = this.config.routes.find((r) => r.id === job?.routeId);
    const card = context.open_message_id;
    if (
      !job ||
      !route ||
      app_id !== this.config.feishu.appId ||
      tenant_key !== this.config.feishu.tenantKey ||
      (operator.tenant_key !== undefined && operator.tenant_key !== tenant_key) ||
      operator.open_id !== job.senderId ||
      context.open_chat_id !== route.chatId ||
      cardReceipt(this.store, route, job)?.messageId !== card
    )
      return invalid;
    if (this.updating.has(card)) return toast(tr("更新中…", "Updating…"));
    const previous = this.confirmations.get(card);
    this.confirmations.delete(card);
    for (const [id, c] of this.confirmations)
      if (c.expires <= Date.now()) this.confirmations.delete(id);
    if (value.op === "result") {
      const id = commandKey(route, job) + ":result:" + value.token;
      if (this.store.delivery(id))
        return toast(
          tr(
            "已请求过这条结果。可发送 /result 再查。",
            "Already requested. Send /result to check again.",
          ),
        );
      this.store.requestDelivery({
        id,
        routeId: route.id,
        conversation: job.messageId,
        replyTo: job.messageId,
        text: "",
        mentions: [],
        source: { kind: "bridge" },
      });
      return toast(tr("正在查询最近结果", "Looking up the latest result"));
    }
    const confirmed = value.op === "confirm";
    if (
      confirmed &&
      (!previous ||
        previous.expires <= Date.now() ||
        previous.token !== value.token ||
        previous.target !== value.target ||
        !this.stop(route, job, previous.target))
    )
      return invalid;
    const view = value.op === "confirm" || value.op === "stop" ? "status" : value.op;
    this.updating.add(card);
    const update = async () => {
      const result = await this.render(route, job, view, value.page);
      if (
        typeof result === "string" ||
        !this.config.routes.includes(route) ||
        cardReceipt(this.store, route, job)?.messageId !== card
      )
        return;
      const confirmation =
        value.op === "stop" && result.stop && result.stop.target === value.target
          ? { target: value.target, token: randomUUID(), expires: Date.now() + 60000 }
          : undefined;
      if (confirmed) {
        result.text = tr("已请求停止，等待任务确认。", "Stop requested. Waiting for confirmation.");
        delete result.stop;
      }
      await this.patch(
        card,
        queryContent(job.messageId, result, this.config.englishStatus, confirmation),
      );
      if (confirmation) this.confirmations.set(card, confirmation);
    };
    this.track(update().finally(() => this.updating.delete(card)));
    return toast(confirmed ? tr("已请求停止", "Stop requested") : tr("更新中…", "Updating…"));
  }
}
