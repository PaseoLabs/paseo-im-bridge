import { pluginAction } from "./helpers.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configSchema } from "../server/config.js";
import { type HttpContext } from "../server/http.js";
import { normalizeEvent } from "../server/inbound.js";
import { Store } from "../server/store.js";
import { Worker } from "../server/worker.js";
import { config, event, identity } from "./helpers.js";

test("two auto-attached sessions send with the same key and receive only their own quoted replies", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-bridge-"));
  const store = new Store(dir, "team-review");
  const baseConfig = config(dir);
  const cfg = configSchema.parse({
    ...baseConfig,
    paseo: { ...baseConfig.paseo, pluginTokenFile: "unused.token" },
    routes: [
      { ...baseConfig.routes[0], id: "private", chatType: "p2p", chatId: "oc_private" },
      {
        id: "review",
        chatType: "group",
        chatId: "oc_team",
        reviewers: { reviewer: "ou_review", other: "ou_other" },
        proactiveWorkspaceIds: ["workspace-session-a", "workspace-session-b"],
        people: { colleague: "ou_colleague" },
        allowGroupUserReplies: true,
      },
    ],
  });
  const route = cfg.routes[1]!;
  const context: HttpContext = {
    config: cfg,
    store,
    secrets: {
      appSecret: "unused",
      tokens: new Map([["FEISHU_TEAM_TOKEN", "separate-token-".repeat(4)]]),
    },
    ready: () => true,
    status: () => ({}),
    validateReply: async () => {},
    describeAgent: async (id) => identity(id),
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (id: string, input: object = {}) =>
    pluginAction(context, route.id, id, {
      kind: "send",
      input: { idempotencyKey: "test-key", text: "Review " + id, reviewer: "reviewer", ...input },
    });
  assert.equal((await send("session-a", { reviewer: "arbitrary" })).status, 403);
  assert.equal((await send("session-a", { mentions: ["ou_other"] })).status, 403);
  assert.equal(
    (await send("session-a", { reviewer: undefined, recipient: "unknown" })).status,
    403,
  );
  const responses = await Promise.all([send("session-a"), send("session-b")]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [202, 202],
  );

  const busy = new Set(["session-a"]);
  const routed: [string, string][] = [];
  const outbound: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    {
      async ensure(_route, _conversation, known) {
        assert.ok(known);
        return known;
      },
      async describe(id) {
        return identity(id);
      },
      async turnAccess(id) {
        return busy.has(id) ? "wait" : "idle";
      },
      async correctionAnchor() {
        return null;
      },
      async anchor(_id, messageId) {
        return messageId;
      },
      async send(id, messageId) {
        routed.push([id, messageId]);
      },
      async observe() {
        return { state: "completed", text: "Private review notes stay in Paseo" };
      },
    },
    {
      async send(_route, delivery) {
        assert.equal(delivery.source.kind, "agent");
        assert.deepEqual(
          delivery.mentions,
          delivery.id.endsWith(":human-hello")
            ? ["ou_colleague"]
            : delivery.id.endsWith(":closing-note")
              ? []
              : ["ou_review"],
        );
        const id =
          outbound.length >= 2 ? `om_${outbound.length}` : `om_${delivery.source.agent.agentId}`;
        outbound.push(id);
        return id;
      },
    },
    () => {},
  );
  await worker.tick();
  await worker.tick();
  const a = "om_session-a",
    b = "om_session-b";
  assert.equal(store.session(route.id, a), "session-a");
  assert.equal(store.session(route.id, b), "session-b");
  assert.equal(
    (await send("session-a", { replyTo: b, idempotencyKey: "followup-one" })).status,
    403,
  );
  assert.equal(
    (await send("session-b", { replyTo: b, idempotencyKey: "followup-two", reviewer: "other" }))
      .status,
    403,
  );
  const intake = (
    id: string,
    sender = "ou_review",
    parent?: string,
    kind = "bot",
    root?: string,
  ) => {
    const raw = event();
    raw.sender.sender_id.open_id = sender;
    raw.sender.sender_type = kind;
    const normalized = normalizeEvent(
      {
        ...raw,
        message: {
          ...raw.message,
          message_id: id,
          parent_id: parent,
          root_id: root,
          mentions: kind === "user" ? [] : raw.message.mentions,
        },
      },
      cfg,
      "ou_self",
      (route, id, isThreadId) => store.activeConversation(route, id, isThreadId),
    );
    if (!normalized) return;
    store.accept(normalized.incoming, true);
  };
  intake("om_reply_b", "ou_review", b);
  intake("om_reply_a", "ou_group_member", a, "user");
  intake("om_cross", "ou_other", a);
  intake("om_unquoted", "ou_group_member", undefined, "user");
  await worker.tick();
  assert.deepEqual(routed, [["session-b", "om_reply_b"]]);
  assert.equal(store.getJob("om_reply_a")?.state, "queued");
  assert.equal(store.getJob("om_cross")?.error, "review_reply_does_not_match_request");
  assert.equal(store.getJob("om_unquoted"), undefined);
  busy.clear();
  await worker.tick();
  assert.deepEqual(routed, [
    ["session-b", "om_reply_b"],
    ["session-a", "om_reply_a"],
  ]);
  assert.equal(outbound.length, 2);
  assert.equal(
    (
      await send("session-b", {
        reviewer: undefined,
        recipient: "reviewer",
        replyTo: "om_reply_b",
        idempotencyKey: "round-two",
      })
    ).status,
    202,
  );
  await worker.tick();
  assert.equal(store.conversationForMessage(route.id, "om_2"), b);
  assert.equal(store.delivery("plugin:review:session-b:round-two")?.replyTo, "om_reply_b");
  intake("om_reply_b_second", "ou_review", "om_2", "bot", "om_unmapped_root");
  await worker.tick();
  assert.deepEqual(routed.at(-1), ["session-b", "om_reply_b_second"]);
  assert.equal(
    (
      await send("session-a", {
        reviewer: undefined,
        recipient: "colleague",
        idempotencyKey: "human-hello",
      })
    ).status,
    202,
  );
  await worker.tick();
  assert.equal(store.session(route.id, "om_3"), "session-a");
  const close = {
    reviewer: undefined,
    replyTo: "om_reply_b_second",
    idempotencyKey: "closing-note",
  };
  assert.equal((await send("session-b", close)).status, 202);
  assert.equal((await send("session-b", { ...close, recipient: "reviewer" })).status, 409);
  await worker.tick();
  assert.deepEqual(store.delivery("plugin:review:session-b:closing-note")?.mentions, []);
  // A silent response still belongs to the original conversation.
  assert.equal(store.conversationForMessage(route.id, "om_4"), b);
});

test("one silent reply per confirmed review, exact sender, topic, parent and expiry across restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-wait-"));
  let store = new Store(dir, "review");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = config(dir);
  const cfg = configSchema.parse({
    ...base,
    paseo: { ...base.paseo, pluginTokenFile: "unused" },
    routes: [
      {
        id: "team",
        chatType: "group",
        chatId: "oc_team",
        reviewers: { peer: "ou_peer", other: "ou_other" },
      },
    ],
  });
  const request = (key: string, conversation: string | null, replyTo: string | null) =>
    store.requestDelivery({
      id: "plugin:" + key,
      routeId: "team",
      conversation,
      replyTo,
      text: "ask",
      mentions: ["ou_peer"],
      source: { kind: "agent", agent: identity() },
    });
  const read = (sender = "ou_peer", parent = "om_root", thread = "omt_thread") => {
    const raw = event();
    return normalizeEvent(
      {
        ...raw,
        sender: { ...raw.sender, sender_type: "app", sender_id: { open_id: sender } },
        message: {
          ...raw.message,
          mentions: [],
          content: '{"text":"review"}',
          parent_id: parent,
          thread_id: thread,
        },
      },
      cfg,
      "ou_self",
      store.activeConversation.bind(store),
      undefined,
      store.waitingForReviewer.bind(store),
    );
  };
  request("one", null, null);
  assert.equal(read(), undefined);
  store.sent("plugin:one", "om_root", "omt_thread", "ou_peer");
  store.close();
  store = new Store(dir, "review");
  assert.equal(read("ou_other"), undefined);
  assert.equal(read("ou_peer", "wrong"), undefined);
  assert.equal(read("ou_peer", "wrong", "other"), undefined);
  const reply = read()!.incoming;
  assert.equal(store.accept(reply, true), "accepted");
  assert.equal(read(), undefined);
  request("two", "om_root", reply.messageId);
  store.sent("plugin:two", "om_follow", "omt_thread", "ou_peer");
  assert.equal(store.accept(reply, true), "duplicate");
  assert.equal(read(), undefined);
  assert.ok(read("ou_peer", "om_follow"));
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600001);
  assert.equal(read("ou_peer", "om_follow"), undefined);
});

test("proactive sends require a live authorized workspace at admission and again at delivery", async (t) => {
  for (const scenario of [
    "allowed",
    "disabled",
    "different workspace",
    "revoked",
    "moved",
    "private",
    "retry revoked",
  ]) {
    await t.test(scenario, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "im-proactive-"));
      const cfg = configSchema.parse({
        ...config(dir),
        routes: [
          {
            id: "reviews",
            chatType: "group",
            chatId: "oc_group",
            reviewers: {},
            ...(scenario === "disabled" ? {} : { proactiveWorkspaceIds: ["workspace-alice"] }),
          },
        ],
      });
      const route = cfg.routes[0]!;
      const store = new Store(dir, "proactive");
      t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      let live = identity("alice");
      const context: HttpContext = {
        config: cfg,
        store,
        ready: () => true,
        status: () => ({}),
        validateReply: async () => {},
        secrets: { appSecret: "unused", tokens: new Map() },
        describeAgent: async (id) => identity(id),
      };
      const input = { text: "hello", idempotencyKey: "proactive-check" };
      const caller = scenario === "different workspace" ? "bob" : "alice";
      const response = await pluginAction(context, route.id, caller, { kind: "send", input });
      if (scenario === "disabled" || scenario === "different workspace") {
        assert.equal(response.status, 403);
        assert.equal(store.due().length, 0);
        return;
      }
      assert.equal(response.status, 202);
      const id = "plugin:reviews:alice:proactive-check";
      if (scenario === "revoked" || scenario === "retry revoked") route.proactiveWorkspaceIds = [];
      if (scenario === "retry revoked") {
        store.sending(id);
        store.retry(id, 0, "timeout", true);
      }
      if (scenario === "moved") live = { ...live, workspaceId: "other" };
      if (scenario === "private") store.reserveAssistant("private", "owner", "alice");
      let sent = 0;
      const worker = new Worker(
        cfg,
        store,
        {
          describe: async () => live,
          ensure: async () => "alice",
          anchor: async () => "",
          turnAccess: async () => "idle",
          send: async () => {},
          observe: async () => ({ state: "running" }),
          correctionAnchor: async () => null,
        },
        {
          send: async () => {
            sent++;
            return "om_out";
          },
        },
        () => {},
      );
      await Promise.all([worker.deliverTick(), worker.deliverTick()]);
      assert.equal(sent, scenario === "allowed" ? 1 : 0);
      assert.equal(
        store.delivery(id)?.state,
        scenario === "allowed" ? "sent" : scenario === "retry revoked" ? "unknown" : "failed",
      );
    });
  }
});
