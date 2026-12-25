import { cardsEnabled } from "./approval-card.js";
import { z } from "zod";
import type { Route } from "./config.js";
import type { HostAgent } from "./host.js";
import type { TimelineEvidence } from "./timeline.js";
import type { Job } from "./store.js";

const line = z.string().min(1).max(512);
const inputs = {
  progress_start: z
    .object({ title: line, subtitle: line.optional(), itemLabel: line.optional() })
    .strict(),
  progress_ticker: z.object({ text: line }).strict(),
  progress_finish: z.object({ outcome: line }).strict(),
};

// Codex's permission form identifies the MCP tool but omits its arguments.
// Require one matching in-flight call in the owned Paseo turn as well.
export function privateApproval(
  route: Route,
  job: Job,
  agent: HostAgent,
  page: TimelineEvidence,
  turnId: string,
  after: number,
) {
  const policy = route.workspaceRouting;
  const request = agent.pendingPermissions[0];
  if (
    !route.assistant ||
    !policy ||
    policy === true ||
    (!policy.autoApproveTools?.length && !policy.approvalCards) ||
    route.chatType !== "p2p" ||
    route.userIds.length !== 1 ||
    route.userIds[0] !== job.senderId ||
    job.routeId !== route.id ||
    !job.privateReceipt ||
    job.senderType !== "user" ||
    agent.status !== "running" ||
    agent.activeTurn?.turnId !== turnId ||
    agent.id !== job.agentId ||
    agent.archivedAt ||
    !agent.workspaceId ||
    agent.provider !== "codex" ||
    !request ||
    agent.pendingPermissions.length !== 1 ||
    request.provider !== "codex" ||
    request.kind !== "tool"
  )
    return;
  const manual = (summary: string) => {
    // Never send abbreviated commands, hidden formatting, or likely credentials to chat.
    if (
      !cardsEnabled(route) ||
      summary.length > 1200 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|password|passwd|secret|token|authorization|api[-_]?key|private.key|bearer|github_pat_|gh[pousr]_|sk-[a-z0-9]|:\/\/[^\s/]+@/iu.test(
        summary,
      )
    )
      return;
    return { id: request.id, tool: request.name, summary };
  };
  if (request.name === "CodexBash" && !request.mcp && !request.actions?.length) {
    const parsed = z
      .object({ command: z.string().min(1), cwd: z.string().min(1) })
      .strict()
      .safeParse(request.input);
    if (
      !parsed.success ||
      !page.entries.some(
        (e) =>
          e.turnId === turnId &&
          e.seqStart > after &&
          e.item.type === "tool_call" &&
          e.item.status === "running" &&
          e.item.detail.type === "shell" &&
          "permission-" + e.item.callId === request.id,
      )
    )
      return;
    const summary = manual(parsed.data.command + " · " + parsed.data.cwd);
    if (summary)
      return {
        ...summary,
        summary: "执行命令（本次）\n" + parsed.data.command + "\n工作目录 " + parsed.data.cwd,
      };
    return;
  }
  if (
    !request.mcp ||
    request.input?.url != null ||
    (request.input?.mode != null && request.input.mode !== "form") ||
    !request.actions?.some((a) => a.id === "allow_once" && a.behavior === "allow")
  )
    return;
  const { server, tool } = request.mcp;
  if (request.name !== server + "." + tool) return;
  const calls = page.entries.filter(
    (e) =>
      e.turnId === turnId &&
      e.seqStart > after &&
      e.item.type === "tool_call" &&
      e.item.status === "running" &&
      e.item.mcp?.server === server &&
      e.item.mcp.tool === tool,
  );
  const call = calls[0]?.item;
  if (
    calls.length !== 1 ||
    call?.type !== "tool_call" ||
    call.name !== request.name ||
    call.detail.type !== "unknown"
  )
    return;
  const automatic = policy.autoApproveTools?.find((t) => t === tool);
  if (server !== "paseo" || !automatic) {
    if (
      !request.actions?.some((a) => a.id === "deny" && a.behavior === "deny") ||
      !/^[a-z0-9_.-]+$/i.test(request.name) ||
      !call.detail.input ||
      typeof call.detail.input !== "object"
    )
      return;
    return manual(request.name + "  " + JSON.stringify(call.detail.input));
  }
  const schema =
    automatic === "feishu_check_updates"
      ? z.object({ group: z.literal(route.id), afterMessageId: z.literal(job.messageId) }).strict()
      : inputs[automatic];
  if (schema.safeParse(call.detail.input).success)
    return { id: request.id, tool, summary: undefined };
}
