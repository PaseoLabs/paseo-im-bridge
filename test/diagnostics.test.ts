import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectFeishu, permissions } from "../server/diagnostics.js";
import { config } from "./helpers.js";
import type { Client } from "@larksuiteoapi/node-sdk";

test("read-only discovery excludes self, paginates, and never authorizes a candidate", async () => {
  const route = config("/unused").routes[0]!;
  const before = structuredClone(route);
  let calls = 0;
  const client = {
    application: {
      v6: {
        scope: {
          list: async () => ({
            code: 0,
            data: {
              scopes: [
                {
                  scope_name: "im:message.group_msg.include_bot:read",
                  grant_status: 1,
                  scope_type: "tenant",
                },
                { scope_name: "im:message:send_as_bot", grant_status: 1, scope_type: "user" },
              ],
            },
          }),
        },
      },
    },
    request: async ({ method, url, params }: any) => {
      assert.equal(method, "GET");
      assert.match(url, /oc_team\/members\/bots$/);
      if (++calls === 1)
        return {
          code: 0,
          data: {
            items: [{ bot_id: "ou_self" }, { bot_id: "ou_new" }],
            has_more: true,
            page_token: "next",
          },
        };
      assert.equal(params.page_token, "next");
      return { code: 0, data: { items: [{ bot_id: "ou_partner" }] } };
    },
  } as unknown as Client;
  const result = await inspectFeishu(client, route, "ou_self");
  assert.deepEqual(
    result.bots.map((b) => [b.openId, b.authorized]),
    [
      ["ou_new", false],
      ["ou_partner", true],
    ],
  );
  assert.equal(result.checks.find((c) => c.feature === "机器人免提及回复")?.status, "granted");
  assert.equal(result.checks[0]?.status, "missing");
  assert.deepEqual(route, before);
  assert.ok(permissions(route).every((c) => c.status === "unknown"));
});

test("private routes report reaction permission independently of message access", () => {
  const route = config("/unused").routes[0]!;
  route.chatType = "p2p";
  const checks = permissions(route, [
    { scope_name: "im:message.p2p_msg:readonly", grant_status: 1 },
  ]);
  assert.equal(checks.find((c) => c.feature === "接收私聊")?.status, "granted");
  assert.equal(
    checks.find((c) => c.scope === "im:message.reactions:write_only")?.status,
    "missing",
  );
});

test("no route requests permission to recall messages", () => {
  const route = config("/unused").routes[0]!;
  const hasRecall = () =>
    permissions(route, [
      { scope_name: "im:message:recall", scope_type: "tenant", grant_status: 1 },
    ]).some((c) => c.scope === "im:message:recall" && c.status === "granted");
  assert.equal(hasRecall(), false);
  route.tasks = { provider: "codex", modeId: "auto", projects: [] };
  assert.equal(hasRecall(), false);
  route.chatType = "p2p";
  assert.equal(hasRecall(), false);
});
