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
    // Older anchors did not require an idle snapshot. They need a full history audit.
    idleBoundary: z.literal(true).optional(),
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
export interface TimelineEvidence {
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
}
type PromptEvidence = { turnId: string; promptEnd: number } | { code: string };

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

export function ownedPrompt(page: TimelineEvidence, anchor: TurnAnchor): PromptEvidence {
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
  if (
    page.entries.some(
      (entry) =>
        entry !== prompt &&
        isInbound(entry.item) &&
        (entry.turnId === prompt.turnId || (!entry.turnId && entry.seqEnd > anchor.seq)),
    )
  )
    return { code: "another_prompt_joined_the_turn" };
  return { turnId: prompt.turnId, promptEnd: prompt.seqEnd };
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
  const own = ownedPrompt(page, anchor);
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
    after = deliveryEnd;
  }
  const answers = rows.filter(
    (entry) => entry.seqStart > after && entry.item.type === "assistant_message",
  );
  const last = answers.at(-1);
  if (!last || last.item.type !== "assistant_message" || !last.item.text.trim())
    return { state: "unknown", code: "final_response_missing" };
  return { state: "completed", text: last.item.text };
}
