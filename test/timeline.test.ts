import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectResponse,
  type TimelineEvidence,
  type TurnAnchor,
  type TurnState,
} from "../server/timeline.js";
const anchor: TurnAnchor = {
  agentId: "agent-a",
  messageId: "om_request",
  epoch: "epoch-a",
  seq: 10,
  since: 0,
};
const idle: TurnState = { status: "idle", activeTurnId: null, pendingPermissions: false };
function row(
  seq: number,
  item: TimelineEvidence["entries"][number]["item"],
  turnId = "turn-a",
): TimelineEvidence["entries"][number] {
  return {
    provider: "codex",
    item,
    turnId,
    timestamp: "2026-10-24T00:00:00Z",
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
  };
}
function page(): TimelineEvidence {
  return {
    agentId: "agent-a",
    epoch: "epoch-a",
    reset: false,
    staleCursor: false,
    gap: false,
    hasNewer: false,
    entries: [
      row(11, { type: "user_message", text: "request", clientMessageId: "om_request" }),
      row(12, { type: "reasoning", text: "private reasoning" }),
      row(13, { type: "assistant_message", text: "working" }),
      row(14, { type: "assistant_message", text: "recipient-facing result" }),
    ],
  };
}

test("only the matched successfully completed turn can provide the final response", () => {
  const input = page();
  input.entries.push(row(15, { type: "assistant_message", text: "another task secret" }, "turn-b"));
  assert.deepEqual(
    selectResponse(input, anchor, idle, () => "completed", 60000),
    { state: "completed", text: "recipient-facing result" },
  );
});

test("a later idle snapshot is not proof of successful completion", () => {
  assert.deepEqual(
    selectResponse(page(), anchor, idle, () => undefined, 60000),
    { state: "unknown", code: "successful_turn_completion_not_observed" },
  );
  assert.deepEqual(
    selectResponse(page(), anchor, idle, () => "canceled", 60000),
    { state: "failed", code: "turn_canceled" },
  );
  assert.deepEqual(
    selectResponse(page(), anchor, idle, () => "failed", 60000),
    { state: "failed", code: "turn_failed" },
  );
});

test("interleaved prompts cannot leak a combined answer to one sender", () => {
  const input = page();
  input.entries.splice(
    2,
    0,
    row(13, {
      type: "user_message",
      text: "private new request",
      clientMessageId: "another-request",
    }),
  );
  assert.deepEqual(
    selectResponse(input, anchor, idle, () => "completed", 60000),
    { state: "unknown", code: "another_prompt_joined_the_turn" },
  );
});

test("epoch changes, cursor gaps and incomplete paging never publish partial responses", () => {
  for (const patch of [
    { epoch: "new-epoch" },
    { reset: true },
    { staleCursor: true },
    { gap: true },
    { hasNewer: true },
    { agentId: "another-agent" },
  ]) {
    assert.deepEqual(
      selectResponse({ ...page(), ...patch }, anchor, idle, () => "completed", 60000),
      { state: "unknown", code: "timeline_incomplete_or_replaced" },
    );
  }
});

test("pending permission is reported only for the correlated active turn", () => {
  assert.deepEqual(
    selectResponse(
      page(),
      anchor,
      { status: "running", activeTurnId: "turn-a", pendingPermissions: true },
      () => undefined,
      60000,
    ),
    { state: "permission" },
  );
  assert.deepEqual(
    selectResponse(
      page(),
      anchor,
      { status: "running", activeTurnId: "turn-b", pendingPermissions: true },
      () => undefined,
      60000,
    ),
    { state: "unknown", code: "successful_turn_completion_not_observed" },
  );
});

test("only a completed correction tool result and a later answer in the original turn can satisfy the newest request", () => {
  const receipt = "a7c20dbf-1a74-4e8f-b1ac-3c5e2b50ffa7";
  const latest: TurnAnchor = {
    ...anchor,
    messageId: "om_new",
    cooperative: {
      rootId: "om_request",
      turnId: "turn-a",
      afterSeq: 14,
      receipt,
    },
  };
  const input = page();
  const run = (stop = false) => selectResponse(input, latest, idle, () => "completed", 60000, stop);
  // On Codex, a plugin's MCP text blocks arrive under the completed tool's
  // unknown-detail output.content. Do not match echoed input, failed deliveries
  // or a different turn's successful output.
  const delivery = {
    type: "tool_call" as const,
    callId: "tool",
    name: "paseo.feishu_check_updates",
    status: "completed" as const,
    error: null,
    detail: {
      type: "unknown" as const,
      input: null,
      output: {
        content: [
          { type: "text", text: JSON.stringify({ receipt, messages: [{ messageId: "om_new" }] }) },
        ],
      },
    },
  };
  input.entries.push(
    row(15, { ...delivery, detail: { type: "unknown", input: { receipt }, output: null } }),
    row(16, { ...delivery, status: "failed", error: "delivery lost" }),
    row(17, delivery, "turn-b"),
    row(18, { type: "assistant_message", text: "stale old answer" }),
    row(19, {
      ...delivery,
      detail: {
        type: "unknown",
        input: null,
        output: { receipt, messages: [{ messageId: "prior" }] },
      },
    }),
  );
  assert.deepEqual(run(), { state: "unknown", code: "cooperative_delivery_not_observed" });
  assert.deepEqual(run(true), { state: "unknown", code: "cooperative_delivery_not_observed" });
  input.entries.push(
    row(20, delivery),
    row(21, { type: "assistant_message", text: "someone else" }, "turn-b"),
  );
  assert.deepEqual(run(), { state: "unknown", code: "final_response_missing" });
  assert.deepEqual(run(true), { state: "completed", text: "" });
  input.entries.push(row(22, { type: "assistant_message", text: "corrected final answer" }));
  assert.deepEqual(run(), { state: "completed", text: "corrected final answer" });
  input.entries.push(row(23, { type: "user_message", text: "untracked correction" }));
  assert.deepEqual(run(), { state: "unknown", code: "another_prompt_joined_the_turn" });
});

test("batched foreign peer input projected as a tool call is not an exclusively owned turn", () => {
  const input = page();
  input.entries.push(
    row(15, {
      type: "tool_call",
      callId: "paseo-agent-message:foreign",
      name: "agent_message",
      detail: { type: "plain_text", text: "private agent task" },
      status: "completed",
      error: null,
    }),
  );
  assert.deepEqual(
    selectResponse(input, anchor, idle, () => "completed", 60000),
    { state: "unknown", code: "another_prompt_joined_the_turn" },
  );
});

test("already admitted provider failures are terminal, even if the cause is temporary", () => {
  for (const cause of ["quota", "busy", "network", "rate_limited"])
    assert.deepEqual(
      selectResponse(page(), anchor, idle, () => cause),
      { state: "failed", code: "turn_" + cause },
    );
});
