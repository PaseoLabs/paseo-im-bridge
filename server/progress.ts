import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import type { TimelineEvidence } from "./timeline.js";

type Tool = Extract<TimelineEvidence["entries"][number]["item"], { type: "tool_call" }>;

export function elapsedLabel(seconds: number, english = false) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (english) return minutes ? `${minutes}m ${rest}s` : `${rest}s`;
  return minutes ? `${minutes} 分 ${rest} 秒` : `${rest} 秒`;
}
export function disconnectedLabel(english = false) {
  return english
    ? "Disconnected from Paseo. Waiting to reconnect"
    : "与 Paseo 的连接中断，等待恢复";
}
export function permissionLabel(english = false) {
  return english ? "Waiting for approval in Paseo" : "等待在 Paseo 中确认权限";
}

const activityLabels = {
  read: { zh: "查看文件", en: "Reading files" },
  edit: { zh: "修改文件", en: "Editing files" },
  web: { zh: "查资料", en: "Looking up references" },
  search: { zh: "搜索", en: "Searching" },
  delegate: { zh: "分派子任务", en: "Delegating tasks" },
  plan: { zh: "整理计划", en: "Planning" },
  shell: { zh: "运行命令", en: "Running commands" },
  status: { zh: "查询状态", en: "Checking status" },
  tool: { zh: "使用工具", en: "Using a tool" },
};
// Only fixed labels leave the timeline. Never copy a command, tool name or result into chat.
function activityKind({ name, detail }: Tool): keyof typeof activityLabels | null {
  switch (detail.type) {
    case "read":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "fetch":
      return "web";
    case "search":
      return detail.toolName === "web_search" ? "web" : "search";
    case "sub_agent":
      return "delegate";
    case "plan":
      return "plan";
    case "shell": {
      const command = detail.command.trimStart();
      if (/^(rg|grep|find|git grep)\b/.test(command)) return "search";
      if (/^(cat|head|tail|less|ls|git (diff|log|status|show))\b/.test(command)) return "read";
      return "shell";
    }
  }
  const tool = name.toLowerCase().split(/\.|__/).at(-1) ?? "";
  if (/^(feishu_check_updates|progress_(ticker|show|finish|activity_add))$/.test(tool)) return null;
  if (/list_(agents|schedules|hosts|pending_permissions)$/.test(tool)) return "status";
  if (/todo|plan|progress_/.test(tool)) return "plan";
  if (/web|fetch|browse|http|url/.test(tool)) return "web";
  if (/bash|shell|exec|command|terminal|^run/.test(tool)) return "shell";
  if (/grep|glob|search|find/.test(tool)) return "search";
  if (/edit|write|patch|create|replace/.test(tool)) return "edit";
  if (/read|view|cat|list|^ls$/.test(tool)) return "read";
  if (/task|agent|delegate|spawn/.test(tool)) return "delegate";
  return "tool";
}

export function toolActivity(
  entries: TimelineEvidence["entries"],
  turnId: string,
  after: number,
  english = false,
): string | null {
  const seen = new Set<string>();
  const groups: { label: string; count: number }[] = [];
  for (const { item, turnId: turn, seqStart } of entries) {
    if (turn !== turnId || seqStart <= after || item.type !== "tool_call" || seen.has(item.callId))
      continue;
    seen.add(item.callId);
    const kind = activityKind(item);
    if (!kind) continue;
    const label = activityLabels[kind][english ? "en" : "zh"];
    const last = groups.at(-1);
    if (last?.label === label) last.count++;
    else groups.push({ label, count: 1 });
  }
  return (
    groups
      .slice(-4)
      .map(({ label, count }) => (count > 1 ? label + " ×" + count : label))
      .join("\n") || null
  );
}

export const publicProgressPrefix = "【飞书进度】";

// Read the Progress plugin's v1 log, never run code from the target worktree.
// Folder-only events have no workspace identity and cannot be shared in chat.
const event = z.object({
  v: z.literal(1),
  ws: z.string(),
  by: z.string().optional(),
  ts: z.iso.datetime(),
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  progress: z.union([z.number().min(0).max(100), z.literal("")]).optional(),
});
function statusLabels(english: boolean) {
  return new Map([
    ["not_started", "⚪"],
    ["working", "🔵"],
    ["blocked", english ? "🟠 Blocked" : "🟠 受阻"],
    ["done", "✅"],
    ["skipped", english ? "⏭ Skipped" : "⏭ 跳过"],
  ]);
}

function publicUpdate(text: string | undefined): string | undefined {
  if (!text?.startsWith(publicProgressPrefix)) return;
  const line = text.slice(publicProgressPrefix.length).trim();
  if (!line || line.length > 180 || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(line)) return;
  return line;
}

export function summarizeProgress(
  data: string,
  workspace: string,
  agent: string,
  since: number,
  english = false,
): string | undefined {
  const labels = statusLabels(english);
  const steps = new Map<string, { title: string; status: string; progress?: number | "" }>();
  let active = false;
  let update: string | undefined;
  for (const line of data.slice(0, data.lastIndexOf("\n") + 1).split("\n")) {
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = event.safeParse(raw);
    if (!parsed.success || parsed.data.ws !== workspace) continue;
    const e = parsed.data;
    if (e.type === "run.start") {
      steps.clear();
      update = undefined;
      active = e.by === agent && Date.parse(e.ts) >= since;
      continue;
    }
    if (!active || e.by !== agent || Date.parse(e.ts) < since) continue;
    // Progress may finish before the agent writes its answer. Keep the last
    // public frame until a new run takes ownership or the bridge settles it.
    if (e.type === "run.finish") {
      active = false;
      continue;
    }
    if (e.type === "ticker.set") {
      update = publicUpdate(e.text);
      continue;
    }
    if (!e.id || (e.type !== "ticket.add" && e.type !== "ticket.update")) continue;
    if (e.type === "ticket.add" && e.title)
      steps.set(e.id, { title: e.title, status: "not_started" });
    const step = steps.get(e.id);
    if (!step) continue;
    if (e.title) step.title = e.title;
    if (e.status && labels.has(e.status)) step.status = e.status;
    if (e.progress !== undefined) step.progress = e.progress;
  }
  if (!steps.size) return update;
  const list = [...steps.values()];
  const done = list.filter((s) => s.status === "done").length;
  const focus = list.filter((s) => s.status === "working" || s.status === "blocked");
  const visible =
    list.length <= 6 ? list : [...focus, ...list.filter((s) => !focus.includes(s))].slice(0, 6);
  const rows = visible.map((s) => {
    const title = s.title
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
      .replace(/^(?:Step|Ticket)\s+\d+\s*[:：]\s*/i, "")
      .slice(0, 80);
    const pct =
      s.status === "working" && typeof s.progress === "number" ? " · " + s.progress + "%" : "";
    return labels.get(s.status) + " " + title + pct;
  });
  if (list.length > visible.length)
    rows.push(
      english
        ? `More steps: ${list.length - visible.length}`
        : "另有 " + (list.length - visible.length) + " 步",
    );
  rows.push(
    english
      ? `Completed ${done}/${list.length} steps`
      : "已完成 " + done + "/" + list.length + " 步",
  );
  return (update ? update + "\n\n" : "") + rows.join("\n");
}

export async function taskProgress(
  directory: string,
  workspace: string,
  agent: string,
  since: number,
  english = false,
) {
  const root = await realpath(directory);
  const suffix = createHash("sha1").update(root).digest("hex").slice(0, 8);
  const file = join(
    homedir(),
    ".local",
    "state",
    "paseo-progress",
    basename(root) + "-" + suffix,
    "progress.jsonl",
  );
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || stat.mtimeMs < since) return;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    if (bytesRead !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) return;
    return summarizeProgress(buffer.toString("utf8"), workspace, agent, since, english);
  } finally {
    await handle.close();
  }
}
