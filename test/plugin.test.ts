import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FeishuRuntime } from "../server/runtime.js";
import { registerFeishuTools } from "../server/feishu-tools.js";
import { pluginOptions } from "../server/plugin-config.js";
import { stateIdentity } from "../server/service.js";
import { Paseo } from "../server/paseo.js";
import { Feishu } from "../server/feishu.js";
import { configSchema } from "../server/config.js";
import { Store, acquireLease } from "../server/store.js";
import { config, identity, event } from "./helpers.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "im-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = config(dir);
  const cfg = configSchema.parse({
    ...base,
    routes: [
      {
        id: "team",
        chatType: "group",
        chatId: "oc_team",
        reviewers: {},
        proactiveWorkspaceIds: ["workspace-agent-a"],
        people: { owner: "ou_person" },
      },
      { ...base.routes[0], id: "private", chatType: "p2p", chatId: "oc_private" },
    ],
  });
  const env = join(dir, "bridge.env");
  writeFileSync(env, "FEISHU_APP_SECRET=test-fixture\n", { mode: 0o600 });
  return { dir, cfg, path: join(dir, "config.json"), env };
}

test("one channel reports the configured SDK domain without changing the route identity", (t) => {
  const { cfg, path } = fixture(t);
  for (const domain of [undefined, "feishu", "lark"] as const) {
    const config = configSchema.parse({ ...cfg, feishu: { ...cfg.feishu, domain } });
    const snapshot = new FeishuRuntime(config, path, () => {}).snapshot();
    assert.equal(snapshot.channel, "feishu");
    assert.equal(snapshot.domain, domain ?? "feishu");
  }
});

test("only explicit CLI compatibility loads sender credentials, never the legacy plugin credential", (t) => {
  const { dir, cfg, path, env } = fixture(t);
  cfg.paseo.pluginTokenFile = join(dir, "does-not-exist");
  const local = pluginOptions(path, cfg);
  assert.equal(local.compatibilityHttp, false);
  assert.equal(local.secrets.tokens.size, 0);
  const token = "fixture-".repeat(6);
  writeFileSync(join(dir, "team.token"), token, { mode: 0o600 });
  writeFileSync(
    join(dir, "compatibility.json"),
    JSON.stringify({ tokenFiles: { FEISHU_TEAM_TOKEN: "team.token" } }),
  );
  const compat = pluginOptions(path, cfg);
  assert.equal(compat.compatibilityHttp, true);
  assert.ok(!("pluginToken" in compat.secrets));
  assert.equal(compat.secrets.tokens.get("FEISHU_TEAM_TOKEN"), token);
  chmodSync(env, 0o644);
  assert.throws(() => pluginOptions(path, cfg), /private_env_required/);
});

test("plugin tools bind the real caller and retain receipts and topics across a reload without HTTP", async (t) => {
  const { dir, cfg, path } = fixture(t);
  t.mock.method(Paseo.prototype, "connect", async () => {});
  t.mock.method(Paseo.prototype, "capabilities", () => ({ connected: true }));
  t.mock.method(Paseo.prototype, "describe", async (id: string) => identity(id));
  t.mock.method(Feishu.prototype, "start", async () => {});
  t.mock.method(Feishu.prototype, "status", () => "connected");
  t.mock.method(Feishu.prototype, "send", async () => "om_receipt");
  const launch = async () => {
    const runtime = new FeishuRuntime(cfg, path, () => {});
    runtime.start();
    for (let i = 0; i < 100 && runtime.state === "starting"; i++) await delay(5);
    assert.equal(runtime.state, "running", runtime.fault);
    assert.ok(runtime.snapshot().ready);
    return runtime;
  };
  const first = await launch();
  const signal = new AbortController().signal;
  const input = { text: "check", recipient: "owner", idempotencyKey: "fixture_key" };
  const key = "plugin:team:agent-a:fixture_key";
  try {
    assert.throws(() => acquireLease(dir), /bridge_already_running/);
    const other = new FeishuRuntime(cfg, path, () => {});
    other.start();
    await delay(5);
    assert.equal(other.snapshot().fault, "bridge_already_running");
    await other.close();
    type OpenHook = (event: {
      request: { purpose: string; workspaceId: string; tools: AgentToolDefinition[] };
    }) => Promise<{ tools: AgentToolDefinition[] }>;
    const hooks: OpenHook[] = [];
    registerFeishuTools(
      {
        addHook(name, fn) {
          assert.equal(name, "agent.open.before");
          hooks.push(fn as unknown as OpenHook);
          return () => hooks.pop();
        },
      } as PluginServerContext,
      first,
    );
    const hook = hooks[0];
    assert.ok(hook);
    const request = { purpose: "interactive", workspaceId: "workspace", tools: [] };
    const restricted = await hook({ request });
    assert.ok(!restricted.tools.some((tool) => tool.name === "feishu_send"));
    assert.ok(restricted.tools.some((tool) => tool.name === "feishu_reply"));
    assert.equal(JSON.stringify(restricted.tools).includes("owner"), false);
    const { tools } = await hook({ request: { ...request, workspaceId: "workspace-agent-a" } });
    assert.equal(tools.length, 6);
    const tool = tools.find((item) => item.name === "feishu_send");
    assert.ok(tool);
    const result = await tool.execute(input, {
      agent: { id: "agent-a" },
      signal,
    } as AgentToolContext);
    assert.ok(result.text);
    assert.equal(result.isError, false, result.text);
    assert.equal(JSON.parse(result.text).id, key);
    assert.equal(
      (await first.invoke("agent-a", "private", { kind: "send", input }, signal)).isError,
      true,
    );
    assert.equal(
      (
        await first.invoke(
          "agent-b",
          "private",
          { kind: "updates", input: { afterMessageId: "om_x" } },
          signal,
        )
      ).isError,
      true,
    );
  } finally {
    await first.close();
  }
  const store = new Store(dir, stateIdentity(cfg));
  store.sent(key, "om_receipt");
  store.bind("team", "om_receipt", "agent-a");
  store.close();
  const next = await launch();
  try {
    const receipt = { kind: "receipt", key: input.idempotencyKey } as const;
    assert.equal((await first.invoke("agent-a", "team", receipt, signal)).isError, true);
    assert.equal((await next.invoke("agent-b", "team", receipt, signal)).isError, true);
    assert.equal(
      JSON.parse((await next.invoke("agent-a", "team", receipt, signal)).text).messageId,
      "om_receipt",
    );
    const retry = await next.invoke("agent-a", "team", { kind: "send", input }, signal);
    assert.equal(JSON.parse(retry.text).state, "sent");
    assert.equal(
      (
        await next.invoke(
          "agent-b",
          "team",
          { kind: "send", input: { ...input, replyTo: "om_receipt" } },
          signal,
        )
      ).isError,
      true,
    );
    // Begin disposal while an already accepted action is still looking up its caller.
    const pending = next.invoke(
      "agent-a",
      "team",
      { kind: "send", input: { ...input, idempotencyKey: "drain_key" } },
      signal,
    );
    const stopping = next.close();
    assert.equal((await next.invoke("agent-a", "team", receipt, signal)).isError, true);
    const drained = await pending;
    assert.equal(drained.isError, false, drained.text);
    await stopping;
  } finally {
    await next.close();
  }
  const restored = new Store(dir, stateIdentity(cfg));
  assert.equal(restored.session("team", "om_receipt"), "agent-a");
  assert.equal(restored.counts("team")["outbox.sent"], 1);
  assert.equal(restored.delivery("plugin:team:agent-a:drain_key")?.state, "queued");
  restored.close();
});

test("a private assistant cannot send to a group and explicit assistant requests bypass active tasks", async (t) => {
  const { cfg, path, dir } = fixture(t);
  const configured = configSchema.parse({
    ...cfg,
    routes: [
      cfg.routes[0],
      {
        id: "owner",
        chatType: "p2p",
        chatId: "oc_private",
        userIds: ["ou_person"],
        assistant: "existing",
        agent: { kind: "existing", agentId: "assistant" },
        workspaceRouting: { provider: "codex", modeId: "review", projectIds: ["p"] },
      },
    ],
  });
  let receive: ((input: unknown) => void) | undefined;
  t.mock.method(Paseo.prototype, "connect", async () => {});
  t.mock.method(Feishu.prototype, "start", async (accept: (input: unknown) => void) => {
    receive = accept;
  });
  t.mock.method(Feishu.prototype, "send", async () => "om_out");
  t.mock.method(Feishu.prototype, "react", async () => "reaction");
  t.mock.method(Feishu.prototype, "removeReaction", async () => {});
  t.mock.method(Store.prototype, "openPrivateTopic", () => "active");
  t.mock.method(Paseo.prototype, "ensure", async () => {
    throw new Error("network");
  });
  const runtime = new FeishuRuntime(configured, path, () => {});
  runtime.start();
  try {
    for (let i = 0; i < 100 && runtime.state === "starting"; i++) await delay(5);
    assert.equal(runtime.state, "running", runtime.fault);
    const result = await runtime.invoke(
      "assistant",
      "team",
      { kind: "send", input: { text: "secret", idempotencyKey: "assistant_block" } },
      new AbortController().signal,
    );
    assert.equal(result.isError, true);
    assert.match(result.text, /private Feishu workspace/);
    assert.ok(receive);
    for (const [id, text] of [
      ["om_one", "助手，汇总一下进展"],
      ["om_two", "再测一次"],
      ["om_three", "/memory"],
      ["om_four", "后台 Redis：检查一下"],
      ["om_five", "我的任务"],
    ]) {
      const data = event();
      receive({
        ...data,
        message: {
          ...data.message,
          chat_id: "oc_private",
          chat_type: "p2p",
          message_id: id,
          content: JSON.stringify({ text }),
          mentions: [],
        },
      });
    }
  } finally {
    await runtime.close();
  }
  const db = new Store(dir, stateIdentity(configured));
  try {
    assert.equal(db.getJob("om_one")?.conversation, "om_one");
    assert.equal(db.getJob("om_two")?.conversation, "active");
    assert.equal(db.getJob("om_three")?.conversation, "om_three");
    for (const id of ["om_three", "om_four", "om_five"]) {
      assert.equal(db.getJob(id)?.conversation, id);
      assert.ok(db.getJob(id)?.detached);
    }
  } finally {
    db.close();
  }
});
