import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { statSync, readFileSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { shortId } from "../server/workspaces.js";
import { Worker } from "../server/worker.js";
import { commandKey, newTaskInput, groupNotice } from "../server/chat-commands.js";
import { AutoGroups } from "../server/auto-groups.js";
import { FeishuRuntime } from "../server/runtime.js";
import { registerFeishuTools } from "../server/feishu-tools.js";
import { pluginOptions } from "../server/plugin-config.js";
import { stateIdentity } from "../server/service.js";
import { Paseo } from "../server/paseo.js";
import { Feishu } from "../server/feishu.js";
import { feishuSource, humanDirectMessage, savePairing } from "../server/feishu-setup.js";
import { loadConfig, configSchema, stableAgentId } from "../server/config.js";
import { Store, acquireLease } from "../server/store.js";
import { config, identity, event, seedPrivateIdentity } from "./helpers.js";

import { findSvgIconProblem } from "@getpaseo/plugin";
import { bridgeIcon } from "../client/brand.js";
import { preferences } from "../shared/status.js";
import { normalizeEvent } from "../server/inbound.js";

test("the settings logo is a self-contained Paseo icon", () => {
  assert.equal(findSvgIconProblem(bridgeIcon.svg), null);
  assert.doesNotMatch(bridgeIcon.svg, /<image\b|href=/);
});

test("the registry listing includes a PNG icon and both localized screenshots", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.id, "im-bridge");
  const zh = manifest.translations["zh-CN"];
  assert.ok(zh.description.trim());
  assert.notEqual(zh.media[0], manifest.media[0]);
  for (const name of [manifest.icon, manifest.media[0], zh.media[0]]) {
    const image = readFileSync(new URL("../" + name, import.meta.url));
    assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    if (name === manifest.icon) assert.equal(image.readUInt32BE(16), image.readUInt32BE(20));
  }
});

test("the published starter accepts only the named owner and enables no extra routes", () => {
  const raw = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
  const cfg = configSchema.parse(raw);
  assert.equal(cfg.routes.length, 1);
  const route = cfg.routes[0]!;
  assert.equal(route.chatType, "p2p");
  assert.equal(route.userIds.length, 1);
  assert.equal(route.agent?.kind, "existing");
  assert.deepEqual(route.botIds, []);
  assert.equal(route.allowGroupUserReplies, false);
  for (const field of ["reviewers", "tasks", "proactiveWorkspaceIds"] as const)
    assert.equal(route[field], undefined);
  const input = event();
  input.app_id = cfg.feishu.appId;
  input.tenant_key = input.sender.tenant_key = cfg.feishu.tenantKey;
  input.message.chat_type = "p2p";
  input.message.chat_id = route.chatId;
  input.message.mentions = [];
  input.message.content = JSON.stringify({ text: "test" });
  input.sender.sender_id.open_id = route.userIds[0]!;
  assert.equal(normalizeEvent(input, cfg, "ou_self")?.route.id, route.id);
  input.sender.sender_id.open_id = "ou_stranger";
  assert.equal(normalizeEvent(input, cfg, "ou_self"), undefined);
});

test("private and group progress settings are independent", async () => {
  const defaults = preferences.schema.parse({});
  assert.deepEqual(defaults, { hidePrivateProgressDetails: false, hideProgressDetails: true });
  assert.deepEqual(
    preferences.schema.parse({ hidePrivateProgressDetails: true, hideProgressDetails: false }),
    { hidePrivateProgressDetails: true, hideProgressDetails: false },
  );
});

test("a private conversation cannot share its agent with a different chat", () => {
  const base = config("/unused");
  const team = base.routes[0]!;
  const dm = {
    id: "owner",
    chatId: "oc_dm",
    chatType: "p2p",
    userIds: ["ou_owner"],
    agent: team.agent,
  };
  for (const routes of [
    [dm, team],
    [team, dm],
  ]) {
    assert.equal(configSchema.safeParse({ ...base, routes }).success, false);
  }
  assert.ok(
    configSchema.safeParse({
      ...base,
      routes: [
        dm,
        {
          ...team,
          agent: { kind: "per-thread", provider: "codex", modeId: "read-only", cwd: "/unused" },
        },
      ],
    }).success,
  );
});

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

test("only the bot secret is loaded and external transport settings are rejected", (t) => {
  const { dir, cfg, path, env } = fixture(t);
  writeFileSync(join(dir, "compatibility.json"), "invalid");
  assert.deepEqual(Object.keys(pluginOptions(path, cfg).secrets), ["appSecret"]);
  for (const update of [
    { port: 18767 },
    { paseo: { ...cfg.paseo, pluginTokenFile: "unused" } },
    { routes: [{ ...cfg.routes[0], viewerTokenFile: "unused" }] },
    { routes: [{ ...cfg.routes[0], senders: [{ agentId: "agent-a", tokenEnv: "TOKEN" }] }] },
  ])
    assert.equal(configSchema.safeParse({ ...cfg, ...update }).success, false);
  chmodSync(env, 0o644);
  assert.throws(() => pluginOptions(path, cfg), /private_env_required/);
});

test("plugin tools bind the real caller and retain receipts and topics across a reload without HTTP", async (t) => {
  const { dir, cfg, path } = fixture(t);
  cfg.routes[1]!.agent = { kind: "existing", agentId: "private-owner" };
  cfg.routes[0]!.proactiveWorkspaceIds!.push("workspace-private-owner");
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
    assert.match(tool.description, /feishu_delivery_status/);
    assert.doesNotMatch(tool.description, /send-feishu-message/);
    const denied = await first.invoke("private-owner", "team", { kind: "send", input }, signal);
    assert.equal(denied.isError, true);
    assert.match(denied.text, /private Feishu workspace/);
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

test("private identities stay isolated and old commands cannot start or redirect tasks", async (t) => {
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
        agent: { kind: "existing", agentId: "assistant" },
      },
    ],
  });
  const ledger = new Store(dir, stateIdentity(configured));
  ledger.close();
  seedPrivateIdentity(dir, "retired", "secret-workspace");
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
    assert.equal(runtime.owns("retired"), true);
    const denied = await runtime.invoke(
      "retired",
      "team",
      { kind: "send", input: { text: "secret", idempotencyKey: "retired_block" } },
      new AbortController().signal,
    );
    assert.equal(denied.isError, true);
    assert.match(denied.text, /private Feishu workspace/);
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
      ["om_five", "/bg Redis: run"],
      ["om_task", "/task independent"],
      ["om_follow", "quoted follow-up"],
    ]) {
      const data = event();
      receive({
        ...data,
        message: {
          ...data.message,
          chat_id: "oc_private",
          chat_type: "p2p",
          ...(id === "om_follow" ? { root_id: "om_task", parent_id: "om_task" } : {}),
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
    for (const id of ["om_one", "om_two", "om_four"]) {
      assert.equal(db.getJob(id)?.conversation, "active");
      assert.ok(!db.getJob(id)?.detached);
    }
    for (const id of ["om_three", "om_five"]) {
      assert.equal(db.getJob(id)?.state, "routed");
      assert.equal(db.getJob(id)?.agentId, null);
    }
    assert.ok(db.getJob("om_task")?.newTask);
    assert.equal(db.getJob("om_follow")?.conversation, "om_task");
    assert.ok(db.reservedPrivateWorkspaces().has("secret-workspace"));
  } finally {
    db.close();
  }
});

test("Feishu extracts human DMs only", () => {
  const input = event();
  const code = "pair-abcdef123456";
  input.message.chat_type = "p2p";
  input.message.content = JSON.stringify({ text: code });
  input.message.mentions = [];
  const match = humanDirectMessage;
  assert.deepEqual(match(input), {
    text: code,
    chat: {
      channel: "feishu",
      accountId: input.app_id,
      chatId: "oc_team",
      userId: "ou_person",
      tenantId: "tenant-a",
    },
  });
  for (const change of [
    { chat_type: "group" },
    { message_type: "post" },
    { content: "{" },
    { chat_id: "" },
  ])
    assert.equal(match({ ...input, message: { ...input.message, ...change } }), undefined);
  for (const change of [{ sender_type: "app" }, { sender_type: "bot" }, { tenant_key: "another" }])
    assert.equal(match({ ...input, sender: { ...input.sender, ...change } }), undefined);
});

test("first-run pairing writes a private owner-only setup once, independent of skills and external MCP", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bridge-pair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "new", "config.json");
  const env = join(root, "new", "bridge.env");
  const setup = {
    appId: event().app_id,
    secret: "fake_test_only",
    agentId: "dedicated",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    owner: {
      channel: "feishu",
      accountId: event().app_id,
      chatId: "oc_p",
      userId: "ou_p",
      tenantId: "tenant-a",
    },
  };
  savePairing(file, setup);
  const cfg = loadConfig(file);
  const options = pluginOptions(file, cfg);
  assert.equal(options.secrets.appSecret, setup.secret);
  assert.equal(options.englishStatus, false);
  assert.equal(cfg.routes.length, 1);
  assert.deepEqual(cfg.routes[0]?.userIds, ["ou_p"]);
  assert.deepEqual(cfg.routes[0]?.agent, { kind: "existing", agentId: "dedicated" });
  assert.ok(!("workspaceRouting" in cfg.routes[0]!));
  assert.equal(cfg.routes[0]?.reviewers, undefined);
  assert.equal(readFileSync(file, "utf8").includes(setup.secret), false);
  for (const path of [file, env]) assert.equal(statSync(path).mode & 0o077, 0);
  assert.throws(() => savePairing(file, { ...setup, secret: "changed" }));
  assert.equal(pluginOptions(file, cfg).secrets.appSecret, setup.secret);
  assert.throws(() =>
    savePairing(join(root, "bad", "config.json"), { ...setup, secret: "abc\nKEY=bad" }),
  );
});

test("pairing consumes a real SDK v2 envelope and closes its temporary connection", async (t) => {
  const sdk = await import("@larksuiteoapi/node-sdk");
  const { app_id, tenant_key, sender, message } = event();
  let deliver!: (chatType: string) => Promise<unknown>;
  let code = "";
  const closed = t.mock.method(sdk.WSClient.prototype, "close", () => {});
  t.mock.method(
    sdk.WSClient.prototype,
    "start",
    async function (this: { onReady: () => void }, { eventDispatcher }) {
      this.onReady();
      const header = { app_id, tenant_key, event_type: "im.message.receive_v1" };
      deliver = (chat_type: string) =>
        eventDispatcher.invoke(
          {
            schema: "2.0",
            header,
            event: {
              sender,
              message: {
                ...message,
                mentions: [],
                chat_type,
                chat_id: "oc_" + chat_type,
                content: JSON.stringify({ text: code }),
              },
            },
          },
          { needCheck: false },
        );
    },
  );
  const verification = new Verification(feishuSource(app_id, "unused"));
  verification.start();
  code = verification.issue();
  await deliver("group");
  assert.equal(verification.owner, undefined);
  await deliver("p2p");
  const owner = verification.owner;
  assert.match(code, /^paseo-[0-9a-f]{20}$/);
  assert.deepEqual(owner, {
    channel: "feishu",
    accountId: app_id,
    tenantId: tenant_key,
    userId: "ou_person",
    chatId: "oc_p2p",
  });
  assert.equal(closed.mock.callCount(), 1);
});

test("one-time verification isolates channels and bot accounts even with identical native IDs", async () => {
  const expected = {
    channel: "fixture",
    accountId: "bot",
    tenantId: null,
    chatId: "same",
    userId: "same",
  };
  let closed = 0;
  let deliver!: (chat: DirectChat, text: string) => void;
  const verification = new Verification({
    ...expected,
    listen(ready, receive) {
      deliver = receive;
      ready();
      return () => closed++;
    },
  });
  verification.start();
  const stale = verification.issue();
  const code = verification.issue();
  deliver({ ...expected, channel: "other" }, code);
  deliver({ ...expected, accountId: "other" }, code);
  deliver({ ...expected, userId: "wrong" }, stale);
  assert.equal(verification.owner, undefined);
  deliver(expected, code);
  deliver({ ...expected, userId: "late" }, code);
  assert.deepEqual(verification.owner, expected);
  assert.equal(closed, 1);
  assert.equal(verification.current(), undefined);
  assert.throws(() => verification.issue(), /connection_not_ready/);
});

const groupDefaults = {
  ownerId: "ou_person",
  workspaceId: "wks_sample",
  cwd: "/project",
  requireConfirmation: false,
};
function groupFixture(t: TestContext, policy: object = groupDefaults) {
  const { dir, cfg } = fixture(t);
  const base = { ...cfg, groupDefaults: policy };
  const store = new Store(dir, stateIdentity(cfg));
  t.after(() => store.close());
  const open = (options: object = base) => {
    const config = configSchema.parse(options);
    const groups = new AutoGroups(config, store);
    const receive = (raw: unknown) => groups.normalize(raw, "ou_self");
    return { groups, config, receive };
  };
  const input = event();
  input.message.chat_id = "oc_new";
  return { open, input, base, store, ...open() };
}

test("an unreadable group approval isolates just that group until reviewed", (t) => {
  const { store, open, receive, input } = groupFixture(t);
  const previous = receive(input)!.route.id;
  const other = {
    ...input,
    message: { ...input.message, chat_id: "oc_other", message_id: "om_other" },
  };
  const unaffected = receive(other)!.route.id;
  store.putGroup({ ...store.autoGroups()[0]!, policy: "{" });
  const restarted = open();
  assert.equal(restarted.receive(input), undefined);
  assert.equal(restarted.receive(other)?.route.id, unaffected);
  const pending = restarted.groups.list().find((g) => g.chatId === input.message.chat_id)!;
  assert.equal(pending.state, "pending");
  assert.notEqual(pending.id, previous);
  assert.deepEqual(open().groups.list(), restarted.groups.list());
});

test("an authorized first mention handles the original request, persists and respects explicit groups", (t) => {
  const { open, input, config, groups, receive } = groupFixture(t);
  for (const change of [
    { mentions: [] },
    { chat_type: "p2p" },
    { message_type: "file" },
    { content: '{"text":"@_user_1"}' },
    { chat_id: "bad" },
  ])
    assert.equal(receive({ ...input, message: { ...input.message, ...change } }), undefined);
  for (const change of [
    { sender_type: "app" },
    { sender_type: "bot" },
    { tenant_key: "different" },
    { sender_id: { open_id: "ou_unknown" } },
  ])
    assert.equal(receive({ ...input, sender: { ...input.sender, ...change } }), undefined);
  for (const change of [{ app_id: "another" }, { tenant_key: "other" }])
    assert.equal(receive({ ...input, ...change }), undefined);
  assert.equal(receive(event()), undefined);
  assert.equal(config.routes.length, 2);
  assert.deepEqual(groups.list(), []);
  const accepted = receive(input)!;
  assert.equal(accepted.incoming.text, "Please inspect");
  assert.equal(accepted.route.chatType, "group");
  assert.deepEqual(accepted.route.agent, {
    kind: "per-thread",
    provider: "codex",
    modeId: "auto",
    cwd: "/project",
  });
  assert.equal(receive(input)?.route.id, accepted.route.id);
  assert.equal(config.routes.length, 3);
  assert.equal(groups.list().length, 1);
  assert.equal(open().receive(input)?.route.id, accepted.route.id);
  assert.equal(
    receive({ ...input, message: { ...input.message, chat_id: "oc_second" } })?.route.id !==
      accepted.route.id,
    true,
  );
});

const provision = async (route: { id: string }, known?: string) => known ?? "agent-" + route.id;
test("confirmation stores no prompt, blocking survives restart, stale actions cannot reopen a group", async (t) => {
  const { open, input, groups, receive, store, base } = groupFixture(t, {
    ...groupDefaults,
    requireConfirmation: true,
  });
  assert.equal(receive(input), undefined);
  assert.equal(store.getJob(input.message.message_id), undefined);
  const pending = groups.list()[0]!;
  assert.equal(pending.state, "pending");
  assert.equal(
    await groups.configure({ ...pending, action: "approve" }, provision, () => true),
    true,
  );
  assert.equal(receive(input), undefined);
  input.message.message_id = "om_new";
  const active = receive(input)!;
  assert.ok(active);
  // A stale Reject from a second client must never disable the newly approved group.
  assert.equal(groups.block(pending.id, pending.revision), false);
  assert.equal(open().groups.block(pending.id, pending.revision), false);
  assert.equal(groups.block(active.route.id, groups.list()[0]!.revision), true);
  assert.equal(
    await groups.configure({ ...pending, action: "approve" }, provision, () => true),
    false,
  );
  assert.equal(receive(input), undefined);
  assert.equal(open().receive(input), undefined);
  assert.deepEqual(active.route.userIds, []);
  const restored = open();
  const blocked = restored.groups.list()[0]!;
  assert.equal(
    await restored.groups.configure({ ...blocked, action: "restore" }, provision, () => true),
    true,
  );
  input.message.message_id = "om_newer";
  const restoredMessage = restored.receive(input)!;
  assert.ok(restoredMessage);
  assert.notEqual(restoredMessage.route.id, active.route.id);
  assert.equal(restored.groups.block(blocked.id, blocked.revision), false);
  assert.equal(open().groups.list()[0]!.id, restoredMessage.route.id);
  const changed = open({ ...base, groupDefaults: { ...groupDefaults, workspaceId: "wks_other" } });
  assert.equal(changed.groups.list()[0]?.state, "active");
  assert.equal(changed.receive(input)?.route.automaticWorkspaceId, groupDefaults.workspaceId);
});

test("membership is explicit and a manually configured group always wins", (t) => {
  const { input, open, base, receive } = groupFixture(t, {
    ...groupDefaults,
    access: "members",
    memberIds: ["ou_friend"],
  });
  input.sender.sender_id.open_id = "ou_friend";
  assert.ok(receive(input));
  const manual = open({ ...base, routes: [{ ...base.routes[0], chatId: input.message.chat_id }] });
  assert.equal(manual.receive(input), undefined);
  assert.deepEqual(manual.groups.list(), []);
  assert.equal(open().receive(input), undefined);
  const all = open({ ...base, groupDefaults: { ...groupDefaults, access: "all" } });
  input.message.chat_id = "oc_public";
  assert.equal(all.receive(input), undefined);
  input.sender.sender_id.open_id = "ou_person";
  assert.ok(all.receive(input));
  input.sender.sender_id.open_id = "ou_unknown";
  assert.ok(all.receive(input));
  input.sender.sender_type = "bot";
  assert.equal(all.receive(input), undefined);
});

test("the connection wizard supports group-only bots without creating a private route", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "setup-group-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = {
    appId: event().app_id,
    owner: {
      channel: "feishu",
      accountId: event().app_id,
      chatId: "oc_p",
      userId: "ou_person",
      tenantId: "tenant-a",
    },
    url: "ws://127.0.0.1:6767/ws",
    secret: "fake_test_only",
    serverId: "local",
  };
  const selected = { workspaceId: "wks_existing", cwd: "/workspace", requireConfirmation: false };
  const groupOnly = join(dir, "group", "config.json");
  savePairing(groupOnly, { ...setup, groups: selected });
  assert.equal(loadConfig(groupOnly).routes.length, 0);
  assert.equal(loadConfig(groupOnly).groupDefaults?.ownerId, "ou_person");
});

test(
  "live service accepts the first mention once, resumes a topic after reload and keeps disabled groups quiet",
  { timeout: 18000 },
  async (t) => {
    const { cfg, path } = fixture(t);
    const config = configSchema.parse({ ...cfg, groupDefaults });
    const received: string[] = [];
    t.mock.method(Feishu.prototype, "groupName", async () => "Demo Chat");
    const replies: string[] = [];
    let capture: (input: unknown) => void;
    t.mock.method(Paseo.prototype, "connect", async () => {});
    t.mock.method(Paseo.prototype, "capabilities", () => ({ connected: true }));
    t.mock.method(
      Paseo.prototype,
      "ensure",
      async (route, conversation, known) => known ?? "agent-" + conversation,
    );
    t.mock.method(Paseo.prototype, "describe", async (id) => ({
      ...identity(id),
      workspaceId: groupDefaults.workspaceId,
    }));
    t.mock.method(Paseo.prototype, "turnAccess", async () => "idle");
    t.mock.method(Paseo.prototype, "anchor", async (agentId, messageId) =>
      JSON.stringify({
        agentId,
        messageId,
        epoch: "test",
        idleBoundary: true,
        seq: 0,
        since: Date.now(),
      }),
    );
    t.mock.method(Paseo.prototype, "send", async (agentId, messageId) => {
      received.push(agentId + "-" + messageId);
    });
    t.mock.method(Paseo.prototype, "observe", async () => ({ state: "completed", text: "ok" }));
    t.mock.method(Feishu.prototype, "start", async function (this: Feishu, accept) {
      this.botOpenId = "ou_self";
      capture = accept;
    });
    t.mock.method(Feishu.prototype, "status", () => "connected");
    t.mock.method(Feishu.prototype, "send", async (route, delivery) => {
      replies.push(route.chatId + "-" + delivery.replyTo + "-" + delivery.text);
      return "om_out" + replies.length;
    });
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 300 && !predicate(); i++) await delay(20);
      assert.ok(predicate(), JSON.stringify({ received, replies }));
    };
    const start = async () => {
      const runtime = new FeishuRuntime(config, path, () => {});
      runtime.start();
      t.after(() => runtime.close());
      await waitFor(() => runtime.snapshot().ready);
      return runtime;
    };
    const runtime = await start();
    const input = event();
    input.message.chat_id = "oc_actual";
    input.message.content = JSON.stringify({ text: "@_user_1 /task inspect" });
    capture(input);
    capture(input);
    await waitFor(() => replies.length > 0);
    assert.deepEqual(received, ["agent-om_request-om_request"]);
    assert.deepEqual(replies, ["oc_actual-om_request-ok"]);
    const id = runtime.snapshot().groupDefaults!.groups[0]!.id;
    assert.equal(runtime.snapshot().routes.find((r) => r.id === id)?.session, undefined);
    await waitFor(() => runtime.snapshot().groupDefaults?.groups[0]?.name === "Demo Chat");
    assert.equal(
      (
        await runtime.invoke(
          "agent-om_request",
          "team",
          { kind: "send", input: { text: "stop", idempotencyKey: "unit_test_key" } },
          new AbortController().signal,
        )
      ).isError,
      true,
    );
    await runtime.close();
    const next = await start();
    assert.equal(next.snapshot().groupDefaults!.groups[0]!.id, id);
    capture({
      ...input,
      message: {
        ...input.message,
        mentions: [],
        parent_id: "om_out1",
        message_id: "om_next",
        content: '{"text":"next"}',
      },
    });
    await waitFor(() => replies.length === 2);
    assert.equal(received[1], "agent-om_request-om_next");
    for (const message_id of ["om_chat1", "om_chat2"])
      capture({
        ...input,
        message: {
          ...input.message,
          message_id,
          content: JSON.stringify({ text: "@_user_1 question" }),
        },
      });
    await waitFor(() => replies.length === 4);
    assert.deepEqual(received.slice(2), ["agent-group-chat-om_chat1", "agent-group-chat-om_chat2"]);
    assert.equal(next.snapshot().routes.find((r) => r.id === id)?.session, "agent-group-chat");
    assert.equal(
      await next.changeGroup({
        id,
        action: "block",
        revision: next.snapshot().groupDefaults!.groups[0]!.revision,
      }),
      true,
    );
    assert.ok(!next.snapshot().routes.some((r) => r.session === "agent-group-chat"));
    capture({ ...input, message: { ...input.message, message_id: "om_blocked" } });
    await next.close();
    assert.equal(received.length, 4);
    assert.equal(config.routes.length, 2);
  },
);

import { Connections, describe, revise } from "../server/connect.js";
import { Verification, type DirectChat } from "../server/pairing.js";
import { privateAgents } from "../server/destinations.js";
import type { HostClient } from "../server/host.js";
import type { Command } from "../shared/connect.js";

const testBot = "cli_0123456789abcdef";
const ownerChat = {
  channel: "feishu",
  accountId: testBot,
  tenantId: "tenant",
  userId: "ou_test",
  chatId: "oc_test",
};
function onboarding(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "im-setup-"));
  const file = join(home, "config", "config.json");
  let receive: (chat: DirectChat, text: string) => void = () => assert.fail("no listener");
  let closes = 0;
  const manager = new Connections(
    file,
    () => ({
      channel: "feishu",
      accountId: testBot,
      listen(ready, onMessage) {
        receive = onMessage;
        ready();
        return () => {
          closes++;
        };
      },
    }),
    async () => ({
      url: "ws://127.0.0.1:6767/ws",
      host: "local",
      agents: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      workspaces: [{ id: "w", label: "W", cwd: "/verified" }],
      roles: [{ id: "p1", name: "Review", provider: "omp" as const, revision: "a".repeat(64) }],
    }),
    file,
    () => file,
  );
  t.after(() => {
    manager.close();
    rmSync(home, { recursive: true, force: true });
  });
  let applied = 0;
  const run = (cmd: Command, allow = true) =>
    manager.handle(
      cmd,
      describe(file, file),
      () => allow,
      async () => {
        applied++;
      },
    );
  const start = async () => {
    const result = await run({ action: "start", appId: testBot, secret: "example_secret" });
    assert.equal(result.state, "connecting");
    assert.ok(!JSON.stringify(result).includes("example_secret"));
    return result.session;
  };
  return {
    run,
    start,
    file,
    manager,
    closes: () => closes,
    applied: () => applied,
    receive: (text: string, chat = ownerChat) => receive(chat, text),
  };
}

test("settings keep a private, single-use verification and recheck targets before writing", async (t) => {
  const f = onboarding(t);
  const session = await f.start();
  const check = () => f.run({ action: "check", session });
  const first = await check();
  assert.equal(first.state, "code");
  assert.deepEqual(await check(), first);
  assert.equal((await f.run({ action: "issue", session: "wrong" })).state, "error");
  const target = { agent: "a", workspace: "w", workspaceLabel: "W", confirm: true };
  const save = { action: "save", session, revision: null, target, language: "en" } as const;
  assert.equal((await f.run(save)).state, "error");
  const next = await f.run({ action: "issue", session });
  assert.equal(next.state, "code");
  f.receive(first.code);
  f.receive(next.code, { ...ownerChat, accountId: "other" });
  assert.equal((await check()).state, "code");
  f.receive(next.code);
  assert.equal((await check()).state, "verified");
  assert.equal(f.closes(), 1);
  assert.equal(
    (await f.run({ ...save, target: { ...target, workspace: "unknown" } })).state,
    "error",
  );
  assert.equal(describe(f.file, f.file).kind, "new");
  assert.deepEqual(await f.run({ ...save, target: { ...target, workspaceLabel: "changed" } }), {
    state: "error",
    reason: "target",
  });
  assert.equal((await f.run(save)).state, "saved");
  assert.equal(f.applied(), 1);
  assert.equal((await f.run(save)).state, "error");
  const info = describe(f.file, f.file);
  assert.equal(info.kind, "simple");
  assert.ok(info.revision);
  assert.ok(!JSON.stringify(info).includes("example_secret"));
  assert.equal(loadConfig(f.file).groupDefaults?.cwd, "/verified");
  assert.equal(pluginOptions(f.file, loadConfig(f.file)).englishStatus, true);
  assert.equal(loadConfig(f.file).groupDefaults?.access, "owner");
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  const change = {
    action: "save",
    session: null,
    revision: info.revision,
    target: { agent: "b", workspace: null, workspaceLabel: null, confirm: true },
  } as const;
  assert.deepEqual(await f.run(change, false), { state: "error", reason: "busy" });
  assert.equal((await f.run(change)).state, "saved");
  const cfg = loadConfig(f.file);
  assert.equal(cfg.groupDefaults, undefined);
  assert.notEqual(cfg.routes[0]?.id, "personal");
  assert.deepEqual(cfg.routes[0]?.agent, { kind: "existing", agentId: "b" });
  assert.equal(describe(f.file, f.file).kind, "simple");
  assert.equal(loadConfig(f.file + ".before-edit").routes[0]?.id, "personal");
  assert.equal((await f.run(change)).state, "error");
  assert.throws(() => revise(f.file, info.revision!, "b", undefined), /conflict/);
});

test("retrying a lost setup response preserves one listener and isolates the original window", async (t) => {
  const f = onboarding(t);
  const lost = await f.start();
  const blocked = { state: "error", reason: "in_use" };
  const start = { action: "start", appId: testBot, secret: "example_secret" } as const;
  assert.deepEqual(await f.run({ ...start, secret: "wrong" }), blocked);
  assert.deepEqual(await f.run({ ...start, appId: "cli_abcdef0123456789" }), blocked);
  const session = await f.start();
  assert.notEqual(session, lost);
  await f.run({ action: "cancel", session: lost });
  assert.deepEqual(await f.run({ action: "check", session: lost }), {
    state: "error",
    reason: "expired",
  });
  const code = await f.run({ action: "check", session });
  assert.equal(code.state, "code");
  assert.deepEqual(await f.run(start), blocked);
  assert.equal(f.closes(), 0);
  f.receive(code.code);
  assert.deepEqual(await f.run(start), blocked);
  assert.equal((await f.run({ action: "check", session })).state, "verified");
  assert.equal(f.closes(), 1);
  assert.equal(f.applied(), 0);
});

test("cancellation removes the listener without writing and blocks stale confirmation", async (t) => {
  const f = onboarding(t);
  const session = await f.start();
  const code = await f.run({ action: "issue", session });
  assert.equal(code.state, "code");
  await f.run({ action: "cancel", session });
  f.receive(code.code);
  assert.equal((await f.run({ action: "check", session })).state, "error");
  assert.equal(f.closes(), 1);
  assert.equal(describe(f.file, f.file).kind, "new");
  const next = await f.start();
  assert.notEqual(next, session);
  f.manager.close();
  assert.equal(f.closes(), 2);
});

test("editing a dedicated DM preserves its identity and does not grant removal", async (t) => {
  const f = onboarding(t);
  savePairing(f.file, {
    owner: ownerChat,
    agentId: "a",
    appId: testBot,
    serverId: "local",
    secret: "example",
    url: "ws://127.0.0.1:6767/ws",
  });
  const data = JSON.parse(readFileSync(f.file, "utf8"));
  Object.assign(data.routes[0], {
    id: "private-team",
  });
  writeFileSync(f.file, JSON.stringify(data));
  const info = describe(f.file, f.file);
  assert.equal(info.kind, "advanced");
  assert.equal(info.canEdit, true);
  const target = {
    agent: "a",
    workspace: "w",
    workspaceLabel: "W",
    confirm: true,
    memberIds: ["ou_colleague"],
  };
  const save = { action: "save" as const, revision: info.revision!, target };
  assert.equal((await f.run(save)).state, "saved");
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  assert.deepEqual(saved.routes, data.routes);
  assert.equal(saved.groupDefaults.ownerId, ownerChat.userId);
  assert.deepEqual(saved.groupDefaults.memberIds, ["ou_colleague"]);
  assert.deepEqual(await f.run(save), { state: "error", reason: "conflict" });
  assert.equal(
    (
      await f.run({
        ...save,
        revision: describe(f.file, f.file).revision!,
        target: { ...target, agent: "b" },
      })
    ).state,
    "saved",
  );
  const changed = JSON.parse(readFileSync(f.file, "utf8")).routes[0];
  assert.notEqual(changed.id, data.routes[0].id);
  assert.ok(!("workspaceRouting" in changed));
  data.routes[0].mentionUserIds = ["ou_another"];
  writeFileSync(f.file, JSON.stringify(data));
  assert.deepEqual(await f.run({ action: "options" }), { state: "error", reason: "manual" });
});

test("advanced configurations cannot be simplified by the settings page", async (t) => {
  const f = onboarding(t);
  savePairing(f.file, {
    owner: ownerChat,
    agentId: "a",
    appId: testBot,
    serverId: "local",
    secret: "example",
    url: "ws://127.0.0.1:6767/ws",
  });
  assert.equal(describe(f.file).kind, "advanced");
  const data = JSON.parse(readFileSync(f.file, "utf8"));
  data.routes[0].userIds.push("ou_other");
  const raw = JSON.stringify(data);
  writeFileSync(f.file, raw);
  assert.equal(describe(f.file, f.file).kind, "advanced");
  assert.deepEqual(await f.run({ action: "options" }), { state: "error", reason: "manual" });
  assert.equal(readFileSync(f.file, "utf8"), raw);
});

test("approval can outlast the initial code without silently rotating it or losing setup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = onboarding(t);
  const session = await f.start();
  const check = () => f.run({ action: "check", session });
  const first = await check();
  assert.equal(first.state, "code");
  t.mock.timers.tick(299_999);
  assert.deepEqual(await check(), first);
  t.mock.timers.tick(1);
  assert.equal((await check()).state, "code_expired");
  f.receive(first.code);
  t.mock.timers.tick(300_000);
  assert.equal((await check()).state, "code_expired");
  const next = await f.run({ action: "issue", session });
  assert.equal(next.state, "code");
  assert.notEqual(next.code, first.code);
  f.receive(next.code);
  assert.equal((await check()).state, "verified");
});

test("private session chooser reads later pages and excludes bridge-owned or archived sessions", async () => {
  const agents = await privateAgents({
    fetchAgents: async ({ page }: { page: { cursor?: string } }) =>
      page.cursor
        ? { entries: [{ agent: { id: "later", provider: "codex" } }], pageInfo: { hasMore: false } }
        : {
            entries: [
              { agent: { id: "group", labels: { feishuBridge: "bot" } } },
              { agent: { id: "old", archivedAt: "today" } },
            ],
            pageInfo: { hasMore: true, nextCursor: "next" },
          },
  } as unknown as HostClient);
  assert.deepEqual(
    agents.map((a) => a.id),
    ["later"],
  );
});

test("turning group access off and on never resumes older chats silently", (t) => {
  const { base, receive, open, input, groups } = groupFixture(t);
  assert.ok(receive(input));
  const original = groups.list()[0]!;
  open({ ...base, groupDefaults: undefined });
  const restored = open();
  const record = restored.groups.list()[0]!;
  assert.equal(record.state, "pending");
  assert.notEqual(record.id, original.id);
  assert.equal(restored.receive(input), undefined);
});

test("recent activity is scoped to active routes and omits message content, senders and errors", async (t) => {
  const { cfg, path } = fixture(t);
  const runtime = new FeishuRuntime(cfg, path, () => {});
  const route = cfg.routes[0]!.id;
  assert.equal(runtime.activity(route), null);
  const rows = Array.from({ length: 15 }, (_, i) => ({
    direction: i % 2 ? "inbox" : "outbox",
    createdAt: 100 - i,
    state: "queued",
    agentId: i ? "a" : null,
    text: "secret",
    error: "sensitive",
    senderId: "person",
    messageId: "om_internal",
  }));
  let calls = 0;
  Reflect.set(runtime, "current", {
    context: {
      config: cfg,
      store: {
        activity: (id: string) => {
          calls++;
          assert.equal(id, route);
          return rows;
        },
      },
    },
  });
  assert.equal(runtime.activity("inactive"), null);
  const result = runtime.activity(route);
  assert.equal(result?.length, 10);
  assert.deepEqual(result?.[0], { direction: "outbox", at: 100, state: "queued", agent: null });
  assert.deepEqual(result?.[1], {
    direction: "inbox",
    at: 99,
    state: "queued",
    agent: "a",
    request: shortId("om_internal"),
  });
  assert.doesNotMatch(JSON.stringify(result), /secret|sensitive|person|om_internal/);
  cfg.routes = [];
  assert.equal(runtime.activity(route), null);
  assert.equal(calls, 1);
});

test("shared DMs isolate each member, retain authorized members and revoke removed members across reloads", (t) => {
  const { cfg, dir } = fixture(t);
  const store = new Store(dir, stateIdentity(cfg));
  t.after(() => store.close());
  const open = (members = ["ou_other"]) => {
    const config = configSchema.parse({
      ...cfg,
      routes: [],
      groupDefaults: {
        ...groupDefaults,
        direct: true,
        disableGroups: true,
        memberIds: members,
        access: "members",
      },
    });
    const groups = new AutoGroups(config, store);
    return (chat: string, user: string, message: string) => {
      const e = event();
      return groups.normalize(
        {
          ...e,
          message: {
            ...e.message,
            chat_type: "p2p",
            chat_id: chat,
            message_id: message,
            mentions: [],
          },
          sender: { ...e.sender, sender_id: { open_id: user } },
        },
        "ou_self",
      );
    };
  };
  const receive = open();
  assert.equal(receive("oc_x", "ou_stranger", "om_1"), undefined);
  const x = receive("oc_x", "ou_person", "om_2")!;
  const y = receive("oc_y", "ou_other", "om_3")!;
  assert.notEqual(x.route.id, y.route.id);
  assert.equal(receive("oc_x", "ou_other", "om_4"), undefined);
  assert.equal(open()("oc_x", "ou_person", "om_5")!.incoming.conversation, x.incoming.conversation);
  const changed = open(["ou_new"]);
  assert.equal(changed("oc_y", "ou_other", "om_6"), undefined);
  assert.equal(changed("oc_x", "ou_person", "om_7")!.route.id, x.route.id);
  assert.notEqual(open()("oc_y", "ou_other", "om_8")!.route.id, y.route.id);
});

import { Registry } from "../server/registry.js";
import { randomUUID } from "node:crypto";

test(
  "two apps on the same host isolate messages, tools and lifecycle across reload",
  { timeout: 18000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "accounts-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const file = join(home, "bot", "config.json");
    const second = randomUUID();
    const other = join(file + ".connections", second, "config.json");
    const another = "cli_0000000000000001";
    const apps = [testBot, another];
    const captured = new Map<string, (input: unknown) => void>();
    const received: string[] = [];
    const sent: string[] = [];
    let registry: Registry | undefined;
    t.after(async () => {
      await registry?.close();
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    });
    writeFileSync(join(home, "server-id"), "server-a");
    for (const appId of apps) {
      savePairing(appId === testBot ? file : other, {
        appId,
        secret: "fixture" + appId,
        owner: { ...ownerChat, accountId: appId, userId: "ou_person", tenantId: "tenant-a" },
        serverId: "server-a",
        url: "ws://127.0.0.1:6767/ws",
        groups: { cwd: "/project", workspaceId: "wks_sample", requireConfirmation: false },
      });
    }
    const original = readFileSync(file);
    t.mock.method(Paseo.prototype, "connect", async () => {});
    t.mock.method(Paseo.prototype, "capabilities", () => ({ connected: true }));
    t.mock.method(Paseo.prototype, "ensure", async (route) => route.id);
    t.mock.method(Paseo.prototype, "describe", async (id) => ({
      ...identity(id),
      workspaceId: "wks_sample",
    }));
    t.mock.method(Paseo.prototype, "turnAccess", async () => "idle");
    t.mock.method(Paseo.prototype, "anchor", async (agentId, messageId) =>
      JSON.stringify({
        agentId,
        messageId,
        epoch: "test",
        idleBoundary: true,
        seq: 0,
        since: Date.now(),
      }),
    );
    t.mock.method(Paseo.prototype, "send", async (id) => {
      received.push(id);
    });
    t.mock.method(Paseo.prototype, "observe", async () => ({ state: "completed", text: "ok" }));
    t.mock.method(Feishu.prototype, "groupName", async () => "Demo");
    t.mock.method(Feishu.prototype, "start", async function (this: Feishu, accept) {
      this.botOpenId = "ou_self";
      captured.set(Reflect.get(this, "config").feishu.appId, accept);
    });
    t.mock.method(Feishu.prototype, "status", () => "connected");
    t.mock.method(Feishu.prototype, "send", async function (this: Feishu, route, delivery) {
      sent.push([Reflect.get(this, "config").feishu.appId, route.id, delivery.replyTo].join(":"));
      return "om_reply";
    });
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 250 && !predicate(); i++) await delay(20);
      assert.ok(predicate());
    };
    registry = new Registry(file, () => {});
    registry.start();
    await waitFor(() => registry!.status().channels.every((c) => c.ready));
    assert.equal(captured.size, 2);
    const first = registry.active()!;
    const next = registry.active(second)!;
    assert.notEqual(first.config.stateDir, next.config.stateDir);
    assert.equal(registry.active("bad"), undefined);
    assert.deepEqual(
      await registry.connect({
        connection: "new",
        action: "start",
        appId: another,
        secret: "fake",
      }),
      { state: "error", reason: "duplicate" },
    );
    for (const app of apps) {
      captured.get(app)!(event());
      if (app !== testBot) assert.equal(next.snapshot().groupDefaults?.groups.length, 0);
      captured.get(app)!({ ...event(), app_id: app });
    }
    await waitFor(() => sent.length === 2 && next.canReconfigure() && first.canReconfigure());
    const a = first.snapshot().groupDefaults!.groups[0]!.id;
    const b = next.snapshot().groupDefaults!.groups[0]!.id;
    assert.notEqual(a, b);
    assert.deepEqual(new Set(received), new Set([a, b]));
    assert.deepEqual(
      new Set(sent),
      new Set([testBot + ":" + a + ":om_request", another + ":" + b + ":om_request"]),
    );
    assert.equal(registry.forAgent(b), next);
    assert.equal(registry.forAgent(a), first);
    assert.equal(first.activity(b), null);
    assert.equal(
      await first.changeGroup({
        id: b,
        action: "block",
        revision: next.snapshot().groupDefaults!.groups[0]!.revision,
      }),
      false,
    );
    assert.ok(!JSON.stringify(registry.status()).includes("fixture"));
    const revision = registry.status().channels.find((c) => c.connection === second)!
      .management!.revision!;
    assert.equal(await registry.manage(second, "stale", "disable"), false);
    assert.equal(await registry.manage(second, revision, "remove"), false);
    assert.equal(await registry.manage(second, revision, "disable"), true);
    assert.equal(registry.active(second), undefined);
    assert.equal(registry.active(), first);
    assert.equal(first.snapshot().ready, true);
    await registry.close();
    registry = new Registry(file, () => {});
    registry.start();
    assert.equal(registry.active(second), undefined);
    assert.equal(await registry.manage(second, revision, "enable"), true);
    await waitFor(() => registry!.status().channels.every((c) => c.ready));
    assert.equal(registry.active(second)!.snapshot().groupDefaults!.groups[0]!.id, b);
    assert.equal(await registry.manage(second, revision, "disable"), true);
    assert.equal(await registry.manage(second, revision, "remove"), true);
    assert.equal(registry.status().channels.length, 1);
    assert.deepEqual(readFileSync(file), original);
    assert.throws(() => readFileSync(other), /ENOENT/);
  },
);

test("wizard rechecks the profile and never grants member access to a fixed DM", async (t) => {
  const f = onboarding(t);
  const session = await f.start();
  const issue = await f.run({ action: "issue", session });
  assert.equal(issue.state, "code");
  f.receive(issue.code);
  const options = await f.run({ action: "options" });
  assert.equal(options.state, "options");
  const profile = options.profiles![0]!;
  const target = {
    workspace: "w",
    workspaceLabel: "W",
    agent: null,
    direct: true,
    disableGroups: true,
    memberIds: ["ou_peer"],
    confirm: true,
    profile,
  };
  const save = { action: "save", session, revision: null, target } as const;
  assert.deepEqual(await f.run({ ...save, target: { ...target, agent: "a" } }), {
    state: "error",
    reason: "target",
  });
  assert.deepEqual(
    await f.run({
      ...save,
      target: { ...target, profile: { ...profile, revision: "b".repeat(64) } },
    }),
    { state: "error", reason: "target" },
  );
  assert.equal((await f.run(save)).state, "saved");
  const info = describe(f.file, f.file);
  assert.equal(info.kind, "simple");
  assert.deepEqual(info.profile, profile);
  assert.equal(info.direct, true);
  assert.equal(info.disableGroups, true);
  assert.deepEqual(info.memberIds, ["ou_peer"]);
  const config = loadConfig(f.file);
  assert.equal(config.routes.length, 0);
  const dir = mkdtempSync(join(tmpdir(), "wizard-dm-"));
  const store = new Store(dir, stateIdentity(config));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const groups = new AutoGroups(config, store);
  const e = event();
  e.tenant_key = "tenant";
  e.sender.tenant_key = "tenant";
  e.sender.sender_id.open_id = "ou_peer";
  assert.equal(groups.normalize(e, "ou_self"), undefined);
  e.message.chat_type = "p2p";
  assert.deepEqual(groups.normalize(e, "ou_self")?.route.agent, {
    kind: "per-thread",
    provider: "omp",
    modeId: "ask",
    cwd: "/verified",
  });
});
test("an additional bot requires its own matching private credential file", (t) => {
  const { cfg, path, env } = fixture(t);
  assert.throws(() => pluginOptions(path, cfg, true), /app_identity_mismatch/);
  rmSync(env);
  assert.throws(() => pluginOptions(path, cfg, true), /missing_credential/);
});

test("normal mentions share one chat and explicit tasks keep their own binding across reload", (t) => {
  const { store, open, input, groups, receive } = groupFixture(t, {
    ...groupDefaults,
    access: "all",
  });
  const first = receive(input)!;
  const { route } = first;
  assert.equal(first.incoming.conversation, "group-chat");
  assert.ok(!("mode" in groups.list()[0]!));
  store.accept(first.incoming);
  store.bind(route.id, "group-chat", "shared");
  const ev = (message_id: string, text: string, opts: object = {}, sender = "ou_person") => ({
    ...input,
    sender: { ...input.sender, sender_id: { open_id: sender } },
    message: {
      ...input.message,
      content: JSON.stringify({ text: "@_user_1 " + text }),
      message_id,
      ...opts,
    },
  });
  const normalize = (msg: unknown) =>
    groups.normalize(msg, "ou_self", (r, i, thread) => store.activeConversation(r, i, thread));
  assert.equal(
    normalize(ev("om_other", "what about 17?", {}, "ou_other"))?.incoming.conversation,
    "group-chat",
  );
  assert.equal(
    normalize(ev("om_unrelated", "hi", { mentions: [], parent_id: "om_request" })),
    undefined,
  );
  const job = newTaskInput(route, normalize(ev("om_task", "/task inspect"))!.incoming)!;
  store.accept(job);
  assert.equal(normalize(ev("om_steal", "/stop", { parent_id: "om_task" }, "ou_other")), undefined);
  const follow = normalize(ev("om_next", "more", { parent_id: "om_task" }))!.incoming;
  assert.equal(follow.conversation, "om_task");
  assert.match(groupNotice(store, { ...follow, text: "/status" })!, /inspect/);
  assert.doesNotMatch(
    groupNotice(store, { ...follow, text: "/tasks", senderId: "ou_other" })!,
    /inspect/,
  );
  const reopened = open();
  assert.equal(
    reopened.groups.normalize(
      ev("om_again", "more", { parent_id: "om_task" }),
      "ou_self",
      (r, i, thread) => store.activeConversation(r, i, thread),
    )?.incoming.conversation,
    "om_task",
  );
  assert.equal(open().receive(ev("om_chat", "hello"))?.incoming.conversation, "group-chat");
  assert.equal(store.session(route.id, "group-chat"), "shared");
});

test("each group owns its workspace, profile, access and persistent Agent across reloads", async (t) => {
  const { input, groups, receive, open, base, store } = groupFixture(t, {
    ...groupDefaults,
    requireConfirmation: true,
  });
  const msg = (chat_id: string, sender: string, message_id: string, text = "hi") => ({
    ...input,
    sender: { ...input.sender, sender_id: { open_id: sender } },
    message: {
      ...input.message,
      chat_id,
      message_id,
      content: JSON.stringify({ text: "@_user_1 " + text }),
    },
  });
  const a = msg("oc_a", "ou_new", "om_a"),
    b = msg("oc_b", "ou_person", "om_b");
  assert.equal(receive(a), undefined);
  assert.equal(receive(b), undefined);
  const [ga, gb] = groups.list();
  assert.ok(ga && gb);
  assert.equal(ga.state, "pending");
  assert.equal(store.getJob("om_a"), undefined);
  const role = { id: "dev", name: "Developer", provider: "omp" as const, revision: "a".repeat(64) };
  const other = {
    ...gb.target,
    workspaceId: "wks_other",
    cwd: "/other",
    profile: role,
    access: "members" as const,
    memberIds: ["ou_friend"],
  };
  assert(await groups.configure({ ...ga, action: "approve" }, provision, () => true));
  assert(
    await groups.configure({ ...gb, action: "approve", target: other }, provision, () => true),
  );
  const [first, second] = groups.list();
  assert.ok(first && second);
  assert.notEqual(first.id, second.id);
  const previous = store.session(first.id, "group-chat");
  const separate = store.session(second.id, "group-chat");
  assert.ok(previous && separate && previous !== separate);
  assert.equal(receive(a), undefined);
  assert.equal(receive(msg("oc_a", "ou_friend", "om_1")), undefined);
  assert.equal(receive(msg("oc_a", "ou_person", "om_2"))?.route.automaticWorkspaceId, "wks_sample");
  const task = receive(msg("oc_b", "ou_friend", "om_3", "/task inspect"))!;
  assert.equal(task.route.automaticWorkspaceId, "wks_other");
  assert.deepEqual(task.route.automaticProfile, role);
  assert.equal(task.route.agent?.kind === "per-thread" && task.route.agent.cwd, "/other");
  assert.equal(task.incoming.conversation, "om_3");
  assert.equal(receive(msg("oc_b", "ou_new", "om_4")), undefined);
  assert.equal(
    await groups.configure({ ...first, action: "edit", target: other }, provision, () => false),
    false,
  );
  await assert.rejects(
    groups.configure(
      { ...first, action: "edit", target: other },
      async () => {
        throw Error("missing");
      },
      () => true,
    ),
  );
  assert.deepEqual(groups.list()[0], first);
  assert(
    await groups.configure(
      { ...first, action: "edit", target: { ...first.target, access: "all" } },
      provision,
      () => true,
    ),
  );
  assert.equal(
    await groups.configure({ ...first, action: "edit", target: other }, provision, () => true),
    false,
  );
  const restored = open({
    ...base,
    groupDefaults: { ...groupDefaults, workspaceId: "wks_default", cwd: "/wrong" },
  });
  assert.equal(restored.receive(msg("oc_a", "ou_new", "om_5"))?.route.id, first.id);
  assert.equal(store.session(first.id, "group-chat"), previous);
  assert.equal(restored.receive(msg("oc_b", "ou_new", "om_6")), undefined);
  assert.equal(restored.receive(msg("oc_b", "ou_friend", "om_7"))?.route.id, second.id);
  assert.equal(store.session(second.id, "group-chat"), separate);
  const before = restored.groups.list()[0]!;
  assert(
    await restored.groups.configure(
      { ...before, action: "edit", target: other },
      provision,
      () => true,
    ),
  );
  const after = open().groups.list();
  assert.notEqual(after[0]!.id, first.id);
  assert.notEqual(store.session(after[0]!.id, "group-chat"), previous);
  assert.equal(store.session(first.id, "group-chat"), previous);
  assert.deepEqual(after[1], second);
  assert.equal(store.session(second.id, "group-chat"), separate);
});

test("shared DM survives first commands and group-only edits", async (t) => {
  const { cfg, dir } = fixture(t);
  let db = new Store(dir, "first-dm");
  t.after(() => db.close());
  const settings = (override = {}) =>
    configSchema.parse({
      ...cfg,
      routes: [],
      groupDefaults: { ...groupDefaults, direct: true, ...override },
    });
  const msg = (chat_id: string, message_id: string, text: string, refs = {}) => {
    const e = event();
    return {
      ...e,
      message: {
        ...e.message,
        chat_id,
        chat_type: "p2p",
        message_id,
        mentions: [],
        content: JSON.stringify({ text }),
        ...refs,
      },
    };
  };
  const original = settings();
  const first = new AutoGroups(original, db);
  const initial = first.normalize(msg("oc_bound", "om_bound", "hello"), "ou_self")!;
  db.bind(initial.route.id, initial.incoming.conversation, "existing-agent");
  const commands = ["/help", "/tasks", "/status", "/result", "帮助", "/stop", "/task demo"];
  for (const [n, text] of commands.entries()) {
    const { route, incoming } = first.normalize(msg("oc_" + n, "om_" + n, text), "ou_self")!;
    const key = commandKey(route, incoming);
    const task = newTaskInput(route, incoming);
    if (task) db.accept(task);
    else if (key) db.acceptCommand(incoming, key);
    else db.accept(incoming);
  }
  db.close();
  db = new Store(dir, "first-dm");
  const cfg2 = settings({ requireConfirmation: true });
  const groups = new AutoGroups(cfg2, db);
  const bound = groups.normalize(msg("oc_bound", "om_hello", "hello"), "ou_self")!;
  assert.equal(db.session(bound.route.id, bound.incoming.conversation), "existing-agent");
  const follow = groups.normalize(
    msg("oc_6", "om_more", "continue", { root_id: "om_6" }),
    "ou_self",
    (r, id) => db.conversationForMessage(r, id),
  )!;
  assert.equal(follow.incoming.conversation, "om_6");
  const sent: string[] = [];
  const worker = new Worker(
    cfg2,
    db,
    {
      ensure: async (r) => r.id,
      turnAccess: async () => "idle",
      anchor: async () => "anchor",
      correctionAnchor: async () => null,
      send: async (_, id) => {
        sent.push(id);
      },
      describe: async (id) => ({ ...identity(id), workspaceId: "wks_sample" }),
      observe: async () => ({ state: "completed", text: "ok" }),
    },
    { send: async (_, d) => "om_sent_" + d.id },
    () => {},
  );
  for (const n of commands.keys()) {
    const { incoming } = groups.normalize(msg("oc_" + n, "om_next_" + n, "hello"), "ou_self")!;
    db.accept(incoming);
    for (let i = 0; i < 4; i++) await worker.tick();
    assert.ok(sent.includes(incoming.messageId), String(n));
  }
  const moved = new AutoGroups(settings({ workspaceId: "wks_other" }), db);
  const stale = moved.normalize(
    msg("oc_6", "om_stale", "continue", { root_id: "om_6" }),
    "ou_self",
    (r, id) => db.conversationForMessage(r, id),
  );
  assert.equal(stale, undefined);
  assert.ok(db.delivery("group-info:om_stale"));
  const fresh = moved.normalize(msg("oc_6", "om_fresh", "hi"), "ou_self")!;
  assert.notEqual(fresh.route.id, follow.route.id);
});

test("individual DM card replies validate against the same session without making ordinary replies threaded", async (t) => {
  const { cfg, dir } = fixture(t);
  const config = configSchema.parse({
    ...cfg,
    routes: [],
    groupDefaults: { ...groupDefaults, direct: true },
  });
  const store = new Store(dir, "threaded-dm");
  t.after(() => store.close());
  const groups = new AutoGroups(config, store);
  const transport = new Feishu(config, "unused", () => {}, store);
  const messages = new Map();
  const flags: boolean[] = [];
  t.mock.method(transport.client.im.v1.message, "get", async ({ path }) => ({
    code: 0,
    data: { items: [messages.get(path.message_id)] },
  }));
  t.mock.method(transport.client.im.v1.message, "reply", async ({ data, path }) => {
    flags.push(data.reply_in_thread!);
    return { code: 0, data: { message_id: "om_out_" + path.message_id, chat_id: "oc_dm" } };
  });
  const receive = (message_id: string, text: string, refs = {}) => {
    const e = event();
    const message = {
      ...e.message,
      chat_type: "p2p",
      chat_id: "oc_dm",
      mentions: [],
      message_id,
      content: JSON.stringify({ text }),
      ...refs,
    };
    messages.set(message_id, message);
    return groups.normalize({ ...e, message }, "ou_self", (r, id, thread) =>
      thread ? store.activeConversation(r, id, true) : store.conversationForMessage(r, id),
    )!;
  };
  const deliver = async (id: string, text: string, refs = {}) => {
    const { route, incoming } = receive(id, text, refs);
    const command = commandKey(route, incoming);
    const task = newTaskInput(route, incoming);
    let key = "result:" + id + ":0";
    if (command && !task) {
      key = command;
      store.acceptCommand(incoming, key);
    } else {
      store.accept(task ?? incoming);
      const agent =
        task || store.independentTask(route.id, incoming.conversation)
          ? "agent-task"
          : "agent-default";
      store.bind(route.id, incoming.conversation, agent);
      store.setJob(id, "running", agent, "anchor");
      store.complete(store.getJob(id)!, ["ok"], identity(agent));
    }
    const part = store.delivery(key)!;
    const sent = await transport.send(route, { ...part, text: "reply" }, id);
    assert.equal(typeof sent, "string");
    store.sent(key, String(sent));
    return incoming.conversation;
  };
  await deliver("om_help", "/help");
  assert.equal(
    await deliver("om_quote", "question", { parent_id: "om_out_om_help", root_id: "om_help" }),
    "direct-chat",
  );
  await deliver("om_topic", "more", { root_id: "om_quote", thread_id: "omt_discuss" });
  await deliver("om_new", "ordinary");
  await deliver("om_task", "/task inspect");
  await deliver("om_status", "/status", { root_id: "om_task" });
  assert.equal(await deliver("om_more", "continue", { parent_id: "om_out_om_status" }), "om_task");
  assert.deepEqual(flags, [false, false, true, false, true, true, true]);
});

test("first ever shared DM can be a task without capturing future standalone messages", (t) => {
  const { cfg, dir } = fixture(t);
  const db = new Store(dir, "shared-dm");
  t.after(() => db.close());
  const open = () =>
    new AutoGroups(
      configSchema.parse({
        ...cfg,
        routes: [],
        groupDefaults: { ...groupDefaults, direct: true, disableGroups: true },
      }),
      db,
    );
  const e = event();
  const msg = (id: string, text: string, fields = {}) => ({
    ...e,
    message: {
      ...e.message,
      chat_id: "oc_dm",
      chat_type: "p2p",
      mentions: [],
      content: JSON.stringify({ text }),
      message_id: id,
      ...fields,
    },
  });
  const { route, incoming } = open().normalize(msg("om_first", "/task Read a file"), "ou_self")!;
  const task = newTaskInput(route, incoming)!;
  db.accept(task);
  const next = open();
  const normal = next.normalize(msg("om_chat", "hi"), "ou_self")!;
  assert.notEqual(normal.incoming.conversation, task.conversation);
  assert.equal(
    next.normalize(msg("om_follow", "continue", { parent_id: "om_first" }), "ou_self", (r, id) =>
      db.conversationForMessage(r, id),
    )?.incoming.conversation,
    "om_first",
  );
  assert.equal(
    next.normalize(msg("om_chat2", "hello"), "ou_self")?.incoming.conversation,
    normal.incoming.conversation,
  );
});

test("shared chat status reports only my last ordinary question, never a group transcript", (t) => {
  const { input, receive, store, open } = groupFixture(t, { ...groupDefaults, access: "all" });
  const { incoming, route } = receive(input)!;
  const status = (senderId = incoming.senderId, en = false) =>
    groupNotice(
      store,
      { ...incoming, senderId, messageId: "om_query", text: en ? "/status" : "当前状态？" },
      en,
    )!;
  assert.match(status(), /暂无普通提问/);
  store.accept({ ...incoming, text: "confidential question" });
  const id = incoming.messageId;
  assert.match(status(), /排队中/);
  store.bind(route.id, incoming.conversation, "agent-a");
  store.setJob(id, "running", "agent-a", "anchor");
  for (const [messageId, senderId, routeId] of [
    ["om_other", "ou_other", route.id],
    ["om_different", incoming.senderId, "another-route"],
  ] as const)
    store.accept({ ...incoming, messageId, senderId, routeId });
  assert.match(status(), /执行中/);
  assert.ok(status().includes(shortId(id)));
  assert.doesNotMatch(status(), /confidential|agent-a|ou_person|om_request/);
  assert.match(status("ou_other", true), /Queued/);
  assert.ok(!status("ou_other").includes(shortId(id)));
  assert.match(status("ou_new"), /暂无普通提问/);
  store.setJob(id, "permission", "agent-a", "anchor");
  assert.match(status(), /等待.*维护者/);
  store.complete(store.getJob(id)!, ["first", "second"], identity());
  store.sent("result:" + id + ":0", "om_part1");
  assert.match(status(), /答复发送中/);
  store.sent("result:" + id + ":1", "om_part2");
  assert.match(status(), /已回复/);
  const restored = open().receive({
    ...input,
    message: { ...input.message, message_id: "om_next" },
  })!;
  store.accept(restored.incoming);
  store.setJob("om_next", "unknown", "agent-a", "anchor", "sensitive_error");
  const { config } = open();
  const runtime = new FeishuRuntime(config, "unused", () => {});
  Reflect.set(runtime, "current", {
    context: { config, store, ready: () => true },
    groups: { list: () => [] },
    sessionTitle: async () => "Sample session",
    canArchiveTasks: () => false,
  });
  const issue = runtime.snapshot().routes.find((r) => r.id === route.id)?.issues[0];
  assert.equal(issue?.request, shortId("om_next"));
  assert.equal(issue?.agent, "agent-a");
  assert.ok(!JSON.stringify(issue).includes("om_next"));
  assert.match(status(), /待核对.*维护者/);
  assert.ok(status().includes(shortId("om_next")));
  assert.doesNotMatch(status(), /sensitive_error/);
  assert.match(groupNotice(store, { ...incoming, text: "帮助" })!, /共享上下文/);
});

test("group help and task commands stay scoped to the caller and archived topics keep their binding", async (t) => {
  const { store, config, receive, input } = groupFixture(t, { ...groupDefaults, access: "all" });
  const { route, incoming } = receive(input)!;
  const ask = (text: string, english = false) => groupNotice(store, { ...incoming, text }, english);
  assert.match(ask("／HELP？")!, /群聊快捷操作[\s\S]*\/task [\s\S]*原话题/);
  assert.match(ask("帮助", true)!, /Group shortcuts/);
  for (const text of ["/new inspect", "/queue", "/tasking", "/unknown"]) {
    assert.match(ask(text)!, /不支持.*未提交.*\/help/);
  }
  assert.match(ask("排队列表", true)!, /Unsupported.*\/help/);
  assert.match(ask("／stop")!, /独立任务的话题/);
  assert.match(ask("／stop？")!, /不支持.*未提交/);
  assert.match(ask("/result #11223344")!, /原话题/);
  for (const text of ["我的任务进度", "怎么使用 /help", "/src/app.ts", "当前状态如何"])
    assert.equal(ask(text), undefined);
  const root = newTaskInput(route, {
    ...incoming,
    conversation: "om_clean",
    messageId: "om_clean",
    text: "/task inspect PR",
  })!;
  store.accept(root);
  const key = JSON.stringify([
    config.feishu.appId,
    config.feishu.tenantKey,
    route.id,
    root.messageId,
  ]);
  const id = stableAgentId(key);
  store.bind(route.id, root.messageId, id);
  store.setJob(root.messageId, "running", id, "anchor");
  store.complete(store.getJob(root.messageId)!, ["answer"], identity(id));
  const port = new Paseo(config, store, () => {});
  const agent = {
    id,
    workspaceId: route.automaticWorkspaceId,
    updatedAt: "v1",
    pendingPermissions: [],
    status: "closed",
    labels: {
      feishuBridge: config.feishu.appId,
      feishuAutomaticGroup: route.id,
      feishuConversation: key,
    },
    archivedAt: null as string | null,
  };
  let archives = 0;
  const features = { agentMessageQueue: true, unarchiveAgent: true };
  Reflect.set(port, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({
      serverId: config.paseo.serverId,
      features,
    }),
    fetchAgent: async () => ({ agent }),
    fetchAgents: async () => ({ entries: [] }),
    listAgentQueue: async () => ({ items: [] }),
    archiveAgent: async (target: string) => {
      assert.equal(target, id);
      archives++;
      agent.archivedAt = "now";
      return { archivedAt: "now" };
    },
  });
  const run = (tickets?: string[]) =>
    port.taskArchive.run(route.id, tickets, new AbortController().signal);
  const runtime = new FeishuRuntime(config, "unused", () => {});
  Reflect.set(runtime, "current", {
    context: { config, store, ready: () => true },
    groups: { list: () => [] },
    sessionTitle: async () => "Sample session",
    canArchiveTasks: () => port.taskArchive.supported(),
  });
  const canManage = () => runtime.snapshot().routes.find((r) => r.id === route.id)?.canManageTasks;
  for (const key of ["agentMessageQueue", "unarchiveAgent"] as const) {
    features[key] = false;
    assert.equal(canManage(), false);
    await assert.rejects(run(), /archive_unavailable/);
    features[key] = true;
  }
  assert.equal(canManage(), true);
  assert.deepEqual((await run()).items, []);
  store.sent("result:om_clean:0", "om_reply");
  assert.match(ask("我的任务")!, /已回复 · inspect PR/);
  assert.doesNotMatch(ask("当前状态？")!, /inspect PR/);
  assert.match(
    groupNotice(store, { ...incoming, conversation: incoming.messageId, text: "/status" })!,
    /inspect PR/,
  );
  assert.doesNotMatch(
    groupNotice(store, { ...incoming, text: "/tasks", senderId: "ou_other" })!,
    /inspect PR/,
  );
  const old = (await run()).items[0]!;
  agent.status = "running";
  assert.equal((await run([old.ticket])).skipped, 1);
  assert.equal(archives, 0);
  agent.status = "closed";
  const fresh = (await run()).items[0]!;
  assert.equal((await run([fresh.ticket])).archived, 1);
  assert.equal(archives, 1);
  assert.doesNotMatch(ask("/tasks")!, /inspect PR/);
  assert.match(
    groupNotice(store, { ...incoming, conversation: root.messageId, text: "/status" })!,
    /已归档/,
  );
  assert.equal(store.activeConversation(route.id, "om_reply"), root.messageId);
});
