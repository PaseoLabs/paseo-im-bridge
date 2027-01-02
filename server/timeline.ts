import { createHash } from "node:crypto";
import { z } from "zod";
import type { HostTimeline } from "./host.js";
import type { Interruption } from "./recovery.js";
import type { Observation } from "./worker.js";

export class TurnAccessChanged extends Error {
  constructor(readonly reason?: Interruption) {
    super("turn_access_changed_before_dispatch");
  }
}
export const anchorSchema = z
  .object({
    agentId: z.string(),
    messageId: z.string(),
    epoch: z.string(),
    seq: z.number().int().nonnegative(),
    since: z.number(),
    // Only a verified idle boundary can delimit the following response.
    idleBoundary: z.literal(true),
    cooperative: z
      .object({
        rootId: z.string(),
        turnId: z.string(),
        afterSeq: z.number().int().nonnegative(),
        receipt: z.string().uuid(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type TurnAnchor = z.infer<typeof anchorSchema>;
const verifiedReplies = Symbol("verified private child completions");
export interface TimelineEvidence {
  [verifiedReplies]?: ReadonlySet<Entry>;
  agentId: string;
  epoch: string;
  reset: boolean;
  staleCursor: boolean;
  gap: boolean;
  hasNewer: boolean;
  entries: HostTimeline["entries"];
  retirements?: Array<{ seq: number }> | undefined;
  activeSegmentStartSeq?: number | undefined;
}
export interface TurnState {
  status: string;
  activeTurnId: string | null;
  pendingPermissions: boolean;
  privateServerId?: string | undefined;
  ownerDelivery?: boolean;
}
type PromptEvidence = { turnId: string; promptEnd: number; mixed?: true } | { code: string };

function isInbound(item: TimelineEvidence["entries"][number]["item"]): boolean {
  // Since Paseo 0.20, queued peer messages, heartbeats and change notifications
  // can join a human input batch but are projected as completed tool calls.
  return (
    item.type === "user_message" ||
    (item.type === "tool_call" &&
      (Boolean(item.agentMessage) ||
        /^(?:paseo-agent-message|paseo-system|paseo-change-request):/.test(item.callId)))
  );
}

const childResult = z.object({
  isError: z.literal(false).optional(),
  structuredContent: z.object({
    agentId: z.string().uuid(),
    serverId: z.string(),
    detached: z.literal(false),
    subscribed: z.literal(true),
  }),
});
type Entry = TimelineEvidence["entries"][number];

// Paseo projects a subscription completion as an inbound call. Only match the
// daemon envelope against a prior structured create result, never the reply body.
function completionEnvelope(prompt: Entry, entry: Entry) {
  const { item } = entry;
  if (
    entry.turnId !== prompt.turnId ||
    item.type !== "tool_call" ||
    item.agentMessage ||
    item.mcp ||
    item.name !== "agent_finished" ||
    item.status !== "completed" ||
    item.error ||
    !/^paseo-agent-message:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:idle:[\w.-]+$/.test(
      item.callId,
    ) ||
    item.detail.type !== "plain_text" ||
    item.detail.icon !== "bot"
  )
    return;
  const { text, label } = item.detail;
  if (!text || !label || /[\r\n]/.test(label)) return;
  return { text, label, childTurn: item.callId.split(":idle:")[1]! };
}

function childCompletion(page: TimelineEvidence, prompt: Entry, entry: Entry, serverId: string) {
  const envelope = completionEnvelope(prompt, entry);
  if (!envelope) return false;
  if (page[verifiedReplies]?.has(entry)) return true;
  const { text, label } = envelope;
  return page.entries.some(({ turnId, seqStart, seqEnd, item: call }) => {
    if (
      turnId !== prompt.turnId ||
      seqStart <= prompt.seqEnd ||
      seqEnd >= entry.seqStart ||
      call.type !== "tool_call" ||
      call.name !== "paseo.create_agent" ||
      call.mcp?.server !== "paseo" ||
      call.mcp.tool !== "create_agent" ||
      call.status !== "completed" ||
      call.error ||
      call.detail.type !== "unknown"
    )
      return false;
    const result = childResult.safeParse(call.detail.output);
    if (!result.success || result.data.structuredContent.serverId !== serverId) return false;
    const header = `Agent ${result.data.structuredContent.agentId} (${label}) finished.\n\nServer: ${serverId}`;
    return (
      text === header ||
      (text.startsWith(header + "\n\n<agent-response>\n") && text.endsWith("\n</agent-response>"))
    );
  });
}

const dispatchInput = z.object({ agentId: z.string().uuid(), prompt: z.string().min(1) });
const dispatchResult = z.object({
  isError: z.literal(false).optional(),
  structuredContent: z.object({
    success: z.literal(true),
    disposition: z.literal("turn_started"),
    subscribed: z.literal(true),
    messageId: z.string().uuid(),
    serverId: z.string(),
  }),
});

// A reused reviewer can also be working for someone else. Correlate the exact
// dispatch receipt on its own timeline before treating a notification as ours.
export async function verifyReviewerTurns<T extends TimelineEvidence>(
  page: T,
  anchor: TurnAnchor,
  serverId: string,
  read: (id: string) => Promise<HostTimeline>,
  cache: Set<string>,
): Promise<T> {
  if (anchor.cooperative) return page;
  const prompt = page.entries.find(
    (e) => e.item.type === "user_message" && e.item.clientMessageId === anchor.messageId,
  );
  if (!prompt?.turnId || prompt.seqStart <= anchor.seq) return page;
  const notices = page.entries.filter(
    (e) => e !== prompt && e.turnId === prompt.turnId && isInbound(e.item),
  );
  if (!notices.length || notices.some((e) => !completionEnvelope(prompt, e))) return page;
  const verified = new Set<Entry>();
  for (const entry of notices) {
    if (childCompletion(page, prompt, entry, serverId)) continue;
    const { text, label, childTurn } = completionEnvelope(prompt, entry)!;
    for (const { turnId, seqStart, seqEnd, item } of page.entries) {
      if (
        turnId !== prompt.turnId ||
        seqStart <= prompt.seqEnd ||
        seqEnd >= entry.seqStart ||
        item.type !== "tool_call" ||
        item.name !== "paseo.send_agent_prompt" ||
        item.mcp?.server !== "paseo" ||
        item.mcp.tool !== "send_agent_prompt" ||
        item.status !== "completed" ||
        item.error ||
        item.detail.type !== "unknown"
      )
        continue;
      const input = dispatchInput.safeParse(item.detail.input);
      const output = dispatchResult.safeParse(item.detail.output);
      if (!input.success || !output.success || output.data.structuredContent.serverId !== serverId)
        continue;
      const { agentId, prompt: request } = input.data;
      const { messageId } = output.data.structuredContent;
      const header =
        "Agent " +
        agentId +
        " (" +
        label +
        ") finished.\n\nServer: " +
        serverId +
        "\n\n<agent-response>\n";
      if (!text.startsWith(header)) continue;
      const key = createHash("sha256")
        .update(
          JSON.stringify([
            serverId,
            anchor.agentId,
            anchor.epoch,
            anchor.messageId,
            turnId,
            agentId,
            messageId,
            request,
            childTurn,
            text,
          ]),
        )
        .digest("hex");
      if (!cache.has(key)) {
        const child = await read(agentId);
        if (
          child.error ||
          child.reset ||
          child.gap ||
          child.staleCursor ||
          child.hasNewer ||
          child.agentId !== agentId ||
          child.agent?.id !== agentId ||
          child.agent.labels?.["paseo.parent-agent-id"] !== anchor.agentId ||
          child.agent.labels?.["paseo.parent-server-id"] !== serverId
        )
          continue;
        const turn = child.entries.filter((e) => e.turnId === childTurn);
        const start = turn[0],
          last = turn.at(-1);
        if (
          !start ||
          !last ||
          start.seqStart < (child.activeSegmentStartSeq ?? 0) ||
          child.retirements?.some((r) => r.seq >= start.seqStart) ||
          start.item.type !== "tool_call" ||
          start.item.name !== "agent_message" ||
          start.item.status !== "completed" ||
          start.item.error ||
          start.item.callId !== "paseo-agent-message:" + messageId ||
          start.item.agentMessage?.sender.id !== anchor.agentId ||
          start.item.agentMessage.event !== "message" ||
          start.item.agentMessage.text !== request ||
          turn.slice(1).some((e) => isInbound(e.item)) ||
          child.entries.some(
            (e) =>
              !e.turnId &&
              e.seqEnd >= start.seqStart &&
              e.seqStart <= last.seqEnd &&
              isInbound(e.item),
          ) ||
          last.item.type !== "assistant_message" ||
          !last.item.text.trim() ||
          text !== header + last.item.text.trim() + "\n</agent-response>"
        )
          continue;
        // Cache only the digest of this immutable pair of events, never chat content.
        if (cache.size >= 128) cache.delete(cache.values().next().value!);
        cache.add(key);
      }
      verified.add(entry);
      break;
    }
  }
  return { ...page, [verifiedReplies]: verified };
}

export function ownedPrompt(
  page: TimelineEvidence,
  anchor: TurnAnchor,
  privateServerId?: string,
): PromptEvidence {
  return promptBoundary(page, anchor, privateServerId, false);
}

// A dedicated owner's DM receives the main agent's final answer to its original
// turn. This does not grant ownership for steering, tools or progress excerpts.
function promptBoundary(
  page: TimelineEvidence,
  anchor: TurnAnchor,
  privateServerId: string | undefined,
  ownerDelivery: boolean,
): PromptEvidence {
  if (
    page.agentId !== anchor.agentId ||
    page.epoch !== anchor.epoch ||
    page.reset ||
    page.staleCursor ||
    page.gap ||
    page.hasNewer ||
    (page.activeSegmentStartSeq ?? 0) > anchor.seq ||
    page.retirements?.some((change) => change.seq > anchor.seq)
  )
    return { code: "timeline_incomplete_or_replaced" };
  const rootId = anchor.cooperative?.rootId ?? anchor.messageId;
  const own = page.entries.filter(
    (entry) => entry.item.type === "user_message" && entry.item.clientMessageId === rootId,
  );
  if (own.length === 0) return { code: "submitted_prompt_not_identifiable" };
  const prompt = own[0]!;
  if (
    own.length !== 1 ||
    !prompt.turnId ||
    prompt.seqStart <= anchor.seq ||
    (anchor.cooperative && anchor.cooperative.turnId !== prompt.turnId)
  )
    return { code: "turn_identity_missing" };
  let promptEnd = prompt.seqEnd;
  let mixed = false;
  for (const entry of page.entries) {
    if (
      entry === prompt ||
      !isInbound(entry.item) ||
      !(entry.turnId === prompt.turnId || (!entry.turnId && entry.seqEnd > anchor.seq))
    )
      continue;
    if (
      !privateServerId ||
      anchor.cooperative ||
      !childCompletion(page, prompt, entry, privateServerId)
    ) {
      if (
        !ownerDelivery ||
        !privateServerId ||
        entry.turnId !== prompt.turnId ||
        entry.seqStart <= prompt.seqEnd ||
        (entry.item.type === "user_message" && entry.item.clientMessageId?.startsWith("om_"))
      )
        return { code: "another_prompt_joined_the_turn" };
      mixed = true;
    }
    // A pre-notification progress update is never the final answer.
    promptEnd = Math.max(promptEnd, entry.seqEnd);
  }
  return { turnId: prompt.turnId, promptEnd, ...(mixed ? { mixed: true as const } : {}) };
}

function containsReceipt(value: unknown, receipt: string, messageId: string, depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === "string") {
    if (!value.includes(receipt)) return false;
    try {
      return containsReceipt(JSON.parse(value), receipt, messageId, depth + 1);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value))
    return value.some((block) => containsReceipt(block, receipt, messageId, depth + 1));
  if (typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  if (result.isError === true) return false;
  if (
    result.receipt === receipt &&
    Array.isArray(result.messages) &&
    result.messages.at(-1)?.messageId === messageId
  )
    return true;
  // Protocol content envelopes (including the plain text block from our plugin).
  if (result.type === "text") return containsReceipt(result.text, receipt, messageId, depth + 1);
  return containsReceipt(result.content, receipt, messageId, depth + 1);
}

export function cooperativeDeliveryEnd(
  page: TimelineEvidence,
  claim: NonNullable<TurnAnchor["cooperative"]>,
  messageId: string,
): number | undefined {
  return page.entries.findLast(
    ({ turnId, item, seqEnd }) =>
      turnId === claim.turnId &&
      seqEnd > claim.afterSeq &&
      item.type === "tool_call" &&
      item.status === "completed" &&
      /(?:^|[.]|__)feishu_check_updates$/.test(item.name) &&
      item.detail.type === "unknown" &&
      containsReceipt(item.detail.output, claim.receipt, messageId),
  )?.seqEnd;
}

export function selectResponse(
  page: TimelineEvidence,
  anchor: TurnAnchor,
  state: TurnState,
  terminal: (turnId: string) => string | undefined,
  now = Date.now(),
  stop = false,
): Observation {
  const own = promptBoundary(page, anchor, state.privateServerId, state.ownerDelivery === true);
  if ("code" in own) {
    return own.code === "submitted_prompt_not_identifiable" && now - anchor.since < 30000
      ? { state: "running" }
      : { state: "unknown", code: own.code };
  }
  const end = terminal(own.turnId);
  if (end && ["failed", "canceled", "rate_limited", "busy", "network", "quota"].includes(end))
    return { state: "failed", code: `turn_${end}` };
  if (end === "unconfirmed") return { state: "unknown", code: "terminal_persistence_failed" };
  if (end === "conflict") return { state: "unknown", code: "conflicting_terminal_events" };
  if (end !== "completed") {
    if (state.activeTurnId === own.turnId && state.pendingPermissions)
      return { state: "permission" };
    if (state.activeTurnId === own.turnId || now - anchor.since < 30000)
      return { state: "running" };
    return { state: "unknown", code: "successful_turn_completion_not_observed" };
  }
  const rows = page.entries.filter((entry) => entry.turnId === own.turnId);
  let after = own.promptEnd;
  if (anchor.cooperative) {
    // An HTTP claim alone isn't delivery: a tool response may be lost while the
    // original task goes on to answer. Require the unguessable receipt in output,
    // never tool arguments, user text, assistant text or just the tool name.
    const deliveryEnd = cooperativeDeliveryEnd(page, anchor.cooperative, anchor.messageId);
    if (deliveryEnd === undefined)
      return { state: "unknown", code: "cooperative_delivery_not_observed" };
    if (stop) return { state: "completed", text: "" };
    after = Math.max(after, deliveryEnd);
  }
  const answers = rows.filter(
    (entry) => entry.seqStart > after && entry.item.type === "assistant_message",
  );
  const last = answers.at(-1);
  if (
    !last ||
    (own.mixed && last !== rows.at(-1)) ||
    last.item.type !== "assistant_message" ||
    !last.item.text.trim() ||
    /^【飞书进度】|【飞书答疑[:：][0-9a-f-]{36}】/u.test(last.item.text.trimStart())
  )
    return { state: "unknown", code: "final_response_missing" };
  return { state: "completed", text: last.item.text };
}
