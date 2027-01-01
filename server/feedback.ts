import { progressFrame, elapsedLabel, disconnectedLabel, permissionLabel } from "./progress.js";
import { permitted } from "./workspaces.js";
import {
  allowedSender,
  allowedTaskSender,
  showProgressDetails,
  type Config,
  type Route,
} from "./config.js";
import { interruption, interruptionLabel } from "./recovery.js";
import { stopCommand } from "./inbound.js";
import type { Feishu } from "./feishu.js";
import type { Store } from "./store.js";
import type { Log } from "./worker.js";
import { DestinationUnavailableError } from "./source.js";

type Item = ReturnType<Store["pendingFeedback"]>[number];
type FeedbackPort = Pick<Feishu, "react" | "removeReaction" | "updateProgress">;
type ReadProgress = (
  agent: string,
  workspace: string,
  project: string | null,
  since: number,
) => Promise<string | undefined>;
type Status = { label: string; active?: boolean; terminal?: "DONE" | "ERROR" | "clear" };

export function allowsFeedback(route: Route, sender: string, project: string | null): boolean {
  if (route.chatType === "p2p") return route.userIds.includes(sender);
  if (route.automaticWorkspaceId) return allowedSender(route, sender, "user");
  return Boolean(
    route.tasks &&
    allowedTaskSender(route, { senderType: "user", senderId: sender }, Boolean(project)) &&
    (!project || route.tasks.projects.some((p) => p.projectId === project)),
  );
}

const cardDelayMs = 10_000;

function renderProgress(
  status: Status,
  ms: number,
  activity: string | null,
  details?: string,
  english = false,
): string {
  const seconds = Math.max(3, Math.floor(ms / 5000) * 5);
  const time = elapsedLabel(seconds, english);
  const { active } = status;
  const label = active && (activity || details) ? (english ? "Working" : "正在处理") : status.label;
  const heading =
    ms >= 3000 ? "**" + label + "** · " + time : "**" + label + (active ? "…" : "") + "**";
  if (details) return heading + "\n" + details;
  if (!activity) return heading;
  return heading + "\n• " + activity.replaceAll("\n", "\n• ") + (active ? "…" : "");
}

function status(store: Store, item: Item, connected: boolean, english = false): Status {
  if (["queued", "dispatching", "running", "permission"].includes(item.state) && !connected)
    return {
      label: disconnectedLabel(english),
    };
  if (item.state === "running") {
    if (item.issue === "queued") return { label: english ? "Queued" : "等待处理" };
    if (item.issue === "unavailable" && Date.now() - (item.issueAt ?? 0) >= 30000)
      return {
        label: english
          ? "Task status unavailable. Check Paseo"
          : "暂时无法获取任务状态，请在 Paseo 核对",
      };
    if (Date.now() - item.activeAt >= 20 * 60_000)
      return {
        label: english
          ? "No updates for 20 minutes. Check Paseo. The task has not been stopped"
          : "20 分钟未观察到新进展，请在 Paseo 检查。任务未被自动终止",
      };
  }
  const reason = interruption(item.error);
  if (reason && item.state === "queued" && item.nextAttempt && item.error?.startsWith("waiting_")) {
    const time = new Date(item.nextAttempt).toLocaleTimeString(english ? "en-GB" : "zh-CN", {
      hour12: false,
    });
    return {
      label:
        interruptionLabel(reason, english) +
        (english
          ? ". Not submitted. Retrying at " + time
          : "，尚未提交，预计 " + time + " 自动重试"),
    };
  }
  if (reason && item.state === "failed")
    return {
      label:
        interruptionLabel(reason, english) +
        (item.error?.startsWith("retry_exhausted_")
          ? english
            ? ". Retries stopped. Task not submitted"
            : "，重试已停止，任务未提交"
          : english
            ? ". Check Paseo"
            : "，请在 Paseo 中检查"),
      terminal: "ERROR",
    };
  switch (item.state) {
    case "queued":
      if (store.getJob(item.id)?.questionFor)
        return { label: english ? "Question queued separately" : "追问已单独排队" };
      return { label: english ? "Queued" : "等待处理" };
    case "dispatching":
    case "running":
      return { label: english ? "Thinking" : "正在思考", active: true };
    case "permission":
      return { label: permissionLabel(english) };
    case "waiting_project":
      return {
        label: english ? "Waiting for project selection" : "等待选择项目",
        terminal: "clear",
      };
    case "routed":
    case "superseded":
      return { label: english ? "Follow-up received" : "已收到后续指令", terminal: "clear" };
    case "failed":
      return {
        label: english ? "Task failed. Check Paseo" : "处理失败，请在 Paseo 中核对",
        terminal: "ERROR",
      };
    case "unknown":
    case "abandoned":
      return {
        label: english
          ? "Task status uncertain. Check Paseo before resubmitting"
          : "执行状态待核对，请勿重复提交",
        terminal: "ERROR",
      };
    case "completed":
      switch (store.resultState(item.id)) {
        case "pending":
          return {
            label: english
              ? "Task complete. Waiting for Feishu delivery confirmation"
              : "处理结束，等待飞书确认投递",
          };
        case "sent":
          return { label: english ? "Elapsed time" : "耗时", terminal: "DONE" };
        case "stopped":
          return { label: english ? "Stop request processed" : "停止请求已处理", terminal: "DONE" };
        case "obsolete":
          return { label: english ? "Follow-up received" : "已收到后续指令", terminal: "clear" };
        case "uncertain":
          return {
            label: english
              ? "Delivery uncertain. Check before resubmitting"
              : "答复投递待核对，请勿重复提交",
            terminal: "ERROR",
          };
      }
  }
}

// One live card per input. Never hand a shared card from an older release to
// the result worker or clean it up as if it were a temporary receipt.
export class TaskFeedback {
  private readonly rendered = new Map<string, string>();
  private readonly details = new Map<
    string,
    { since: number; until: number; text: string | undefined }
  >();
  constructor(
    private config: Config,
    private store: Store,
    private port: FeedbackPort,
    private log: Log,
    private connected: () => boolean = () => true,
    private readProgress?: ReadProgress,
    private approvals?: import("./approval-card.js").ApprovalCards,
  ) {}

  async tick(): Promise<void> {
    const pending = this.store.pendingFeedback();
    for (let i = 0; i < pending.length; i += 4) {
      const results = await Promise.allSettled(
        pending.slice(i, i + 4).map((item) => this.update(item)),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }
  }
  private async update(item: Item): Promise<void> {
    const { id, route, card, reaction } = item;
    const target = this.config.routes.find((r) => r.id === route);
    if (
      !target ||
      (item.pinProject &&
        (!permitted(target, item.pinProject) ||
          item.pinOwner !== item.sender ||
          !target.userIds.includes(item.sender))) ||
      !allowsFeedback(target, item.sender, item.project)
    ) {
      this.store.finishFeedback(id);
      return;
    }
    // A picker can replace an existing progress card. Leave it untouched
    // until the owner chooses, sends another message or the choice expires.
    if (item.state === "completed" && item.latest) {
      const job = this.store.getJob(id);
      if (job && this.store.cardOptions(job) && this.store.resultState(id) !== "uncertain") return;
    }
    const state = status(this.store, item, this.connected(), this.config.englishStatus);
    const { label, terminal } = state;
    const direct = target.chatType === "p2p";
    const elapsed = Math.max(0, Date.now() - item.created);
    // Permission requests have their own immediate notification, even without a card.
    const opening =
      item.latest &&
      !item.cardState &&
      elapsed >= cardDelayMs &&
      ["queued", "dispatching", "running"].includes(item.state);
    let pending = ["queued", "sending"].includes(item.cardState ?? "");
    // An answer can own this card even when a later part fails or a follow-up arrives.
    const first =
      card &&
      (this.store.delivery("result:" + id + ":0") ??
        (item.state === "completed" ? this.store.delivery("result:" + id + ":pick") : undefined));
    const mayHaveEdited =
      first && ((direct && !first.resultFormat) || first.resultFormat === "interactive");
    const answering =
      first &&
      (first.messageId === card ||
        first.state === "queued" ||
        first.state === "sending" ||
        (mayHaveEdited &&
          (first.writeUnconfirmed ||
            first.state === "unknown" ||
            first.state === "superseded_unconfirmed")));
    if (opening || ((item.latest || terminal) && card && !answering)) {
      const observing =
        state.active &&
        item.state === "running" &&
        item.issue !== "unavailable" &&
        showProgressDetails(this.config, target);
      const waitingForReceipt =
        item.state === "completed" && !terminal && showProgressDetails(this.config, target);
      let details = observing || waitingForReceipt ? this.details.get(id) : undefined;
      if (details?.since !== item.progressSince) details = undefined;
      if (
        observing &&
        item.progressSince &&
        item.agent &&
        item.workspaceId &&
        (direct || item.project) &&
        this.readProgress &&
        (!details || details.until <= Date.now())
      ) {
        const text = await this.readProgress(
          item.agent,
          item.workspaceId,
          item.project,
          item.progressSince,
        ).catch((error) =>
          error instanceof DestinationUnavailableError ? undefined : details?.text,
        );
        if (!this.store.currentFeedback(id, item.state)) return;
        details = { since: item.progressSince, text, until: Date.now() + 5000 };
        this.details.set(id, details);
        this.store.rememberProgressDetail(
          id,
          item.progressSince,
          item.workspaceId,
          showProgressDetails(this.config, target) ? (text ?? null) : null,
        );
      }
      // A rejected card edit can leave an old progress card after a fallback post.
      const duration =
        terminal === "DONE" && item.state === "completed" && first
          ? Math.max(3000, first.createdAt - item.created)
          : terminal || item.state === "completed"
            ? 0
            : elapsed;
      const content = renderProgress(
        direct &&
          terminal === "DONE" &&
          item.state === "completed" &&
          first &&
          this.store.resultState(id) === "sent"
          ? { label: this.config.englishStatus ? "Completed" : "已完成" }
          : state,
        duration,
        observing && showProgressDetails(this.config, target) ? item.activity : null,
        showProgressDetails(this.config, target) && (observing || waitingForReceipt)
          ? progressFrame(direct ? item.milestone : null, details?.text)
          : undefined,
        this.config.englishStatus,
      );
      const approval =
        item.state === "permission" && this.connected() ? this.approvals?.card(id) : undefined;
      const frame = approval?.token ?? content;
      if (opening && this.store.currentFeedback(id, item.state)) {
        const job = this.store.getJob(id)!;
        if (!stopCommand(job)) {
          this.store.notify(job, "progress:live", content);
          this.rendered.set(id, content);
        }
      } else if (card && frame !== this.rendered.get(id)) {
        const attempts = item.patchState === label ? item.attempts : 0;
        if (attempts && item.due > Date.now()) pending = true;
        else if (terminal || this.store.currentFeedback(id, item.state)) {
          try {
            if (approval) await this.port.updateProgress(card, content, approval, id);
            else {
              const summary =
                direct &&
                terminal === "DONE" &&
                first &&
                item.workspaceId &&
                showProgressDetails(this.config, target) &&
                this.store.resultState(id) === "sent"
                  ? this.store.progressSummary(id, item.workspaceId, first.createdAt)
                  : undefined;
              if (summary)
                await this.port.updateProgress(card, content, undefined, undefined, summary);
              else await this.port.updateProgress(card, content);
            }
            this.rendered.set(id, frame);
            if (item.attempts) this.store.patchRetry(id, label, 0);
          } catch (error) {
            if (error instanceof Error && error.message === "progress_card_closed") {
              this.store.closeProgress(id, card);
            } else {
              // Persist only the retry schedule. Rebuild the newest state on every attempt.
              this.store.patchRetry(id, label, attempts + 1, Boolean(terminal));
              pending = true;
              this.log("progress_update_failed", { route, messageId: id, attempt: attempts + 1 });
            }
          }
        }
      }
    }
    if (target.tasks?.reactions !== false && !item.reacted) {
      if (terminal && reaction) {
        try {
          await this.port.removeReaction(id, reaction);
        } catch {
          this.log("reaction_remove_failed", { route, messageId: id });
        }
      }
      if (terminal !== "clear" && (terminal || reaction === null)) {
        let added = "";
        try {
          added = await this.port.react(id, terminal ?? "OnIt");
        } catch {
          this.log("reaction_unavailable", { route, messageId: id });
        }
        // A missing permission must not generate a retry every second.
        if (!terminal) this.store.rememberReaction(id, added);
      }
      if (terminal && pending) this.store.reacted(id);
    }
    if (terminal && !pending) {
      this.details.delete(id);
      this.rendered.delete(id);
      this.store.finishFeedback(id);
    }
  }
}
