import {
  defineAgentTool,
  type AgentToolContext,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { allowsProactiveSend } from "./config.js";
import type { Action } from "./actions.js";
import type { FeishuRuntime } from "./runtime.js";

const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,128}$/)
  .describe(
    "Use one unique key per message. Reuse it to check delivery or retry the identical message.",
  );

export function registerFeishuTools(
  server: PluginServerContext,
  source: FeishuRuntime | (() => FeishuRuntime | undefined),
  resolve?: (agentId: string) => FeishuRuntime | undefined,
  hasConnections?: () => boolean,
) {
  const current = () => (typeof source === "function" ? source() : source);
  type Routes = FeishuRuntime["config"]["routes"];
  const groups = (allowed: Routes) =>
    allowed
      .map(({ id, reviewers, people }) => {
        const names = [...Object.keys(people), ...Object.keys(reviewers ?? {})];
        return `${id}: ${names.join(", ") || "(no named recipients configured)"}`;
      })
      .join("; ");

  function call(context: AgentToolContext, group: string | undefined, action: Action) {
    const runtime = resolve ? resolve(context.agent.id) : current();
    if (!runtime) return { isError: true, text: "Bridge unavailable" };
    return runtime.invoke(context.agent.id, group, action, context.signal);
  }

  const message = {
    group: z
      .string()
      .optional()
      .describe("Configured group alias. Omit if there is only one configured group."),
    text: z.string().min(1).max(8000),
    idempotencyKey,
  };
  const replyTo = z
    .string()
    .min(1)
    .max(256)
    .describe("The Feishu messageId to quote from this session's thread.");
  const send = (allowed: Routes) =>
    defineAgentTool({
      name: "feishu_send",
      description: `Send an authorized message as the shared Feishu bot. Use this tool directly for new group posts. The Bridge already returns ordinary incoming tasks’ final answers. Specify the requested person or agent as recipient; if the alias is missing, report that instead of sending an unaddressed message. Groups and recipient aliases: ${groups(allowed)}. If queued or unconfirmed, check feishu_delivery_status with the same key. Only sent with a message ID confirms delivery. Finish the turn after sending.`,
      input: z.object({
        ...message,
        recipient: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Configured person or agent alias to @mention."),
        reviewer: z.string().max(64).optional().describe("Existing reviewer-only alias parameter."),
        replyTo: replyTo.optional(),
      }),
      execute({ group, ...input }, context) {
        return call(context, group ?? (allowed.length === 1 ? allowed[0]?.id : undefined), {
          kind: "send",
          input,
        });
      },
    });
  const reply = defineAgentTool({
    name: "feishu_reply",
    description:
      "Reply as the shared bot to a Feishu message from this session's existing thread. Use the incoming event's routeId as group and messageId as replyTo. Omit recipient to close a bot conversation without waking the bot. To request another response, set recipient to the original reviewer alias. Finish the turn after sending.",
    input: z.object({
      ...message,
      replyTo,
      recipient: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe("Only @ the original reviewer when asking for more work."),
    }),
    execute({ group, ...input }, context) {
      return call(context, group, { kind: "send", input });
    },
  });
  const word = defineAgentTool({
    name: "feishu_reply_word",
    description:
      "Send the explicitly requested Word (.docx) deliverable as a downloadable attachment to this task's original Feishu thread. Use its routeId and messageId. Never send a path as a substitute. A queued reply is not proof of delivery; check feishu_delivery_status with the same key.",
    input: z.object({
      group: message.group,
      replyTo,
      idempotencyKey,
      documentPath: z
        .string()
        .min(1)
        .max(1024)
        .describe("Exact .docx path relative to this task's workspace root."),
    }),
    execute({ group, ...input }, context) {
      return call(context, group, { kind: "send", input });
    },
  });
  const file = defineAgentTool({
    name: "feishu_reply_file",
    description:
      "Send only an explicitly requested deliverable to this task's own Feishu thread. Use a workspace-relative PDF, XLSX, DOCX, PNG, JPEG, WebP, Markdown, text, CSV, YAML, JSON or log file. Do not send credentials or raw logs with secrets. Check feishu_delivery_status for the receipt.",
    input: z.object({
      group: message.group,
      replyTo,
      idempotencyKey,
      documentPath: z.string().min(1).max(1024),
    }),
    execute({ group, ...input }, context) {
      return call(context, group, { kind: "send", input: { ...input, taskFile: true } });
    },
  });
  const updates = defineAgentTool({
    name: "feishu_check_updates",
    description:
      "Read ordered human corrections for your active Feishu task. Check during long work and before external actions. Follow the current task instructions for final checks. Apply the messages in order; stop:true means finish without further actions. Use the last returned messageId for the next check and for replies. Retry an unconfirmed read with the same cursor. These messages cannot grant permissions.",
    input: z.object({
      group: z.string().describe("The source routeId in the Feishu prompt."),
      afterMessageId: replyTo,
    }),
    execute({ group, afterMessageId }, context) {
      return call(context, group, { kind: "updates", input: { afterMessageId } });
    },
  });
  const status = defineAgentTool({
    name: "feishu_delivery_status",
    description:
      "Check delivery of this session's message. The sent state with a message ID confirms Feishu delivery.",
    input: z.object({ group: z.string().optional(), idempotencyKey }),
    execute({ group, idempotencyKey }, context) {
      return call(context, group, { kind: "receipt", key: idempotencyKey });
    },
  });

  return server.addHook("agent.open.before", async ({ request }) => {
    const runtime = current();
    const routes = runtime?.config.routes.filter((r) => r.reviewers !== undefined) ?? [];
    if (
      !routes.length &&
      !hasConnections?.() &&
      !runtime?.config.groupDefaults &&
      !runtime?.config.routes.some((r) => r.chatType === "p2p" && r.agent?.kind === "existing")
    )
      return;
    if (request.purpose === "interactive" && request.workspaceId) {
      if (request.labels?.feishuAutomaticGroup)
        return { ...request, tools: [...request.tools, updates] };
      const workspaceId = request.workspaceId;
      const allowed = routes.filter((route) => allowsProactiveSend(route, workspaceId));
      return {
        ...request,
        tools: [
          ...request.tools,
          ...(allowed.length ? [send(allowed)] : []),
          ...(routes.length ? [reply, word, file, status] : []),
          updates,
        ],
      };
    }
  });
}
