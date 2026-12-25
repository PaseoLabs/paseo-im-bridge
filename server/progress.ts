import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import type { TimelineEvidence } from "./timeline.js";

type Tool = Extract<TimelineEvidence["entries"][number]["item"], { type: "tool_call" }>;

// Only fixed labels leave the timeline. Never copy a command, tool name or result into chat.
function activityLabel({ name, detail }: Tool): string | null {
  switch (detail.type) {
    case "read":
      return "查看文件";
    case "write":
    case "edit":
      return "修改文件";
    case "fetch":
      return "查资料";
    case "search":
      return detail.toolName === "web_search" ? "查资料" : "搜索";
    case "sub_agent":
      return "分派子任务";
    case "plan":
      return "整理计划";
    case "shell": {
      const command = detail.command.trimStart();
      if (/^(rg|grep|find|git grep)\b/.test(command)) return "搜索";
      if (/^(cat|head|tail|less|ls|git (diff|log|status|show))\b/.test(command)) return "查看文件";
      return "运行命令";
    }
  }
  const tool = name.toLowerCase().split(/\.|__/).at(-1) ?? "";
  if (/^(feishu_check_updates|progress_(ticker|show|finish|activity_add))$/.test(tool)) return null;
  if (/list_(agents|schedules|hosts|pending_permissions)$/.test(tool)) return "查询状态";
  if (/todo|plan|progress_/.test(tool)) return "整理计划";
  if (/web|fetch|browse|http|url/.test(tool)) return "查资料";
  if (/bash|shell|exec|command|terminal|^run/.test(tool)) return "运行命令";
  if (/grep|glob|search|find/.test(tool)) return "搜索";
  if (/edit|write|patch|create|replace/.test(tool)) return "修改文件";
  if (/read|view|cat|list|^ls$/.test(tool)) return "查看文件";
  if (/task|agent|delegate|spawn/.test(tool)) return "分派子任务";
  return "使用工具";
}

export function toolActivity(
  entries: TimelineEvidence["entries"],
  turnId: string,
  after: number,
): string | null {
  const seen = new Set<string>();
  const groups: { label: string; count: number }[] = [];
  for (const { item, turnId: turn, seqStart } of entries) {
    if (turn !== turnId || seqStart <= after || item.type !== "tool_call" || seen.has(item.callId))
      continue;
    seen.add(item.callId);
    const label = activityLabel(item);
    if (!label) continue;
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
const labels = new Map([
  ["not_started", "⚪"],
  ["working", "🔵"],
  ["blocked", "🟠 受阻"],
  ["done", "✅"],
  ["skipped", "⏭ 跳过"],
]);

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
): string | undefined {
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
  if (list.length > visible.length) rows.push("另有 " + (list.length - visible.length) + " 步");
  rows.push("已完成 " + done + "/" + list.length + " 步");
  return (update ? update + "\n\n" : "") + rows.join("\n");
}

export async function taskProgress(
  directory: string,
  workspace: string,
  agent: string,
  since: number,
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
    return summarizeProgress(buffer.toString("utf8"), workspace, agent, since);
  } finally {
    await handle.close();
  }
}
