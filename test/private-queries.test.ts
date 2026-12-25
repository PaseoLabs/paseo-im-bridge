import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "./helpers.js";
import { configSchema } from "../server/config.js";
import { reviewLogin, reviewList } from "../server/private-queries.js";
import type { Job } from "../server/store.js";

test("only the named private owner can request a fixed review list", () => {
  const route = configSchema.parse({
    ...config("/tmp/test"),
    routes: [
      {
        id: "personal",
        chatId: "oc_private",
        chatType: "p2p",
        userIds: ["ou_person"],
        assistant: "existing",
        agent: { kind: "existing", agentId: "agent-a" },
        workspaceRouting: {
          projectIds: ["p"],
          provider: "codex",
          modeId: "auto-review",
          reviewLogin: "alice",
        },
      },
    ],
  }).routes[0]!;
  const job: Job = {
    messageId: "msg",
    conversation: "msg",
    senderId: "ou_person",
    senderType: "user",
    routeId: "personal",
    privateReceipt: true,
    text: "我有哪些 PR 需要 review？",
    state: "queued",
    agentId: null,
    anchor: null,
    error: null,
  };
  for (const text of [job.text, "/reviews", "帮我看看有哪些 PR 需要我评审", "待 review 的 PR"])
    assert.equal(reviewLogin(route, { ...job, text }), "alice");
  for (const text of [
    "/reviews --host other",
    "帮我review这个 PR",
    "有哪些PR需要review，帮我合并",
    "/reviews; ls",
  ])
    assert.equal(reviewLogin(route, { ...job, text }), undefined);
  assert.equal(reviewLogin(route, { ...job, senderId: "ou_other" }), undefined);
  assert.equal(reviewLogin({ ...route, chatType: "group" }, job), undefined);
  assert.equal(reviewLogin({ ...route, userIds: ["ou_person", "other"] }, job), undefined);
  assert.equal(reviewLogin({ ...route, workspaceRouting: true }, job), undefined);
});
test("never display private PRs for a changed login or a partial response", async () => {
  const data = {
    viewer: { login: "Alice" },
    reviews: {
      issueCount: 42,
      nodes: [
        {
          title: "Project A <at id=all>",
          url: "https://github.com/org/app/pull/12",
          isDraft: true,
        },
      ],
    },
  };
  const text = await reviewList("alice", async () => ({ data }));
  assert.match(text, /42 个/);
  assert.match(text, /草稿/);
  assert.match(text, /Project A/);
  assert.doesNotMatch(text, /<at/);
  assert.doesNotMatch(await reviewList("bob", async () => ({ data })), /Project A/);
  assert.doesNotMatch(
    await reviewList("alice", async () => ({ data, errors: ["partial"] })),
    /Project A/,
  );
  assert.match(
    await reviewList("alice", async () => {
      throw Error("no connection");
    }),
    /暂时无法/,
  );
});
