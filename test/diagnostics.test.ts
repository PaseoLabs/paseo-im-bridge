import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnosis } from "../shared/status.js";
import { DestinationUnavailableError } from "../server/source.js";
import { diagnoseConnection, inspectFeishu, permissions } from "../server/diagnostics.js";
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

function checks() {
  const cfg = config("/unused");
  const calls: string[] = [];
  const scopes = ["im:message", "im:message.group_at_msg:readonly"].map((scope_name) => ({
    scope_name,
    scope_type: "tenant",
    grant_status: 1,
  }));
  const identityResponse = { code: 0, bot: { open_id: "ou_self" } };
  const list = async () => {
    calls.push("scopes");
    return { code: 0, data: { scopes } };
  };
  const request = async ({ method, url }: { method: string; url: string }) => {
    calls.push(method + " " + url);
    return identityResponse;
  };
  const messages = {
    botOpenId: "ou_self",
    status: () => "connected",
    client: { request, application: { v6: { scope: { list } } } } as unknown as Client,
  };
  const agent = {
    capabilities: () => ({ connected: true }),
    checkSession: async (): Promise<{ label: string; ticket?: string } | undefined> => {
      calls.push("session");
      return undefined;
    },
    groupWorkspaceAvailable: async () => {
      calls.push("workspace");
      return true;
    },
  };
  return { cfg, calls, messages, agent, scopes };
}

test("connection checks only read app permissions, bot identity and fixed targets", async () => {
  const { cfg, messages, agent, calls } = checks();
  cfg.routes[0]!.chatType = "p2p";
  const result = await diagnoseConnection(cfg, messages, agent);
  assert.deepEqual(result, {
    state: "checked",
    host: "ok",
    socket: "ok",
    bot: "ok",
    permissions: "ok",
    missing: [],
    sessions: "ok",
    groups: false,
  });
  assert.deepEqual(calls.sort(), ["GET /open-apis/bot/v3/info", "scopes", "session"]);
  assert.deepEqual(diagnosis.parse(result), result);
});

test("group-only setup checks group grants and shared workspace before any group joins", async () => {
  const { cfg, messages, agent, calls, scopes } = checks();
  cfg.routes = [];
  cfg.groupDefaults = {
    workspaceId: "w",
    cwd: "/private",
    ownerId: "ou_owner",
    memberIds: [],
    access: "owner",
    requireConfirmation: true,
  };
  scopes[1]!.scope_type = "user";
  agent.groupWorkspaceAvailable = async () => false;
  const result = await diagnoseConnection(cfg, messages, agent);
  assert.deepEqual(result.missing, ["im:message.group_at_msg:readonly"]);
  assert.equal(result.permissions, "failed");
  assert.equal(result.workspace, "failed");
  assert.equal(result.sessions, undefined);
  assert.equal(calls.includes("session"), false);
  assert.doesNotMatch(JSON.stringify(result), /ou_owner|private|ou_self/);
});

test("an offline host and slow scope API cannot turn an unknown grant into a missing one", async () => {
  const { cfg, messages, agent, calls } = checks();
  agent.capabilities = () => ({ connected: false });
  messages.status = () => "reconnecting";
  messages.botOpenId = "other";
  messages.client.application.v6.scope.list = () => new Promise(() => {});
  const result = await diagnoseConnection(cfg, messages, agent, 20);
  assert.equal(result.host, "failed");
  assert.equal(result.socket, "failed");
  assert.equal(result.bot, "failed");
  assert.equal(result.sessions, "unknown");
  assert.equal(calls.includes("session"), false);
  assert.equal(result.permissions, "unknown");
  assert.deepEqual(result.missing, []);
});

test("failed requests stay private and an unavailable session differs from a lookup error", async () => {
  const { cfg, messages, agent } = checks();
  messages.client.request = async () => {
    throw Error("sensitive");
  };
  messages.client.application.v6.scope.list = async () => ({ code: 999, msg: "sensitive" });
  agent.checkSession = async () => {
    throw new DestinationUnavailableError("agent_unavailable");
  };
  const result = await diagnoseConnection(cfg, messages, agent);
  assert.equal(result.bot, "unknown");
  assert.equal(result.permissions, "unknown");
  assert.equal(result.sessions, "failed");
  assert.doesNotMatch(JSON.stringify(result), /sensitive|agent-a|ou_self/);
  agent.checkSession = async () => {
    throw new Error("sensitive");
  };
  assert.equal((await diagnoseConnection(cfg, messages, agent)).sessions, "unknown");
});

test("an archived target is actionable even when another lookup fails", async () => {
  const { cfg, messages, agent } = checks();
  cfg.routes.push({
    ...cfg.routes[0]!,
    id: "second",
    agent: { kind: "existing", agentId: "other" },
  });
  let calls = 0;
  agent.checkSession = async () => {
    if (calls++ === 0) throw new Error("sensitive");
    return { label: "Chat · 01234567", ticket: "d6427dd1-bf3e-4d48-8b1a-dc7c9c67fe8d" };
  };
  const report = diagnosis.parse(await diagnoseConnection(cfg, messages, agent));
  assert.equal(report.state, "checked");
  assert.equal(report.sessions, "failed");
  assert.equal(report.otherSessions, "unknown");
  assert.equal(report.archived?.[0]?.label, "Chat · 01234567");
  assert.doesNotMatch(JSON.stringify(report), /sensitive|agent-a|ou_self/);
});
