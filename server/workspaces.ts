import { createHash } from "node:crypto";
import type { Route } from "./config.js";
import type { Store, Job } from "./store.js";
import type { HostClient } from "./host.js";

export interface WorkspacePin {
  owner: string;
  projectId: string;
  workspaceId: string;
  origin: string | null;
  request: string;
  dispatch: string;
}
export interface WorkspaceOption {
  label?: string;
  workspaceId: string;
  projectId: string;
  key: string;
}
export interface Workspace {
  id: string;
  projectId: string;
  project: string;
  name: string;
  title: string;
  branch: string;
  status: string;
  activity: number;
  aliases?: string[];
}
type Entry = Awaited<ReturnType<HostClient["fetchWorkspaces"]>>["entries"][number];
export function visible(entry: Entry) {
  return !!entry.projectId && !entry.archivingAt && !entry.internal && !entry.background;
}
export function permitted(route: Route, projectId: string) {
  const setting = route.workspaceRouting;
  if (!setting) return false;
  return setting === true
    ? !!route.tasks?.projects.some((p) => p.projectId === projectId)
    : setting.projectIds === "all" || setting.projectIds.includes(projectId);
}
export function routingPolicy(route: Route) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        route.id,
        route.chatId,
        route.userIds,
        route.workspaceRouting,
        route.tasks?.projects,
        ...(route.assistant ? [route.assistant, route.agent] : []),
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}
function safe(s: string) {
  return s
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}
export async function workspaceCatalog(client: HostClient, route: Route): Promise<Workspace[]> {
  const workspaces = new Map<string, Workspace>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.fetchWorkspaces({
      filter: { includeInternal: false, includeBackground: false },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of page.entries) {
      if (!entry.projectId || !visible(entry) || !permitted(route, entry.projectId)) continue;
      const project = route.tasks?.projects.find((p) => p.projectId === entry.projectId);
      const settings = route.workspaceRouting;
      const aliases = settings && settings !== true ? settings.projectAliases : undefined;
      workspaces.set(entry.id, {
        ...(aliases && Object.hasOwn(aliases, entry.projectId)
          ? { aliases: aliases[entry.projectId]! }
          : {}),
        id: entry.id,
        projectId: entry.projectId,
        project: safe(
          project?.name || entry.projectCustomName || entry.projectDisplayName || "未命名项目",
        ),
        title: safe(entry.title || entry.name),
        name: safe(entry.name),
        branch: safe(entry.branch ?? ""),
        status: entry.status,
        activity: Date.parse(entry.activityAt ?? entry.updatedAt ?? "") || 0,
      });
    }
    if (!page.pageInfo?.hasMore) break;
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor) || cursors.size >= 100)
      throw new Error("workspace_pagination_stalled");
    cursors.add(cursor);
  } while (cursor);
  return [...workspaces.values()].sort(
    (a, b) => b.activity - a.activity || a.id.localeCompare(b.id),
  );
}

export function automaticRouting(route: Route) {
  return !!(
    route.assistant &&
    route.chatType === "p2p" &&
    route.workspaceRouting &&
    route.workspaceRouting !== true &&
    route.workspaceRouting.autoRoute
  );
}

export function workspaceIntent(text: string, route?: Route) {
  const value = text.trim();
  if (route?.assistant && route.chatType === "p2p") {
    if (/^(?:我的任务|后台任务|任务进度|\/tasks)[?？]?$/i.test(value))
      return { kind: "tasks" } as const;
    const bg = /^(?:后台|\/bg)\s+([^：:\n]+?)[：:]\s*([\s\S]+)$/i.exec(value);
    if (bg) return { kind: "background", query: bg[1]!.trim(), task: bg[2]!.trim() } as const;
    if (/^(?:\/bg\b|后台\s+[^：:\n]*[：:]$)/i.test(value))
      return { kind: "background", query: "", task: "" } as const;
  }
  if (
    /^(?:\/projects|(?:列出|查看)?(?:我的)?项目列表|我的项目|(?:我有|有)哪些项目)[?？]?$/i.test(
      value,
    )
  )
    return { kind: "projects" } as const;
  const list =
    /^(?:\/workspaces\b|(?:查找|查看|列出)工作区|工作区列表|(?:我有|有)哪些工作区)[\s:：]*(.*?)[?？]?$/i.exec(
      value,
    );
  if (list) return { kind: "list", query: list[1]! } as const;
  if (/^(?:\/recent|最近(?:的)?任务|最近做了什么)[?？]?$/i.test(value))
    return { kind: "recent" } as const;
  const confirm = /^(?:确认|\/confirm)\s+([a-f0-9]{8})\s+([1-8])$/i.exec(value);
  if (confirm)
    return {
      kind: "pick",
      index: Number(confirm[2]) - 1,
      confirmation: confirm[1]!.toLowerCase(),
    } as const;
  const pick = /^(?:选择|\/choose)\s*(\d+)$/i.exec(value);
  if (pick) return { kind: "pick", index: Number(pick[1]) - 1 } as const;
  // In automatic mode, "继续查一下…" belongs to the assistant. Keep
  // explicit handles, slash commands and bare "继续" deterministic.
  if (
    route &&
    automaticRouting(route) &&
    !/^(?:\/resume\b|(?:继续|接着处理)\s*(?:#[a-f0-9]{8}\b|$))/i.test(value)
  )
    return;
  const followUp =
    /^(?:昨天|之前|上次|刚才)(?:那个|的)?\s*(.{1,100}?)(?:的问题|的任务|的工作区)?[，,]\s*(?:请|帮我)?(?:继续|接着)/u.exec(
      value,
    );
  if (followUp?.[1]?.trim()) return { kind: "resume", query: followUp[1].trim() } as const;
  // In a DM, a verb immediately after 继续 belongs to the current agent.
  // Recognize explicit workspace syntax before lookup, even for matching titles.
  if (
    route?.chatType === "p2p" &&
    /^(?:继续|接着处理)/u.test(value) &&
    !/^(?:继续(?:处理)?|接着处理)(?:$|\s|#|https?:\/\/|(?:上次|昨天|之前|刚才)的|上一个$|上一条$)/iu.test(
      value,
    )
  )
    return;
  const resume = /^(?:\/resume\b|继续(?:处理|之前的|上次的|昨天的)?|接着处理)\s*(.*)$/is.exec(
    value,
  );
  if (resume) {
    const pr = resume[1]!.match(/^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?![\w-])/i);
    const query =
      pr?.[0] ??
      resume[1]!
        .replace(/^(?:昨天|上次|刚才)?(?:那个|这个)/, "")
        .split(/[，,：:\n]/, 1)[0]!
        .trim()
        .replace(/(?:这个|那个)?(?:任务|工作区)$/, "")
        .trim();
    return { kind: "resume", query } as const;
  }
}

const labels: Record<string, string> = {
  running: "执行中",
  needs_input: "等待输入",
  attention: "需关注",
  waiting: "等待中",
  failed: "失败",
  done: "已完成",
};
export function shortId(id: string) {
  return "#" + createHash("sha256").update(id).digest("hex").slice(0, 8);
}
export function confirmation(request: string) {
  return shortId("confirm:" + request).slice(1);
}
export function choiceKey(policy: string, w: Workspace) {
  return createHash("sha256")
    .update(JSON.stringify([policy, w.title, w.name, w.branch, w.project]))
    .digest("hex");
}
export function normalized(s: string) {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}
export function namedTargets(
  rows: Workspace[],
  query: string,
  scope: "project" | "workspace" | "either",
) {
  const key = normalized(query);
  if (!key) return [];
  if (/^#[a-f0-9]{8}$/.test(key)) return rows.filter((w) => shortId(w.id) === key);
  return rows.filter((w) => {
    const names = [
      ...(scope === "workspace" ? [] : [w.project, ...(w.aliases ?? [])]),
      ...(scope === "project" ? [] : [w.title, w.name]),
    ];
    return names.some((name) => normalized(name) === key);
  });
}
function matches(row: Workspace, query: string, route: Route, pr: number | null) {
  const project = route.tasks?.projects.find((p) => p.projectId === row.projectId);
  if (/^https?:\/\/github\.com\//i.test(query))
    return (
      !!pr &&
      query.toLowerCase().replace(/^http:/, "https:") ===
        "https://github.com/" + project?.repository.toLowerCase() + "/pull/" + pr
    );
  if (/^#[a-f0-9]{8}$/i.test(query)) return shortId(row.id) === query.toLowerCase();
  const fields = [
    row.title,
    row.name,
    row.branch,
    row.project,
    ...(project?.aliases ?? []),
    ...(pr ? ["PR #" + pr] : []),
  ];
  const term = normalized(query);
  return !!term && fields.some((f) => normalized(f).includes(term));
}

export async function routeWorkspace(
  route: Route,
  job: Job,
  store: Store,
  intent: NonNullable<ReturnType<typeof workspaceIntent>>,
  load: () => Promise<Workspace[]>,
) {
  const isGroup = route.chatType === "group";
  const scope = isGroup
    ? job.conversation
    : intent.kind === "background"
      ? "card:" + job.conversation
      : "";
  const policy = routingPolicy(route);
  const reply = (text: string, options?: WorkspaceOption[]) => {
    store.workspaceAnswer(job, scope, policy, text, options);
    return "answered" as const;
  };
  if (
    intent.kind === "resume" &&
    intent.query.toLowerCase().includes("github.com/") &&
    (job.text.match(/https?:\/\/github\.com\//gi)?.length ?? 0) > 1
  )
    return reply("请只指定一个要继续的 PR。");
  const history = isGroup ? store.workspaceHistory(route.id, job.senderId) : [];
  const originals = new Map(history.map((h) => [h.workspaceId, h]));
  if (
    isGroup &&
    job.conversation !== job.messageId &&
    store.originalTask(job.conversation)?.senderId !== job.senderId
  )
    return reply("请由该话题的发起人选择工作区。");
  let rows: Workspace[];
  try {
    rows = await load();
  } catch {
    return reply("暂时无法核对 Paseo 工作区，请稍后重试。");
  }
  rows = rows.filter(
    (w) =>
      permitted(route, w.projectId) && (!isGroup || originals.get(w.id)?.projectId === w.projectId),
  );

  if (intent.kind === "tasks") {
    const visible = new Map(rows.map((w) => [w.id, w]));
    const tasks = store
      .assistantTasks(route.id, job.senderId, true)
      .filter((t) => visible.get(t.workspace)?.projectId === t.project)
      .slice(0, 10);
    const states: Record<string, string> = {
      queued: "排队中",
      dispatching: "提交中",
      running: "执行中",
      permission: "等待审批",
      completed: "已完成",
      failed: "失败",
      unknown: "状态待核对",
      abandoned: "已停止",
    };
    const lines = tasks.map((t) => {
      const w = visible.get(t.workspace)!;
      const started = new Date(t.started).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      return [states[t.state] ?? t.state, w.project, w.title, shortId(w.id), started].join(" · ");
    });
    store.directAnswer(
      job,
      policy,
      lines.length
        ? "私聊工作区任务（按话题，进行中优先）\n" + lines.join("\n")
        : "暂无可见的私聊工作区任务。",
    );
    return "answered" as const;
  }
  if (intent.kind === "background") {
    if (!intent.query || !intent.task) return reply("请发送「后台 工作区名称：任务内容」。");
    rows = namedTargets(rows, intent.query, "either");
    if (!rows.length) return reply("没有找到同名工作区或项目，请用「工作区列表」查看名称和编号。");
    if (rows.length > 1) {
      const shown = rows.slice(0, 8);
      const options = shown.map((w) => ({
        workspaceId: w.id,
        projectId: w.projectId,
        key: choiceKey(policy, w),
        label: [w.project, w.title, w.branch, shortId(w.id)].filter(Boolean).join(" · "),
      }));
      return reply(
        rows.length > 8
          ? "请选择后台任务的工作区（仅显示最近 8 个，其他请用「后台 #编号：任务内容」）。"
          : "请选择后台任务的工作区。",
        options,
      );
    }
  }
  if (intent.kind === "projects") {
    const counts = new Map<string, { name: string; count: number }>();
    for (const w of rows) {
      const item = counts.get(w.projectId) ?? { name: w.project, count: 0 };
      item.count++;
      counts.set(w.projectId, item);
    }
    return reply(
      counts.size
        ? "可见项目（" +
            counts.size +
            "）\n" +
            [...counts.values()]
              .slice(0, 30)
              .map((p) => p.name + " · " + p.count + " 个工作区")
              .join("\n")
        : "没有可见的活跃项目。",
    );
  }
  let request = job.messageId;
  if (intent.kind === "pick") {
    const saved = store.workspaceChoices(job, scope);
    const selected = saved?.options[intent.index];
    const original = saved && store.getJob(saved.request);
    const expected = original?.state === "completed" ? confirmation(original.messageId) : undefined;
    if (
      !saved ||
      !selected ||
      !original ||
      intent.confirmation !== expected ||
      (expected &&
        (!route.assistant ||
          route.agent?.kind !== "existing" ||
          original.agentId !== route.agent.agentId)) ||
      (!isGroup && job.conversation !== job.messageId && job.conversation !== saved.request)
    )
      return reply("没有对应的待选任务，请重新指定要继续的任务。");
    request = saved.request;
    rows = rows.filter(
      (w) =>
        w.id === selected.workspaceId &&
        w.projectId === selected.projectId &&
        selected.key === choiceKey(policy, w),
    );
  } else if (intent.kind === "recent") {
    const recent = new Map(
      store.recentWorkspaces(route.id, job.senderId).map((id, index) => [id, index]),
    );
    rows = rows
      .filter((w) => recent.has(w.id))
      .sort((a, b) => recent.get(a.id)! - recent.get(b.id)!);
  } else if (
    intent.kind === "resume" &&
    (!intent.query || /^(上次|上一个|刚才的|上一条)$/.test(intent.query))
  ) {
    const last = store.recentWorkspaces(route.id, job.senderId)[0];
    if (!last) return reply("还没有可继续的已完成任务。请用「继续 工作区名称」指定目标。");
    rows = rows.filter((w) => w.id === last);
  } else if (intent.kind !== "background" && intent.query) {
    // Resolve a configured project prefix before fuzzy matching. An empty or
    // revoked project must never redirect "alias subject" to a different project.
    const settings = route.workspaceRouting;
    const [prefix, ...terms] = intent.query.split(/\s+/u);
    const aliases = settings && settings !== true ? settings.projectAliases : undefined;
    const projects = Object.entries(aliases ?? {})
      .filter(([, names]) => names.some((name) => normalized(name) === normalized(prefix!)))
      .map(([id]) => id);
    if (projects.length) rows = rows.filter((w) => projects.includes(w.projectId));
    const query = projects.length ? terms.join(" ") : intent.query;
    if (query) rows = rows.filter((w) => matches(w, query, route, originals.get(w.id)?.pr ?? null));
  }
  if (!rows.length) return reply("未找到可用的工作区。请发送「工作区列表」查看当前可选范围。");
  const resume = intent.kind === "resume" || intent.kind === "pick" || intent.kind === "background";
  if (!resume || rows.length > 1) {
    const shown = rows.slice(0, 8);
    const lines = shown.map(
      (w, i) =>
        i +
        1 +
        ". " +
        w.project +
        " · " +
        w.title +
        (w.branch ? " · " + w.branch : "") +
        " · " +
        (labels[w.status] ?? w.status) +
        " · " +
        shortId(w.id),
    );
    const suffix =
      rows.length > shown.length
        ? "\n还有 " + (rows.length - shown.length) + " 个，请用更具体的名称查找。"
        : "";
    return reply(
      (resume
        ? "找到多个工作区，请在 10 分钟内回复「选择 1」等序号。"
        : "可见工作区（" + rows.length + "），发送「继续 #编号」接着处理。") +
        "\n" +
        lines.join("\n") +
        suffix,
      resume
        ? shown.map((w) => ({
            workspaceId: w.id,
            projectId: w.projectId,
            key: choiceKey(policy, w),
          }))
        : undefined,
    );
  }
  const w = rows[0]!;
  const old = originals.get(w.id);
  const project = route.tasks?.projects.find((p) => p.projectId === w.projectId);
  if (isGroup && (!old || !project)) return reply("该任务已不可用。");
  store.pinWorkspace(
    job,
    scope,
    {
      owner: job.senderId,
      workspaceId: w.id,
      projectId: w.projectId,
      origin: old?.origin ?? null,
      request,
      dispatch: job.messageId,
    },
    project && old ? { project, pr: old.pr } : undefined,
  );
  return "pinned" as const;
}
