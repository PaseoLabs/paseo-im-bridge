import { createHash } from "node:crypto";
import {
  GROUP_CHAT,
  allowedSender,
  showProgressDetails,
  type Config,
  type Route,
} from "./config.js";
import { stopCommand } from "./inbound.js";
import { elapsedLabel, disconnectedLabel } from "./progress.js";
import type { AgentIdentity } from "./source.js";
import type { Store, Job, Incoming } from "./store.js";
import { routingPolicy, shortId, type Workspace } from "./workspaces.js";

// Plain acknowledgments should look like chat. Preserve paragraphs and Markdown in posts.
export function privateFormat(text: string) {
  return text.length <= 160 && !/[\n*_~#[\]<>|\x60]/.test(text) ? "text" : "post";
}
export type ViewName = "help" | "tasks" | "status";
export type QueryCard = {
  name: ViewName;
  text: string;
  page?: number;
  pages?: number;
  stop?: { target: string; label: string };
};
export function stopTarget(t: Job) {
  return createHash("sha256")
    .update(
      JSON.stringify([t.routeId, t.conversation, t.senderId, t.agentId, t.messageId, t.anchor]),
    )
    .digest("hex");
}
type Command = {
  name: "help" | "tasks" | "status" | "result" | "usage" | "taskUsage" | "unsupported";
  id?: string;
  part?: number;
};
type Task = ReturnType<Store["privateJobs"]>[number];

// An empty match requests help. Keep ordinary phrases such as 新任务有什么进展 intact.
export function taskCommand(value: string): string | undefined {
  const text = value.trim().replace(/^／/, "/");
  const prefix = /^(?:\/task|新任务)(?:\s*[:：]|\s+|$)/i.exec(text);
  return prefix ? text.slice(prefix[0].length).trim() : undefined;
}
function commandText(text: string) {
  return text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[?。!]$/u, "")
    .trim();
}
function archivedHint(english = false) {
  return english
    ? "Archived in Paseo. Restore the original session before replying here again."
    : "任务已归档，请先在 Paseo 恢复原会话，再回到这里追问。";
}
function unsupportedCommand(english = false) {
  return english
    ? "Unsupported command. Nothing was submitted. Use /help for available commands."
    : "不支持此命令，未提交任务。发送 /help 查看可用操作。";
}
// Only a standalone command token starts a shortcut. Paths and inline examples stay as text.
function commandLike(value: string) {
  // A top-level path followed by a question has the same shape as a command with arguments.
  if (/^\/(?:bin|dev|etc|home|mnt|opt|private|root|srv|tmp|users|usr|var|volumes)\s+\S/.test(value))
    return false;
  return (
    /^\/[a-z][\w-]*(?:$|[\s:])/.test(value) ||
    /^(?:排队列表|我的项目|项目列表|最近任务|工作区列表(?:[\s:].*)?|继续\s*#[a-f0-9]{8}|确认\s+[a-f0-9]{8}\s+[1-8])$/.test(
      value,
    )
  );
}
function sharedQuery(value: string) {
  if (/^(?:\/help|帮助)$/.test(value)) return "help";
  if (/^(?:\/tasks|我的任务)$/.test(value)) return "tasks";
  if (/^(?:\/status|当前状态)$/.test(value)) return "status";
}
function continuation(group: boolean, english = false) {
  if (group)
    return english
      ? "Mention the bot in the original topic to continue. Only the person who started it can follow up or stop it."
      : "回到原话题 @机器人 继续。只有发起人可以追问或停止。";
  return english
    ? "Reply in the task topic to continue. New messages in the main chat still go to your usual agent."
    : "在原话题内回复即可继续。主窗口新消息仍发给原来的 Agent。";
}
export function manualGroupNotice(route: Route, input: Incoming, english = false) {
  if (
    route.chatType !== "group" ||
    route.automaticWorkspaceId ||
    input.senderType !== "user" ||
    input.mediaKind ||
    !commandLike(commandText(input.text)) ||
    stopCommand(input)
  )
    return;
  return english
    ? "Mention the bot with your question. Use /stop in the task topic to request a stop."
    : "请直接 @机器人 提问。在任务话题中发送 /stop 可请求停止。";
}
export function groupQuery(input: Incoming) {
  const name = sharedQuery(commandText(input.text));
  if (name === "tasks" || name === "status") return { name, senderId: input.senderId } as const;
}
export function groupNotice(store: Store, input: Incoming, english = false) {
  const tr = (zh: string, en: string) => (english ? en : zh);
  if (input.senderType !== "user" || input.mediaKind) return;
  const value = commandText(input.text);
  const query = sharedQuery(value);
  if (query === "help" || /^\/(?:help|tasks|status|stop)\s/.test(value))
    return [
      tr("群聊快捷操作", "Group shortcuts"),
      input.conversation === GROUP_CHAT
        ? tr(
            "@机器人 直接提问。群内提问共享上下文，答复全群可见。",
            "Mention the bot to ask. This group shares context and can see replies.",
          )
        : tr(
            "@机器人 提问，答复全群可见。",
            "Mention the bot to ask. Everyone in the group can see replies.",
          ),
      tr(
        "@机器人 /task 问题  开独立话题，在原话题追问或用 /stop 停止。仅发起人可操作。",
        "Mention the bot with /task and a question for a separate topic. Only its author can follow up or use /stop there.",
      ),
      tr(
        "/status  当前状态 · /tasks  我的独立任务",
        "/status  Current status · /tasks  My separate tasks",
      ),
    ].join("\n");
  if (/^\/result(?:\s|$)/.test(value) || value === "最近结果")
    return tr(
      "群聊请用 /tasks 查看自己的任务，回到原话题查看答复或用 /status 查进度。",
      "Use /tasks for your group tasks. Open the original topic to read the reply or check /status.",
    );
  if (taskCommand(input.text) !== undefined)
    return tr(
      "请在群聊主窗口新发一条文字消息，例如 @机器人 /task 检查 PR #123。",
      "Start a new message in the group and mention the bot with /task and a description.",
    );
  if (input.conversation === GROUP_CHAT && stopCommand(input))
    return tr(
      "请在独立任务的话题内发送 /stop。群聊中的其他提问不受影响。",
      "Send /stop in your task topic. Other questions in this group are unaffected.",
    );
  if (!query)
    return commandLike(value) && !stopCommand(input) ? unsupportedCommand(english) : undefined;
  const labels: Record<string, string> = {
    running: tr("执行中", "Running"),
    queued: tr("排队中", "Queued"),
    permission: tr("等待机器人维护者审批", "Waiting for the bot owner's approval"),
    dispatching: tr("提交中", "Submitting"),
    unknown: tr("待核对", "Unconfirmed"),
    failed: tr("失败", "Failed"),
    abandoned: tr("已结束", "Ended"),
    superseded: tr("已替代", "Superseded"),
    sent: tr("已回复", "Replied"),
    pending: tr("答复发送中", "Sending reply"),
    uncertain: tr("答复投递待核对", "Delivery unconfirmed"),
    stopped: tr("停止请求已处理", "Stop request processed"),
    obsolete: tr("已替代", "Superseded"),
  };
  const statusOf = (row: Record<string, unknown>, withHint = false) => {
    if (row.error === "task_archived") return tr("已归档", "Archived");
    const state =
      row.state === "completed" ? store.resultState(String(row.latest_id)) : String(row.state);
    const status = labels[state] ?? labels.unknown;
    if (withHint && ["unknown", "failed", "uncertain"].includes(state))
      return (
        status +
        tr(
          "，请联系机器人维护者核对，先不要重发。",
          ". Ask the bot owner to check before resubmitting.",
        )
      );
    return status;
  };
  if (query === "status" && input.conversation === GROUP_CHAT) {
    const row = store.latestGroupQuestion(input);
    return row
      ? tr("你最近的提问 ", "Your last question ") +
          shortId(String(row.latest_id)) +
          " · " +
          statusOf(row, true)
      : tr(
          "你在本群暂无普通提问。@机器人 即可提问，用 /tasks 查看独立任务。",
          "No questions from you in this chat yet. Mention the bot to ask, or use /tasks for separate tasks.",
        );
  }
  const list = query === "tasks" || input.conversation === input.messageId;
  const rows = store.recentGroupTasks(input, list);
  if (!rows.length)
    return list
      ? tr(
          "你在本群暂无独立任务。新发 @机器人 /task 检查 PR #123 即可开始。",
          "No separate tasks here. Mention the bot with /task Review PR #123 to start one.",
        )
      : tr(
          "在任务话题里发送 /status 查看进度，或用 /tasks 查看你在本群的任务。",
          "Send /status in a task topic, or /tasks for your tasks in this group.",
        );
  if (!list && rows[0]?.archived) return archivedHint(english);
  const lines = rows
    .map((row) => {
      const status = statusOf(row);
      const label = safeTitle(taskCommand(String(row.text)) ?? "");
      return shortId(String(row.message_id)) + " · " + status + " · " + label;
    })
    .join("\n");
  return [
    list ? tr("我的群任务", "My group tasks") : tr("当前任务", "Current task"),
    lines,
    list
      ? continuation(true, english)
      : tr(
          "在本话题 @机器人 追问，或用 /stop 请求停止。",
          "Mention the bot here to continue or use /stop to request a stop.",
        ),
  ].join("\n");
}
export function supportsNewTask(route: Route) {
  if (route.automaticWorkspaceId && route.agent?.kind === "per-thread") return true;
  return (
    route.chatType === "p2p" &&
    route.agent?.kind === "existing" &&
    route.userIds.length === 1 &&
    !!route.workspaceRouting
  );
}
export function newTaskInput(route: Route, input: Incoming): Incoming | undefined {
  if (
    !supportsNewTask(route) ||
    route.id !== input.routeId ||
    input.senderType !== "user" ||
    !allowedSender(route, input.senderId, "user") ||
    input.mediaKind ||
    (route.chatType === "p2p" && (!input.privateReceipt || route.userIds[0] !== input.senderId)) ||
    input.threadId ||
    input.conversation !== input.messageId ||
    !taskCommand(input.text)
  )
    return;
  return { ...input, newTask: true, detached: true };
}

function parse(route: Route, input: Incoming): Command | undefined {
  if (
    route.chatType !== "p2p" ||
    input.routeId !== route.id ||
    !input.privateReceipt ||
    input.senderType !== "user" ||
    route.userIds.length !== 1 ||
    route.userIds[0] !== input.senderId
  )
    return;
  if (taskCommand(input.text) !== undefined) return { name: "taskUsage" };
  if (input.mediaKind) return;
  const value = commandText(input.text);
  const shared = sharedQuery(value);
  if (shared) return { name: shared };
  const match = /^(?:\/result|最近结果)(?:\s+#?([a-f0-9]{8})(?:\s+([1-9]\d{0,4}))?)?$/.exec(value);
  if (match)
    return match[1]
      ? { name: "result", id: "#" + match[1], part: Number(match[2] ?? 1) }
      : { name: "result" };
  if (/^\/result\s/.test(value)) return { name: "usage" };
  if (/^\/(?:help|tasks|status|stop)\s/.test(value)) return { name: "help" };
  if (!commandLike(value) || stopCommand(input)) return;
  return { name: "unsupported" };
}

export function commandKey(route: Route, input: Incoming) {
  if (!parse(route, input)) return;
  const policy = createHash("sha256")
    .update(
      JSON.stringify([routingPolicy(route), route.agent, route.automaticWorkspaceId, input.text]),
    )
    .digest("hex")
    .slice(0, 24);
  return "command:" + policy + ":" + input.messageId;
}

function safeTitle(input: string) {
  const text = input
    .replace(/[\p{C}\p{Z}<>@]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/password|token|secret|api[ _-]?key|密钥|密码|验证码|\S{28,}/iu.test(text)) return "…";
  const chars = Array.from(text);
  return chars.slice(0, 32).join("") + (chars.length > 32 ? "…" : "");
}

function queued(t: Task) {
  return (
    t.state === "queued" ||
    t.state === "dispatching" ||
    (t.state === "running" && t.issue === "queued")
  );
}
function active(t: Task) {
  return (
    queued(t) || t.state === "running" || t.state === "permission" || t.state === "waiting_project"
  );
}

// Only read copies of replies delivered to this same owner. A sent prefix of
// a multipart answer, a picker or an unacknowledged write is not a result.
function confirmed(store: Store, t: Task, serverId: string) {
  if (
    t.state !== "completed" ||
    !t.agentId ||
    (!t.anchor && !t.questionFor) ||
    store.resultState(t.messageId) !== "sent"
  )
    return;
  const parts = store.resultParts(t.messageId);
  if (
    !parts.length ||
    !parts.every(
      (d, i) =>
        d.id === "result:" + t.messageId + ":" + i &&
        d.routeId === t.routeId &&
        d.conversation === t.conversation &&
        d.state === "sent" &&
        !!d.messageId &&
        !d.writeUnconfirmed &&
        !d.error &&
        d.source.kind === "agent" &&
        d.source.agent.agentId === t.agentId &&
        d.source.agent.serverId === serverId &&
        (parts.length === 1
          ? !/^\[1\/\d+\] /.test(d.text)
          : d.text.startsWith("[" + (i + 1) + "/" + parts.length + "] ")),
    )
  )
    return;
  return parts;
}

export async function renderCommand(
  config: Config,
  route: Route,
  job: Job,
  store: Store,
  allowed: (task: Job) => boolean,
  catalog: () => Promise<Workspace[]>,
  describe: (task: Job, agentId: string) => Promise<AgentIdentity>,
  connected: boolean,
  page = 0,
): Promise<string | QueryCard> {
  const cmd = parse(route, job);
  if (!cmd) throw new Error("command_revoked");
  const en = config.englishStatus;
  const tr = (zh: string, english: string) => (en ? english : zh);
  const usage = tr(
    "用法：/result 或 /result #请求号。用 /tasks 查编号。",
    "Use /result or /result #id. Find request IDs with /tasks.",
  );
  if (cmd.name === "unsupported") return unsupportedCommand(en);
  if (cmd.name === "taskUsage")
    return supportsNewTask(route)
      ? tr(
          "请在私聊主窗口新发一条文字消息，例如 /task 检查 PR #123 或「新任务：检查 PR #123」。独立话题共享工作区文件，不继承私聊历史。",
          "Send /task and a description as a new text message outside any topic. The new agent shares workspace files, without chat history.",
        )
      : tr(
          "此私聊未开启独立任务。请直接发消息提问。",
          "Separate tasks are off in this chat. Send your question directly.",
        );
  if (cmd.name === "usage") return usage + "\n/help";
  if (cmd.name === "help")
    return {
      name: "help",
      text: [
        tr(
          "直接发消息提问，引用原消息继续追问。",
          "Send a question directly. Reply to the original message to follow up.",
        ),
        supportsNewTask(route) &&
          tr(
            "/task 任务内容  开独立话题。在原话题追问，主窗口仍发给原来的 Agent。",
            "/task description  Start a separate topic. Follow up there. Main chat keeps your usual agent.",
          ),
        tr("/status 当前状态 · /tasks 我的任务", "/status Status · /tasks My tasks"),
        tr("/result 最近结果", "/result Last result"),
        tr("/stop  请求停止当前任务", "/stop  Request a stop"),
      ]
        .filter(Boolean)
        .join("\n"),
    };

  const origin = store.replyOrigin(route.id, job.messageId);
  const scoped =
    origin &&
    store.independentTask(route.id, origin) &&
    (cmd.name === "status" || cmd.name === "result");
  if (scoped && origin && store.taskArchived(origin))
    return cmd.name === "result" ? archivedHint(en) : { name: "status", text: archivedHint(en) };
  const rows = store
    .privateJobs(route.id, job.senderId)
    .filter((t) => !scoped || t.conversation === origin);
  const pins = new Map(
    rows.map((t) => [t.conversation, store.workspacePin(route.id, t.conversation)]),
  );
  const visible = [...pins.values()].some(Boolean) ? await catalog().catch(() => []) : [];
  const authorized = rows.filter((t) => {
    if (!allowed(t)) return false;
    const bound = store.session(route.id, t.conversation);
    if (t.agentId && bound !== t.agentId) return false;
    const pin = pins.get(t.conversation);
    if (pin)
      return (
        pin.owner === job.senderId &&
        visible.some((w) => w.id === pin.workspaceId && w.projectId === pin.projectId)
      );
    if (route.agent?.kind === "existing") return !bound || bound === route.agent.agentId;
    return (
      route.agent?.kind === "per-thread" &&
      (!route.automaticWorkspaceId || !t.workspace || t.workspace === route.automaticWorkspaceId)
    );
  });
  // A stop replaces the original input at the next checkpoint. Keep the
  // acknowledgement visible across that handoff without listing a new task.
  const stopping = new Set(
    authorized.filter((t) => active(t) && stopCommand(t)).map((t) => t.conversation),
  );
  const tasks = authorized.filter((t) => !stopCommand(t));
  const stopPending = tr("已请求停止，等待确认", "Stop requested. Waiting for confirmation");
  const now = Date.now();
  const heading = (t: Task) => {
    const root = store.independentTask(route.id, t.conversation)
      ? store.getJob(t.conversation)
      : undefined;
    const name = root
      ? safeTitle(taskCommand(root.text) ?? root.text)
      : t.mediaKind
        ? "[" + t.mediaKind + "]"
        : safeTitle(t.text);
    return (
      (root && root.messageId !== t.messageId
        ? tr("请求 ", "Request ") +
          shortId(t.messageId) +
          tr(" · 话题 ", " · Topic ") +
          shortId(root.messageId)
        : shortId(t.messageId)) +
      " · " +
      new Date(t.createdAt).toLocaleString(en ? "en-GB" : "zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }) +
      " · " +
      (root ? tr("独立任务 · ", "Separate task · ") : "") +
      name
    );
  };
  const uncertain = tr(
    "结果未确认，请在 Paseo 核对。未重复提交任务。",
    "Result unconfirmed. Check Paseo. No task was resubmitted.",
  );
  const empty = tr("当前私聊暂无任务。", "No tasks in this chat yet.");
  const missing = tr(
    "未找到可查看的任务。用 /tasks 查编号。",
    "No matching task. Use /tasks for IDs.",
  );
  const label = (t: Task) => {
    if (!connected && active(t)) return disconnectedLabel(en);
    if (active(t) && !queued(t) && stopping.has(t.conversation)) return stopPending;
    if (t.questionFor && queued(t)) return tr("追问排队中", "Question queued");
    if (t.state === "permission" || (t.state === "running" && t.issue === "permission"))
      return tr("等待审批", "Awaiting approval");
    if (t.state === "dispatching") return tr("提交中", "Submitting");
    if (queued(t)) return tr("排队中", "Queued");
    if (t.state === "running")
      return t.issue === "unavailable"
        ? tr("暂时无法确认状态", "Status unavailable")
        : tr("执行中", "Running");
    if (t.state === "waiting_project") return tr("等待选择项目", "Choose a project");
    if (t.error === "task_archived") return tr("已归档", "Archived");
    if (t.state === "failed") return tr("失败", "Failed");
    if (t.state === "abandoned") return tr("已停止", "Stopped");
    if (t.state === "completed") {
      if (store.resultState(t.messageId) === "pending") return tr("答复发送中", "Sending reply");
      if (confirmed(store, t, config.paseo.serverId)) return tr("已回复", "Replied");
    }
    return tr("待核对", "Unconfirmed");
  };
  const line = (t: Task) => label(t) + " · " + heading(t);
  if (cmd.name === "result") {
    const matches = cmd.id
      ? tasks.filter((t) => shortId(t.messageId) === cmd.id)
      : tasks.filter((t) => !active(t));
    if (cmd.id && matches.length !== 1) return missing;
    const t = matches[0];
    if (!t)
      return tasks.length
        ? tr("暂无已结束的任务。用 /status 查看进度。", "No finished tasks. Check /status.")
        : empty;
    const parts = confirmed(store, t, config.paseo.serverId);
    if (!parts || !t.agentId)
      return (
        line(t) +
        (active(t) ||
        t.state === "failed" ||
        t.state === "abandoned" ||
        store.resultState(t.messageId) === "pending"
          ? ""
          : "\n" + uncertain)
      );
    const part = cmd.part ?? 1;
    const d = parts[part - 1];
    if (!d) return usage;
    if (!connected) return disconnectedLabel(en);
    const actor = await describe(t, t.agentId).catch(() => undefined);
    if (
      !actor ||
      !parts.every(
        (p) => p.source.kind === "agent" && p.source.agent.workspaceId === actor.workspaceId,
      )
    )
      return missing;
    return [
      tr("已发送的答复 · ", "Previously sent · ") + heading(t),
      d.text,
      part < parts.length &&
        tr("下一段 ", "Next ") + "/result " + shortId(t.messageId) + " " + (part + 1),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  function paginate(list: Task[]) {
    const pages = Math.max(1, Math.ceil(list.length / 5));
    const index = Math.min(pages - 1, page);
    return { page: index, pages, rows: list.slice(index * 5, index * 5 + 5) };
  }
  if (cmd.name === "tasks") {
    const seen = new Set<string>();
    const list = tasks.filter((t) => {
      if (!store.independentTask(route.id, t.conversation)) return true;
      if (seen.has(t.conversation)) return false;
      seen.add(t.conversation);
      return true;
    });
    const { rows, ...paging } = paginate(list);
    return {
      name: "tasks",
      ...paging,
      text: rows.length
        ? [...rows.map(line), usage, seen.size && continuation(false, en)]
            .filter(Boolean)
            .join("\n")
        : empty,
    };
  }
  const current = tasks.filter((t) => active(t) && !queued(t));
  const waiting = [...stopping].some((id) => !current.some((t) => t.conversation === id));
  if (!tasks.length) return { name: "status", text: waiting ? stopPending : empty };
  const queue = tasks.filter(queued).reverse();
  const { rows: visibleTasks, ...paging } = paginate([...current, ...queue]);
  const top = paging.page === 0 ? current[0] : undefined;
  const details =
    connected &&
    top?.state === "running" &&
    !stopping.has(top.conversation) &&
    top.workspace &&
    !top.issue &&
    showProgressDetails(config, route)
      ? store.progressSummary(top.messageId, top.workspace, now)?.details
      : undefined;
  const canStop =
    connected &&
    current.length === 1 &&
    top?.state === "running" &&
    !top.issue &&
    top.anchor &&
    top.agentId &&
    !store.hasPendingSuccessor(top) &&
    !store.dispatchUncertain(top.agentId);
  return {
    name: "status",
    ...paging,
    ...(canStop ? { stop: { target: stopTarget(top), label: heading(top) } } : {}),
    text: [
      scoped ? tr("本话题", "This topic") : undefined,
      tr("当前任务 ", "Active ") +
        current.length +
        tr(" · 排队及提交中 ", " · Queued or submitting ") +
        queue.length,
      ...visibleTasks.map((t) =>
        queued(t)
          ? line(t)
          : line(t) +
            " · " +
            elapsedLabel(Math.max(0, Math.floor((now - t.createdAt) / 1000)), en) +
            (t === top && details ? "\n" + details : ""),
      ),
      waiting && stopPending,
      !waiting && !visibleTasks.length && line(tasks[0]!),
      !waiting && !visibleTasks.length && tasks[0]?.state === "unknown" && uncertain,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
