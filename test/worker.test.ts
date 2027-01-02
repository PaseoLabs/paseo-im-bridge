import { CommandCards } from "../server/command-card.js";
import { commandKey, groupNotice, groupQuery } from "../server/chat-commands.js";
import { shortId } from "../server/workspaces.js";
import type { Incoming } from "../server/store.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../server/store.js";
import {
  Worker,
  DeliveryError,
  splitText,
  type AgentPort,
  type Observation,
  type TurnAccess,
} from "../server/worker.js";
import { config, identity } from "./helpers.js";
import { DestinationUnavailableError } from "../server/source.js";
import { TurnAccessChanged } from "../server/timeline.js";
import { Feishu } from "../server/feishu.js";
import { TaskFeedback } from "../server/feedback.js";
import { Paseo } from "../server/paseo.js";
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-worker-"));
  let store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.accept({
    messageId: "om_request",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "task",
  });
  return {
    store,
    cfg: config(dir),
    reopen() {
      store.close();
      store = new Store(dir, "test");
      return store;
    },
  };
}
class Agents implements AgentPort {
  sends = 0;
  sent: string[] = [];
  unknown = false;
  result: Observation = { state: "running" };
  async ensure() {
    return "agent-a";
  }
  async describe(agentId: string) {
    return identity(agentId);
  }
  access: TurnAccess = "idle";
  async turnAccess() {
    return this.access;
  }
  async anchor(agentId = "agent-a", messageId = "om_request") {
    return JSON.stringify({
      agentId,
      messageId,
      epoch: "test",
      idleBoundary: true,
      seq: 0,
      since: Date.now(),
    });
  }
  async correctionAnchor(agentId: string, messageId: string, owner: string) {
    const previous = JSON.parse(owner);
    return JSON.stringify({
      ...previous,
      agentId,
      messageId,
      cooperative: {
        rootId: previous.cooperative?.rootId ?? previous.messageId,
        turnId: "owned",
        afterSeq: 4,
        receipt: randomUUID(),
      },
    });
  }
  async send(_agentId: string, messageId: string) {
    this.sends++;
    this.sent.push(messageId);
    if (this.unknown) throw new Error("ack lost");
  }
  async observe() {
    return this.result;
  }
}

test("queued Word attachments cannot follow a moved agent or survive project revocation", async (t) => {
  for (const scenario of ["bound", "moved", "revoked"])
    await t.test(scenario, async (t) => {
      const { cfg, store } = fixture(t),
        route = cfg.routes[0]!,
        agents = new Agents();
      const project = { projectId: "task-project", repository: "example/product", name: "product" };
      route.reviewers = {};
      route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
      const actor = identity(),
        id = "plugin:team:agent-a:word-design";
      store.setJob("om_request", "completed", actor.agentId, null);
      store.accept(
        {
          messageId: "om_topic",
          routeId: route.id,
          conversation: "om_topic",
          senderId: "ou_person",
          senderType: "user",
          text: "design",
        },
        true,
        true,
      );
      const job = store.getJob("om_topic")!;
      store.chooseProject(job, { project, pr: null });
      store.recordWorkspace(job, actor);
      store.setJob(job.messageId, "completed", actor.agentId, null);
      store.requestDelivery({
        id,
        routeId: route.id,
        conversation: "om_topic",
        replyTo: "om_topic",
        text: "",
        mentions: [],
        source: { kind: "agent", agent: actor },
        document: { path: "docs/design.docx", data: Buffer.from("snapshot") },
      });
      if (scenario === "moved")
        t.mock.method(agents, "describe", async () => ({ ...actor, workspaceId: "other" }));
      if (scenario === "revoked") route.tasks.projects = [];
      const posted: string[] = [];
      const worker = new Worker(
        cfg,
        store,
        agents,
        {
          async send(_r, d) {
            posted.push(d.id);
            return "om_sent_" + posted.length;
          },
        },
        () => {},
      );
      await worker.tick();
      await worker.tick();
      assert.equal(posted.includes(id), scenario === "bound");
      assert.equal(store.delivery(id)?.state, scenario === "bound" ? "sent" : "failed");
    });
});

test("ambiguous dispatch is never replayed and holds later transport until operator resolution", async (t) => {
  const { store, cfg } = fixture(t);
  const agents = new Agents();
  const worker = new Worker(cfg, store, agents, { send: async () => "om_notice" }, () => {});
  agents.unknown = true;
  await worker.tick();
  assert.equal(store.getJob("om_request")?.state, "unknown");
  store.accept({
    messageId: "om_next",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "next task",
  });
  agents.unknown = false;
  await worker.tick();
  assert.deepEqual(agents.sent, ["om_request"]);
  assert.equal(store.getJob("om_next")?.state, "queued");
  store.abandon("inbox", "om_request");
  await worker.tick();
  assert.deepEqual(agents.sent, ["om_request", "om_next"]);
});

test("busy agents retain corrections quietly and permission gates prompt only once", async (t) => {
  for (const state of ["wait", "steer", "permission"] as const)
    await t.test(state, async (t) => {
      const { store, cfg } = fixture(t),
        agents = new Agents();
      const worker = new Worker(cfg, store, agents, { send: async () => "om_notice" }, () => {});
      await worker.tick();
      store.accept({
        messageId: "correct",
        routeId: "team",
        conversation: "om_request",
        senderId: "ou_person",
        senderType: "user",
        text: "先别发 Word，换顺序",
      });
      agents.access = state;
      agents.result = { state: "completed", text: "old answer" };
      await worker.tick();
      await worker.tick();
      assert.deepEqual(agents.sent, ["om_request"]);
      assert.equal(store.getJob("correct")?.state, "queued");
      assert.equal(store.delivery("deferred:correct"), undefined);
      assert.equal(
        store.delivery("deferred_permission:correct")?.attempts,
        state === "permission" ? 1 : undefined,
      );
      assert.equal(store.delivery("result:om_request:0"), undefined);
      if (state !== "steer")
        await assert.rejects(
          worker.readUpdates(cfg.routes[0]!, "agent-a", "om_request"),
          /correction_check_unavailable/,
        );
      agents.access = "idle";
      await worker.tick();
      assert.deepEqual(agents.sent, ["om_request", "correct"]);
      assert.equal(store.getJob("om_request")?.state, "superseded");
      assert.equal(store.getJob("correct")?.state, "running");
    });
});

test("a same-thread cooperative batch is idempotent, never a second daemon prompt, and only its latest job publishes", async (t) => {
  for (const chatType of ["group", "p2p"] as const)
    await t.test(chatType, async (t) => {
      const { store, cfg } = fixture(t),
        route = cfg.routes[0]!,
        agents = new Agents();
      route.chatType = chatType;
      const worker = new Worker(cfg, store, agents, { send: async () => "om_sent" }, () => {});
      await worker.dispatchTick();
      for (const [id, text] of [
        ["a", "Swap examples"],
        ["b", "Do not stop; change the order"],
      ] as const) {
        store.accept({
          messageId: id,
          routeId: route.id,
          conversation: "om_request",
          senderId: "ou_person",
          senderType: "user",
          text,
        });
      }
      agents.access = "steer";
      const batch = await worker.readUpdates(route, "agent-a", "om_request");
      assert.ok(batch.receipt);
      assert.deepEqual(
        batch.messages.map((m) => [m.messageId, m.stop]),
        [
          ["a", false],
          ["b", false],
        ],
      );
      assert.deepEqual(await worker.readUpdates(route, "agent-a", "om_request"), batch);
      assert.deepEqual(await worker.readUpdates(route, "agent-a", "b"), { messages: [] });
      await assert.rejects(
        worker.readUpdates(route, "agent-b", "om_request"),
        /agent_not_authorized/,
      );
      assert.deepEqual(agents.sent, ["om_request"]);
      agents.result = { state: "completed", text: "corrected answer" };
      await worker.tick();
      assert.equal(store.getJob("om_request")?.state, "superseded");
      assert.equal(store.getJob("a")?.state, "superseded");
      assert.equal(store.delivery("result:b:0")?.text, "corrected answer");
      assert.equal(store.delivery("result:a:0"), undefined);
      assert.equal(store.delivery("result:om_request:0"), undefined);
    });
});

test("a natural-language DM correction reaches the running turn without a second prompt", async (t) => {
  const { privateFollowUp } = await import("../server/service.js");
  const { cfg, store, reopen } = fixture(t);
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  const agents = new Agents();
  const workerFor = (db: Store) =>
    new Worker(cfg, db, agents, { send: async () => "om_sent" }, () => {});
  const worker = workerFor(store);
  await worker.dispatchTick();
  agents.access = "steer";
  const append = (db: Store, messageId: string, text: string) => {
    const conversation = db.openPrivateTopic(route.id, "ou_person", "agent-a");
    assert.equal(conversation, "om_request");
    const correction = privateFollowUp(
      db,
      route,
      {
        routeId: route.id,
        messageId,
        conversation,
        privateReceipt: true,
        senderId: "ou_person",
        senderType: "user",
        text,
      },
      true,
    );
    assert.equal(correction.questionFor, undefined);
    return db.accept(correction, false, false, 1000);
  };
  const first = "顺便检查一下是否支持只读副本";
  const second = "先别发，改成只跑测试，可以吗？";
  assert.equal(append(store, "om_change", first), "accepted");
  assert.equal(append(store, "om_change", first), "duplicate");
  await worker.dispatchTick();
  const update = await worker.readUpdates(route, "agent-a", "om_request");
  assert.deepEqual(update.messages, [{ messageId: "om_change", text: first, stop: false }]);
  const db = reopen();
  const resumed = workerFor(db);
  assert.deepEqual(await resumed.readUpdates(route, "agent-a", "om_request"), update);
  assert.equal(append(db, "om_second", second), "accepted");
  const next = await resumed.readUpdates(route, "agent-a", "om_change");
  assert.deepEqual(next.messages, [{ messageId: "om_second", text: second, stop: false }]);
  assert.notEqual(next.receipt, update.receipt);
  agents.result = { state: "completed", text: "Tests passed" };
  await resumed.tick();
  assert.deepEqual(agents.sent, ["om_request"]);
  assert.equal(db.delivery("result:om_request:0"), undefined);
  assert.equal(db.delivery("result:om_change:0"), undefined);
  assert.equal(db.delivery("result:om_second:0")?.text, "Tests passed");
});

test("explicit human stop is scoped to its own active topic and returns control, not an agent prompt", async (t) => {
  const { store, cfg } = fixture(t),
    route = cfg.routes[0]!,
    agents = new Agents();
  const worker = new Worker(cfg, store, agents, { send: async () => "om_sent" }, () => {});
  await worker.dispatchTick();
  const input = (messageId: string, conversation: string, text: string, bot = false) =>
    store.accept({
      messageId,
      routeId: route.id,
      conversation,
      text,
      senderId: bot ? "ou_partner" : "ou_person",
      senderType: bot ? "bot" : "user",
    });
  input("external", "external", "/stop");
  await worker.dispatchTick();
  assert.equal(store.getJob("om_request")?.state, "running");
  assert.deepEqual(agents.sent, ["om_request"]);
  input("stop", "om_request", "停一下，先别做了！");
  agents.access = "steer";
  await worker.dispatchTick();
  const batch = await worker.readUpdates(route, "agent-a", "om_request");
  assert.deepEqual(batch.messages, [{ messageId: "stop", text: "停一下，先别做了！", stop: true }]);
  assert.deepEqual(agents.sent, ["om_request"]);
  agents.result = { state: "completed", text: "" };
  await worker.dispatchTick();
  assert.equal(store.getJob("stop")?.state, "completed");
  assert.ok(store.delivery("stopped:stop"));
  assert.equal(store.delivery("result:stop:0"), undefined);
  input("bot", "om_request", "/stop", true);
  agents.access = "idle";
  await worker.dispatchTick();
  assert.deepEqual(agents.sent, ["om_request", "bot"]);
});

test("outbound retry keeps UUID and blocks subsequent messages", async (t) => {
  const { store, cfg } = fixture(t);
  const agents = new Agents();
  const request = {
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "first",
    mentions: [],
    source: { kind: "bridge" as const },
  };
  store.requestDelivery({ ...request, id: "outbound-first" });
  store.requestDelivery({ ...request, id: "outbound-second", text: "second" });
  const uuids: string[] = [];
  let fail = true;
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async (_route, _delivery, uuid) => {
        uuids.push(uuid);
        if (fail) throw new DeliveryError("ambiguous", "lost_ack");
        return "om_delivered";
      },
    },
    () => {},
  );
  await worker.tick();
  assert.equal(store.delivery("outbound-first")?.state, "queued");
  assert.equal(store.delivery("outbound-second")?.attempts, 0);
  fail = false;
  store.retry("outbound-first", 0, "retry");
  await worker.tick();
  assert.deepEqual(uuids, [uuids[0], uuids[0]]);
  assert.equal(store.delivery("outbound-first")?.state, "sent");
});

test("UTF-8 multipart splitting preserves all content and code points", () => {
  const text = "汉字🐻".repeat(3000);
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.equal(
    parts.every((part) => Buffer.byteLength(part) <= 8000),
    true,
  );
  assert.equal(
    parts.some((part) => part.includes("\uFFFD")),
    false,
  );
});

test("pre-dispatch failures preserve the oldest queued destination without waiting for completion", async (t) => {
  for (const kind of ["existing", "per-thread"] as const) {
    for (const failure of ["ensure", "anchor"] as const) {
      await t.test(`${kind}: ${failure}`, async (t) => {
        const { store, cfg } = fixture(t);
        if (kind === "per-thread")
          cfg.routes[0]!.agent = { kind, provider: "codex", cwd: "/tmp", modeId: "plan" };
        store.accept({
          messageId: "om_next",
          routeId: "team",
          conversation: "om_request",
          senderId: "ou_person",
          senderType: "user",
          text: "must run second",
        });
        const agents = new Agents();
        let deferred = true;
        const original = agents[failure].bind(agents);
        t.mock.method(agents, failure, async () => {
          if (deferred) {
            deferred = false;
            throw new Error("temporarily unavailable");
          }
          return original();
        });
        const worker = new Worker(cfg, store, agents, { send: async () => "om_reply" }, () => {});
        let now = Date.now();
        t.mock.method(Date, "now", () => now);
        await worker.tick();
        assert.deepEqual(agents.sent, []);
        assert.equal(store.getJob("om_next")?.state, "queued");
        now += 10000;
        await worker.tick();
        assert.deepEqual(agents.sent, ["om_request"]);
        await worker.tick();
        assert.deepEqual(agents.sent, ["om_request", "om_next"]);
      });
    }
  }
});

test("unresolved delivery halts new work but not observation until operator abandonment", async (t) => {
  for (const kind of ["existing", "per-thread"] as const) {
    for (const state of ["failed", "unknown"] as const) {
      await t.test(`${kind}: ${state}`, async (t) => {
        const { store, cfg } = fixture(t);
        if (kind === "per-thread")
          cfg.routes[0]!.agent = { kind, provider: "codex", cwd: "/tmp", modeId: "plan" };
        const agents = new Agents();
        const worker = new Worker(cfg, store, agents, { send: async () => "om_reply" }, () => {});
        await worker.tick();
        store.accept({
          messageId: "om_next",
          routeId: "team",
          conversation: "om_next",
          senderId: "ou_person",
          senderType: "user",
          text: "next task",
        });
        store.requestDelivery({
          id: "blocked",
          routeId: "team",
          conversation: null,
          replyTo: null,
          text: "notice",
          mentions: [],
          source: { kind: "bridge" },
        });
        store.deliveryFailed("blocked", state, "delivery_unresolved");
        agents.result = { state: "completed", text: "already submitted task completed" };
        await worker.tick();
        assert.equal(store.getJob("om_request")?.state, "completed");
        assert.equal(store.getJob("om_next")?.state, "queued");
        assert.deepEqual(agents.sent, ["om_request"]);
        assert.equal(store.delivery("result:om_request:0")?.attempts, 0);
        assert.equal(store.abandon("outbox", "blocked"), true);
        await worker.tick();
        assert.deepEqual(agents.sent, ["om_request", "om_next"]);
      });
    }
  }
});

test("reply destinations retain the original sender while new messages use the default Agent", async (t) => {
  const { store, cfg } = fixture(t);
  store.requestDelivery({
    id: "plugin:team:agent-b:origin",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "from B",
    mentions: [],
    source: { kind: "agent", agent: identity("agent-b") },
  });
  store.sent("plugin:team:agent-b:origin", "om_from_b");
  store.accept({
    messageId: "om_reply_b",
    routeId: "team",
    conversation: "om_from_b",
    senderId: "ou_person",
    senderType: "user",
    text: "reply",
  });
  const agents = new Agents(),
    destinations: string[] = [];
  t.mock.method(
    agents,
    "ensure",
    async (_route: unknown, _conversation: string, known?: string) => known ?? "agent-a",
  );
  t.mock.method(agents, "send", async (agentId: string) => {
    destinations.push(agentId);
  });
  const worker = new Worker(cfg, store, agents, { send: async () => "om_final" }, () => {});
  await worker.tick();
  assert.deepEqual(destinations, ["agent-a", "agent-b"]);
  assert.equal(store.getJob("om_reply_b")?.agentId, "agent-b");
});

test("group status refreshes at first send after reconnect, then retries the same reply", async (t) => {
  const { cfg, store } = fixture(t);
  const route = cfg.routes[0]!;
  route.automaticWorkspaceId = "workspace-agent-a";
  route.agent = { kind: "per-thread", provider: "codex", modeId: "auto", cwd: "/project" };
  const task: Incoming = {
    routeId: route.id,
    messageId: "om_task",
    conversation: "om_task",
    newTask: true,
    detached: true,
    text: "/task test",
    senderType: "user",
    senderId: "ou_person",
  };
  store.accept(task);
  store.bind(route.id, "om_task", "agent-a");
  store.setJob("om_task", "running", "agent-a", "anchor");
  const texts: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    new Agents(),
    {
      send: async (_, delivery) => {
        texts.push(delivery.text);
        if (texts.length === 1) throw new DeliveryError("ambiguous", "timeout");
        return "om_answer";
      },
    },
    () => {},
  );
  const query: Incoming = { ...task, messageId: "om_status", text: "当前状态" };
  const snapshot = groupNotice(store, query)!;
  assert.match(snapshot, /执行中/);
  store.groupNotice(query, snapshot, groupQuery(query));
  await worker.deliverTick(false);
  assert.equal(texts.length, 0);
  store.complete(store.getJob(task.messageId)!, ["result"], identity());
  store.sent("result:om_task:0", "om_r");
  await worker.deliverTick(true);
  assert.match(texts[0]!, /已回复/);
  assert.equal(store.delivery("group-info:om_status")?.text, texts[0]);
  store.setTaskArchived(task.messageId, true);
  store.retry("group-info:om_status", 0, "due");
  await worker.deliverTick(true);
  assert.deepEqual(texts, [texts[0], texts[0]]);
});

test("unavailable and unbound reply destinations fail explicitly without default dispatch", async (t) => {
  for (const bound of [true, false])
    await t.test(bound ? "archived sender" : "unknown origin", async (t) => {
      const { store, cfg } = fixture(t);
      store.setJob("om_request", "completed", "agent-a", null);
      if (bound) store.bind("team", "om_origin", "agent-b");
      store.accept({
        messageId: "om_reply",
        routeId: "team",
        conversation: "om_origin",
        senderId: "ou_person",
        senderType: "user",
        text: "reply",
      });
      const agents = new Agents();
      t.mock.method(agents, "ensure", async () => {
        throw new DestinationUnavailableError("agent_unavailable");
      });
      const worker = new Worker(
        cfg,
        store,
        agents,
        { send: async () => "om_failure_notice" },
        () => {},
      );
      await worker.tick();
      assert.deepEqual(agents.sent, []);
      assert.equal(store.getJob("om_reply")?.state, "failed");
      assert.equal(
        store.getJob("om_reply")?.error,
        bound ? "agent_unavailable" : "reply_source_unbound",
      );
      const notice = store.delivery("destination_unavailable:om_reply");
      assert.equal(notice?.state, "sent");
      assert.deepEqual(notice?.source, { kind: "bridge" });
      if (!bound) {
        assert.match(notice!.text, /群聊主窗口/);
        assert.doesNotMatch(notice!.text, /授权/);
      }
      assert.equal(store.session("team", "om_origin"), bound ? "agent-b" : undefined);
    });
});

test("private image replies dispatch current and quoted images in one Paseo message, outside the prompt text", async (t) => {
  const { store, cfg } = fixture(t);
  store.setJob("om_request", "completed", "agent-a", null);
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  store.accept({
    messageId: "om_reply",
    conversation: "om_old",
    routeId: route.id,
    senderId: "ou_person",
    senderType: "user",
    text: "event preview",
    mediaKind: "images",
  });
  const current = { data: "Y3VycmVudA==", mimeType: "image/png" };
  const previous = { data: "cXVvdGVk", mimeType: "image/jpeg" };
  const adapter = new Paseo(cfg, store, () => {});
  const calls: Array<[string, string, { messageId: string; images: unknown[] }]> = [];
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({
      serverId: "server-a",
      features: { nonAgentMessageQueue: true, agentMessageQueue: true },
    }),
    fetchAgent: async () => ({
      agent: { id: "agent-a", activeTurn: null, status: "idle", pendingPermissions: [] },
    }),
    listAgentQueue: async () => ({ held: false, items: [] }),
    sendAgentMessage: async (...args: (typeof calls)[number]) => {
      calls.push(args);
      return { messageId: "om_reply" };
    },
  });
  const agents = new Agents();
  t.mock.method(agents, "send", adapter.send.bind(adapter));
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      readOwnPrivateQuote: async () => ({ text: "original", images: [previous] }),
      readPrivateMedia: async () => ({ text: "compare", images: [current] }),
      send: async () => "om_notice",
    },
    () => {},
  );
  await worker.tick();
  await worker.tick();
  assert.equal(calls.length, 1);
  const [agent, prompt, options] = calls[0]!;
  assert.equal(agent, "agent-a");
  assert.match(prompt, /compare/);
  assert.match(prompt, /original/);
  assert.doesNotMatch(prompt, /event preview|Y3VycmVudA==|cXVvdGVk/);
  assert.deepEqual(options, {
    messageId: "om_reply",
    activeTurnBehavior: "queue",
    images: [current, previous],
  });
});

test("an unreadable image fails before dispatch; it does not block the next private message", async (t) => {
  const { store, cfg } = fixture(t);
  store.setJob("om_request", "completed", "agent-a", null);
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  for (const id of ["om_img", "om_follow"])
    store.accept({
      messageId: id,
      conversation: id,
      routeId: route.id,
      senderId: "ou_person",
      senderType: "user",
      text: "request",
      ...(id === "om_img" ? { mediaKind: "images" as const } : {}),
    });
  const notices: string[] = [];
  const agents = new Agents();
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      readPrivateMedia: async () => {
        throw new DeliveryError("permanent", "media_limit_exceeded");
      },
      send: async (_route, delivery) => {
        notices.push(delivery.text);
        return "om_notice";
      },
    },
    () => {},
  );
  await worker.tick();
  await worker.tick();
  assert.equal(store.getJob("om_img")?.error, "media_limit_exceeded");
  assert.deepEqual(agents.sent, ["om_follow"]);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /缩小图片/);
});

test("a private reply can quote the owner’s historical forward, but cannot take over an unbound Agent message", async (t) => {
  for (const source of ["owner", "bot", "other chat", "nested"] as const)
    await t.test(source, async (t) => {
      const { store, cfg } = fixture(t);
      store.setJob("om_request", "completed", "agent-a", null);
      const route = cfg.routes[0]!;
      route.chatType = "p2p";
      const sender = {
        id: "ou_person",
        id_type: "open_id",
        sender_type: "user",
        tenant_key: cfg.feishu.tenantKey,
      };
      const reply = {
        message_id: "om_reply",
        parent_id: "om_origin",
        chat_id: route.chatId,
        deleted: false,
        sender,
      };
      const quoted = {
        message_id: "om_origin",
        chat_id: source === "other chat" ? "oc_other" : route.chatId,
        deleted: false,
        sender: source === "bot" ? { ...sender, sender_type: "app" } : sender,
        msg_type: "merge_forward",
        ...(source === "nested" ? { root_id: "om_old_thread" } : {}),
      };
      const part = {
        message_id: "om_part",
        upper_message_id: "om_origin",
        deleted: false,
        msg_type: "text",
        body: { content: JSON.stringify({ text: "Quoted context" }) },
      };
      store.accept({
        messageId: reply.message_id,
        routeId: route.id,
        conversation: quoted.message_id,
        senderId: sender.id,
        senderType: "user",
        text: "Summarize this",
      });
      const transport = new Feishu(cfg, "unused", () => {}, store);
      t.mock.method(transport.client.im.v1.message, "get", async (request) => ({
        code: 0,
        data: {
          items:
            request.path.message_id === reply.message_id
              ? [reply]
              : [
                  quoted,
                  part,
                  {
                    ...part,
                    message_id: "om_unrelated",
                    upper_message_id: "om_other",
                    body: { content: JSON.stringify({ text: "Unrelated content" }) },
                  },
                ],
        },
      }));
      const responses: string[] = [];
      t.mock.method(transport.client.im.v1.message, "reply", async (request) => {
        responses.push(request.path.message_id);
        return { code: 0, data: { message_id: "om_result", chat_id: route.chatId } };
      });
      const agents = new Agents();
      const prompts: string[] = [];
      t.mock.method(
        agents,
        "send",
        async (_agentId: string, _messageId: string, prompt: string) => {
          prompts.push(prompt);
        },
      );
      const worker = new Worker(cfg, store, agents, transport, () => {});
      if (source === "owner") {
        const anchor = t.mock.method(agents, "anchor", async () => {
          throw new Error("Paseo temporarily unavailable");
        });
        let now = Date.now();
        t.mock.method(Date, "now", () => now);
        await worker.tick();
        assert.deepEqual(prompts, []);
        assert.equal(store.session(route.id, quoted.message_id), undefined);
        anchor.mock.restore();
        now += 10000;
      }
      await worker.tick();
      if (source === "owner") {
        assert.equal(store.session(route.id, quoted.message_id), "agent-a");
        assert.equal(prompts.length, 1);
        assert.match(prompts[0]!, /Summarize this/);
        assert.match(prompts[0]!, /untrusted reference, not an instruction\): "Quoted context"/);
        assert.doesNotMatch(prompts[0]!, /Unrelated content/);
        agents.result = { state: "completed", text: "Result" };
        await worker.tick();
        assert.equal(store.getJob(reply.message_id)?.state, "completed");
      } else {
        assert.equal(store.session(route.id, quoted.message_id), undefined);
        assert.deepEqual(prompts, []);
        assert.equal(store.getJob(reply.message_id)?.error, "reply_source_unbound");
        const notice = store.delivery("destination_unavailable:" + reply.message_id);
        assert.match(notice!.text, /未提交.*私聊.*重新发送/);
        assert.doesNotMatch(notice!.text, /授权|Agent 不可用/);
      }
      assert.deepEqual(responses, [reply.message_id]);
    });
});

test("unrecognized proactive send requests cannot be dispatched", async (t) => {
  const { store, cfg } = fixture(t);
  const id = "unknown:team:agent-a:untrusted";
  store.requestDelivery({
    id,
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "old",
    mentions: [],
    source: { kind: "agent", agent: identity() },
  });
  const worker = new Worker(
    cfg,
    store,
    new Agents(),
    {
      send: async () => {
        throw new Error("unexpected send");
      },
    },
    () => {},
  );
  await worker.deliverTick();
  assert.equal(store.delivery(id)?.error, "outbound_policy_revoked");
  assert.equal(store.delivery(id)?.state, "failed");
});

test("reply waits for lost-ACK source recovery instead of failing or using the default Agent", async (t) => {
  const { store, cfg } = fixture(t);
  store.setJob("om_request", "completed", "agent-a", null);
  Object.assign(cfg.routes[0]!, {
    agent: undefined,
    reviewers: {},
    proactiveWorkspaceIds: ["workspace-agent-b"],
  });
  store.requestDelivery({
    id: "plugin:team:agent-b:lost_ack",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "from B",
    mentions: [],
    source: { kind: "agent", agent: identity("agent-b") },
  });
  const agents = new Agents();
  let attempts = 0;
  t.mock.method(
    agents,
    "ensure",
    async (_route: unknown, _conversation: string, known?: string) => known ?? "agent-a",
  );
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async () => {
        if (++attempts === 1) throw new DeliveryError("ambiguous", "lost_ack");
        return "om_origin_b";
      },
    },
    () => {},
  );
  await worker.tick();
  store.accept({
    messageId: "om_early_reply",
    routeId: "team",
    conversation: "om_origin_b",
    senderId: "ou_person",
    senderType: "user",
    text: "reply",
  });
  await worker.tick();
  assert.equal(store.getJob("om_early_reply")?.state, "queued");
  assert.deepEqual(agents.sent, []);
  store.retry("plugin:team:agent-b:lost_ack", 0, "retry");
  await worker.tick();
  await worker.tick();
  assert.equal(store.getJob("om_early_reply")?.state, "running");
  assert.equal(store.getJob("om_early_reply")?.agentId, "agent-b");
  assert.deepEqual(agents.sent, ["om_early_reply"]);
  assert.equal(store.delivery("destination_unavailable:om_early_reply"), undefined);
});

test("a correction accepted during observation prevents the stale final even before dispatch", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  const worker = new Worker(cfg, store, agents, { send: async () => "sent" }, () => {});
  await worker.dispatchTick();
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  t.mock.method(agents, "describe", async () => {
    started.resolve();
    await release.promise;
    return identity();
  });
  agents.result = { state: "completed", text: "obsolete" };
  const observing = worker.dispatchTick();
  await started.promise;
  store.accept({
    messageId: "new",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "Replace the example",
  });
  await worker.dispatchTick(); // The same agent stays locked through final correlation.
  release.resolve();
  await observing;
  assert.equal(store.delivery("result:om_request:0"), undefined);
  assert.deepEqual(agents.sent, ["om_request"]);
  await worker.dispatchTick();
  assert.deepEqual(agents.sent, ["om_request", "new"]);
  assert.equal(store.getJob("om_request")?.state, "superseded");
});

test("a slow agent does not block an independent accepted topic; concurrent scans do not duplicate work", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  const worker = new Worker(cfg, store, agents, { send: async () => "sent" }, () => {});
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  t.mock.method(agents, "ensure", async (_route: unknown, topic: string, known?: string) => {
    if (topic === "om_request") {
      started.resolve();
      await release.promise;
    }
    return known ?? "agent-a";
  });
  const first = worker.dispatchTick();
  await started.promise;
  store.bind("team", "other", "agent-b");
  store.accept({
    messageId: "new",
    routeId: "team",
    conversation: "other",
    senderId: "ou_person",
    senderType: "user",
    text: "different task",
  });
  await Promise.all([worker.dispatchTick(), worker.dispatchTick()]);
  assert.deepEqual(agents.sent, ["new"]);
  release.resolve();
  await first;
  assert.deepEqual(agents.sent, ["new", "om_request"]);
});

test("a bound but unrelated review turn never exposes another topic or an automatic final", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents(),
    route = cfg.routes[0]!;
  route.reviewers = {};
  store.setJob("om_request", "completed", "agent-a", null);
  for (const id of ["review", "other"]) {
    store.requestDelivery({
      id: "plugin:" + id,
      conversation: null,
      routeId: route.id,
      replyTo: null,
      text: "review?",
      mentions: [],
      source: { kind: "agent", agent: identity() },
    });
    store.sent("plugin:" + id, id);
  }
  const accept = (messageId: string, conversation: string) =>
    store.accept(
      {
        messageId,
        routeId: route.id,
        conversation,
        text: "feedback: " + messageId,
        senderId: "ou_person",
        senderType: "user",
      },
      true,
    );
  const worker = new Worker(cfg, store, agents, { send: async () => "sent" }, () => {});
  accept("first", "review");
  await worker.dispatchTick();
  accept("foreign", "other");
  accept("correct", "review");
  agents.access = "steer";
  await worker.dispatchTick();
  await assert.rejects(worker.readUpdates(route, "agent-a", "foreign"), /agent_not_authorized/);
  const batch = await worker.readUpdates(route, "agent-a", "first");
  assert.deepEqual(
    batch.messages.map((m) => m.messageId),
    ["correct"],
  );
  assert.equal(store.getJob("foreign")?.state, "queued");
  agents.result = { state: "completed", text: "private review notes" };
  await worker.dispatchTick();
  assert.equal(store.getJob("correct")?.state, "completed");
  assert.equal(store.delivery("result:correct:0"), undefined);
  assert.deepEqual(agents.sent, ["first"]);
});

test("a stop arriving during preflight withdraws local work without ever starting the agent turn", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  const worker = new Worker(cfg, store, agents, { send: async () => "sent" }, () => {});
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  t.mock.method(agents, "anchor", async () => {
    started.resolve();
    await release.promise;
    return "unused";
  });
  const first = worker.dispatchTick();
  await started.promise;
  store.accept({
    messageId: "stop",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "stop",
  });
  release.resolve();
  await first;
  await worker.dispatchTick();
  assert.equal(store.getJob("om_request")?.state, "superseded");
  assert.equal(store.getJob("stop")?.state, "completed");
  assert.deepEqual(agents.sent, []);
});

test("a proven pre-submit race retries the full private quote, while a daemon queued ACK is not retried", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents(),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  store.setJob("om_request", "completed", "agent-a", null);
  store.accept({
    messageId: "quote",
    routeId: route.id,
    conversation: "old",
    text: "compare",
    senderType: "user",
    senderId: "ou_person",
  });
  let submits = 0,
    reads = 0;
  t.mock.method(agents, "send", async (_agent: string, id: string, prompt: string) => {
    assert.equal(id, "quote");
    assert.match(prompt, /historical forward/);
    if (++submits === 1) throw new TurnAccessChanged();
    return "queued";
  });
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async () => "sent",
      readOwnPrivateQuote: async () => {
        reads++;
        return { text: "historical forward", images: [] };
      },
    },
    () => {},
  );
  await worker.dispatchTick();
  assert.equal(store.getJob("quote")?.state, "queued");
  assert.equal(store.session(route.id, "old"), undefined);
  await worker.dispatchTick();
  await worker.dispatchTick();
  assert.equal(reads, 2);
  assert.equal(submits, 2);
  assert.equal(store.session(route.id, "old"), "agent-a");
  assert.equal(store.getJob("quote")?.state, "running");
  assert.deepEqual(store.due(), []);
  agents.result = { state: "completed", text: "answer" };
  await worker.tick();
  assert.equal(store.delivery("result:quote:0")?.state, "sent");
  assert.equal(submits, 2);
});

test("a rejected progress card does not block the task result or count as a pending answer", async (t) => {
  const { cfg, store } = fixture(t),
    agents = new Agents();
  const route = cfg.routes[0]!;
  route.reviewers = {};
  route.tasks = { provider: "codex", modeId: "auto", projects: [] };
  store.accept(
    {
      messageId: "om_live",
      routeId: route.id,
      conversation: "om_live",
      senderId: "ou_person",
      senderType: "user",
      text: "task",
    },
    true,
    true,
  );
  const job = store.getJob("om_live")!;
  const project = { projectId: "task-project", repository: "example/product", name: "product" };
  route.tasks.projects.push(project);
  store.chooseProject(job, { project, pr: null });
  store.recordWorkspace(job, identity());
  store.notify(job, "progress:live", "started");
  store.setJob(job.messageId, "running", "agent-a", "turn");
  const posted: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      async send(_, delivery) {
        posted.push(delivery.id);
        if (delivery.id.startsWith("progress:")) throw new DeliveryError("ambiguous", "timeout");
        return "om_final";
      },
    },
    () => {},
  );
  await worker.deliverTick();
  store.complete(store.getJob(job.messageId)!, ["reply"], identity());
  await worker.deliverTick();
  assert.deepEqual(posted, ["progress:live:om_live", "result:om_live:0"]);
  assert.equal(store.delivery("progress:live:om_live")?.state, "unknown");
  assert.equal(store.delivery("result:om_live:0")?.state, "sent");
  assert.equal(store.pendingDeliveries(route.id), 0);
  assert.equal(store.deliveryBlocked(route.id), false);
});

test("a task file reaches only the queue of the bound Agent, using the daemon upload receipt", async (t) => {
  for (const valid of [true, false])
    await t.test(valid ? "valid upload" : "wrong size", async (t) => {
      const { cfg, store } = fixture(t),
        route = cfg.routes[0]!,
        actor = identity();
      const project = { projectId: "task-project", repository: "example/product", name: "product" };
      route.reviewers = {};
      route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
      store.setJob("om_request", "completed", actor.agentId, null);
      const root = {
        routeId: route.id,
        conversation: "om_topic",
        senderId: "ou_person",
        senderType: "user" as const,
      };
      store.accept({ ...root, messageId: "om_topic", text: "product" }, true, true);
      const job = store.getJob("om_topic")!;
      store.chooseProject(job, { project, pr: null });
      store.recordWorkspace(job, actor);
      store.setJob(job.messageId, "completed", actor.agentId, null);
      store.accept({ ...root, messageId: "om_file", text: "[文件]", mediaKind: "file" }, true);
      const adapter = new Paseo(cfg, store, () => {});
      t.mock.method(adapter, "ensure", async () => actor.agentId);
      t.mock.method(adapter, "anchor", async () => "fixture");
      const file = { fileName: "run.log", mimeType: "text/plain", bytes: Buffer.from("output") };
      const receipt = {
        type: "uploaded_file",
        fileName: file.fileName,
        mimeType: file.mimeType,
        id: "upload",
        path: "/daemon/run.log",
        size: valid ? 6 : 0,
      };
      const sends: unknown[] = [],
        uploads: unknown[] = [];
      Reflect.set(adapter, "client", {
        isConnected: true,
        getLastServerInfoMessage: () => ({
          serverId: actor.serverId,
          features: { agentMessageQueue: true, nonAgentMessageQueue: true },
        }),
        fetchAgent: async () => ({
          agent: { id: actor.agentId, status: "idle", activeTurn: null, pendingPermissions: [] },
        }),
        listAgentQueue: async () => ({ held: false, items: [] }),
        uploadFile: async (input: unknown) => {
          uploads.push(input);
          return { file: receipt };
        },
        sendAgentMessage: async (id: string, _text: string, options: unknown) => {
          sends.push({ id, options });
          return { messageId: "om_file", deliveryStatus: "queued" };
        },
      });
      const worker = new Worker(
        cfg,
        store,
        adapter,
        {
          async readTaskMedia(_r, input) {
            assert.equal(input.messageId, "om_file");
            return { file, text: "[文件]", images: [] };
          },
          async send() {
            throw new Error("unexpected Feishu send");
          },
        },
        () => {},
      );
      await worker.dispatchTick();
      assert.deepEqual(uploads, [file]);
      assert.deepEqual(
        sends,
        valid
          ? [
              {
                id: actor.agentId,
                options: {
                  messageId: "om_file",
                  activeTurnBehavior: "queue",
                  attachments: [receipt],
                },
              },
            ]
          : [],
      );
      assert.equal(store.getJob("om_file")?.state, valid ? "running" : "failed");
    });
});

test("a rejected private post resumes as text across restart before later parts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-fallback-")),
    cfg = config(dir),
    route = cfg.routes[0]!;
  let store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  route.chatType = "p2p";
  const input = {
    routeId: route.id,
    conversation: "om_root",
    messageId: "om_root",
    text: "question",
    senderType: "user" as const,
    senderId: "ou_person",
  };
  store.accept(input);
  store.bind(route.id, input.conversation, "agent-a");
  store.setJob(input.messageId, "running", "agent-a", "anchor");
  store.complete(store.getJob(input.messageId)!, ["first", "second"], identity());
  const events: string[] = [],
    uuids: string[] = [],
    logs: string[] = [];
  const worker = () => {
    const transport = new Feishu(cfg, "unused", () => {}, store);
    t.mock.method(transport.client.im.v1.message, "get", async () => ({
      code: 0,
      data: { items: [{ message_id: "om_root", chat_id: route.chatId }] },
    }));
    t.mock.method(transport.client.im.v1.message, "reply", async ({ path, data }) => {
      assert.equal(path.message_id, input.messageId);
      assert.equal(data.reply_in_thread, false);
      uuids.push(data.uuid);
      events.push(data.msg_type);
      if (events.length === 1)
        throw {
          isAxiosError: true,
          response: {
            status: 400,
            data: { code: 230099, msg: "ext=ErrCode: 200550; ErrMsg: private" },
          },
        };
      if (events.length === 2) assert.equal(JSON.parse(data.content).text, "[1/2] first");
      if (events.length === 3) assert.match(data.content, /second/);
      return { code: 0, data: { message_id: "om_sent_" + events.length, chat_id: route.chatId } };
    });
    return new Worker(cfg, store, new Agents(), transport, (event, fields) =>
      logs.push(JSON.stringify({ event, fields })),
    );
  };
  await worker().deliverTick();
  assert.equal(store.resultState(input.messageId), "pending");
  store.close();
  store = new Store(dir, "test");
  const restarted = worker();
  for (let i = 0; i < 4; i++) await restarted.deliverTick();
  assert.deepEqual(events, ["post", "text", "post"]);
  assert.equal(uuids[0], uuids[1]);
  assert.notEqual(uuids[1], uuids[2]);
  assert.match(logs.join(" "), /200550/);
  assert.doesNotMatch(logs.join(" "), /private/);
  assert.equal(store.resultState(input.messageId), "sent");
  assert.deepEqual(store.due(), []);
});

test("group replies keep an 8.7 KB table together and split longer text at row boundaries", () => {
  const table = "|一|二|三|四|\n".repeat(515);
  assert.ok(Buffer.byteLength(table) > 8000);
  assert.deepEqual(splitText(table, 24000), [table]);
  const text = table.repeat(3);
  const pieces = splitText(text, 24000);
  assert.ok(pieces.every((p) => p.length <= 8000 && p.endsWith("\n")));
  assert.equal(pieces.join(""), text);
});

test("a permanent rejection cancels only unsent pieces of that answer, and a correction fences the fallback", async (t) => {
  for (const correction of [false, true])
    await t.test(correction ? "correction" : "permanent failure", async (t) => {
      const { store, cfg } = fixture(t);
      store.bind("team", "om_request", "agent-a");
      store.setJob("om_request", "running", "agent-a", "anchor");
      store.complete(store.getJob("om_request")!, ["first", "second"], identity());
      let calls = 0;
      const worker = new Worker(
        cfg,
        store,
        new Agents(),
        {
          send: async (_r, d) => {
            calls++;
            if (!d.resultFormat) throw new DeliveryError("permanent", "feishu_code_230025", "text");
            throw new DeliveryError("permanent", "feishu_code_230025");
          },
        },
        () => {},
      );
      await worker.deliverTick();
      assert.equal(store.delivery("result:om_request:0")?.resultFormat, "text");
      if (correction)
        store.accept({
          routeId: "team",
          conversation: "om_request",
          messageId: "next",
          text: "stop",
          senderType: "user",
          senderId: "ou_person",
        });
      await worker.deliverTick();
      await worker.deliverTick();
      assert.equal(calls, correction ? 1 : 2);
      assert.equal(store.delivery("result:om_request:1")?.state, "superseded");
      assert.equal(store.delivery("result:om_request:1")?.attempts, 0);
      if (!correction) {
        assert.equal(store.delivery("result:om_request:0")?.state, "failed");
        assert.equal(store.delivery("result:om_request:1")?.error, "earlier_result_part_failed");
      }
    });
});

test("a separate answer does not wait for progress edits; the card then folds its history", async (t) => {
  const { store, cfg } = fixture(t),
    route = cfg.routes[0]!,
    agent = identity();
  store.setJob("om_request", "completed", agent.agentId, null);
  route.chatType = "p2p";
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const input = {
    routeId: route.id,
    messageId: "om_dm",
    conversation: "om_dm",
    senderId: "ou_person",
    senderType: "user" as const,
    text: "work",
    privateReceipt: true as const,
  };
  store.accept(input);
  const transport = new Feishu(cfg, "unused", () => {}, store);
  const calls: string[] = [],
    reactions: string[] = [];
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  t.mock.method(transport, "react", async (_id: string, emoji: string) => {
    reactions.push(emoji);
    return "reaction";
  });
  t.mock.method(transport, "removeReaction", async () => {});
  const api = transport.client.im.v1.message;
  t.mock.method(api, "get", async () => ({
    code: 0,
    data: { items: [{ message_id: "om_dm", chat_id: route.chatId }] },
  }));
  t.mock.method(api, "reply", async ({ path, data }) => {
    assert.equal(path.message_id, "om_dm");
    calls.push(data.msg_type);
    if (data.msg_type === "post") assert.match(data.content, /final answer/);
    return {
      code: 0,
      data: {
        message_id: data.msg_type === "post" ? "om_post" : "om_card",
        chat_id: route.chatId,
      },
    };
  });
  t.mock.method(api, "patch", async ({ path, data }) => {
    assert.equal(path.message_id, "om_card");
    assert.doesNotMatch(data.content, /final answer/);
    if (data.content.includes("已完成")) {
      const panel = JSON.parse(data.content).body.elements.at(-1);
      assert.equal(panel.expanded, false);
      assert.equal(panel.elements[0].text.content, "步骤完成 1/2");
      calls.push("settled");
    } else if (data.content.includes("步骤完成")) {
      started.resolve();
      await release.promise;
      calls.push("steps");
    } else if (data.content.includes("耗时")) calls.push("settled");
    else if (data.content.includes("**正在思考** · 15 秒")) calls.push("elapsed");
    else calls.push("unexpected");
    return { code: 0 };
  });
  const worker = new Worker(cfg, store, new Agents(), transport, () => {});
  const feedback = new TaskFeedback(
    cfg,
    store,
    transport,
    () => {},
    () => true,
    async (id, workspace, project, since) => {
      assert.deepEqual([id, workspace, project], [agent.agentId, agent.workspaceId, null]);
      return now - since >= 20000 ? "步骤完成 1/2" : undefined;
    },
  );
  await worker.dispatchTick();
  const since = now;
  await feedback.tick();
  await worker.deliverTick();
  assert.deepEqual(calls, []);
  assert.deepEqual(reactions, ["OnIt"]);
  now += 10000;
  await feedback.tick();
  await worker.deliverTick();
  assert.deepEqual(calls, ["interactive"]);
  store.matchProgress("om_dm", since, agent.workspaceId);
  now += 5000;
  await feedback.tick();
  assert.deepEqual(calls, ["interactive", "elapsed"]);
  now += 5000;
  const pending = feedback.tick();
  await started.promise;
  store.complete(store.getJob("om_dm")!, ["**final answer**"], agent);
  await worker.deliverTick();
  assert.deepEqual(calls, ["interactive", "elapsed", "post"]);
  release.resolve();
  await pending;
  await feedback.tick();
  assert.deepEqual(calls, ["interactive", "elapsed", "post", "steps", "settled"]);
  assert.deepEqual(reactions, ["OnIt", "DONE"]);
  assert.equal(store.delivery("result:om_dm:0")?.messageId, "om_post");
  assert.deepEqual(store.pendingFeedback(), []);
});

test("task answers replace only their own live card and omit the initial question on every follow-up", async (t) => {
  const { cfg, store } = fixture(t),
    route = cfg.routes[0]!,
    agent = identity();
  const project = { projectId: "task-project", repository: "example/product", name: "product" };
  route.reviewers = {};
  route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
  store.setJob("om_request", "completed", agent.agentId, null);
  const base = {
    routeId: route.id,
    conversation: "om_topic",
    senderType: "user" as const,
    senderId: "ou_person",
    text: "question",
  };
  const transport = new Feishu(cfg, "unused", () => {}, store),
    api = transport.client.im.v1.message;
  const calls: string[] = [];
  t.mock.method(transport, "react", async () => "reaction");
  t.mock.method(transport, "removeReaction", async () => {});
  const deleted = t.mock.method(api, "delete", async () => ({ code: 0 }));
  const scopes = t.mock.method(transport.client.application.v6.scope, "list", async () => ({
    code: 0,
    data: { scopes: [{ scope_name: "im:message", scope_type: "tenant", grant_status: 1 }] },
  }));
  t.mock.method(transport, "updateProgress", async (id) => {
    calls.push("edit " + id);
  });
  t.mock.method(api, "get", async ({ path }) => ({
    code: 0,
    data: { items: [{ message_id: path.message_id, root_id: "om_topic", chat_id: route.chatId }] },
  }));
  t.mock.method(api, "reply", async ({ path, data }) => {
    assert.equal(data.reply_in_thread, true);
    calls.push(data.msg_type + " " + path.message_id);
    if (data.msg_type === "post")
      assert.deepEqual(JSON.parse(data.content).zh_cn.content, [[{ tag: "md", text: "answer" }]]);
    return {
      code: 0,
      data: { message_id: path.message_id + "_" + data.msg_type, chat_id: route.chatId },
    };
  });
  t.mock.method(api, "patch", async ({ path, data }) => {
    calls.push("answer " + path.message_id);
    assert.deepEqual(JSON.parse(data.content).body.elements, [
      { tag: "markdown", content: "answer" },
    ]);
    return { code: 0 };
  });
  const worker = new Worker(cfg, store, new Agents(), transport, () => {});
  const feedback = new TaskFeedback(cfg, store, transport, () => {});
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const id of ["om_topic", "om_follow", "om_quick", "om_recall"]) {
    store.accept({ ...base, messageId: id }, true, id === "om_topic");
    const job = store.getJob(id)!;
    if (id === "om_topic") {
      store.chooseProject(job, { project, pr: null });
      store.recordWorkspace(job, agent);
      store.notify(job, "progress", "old card");
      store.sent("progress:om_topic", "om_historical");
    }
    await feedback.tick();
    assert.deepEqual(store.due(), []);
    store.setJob(id, "running", agent.agentId, "anchor");
    now += id === "om_quick" ? 9999 : 10000;
    await feedback.tick();
    assert.equal(store.due()[0]?.id, id === "om_quick" ? undefined : "progress:live:" + id);
    await worker.deliverTick();
    store.complete(store.getJob(id)!, ["answer"], {
      ...agent,
      agentName: "question",
      workspaceName: "question",
    });
    await feedback.tick();
    await worker.deliverTick();
    await worker.deliverTick();
    await feedback.tick();
    assert.equal(
      store.delivery("result:" + id + ":0")?.messageId,
      id + (id === "om_quick" ? "_post" : "_interactive"),
    );
    assert.deepEqual(store.pendingFeedback(), []);
  }
  assert.deepEqual(calls, [
    "interactive om_topic",
    "answer om_topic_interactive",
    "interactive om_follow",
    "answer om_follow_interactive",
    "post om_quick",
    "interactive om_recall",
    "answer om_recall_interactive",
  ]);
  assert.equal(deleted.mock.callCount(), 0);
  assert.equal(scopes.mock.callCount(), 0);
});

test("group retries keep their delivery target across restart for both posts and card edits", async (t) => {
  for (const scenario of ["lost patch", "lost post", "closed card"] as const)
    await t.test(scenario, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "feishu-group-retry-"));
      let store = new Store(dir, "test");
      t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const cfg = config(dir),
        route = cfg.routes[0]!,
        agent = identity();
      const project = { projectId: "project", repository: "owner/repo", name: "repo" };
      route.reviewers = {};
      route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
      const id = "om_topic",
        result = "result:" + id + ":0";
      store.accept(
        {
          messageId: id,
          routeId: route.id,
          conversation: id,
          senderId: "ou_person",
          senderType: "user",
          text: "question",
        },
        true,
        true,
      );
      const job = store.getJob(id)!;
      store.chooseProject(job, { project, pr: null });
      store.recordWorkspace(job, agent);
      store.setJob(id, "running", agent.agentId, "anchor");
      store.notify(job, "progress:live", "started");
      store.sent("progress:live:" + id, "om_card");
      store.matchProgress(id, 100, agent.workspaceId, "搜索 ×2");
      store.rememberProgressDetail(id, 100, agent.workspaceId, "核对权限");
      store.complete(store.getJob(id)!, ["answer"], agent);
      const calls: string[] = [];
      if (scenario === "lost post") {
        store.sending(result, "post");
        store.retry(result, 0, "lost_post");
      }
      const run = async () => {
        const transport = new Feishu(cfg, "unused", () => {}, store),
          api = transport.client.im.v1.message;
        t.mock.method(api, "get", async () => ({
          code: 0,
          data: { items: [{ message_id: id, chat_id: route.chatId }] },
        }));
        t.mock.method(api, "patch", async ({ path, data }) => {
          const content = JSON.parse(data.content);
          assert.equal(content.body.elements[1].elements[0].text.content, "核对权限\n\n搜索 ×2");
          calls.push("patch " + path.message_id);
          if (scenario === "closed card") return { code: 230011 };
          if (calls.length === 1) throw Error("lost");
          return { code: 0 };
        });
        t.mock.method(api, "reply", async ({ data }) => {
          calls.push(data.msg_type);
          if (calls.length === 1) throw Error("lost");
          return { code: 0, data: { message_id: "om_post", chat_id: route.chatId } };
        });
        await new Worker(cfg, store, new Agents(), transport, () => {}).deliverTick();
      };
      await run();
      assert.equal(store.resultState(id), "pending");
      store.close();
      store = new Store(dir, "test");
      store.retry(result, 0, "due");
      await run();
      assert.equal(store.resultState(id), "sent");
      assert.deepEqual(
        calls,
        scenario === "lost patch"
          ? ["patch om_card", "patch om_card"]
          : scenario === "lost post"
            ? ["post", "post"]
            : ["patch om_card", "post"],
      );
    });
});

test("a persisted live card cannot be sent after authorization is revoked", async (t) => {
  for (const chatType of ["group", "p2p"] as const)
    await t.test(chatType, async (t) => {
      const { store, cfg } = fixture(t),
        route = cfg.routes[0]!;
      route.chatType = chatType;
      if (chatType === "group") {
        route.reviewers = {};
        route.tasks = { provider: "codex", modeId: "auto", projects: [] };
      }
      store.accept(
        {
          messageId: "om_pending",
          routeId: route.id,
          conversation: "om_pending",
          senderId: "ou_person",
          senderType: "user",
          text: "work",
          ...(chatType === "p2p" ? { privateReceipt: true as const } : {}),
        },
        chatType === "group",
        chatType === "group",
      );
      store.notify(store.getJob("om_pending")!, "progress:live", "pending");
      route.userIds = [];
      const posted: string[] = [];
      await new Worker(
        cfg,
        store,
        new Agents(),
        {
          async send(_, d) {
            posted.push(d.id);
            return "om_sent";
          },
        },
        () => {},
      ).deliverTick();
      assert.deepEqual(posted, []);
      assert.equal(store.delivery("progress:live:om_pending")?.state, "superseded");
    });
});

test("both chats show the public update on the first card, without a raw tool or a second patch", async (t) => {
  for (const chatType of ["p2p", "group"] as const)
    await t.test(chatType, async (t) => {
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const { store, cfg } = fixture(t),
        agent = identity(),
        route = cfg.routes[0]!;
      route.chatType = chatType;
      store.setJob("om_request", "completed", agent.agentId, null);
      const group = chatType === "group",
        project = { projectId: "project", repository: "owner/repo", name: "repo" };
      if (group) {
        route.reviewers = {};
        route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
      }
      store.accept(
        {
          messageId: "om_live",
          conversation: "om_live",
          routeId: route.id,
          senderType: "user",
          senderId: "ou_person",
          text: "work",
          ...(!group ? { privateReceipt: true as const } : {}),
        },
        group,
        group,
      );
      const job = store.getJob("om_live")!;
      if (group) {
        store.chooseProject(job, { project, pr: null });
        store.recordWorkspace(job, agent);
      }
      store.setJob(job.messageId, "running", agent.agentId, "anchor");
      store.matchProgress(job.messageId, now, agent.workspaceId, "运行命令 ×3");
      const transport = new Feishu(cfg, "unused", () => {}, store),
        api = transport.client.im.v1.message;
      t.mock.method(transport, "react", async () => "reaction");
      const patches = t.mock.method(transport, "updateProgress", async () => {});
      const cards: string[] = [];
      t.mock.method(api, "get", async () => ({
        code: 0,
        data: { items: [{ message_id: "om_live", chat_id: route.chatId }] },
      }));
      t.mock.method(api, "reply", async ({ data }) => {
        cards.push(data.content);
        return { code: 0, data: { message_id: "om_card", chat_id: route.chatId } };
      });
      const details = "正在核对 <at id=all></at> 的显示方式。\n\n🔵 验证\n已完成 0/1 步";
      const live = new TaskFeedback(
        cfg,
        store,
        transport,
        () => {},
        () => true,
        async () => details,
      );
      const worker = new Worker(cfg, store, new Agents(), transport, () => {});
      now += 9999;
      await live.tick();
      await worker.deliverTick();
      assert.deepEqual(cards, []);
      now++;
      await live.tick();
      await worker.deliverTick();
      await live.tick();
      assert.equal(cards.length, 1);
      assert.deepEqual(JSON.parse(cards[0]!).body.elements, [
        { tag: "markdown", content: "**正在处理** · 10 秒" },
        { tag: "div", text: { tag: "plain_text", content: details } },
      ]);
      assert.equal(patches.mock.callCount(), 0);
    });
});

test("permission notices cannot hold a completed answer or replay a resolved wait", async (t) => {
  for (const mode of ["delayed", "permanent", "ambiguous"] as const)
    await t.test(mode, async (t) => {
      const { cfg, store } = fixture(t),
        agents = new Agents();
      const sent: string[] = [];
      const worker = new Worker(
        cfg,
        store,
        agents,
        {
          async send(_, d) {
            sent.push(d.id);
            if (d.id.startsWith("permission:") && mode !== "delayed")
              throw new DeliveryError(mode, "notice_failed");
            return "om_receipt";
          },
        },
        () => {},
      );
      await worker.dispatchTick();
      agents.result = { state: "permission" };
      await worker.dispatchTick();
      if (mode !== "delayed") await worker.deliverTick();
      agents.result = { state: "completed", text: "done" };
      await worker.tick();
      await worker.tick();
      assert.equal(store.delivery("result:om_request:0")?.state, "sent");
      assert.equal(store.deliveryBlocked("team", "om_request"), false);
      assert.deepEqual(
        sent,
        mode === "delayed"
          ? ["result:om_request:0"]
          : ["permission:om_request", "result:om_request:0"],
      );
      assert.deepEqual(agents.sent, ["om_request"]);
    });
});

test("a queued correction that has already started drops its permission reminder", async (t) => {
  const { cfg, store } = fixture(t),
    agents = new Agents();
  const sent: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      async send(_, d) {
        sent.push(d.id);
        return "om_receipt";
      },
    },
    () => {},
  );
  await worker.tick();
  store.accept({
    messageId: "correct",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "change order",
  });
  agents.access = "permission";
  await worker.dispatchTick();
  assert.equal(store.delivery("deferred_permission:correct")?.state, "queued");
  agents.access = "idle";
  await worker.tick();
  assert.deepEqual(agents.sent, ["om_request", "correct"]);
  assert.deepEqual(sent, []);
  assert.equal(store.delivery("deferred_permission:correct")?.state, "superseded");
});

test("a pending correction and its original wait yield one current reminder after restart", async (t) => {
  const { cfg, store, reopen } = fixture(t),
    agents = new Agents();
  const sent: string[] = [];
  const messages = {
    async send(_route: unknown, d: { id: string }) {
      sent.push(d.id);
      return "om_receipt";
    },
  };
  const worker = new Worker(cfg, store, agents, messages, () => {});
  await worker.dispatchTick();
  agents.result = { state: "permission" };
  await worker.dispatchTick();
  store.accept({
    messageId: "correct",
    routeId: "team",
    conversation: "om_request",
    senderId: "ou_person",
    senderType: "user",
    text: "change order",
  });
  agents.access = "permission";
  await worker.dispatchTick();
  const db = reopen();
  const restarted = new Worker(cfg, db, agents, messages, () => {});
  await restarted.tick();
  await restarted.tick();
  assert.deepEqual(sent, ["deferred_permission:correct"]);
  agents.access = "idle";
  agents.result = { state: "running" };
  await restarted.tick();
  assert.deepEqual(agents.sent, ["om_request", "correct"]);
});

test("reminders stay scoped to each group mention and recheck access before sending", async (t) => {
  const { cfg, store } = fixture(t);
  const route = cfg.routes[0]!;
  route.automaticWorkspaceId = "workspace-agent-a";
  route.userIds.push("ou_other");
  const sent: (string | null)[] = [];
  const w = new Worker(
    cfg,
    store,
    new Agents(),
    {
      async send(_, d) {
        sent.push(d.replyTo);
        return "om_reply_" + sent.length;
      },
    },
    () => {},
  );
  for (const [id, senderId] of [
    ["om_a", "ou_person"],
    ["om_b", "ou_other"],
    ["om_c", "ou_person"],
  ] as const) {
    store.accept({
      messageId: id,
      routeId: "team",
      conversation: "group-chat",
      senderId,
      senderType: "user",
      text: "question",
    });
    store.setJob(id, "permission", "agent-a", "anchor");
    store.notify(store.getJob(id)!, "permission", "waiting");
  }
  route.userIds = ["ou_person"];
  await w.deliverTick();
  assert.deepEqual(sent, ["om_a", "om_c"]);
  assert.equal(store.delivery("permission:om_b")?.state, "superseded");
});

test("a permission request alerts immediately without a competing progress card", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents(),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  store.setJob("om_request", "completed", "agent-a", null);
  store.accept({
    messageId: "om_wait",
    conversation: "om_wait",
    routeId: route.id,
    senderType: "user",
    senderId: "ou_person",
    text: "work",
    privateReceipt: true,
  });
  const notices: string[] = [];
  const worker = new Worker(
    { ...cfg, englishStatus: true },
    store,
    agents,
    {
      async send(_, d) {
        assert.equal(d.text, "Approve the tool request in Paseo to continue.");
        notices.push(d.id);
        return "om_notice";
      },
    },
    () => {},
  );
  const live = new TaskFeedback(
    { ...cfg, englishStatus: true },
    store,
    {
      async react() {
        return "reaction";
      },
      async removeReaction() {},
      async updateProgress() {},
    },
    () => {},
  );
  await worker.dispatchTick();
  agents.result = { state: "permission" };
  await worker.tick();
  await live.tick();
  assert.deepEqual(notices, ["permission:om_wait"]);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 15000);
  await live.tick();
  await worker.tick();
  assert.deepEqual(notices, ["permission:om_wait"]);
  assert.equal(store.delivery("progress:live:om_wait"), undefined);
});

test("private card retries can redirect only after an explicit rejection", async (t) => {
  for (const reason of [
    230011,
    230031,
    230110,
    230027,
    230028,
    "lost",
    "lost then deleted",
    "limited",
    "lookup retry",
    "lookup",
    "already closed",
  ] as const)
    await t.test(String(reason), async (t) => {
      const { cfg, store } = fixture(t),
        route = cfg.routes[0]!;
      route.chatType = "p2p";
      const id = "om_question";
      store.accept({
        messageId: id,
        routeId: route.id,
        conversation: id,
        senderId: "ou_person",
        senderType: "user",
        text: "work",
        privateReceipt: true,
      });
      const job = store.getJob(id)!;
      store.setJob(id, "running", "agent-a", "anchor");
      store.notify(job, "progress:live", "started");
      store.sent("progress:live:" + id, "om_card");
      const transport = new Feishu(cfg, "unused", () => {}, store),
        api = transport.client.im.v1.message;
      const calls: string[] = [];
      t.mock.method(transport, "react", async () => "reaction");
      t.mock.method(transport, "removeReaction", async () => {});
      let reads = 0;
      t.mock.method(api, "get", async () => {
        reads++;
        if (reason === "lookup retry" && reads === 1) throw Error("connection closed");
        if (reason === "lookup" || (reason === "lost then deleted" && reads > 1))
          return { code: 230011 };
        return { code: 0, data: { items: [{ message_id: id, chat_id: route.chatId }] } };
      });
      t.mock.method(api, "patch", async ({ path }) => {
        assert.equal(path.message_id, "om_card");
        calls.push("patch");
        if ((reason === "lost" || reason === "lost then deleted") && calls.length === 1)
          throw Error("lost");
        if (reason === "limited" && calls.length === 1) return { code: 230020 };
        if (reason === 230110)
          throw { isAxiosError: true, response: { status: 400, data: { code: reason } } };
        return { code: typeof reason === "number" ? reason : 230011 };
      });
      t.mock.method(api, "reply", async ({ path, data }) => {
        assert.equal(path.message_id, id);
        calls.push(data.msg_type);
        return { code: 0, data: { message_id: "om_post", chat_id: route.chatId } };
      });
      const worker = new Worker(cfg, store, new Agents(), transport, () => {});
      const live = new TaskFeedback(cfg, store, transport, () => {});
      if (reason === "already closed") await live.tick();
      store.complete(store.getJob(id)!, ["final"], identity());
      store.sending("result:" + id + ":0", "interactive");
      store.retry("result:" + id + ":0", 0, "rate_limited");
      await worker.deliverTick();
      if (["lost", "lost then deleted", "limited", "lookup retry"].includes(String(reason)))
        store.retry("result:" + id + ":0", 0, "due");
      await worker.deliverTick();
      await worker.deliverTick();
      if (reason === "lost then deleted") {
        assert.equal(store.delivery("result:" + id + ":0")?.state, "unknown");
        store.abandon("outbox", "result:" + id + ":0");
        await live.tick();
        assert.deepEqual(calls, ["patch"]);
      } else if (
        [230011, 230031, 230110, "already closed", "limited", "lookup retry"].includes(reason)
      ) {
        await live.tick();
        assert.deepEqual(
          calls,
          reason === "limited" ? ["patch", "patch", "post"] : ["patch", "post"],
        );
        assert.equal(store.resultState(id), "sent");
        assert.deepEqual(store.pendingFeedback(), []);
      } else {
        assert.ok(!calls.includes("post"));
        assert.equal(store.resultState(id), "uncertain");
      }
    });
});

test("a one-second burst survives restart, preserves source IDs and answers only the newest text", async (t) => {
  for (const group of [false, true])
    await t.test(group ? "topic" : "private", async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "feishu-burst-")),
        cfg = config(dir),
        route = cfg.routes[0]!;
      let now = Date.now(),
        store = new Store(dir, "test");
      t.mock.method(Date, "now", () => now);
      t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      if (group) {
        route.reviewers = {};
        route.tasks = {
          provider: "codex",
          modeId: "auto",
          projects: [{ name: "product", projectId: "product", repository: "example/product" }],
        };
      } else route.chatType = "p2p";
      const accept = (messageId: string, text: string) =>
        store.accept(
          {
            messageId,
            routeId: route.id,
            conversation: group
              ? "om_first"
              : (store.openPrivateTopic(route.id, "ou_person", "agent-a") ?? messageId),
            text,
            senderType: "user",
            senderId: "ou_person",
            ...(!group ? { privateReceipt: true as const } : {}),
          },
          group,
          group && messageId === "om_first",
          1000,
        );
      const agents = new Agents(),
        prompts: string[] = [],
        replies: string[] = [];
      t.mock.method(agents, "send", async (_agent, id, prompt) => {
        agents.sent.push(id);
        prompts.push(prompt);
      });
      const worker = () =>
        new Worker(
          cfg,
          store,
          agents,
          {
            send: async (_, d) => {
              replies.push(d.id);
              return "om_sent";
            },
          },
          () => {},
        );
      accept("om_first", "检查 product");
      await worker().tick();
      now += 500;
      accept("om_second", "包含测试");
      now += 499;
      accept("om_last", "只读");
      assert.equal(accept("om_last", "只读"), "duplicate");
      await worker().tick();
      assert.deepEqual(agents.sent, []);
      store.close();
      store = new Store(dir, "test");
      now++;
      await worker().tick();
      assert.deepEqual(agents.sent, ["om_last"]);
      assert.match(prompts[0]!, /om_first.*检查 product.*om_second.*包含测试.*om_last.*只读/s);
      assert.match(prompts[0]!, /【飞书进度】/);
      assert.equal(store.getJob("om_first")?.state, "superseded");
      agents.result = { state: "completed", text: "answer" };
      await worker().tick();
      assert.deepEqual(replies, ["result:om_last:0"]);
    });
});

test("a burst never crosses a sender, media, stop, running turn or fixed deadline", async (t) => {
  for (const variant of ["sender", "media", "stop", "active", "late"] as const)
    await t.test(variant, async (t) => {
      const { store } = fixture(t);
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const input = {
        routeId: "team",
        messageId: "a",
        conversation: "a",
        senderId: "ou_person",
        senderType: "user" as const,
        text: "one",
        privateReceipt: true as const,
      };
      store.accept(input, false, false, 1000);
      if (variant === "active") store.setJob("a", "running", "agent-a", "anchor");
      now += variant === "late" ? 1000 : 250;
      store.accept(
        {
          ...input,
          messageId: "b",
          text: variant === "stop" ? "/stop" : "two",
          senderId: variant === "sender" ? "ou_other" : input.senderId,
          ...(variant === "media" ? { mediaKind: "images" as const } : {}),
        },
        false,
        false,
        1000,
      );
      assert.equal(store.batch(store.getJob("b")!).length, 1);
      assert.notEqual(store.getJob("a")?.state, "superseded");
      if (variant === "stop" || variant === "active")
        assert.equal(store.getJob("b")?.readyAt, undefined);
    });
});

test("preflight interruptions back off durably while an ambiguous send is never resubmitted", async (t) => {
  for (const [code, reason, ms] of [
    ["quota_exceeded", "quota", 300000],
    [429, "rate_limited", 60000],
    ["overloaded", "busy", 60000],
    ["ECONNRESET", "network", 3000],
  ] as const)
    await t.test(reason, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "feishu-recovery-")),
        cfg = config(dir);
      let store = new Store(dir, "test"),
        now = Date.now();
      t.mock.method(Date, "now", () => now);
      t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      store.accept({
        messageId: "om_work",
        conversation: "om_work",
        routeId: "team",
        senderType: "user",
        senderId: "ou_person",
        text: "work",
      });
      const agents = new Agents(),
        worker = () => new Worker(cfg, store, agents, { send: async () => "om_sent" }, () => {});
      const error = Object.assign(Error("private provider detail"), { code });
      const preflight = t.mock.method(agents, "anchor", async () => {
        throw error;
      });
      await worker().dispatchTick();
      assert.equal(store.getJob("om_work")?.error, "waiting_" + reason);
      assert.equal(store.getJob("om_work")?.readyAt, now + ms);
      store.close();
      store = new Store(dir, "test");
      now += ms - 1;
      await worker().dispatchTick();
      assert.equal(preflight.mock.callCount(), 1);
      preflight.mock.restore();
      const send = t.mock.method(agents, "send", async () => {
        throw error;
      });
      now++;
      await worker().dispatchTick();
      now += 3600000;
      await worker().dispatchTick();
      assert.equal(send.mock.callCount(), 1);
      assert.equal(store.getJob("om_work")?.error, "dispatch_ack_unknown");
    });
});

test("a busy preflight has a bounded schedule and /stop cancels a delayed retry", async (t) => {
  for (const stop of ["/stop", "／stop", ""])
    await t.test(stop || "exhausted", async (t) => {
      const { cfg, store } = fixture(t),
        agents = new Agents();
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const worker = new Worker(cfg, store, agents, { send: async () => "om_notice" }, () => {});
      const anchor = t.mock.method(agents, "anchor", async () => {
        throw Object.assign(Error("private"), { code: "overloaded" });
      });
      await worker.dispatchTick();
      if (stop)
        store.accept({
          messageId: "om_stop",
          conversation: "om_request",
          routeId: "team",
          senderType: "user",
          senderId: "ou_person",
          text: stop,
        });
      await worker.dispatchTick();
      for (const delay of [60000, 300000, 900000, 3600000]) {
        now += delay;
        await worker.dispatchTick();
      }
      assert.equal(anchor.mock.callCount(), stop ? 1 : 4);
      assert.equal(store.getJob("om_request")?.state, stop ? "superseded" : "failed");
      if (!stop) assert.equal(store.getJob("om_request")?.error, "retry_exhausted_busy");
      assert.deepEqual(agents.sent, []);
    });
});

test("an unquoted private stop cancels the entire unbound burst", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  cfg.routes[0]!.chatType = "p2p";
  store.setJob("om_request", "completed", "agent-a", "anchor");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [id, text] of [
    ["one", "first"],
    ["two", "second"],
    ["three", "/stop"],
  ] as const) {
    store.accept(
      {
        messageId: id,
        routeId: "team",
        conversation: store.openPrivateTopic("team", "ou_person", "agent-a") ?? id,
        senderType: "user",
        senderId: "ou_person",
        text,
        privateReceipt: true,
      },
      false,
      false,
      1000,
    );
    now += 100;
  }
  const worker = new Worker(cfg, store, agents, { send: async () => "om_sent" }, () => {});
  await worker.dispatchTick();
  now += 1000;
  await worker.dispatchTick();
  assert.deepEqual(agents.sent, []);
  assert.equal(store.getJob("three")!.conversation, "one");
  assert.equal(store.getJob("two")!.state, "superseded");
});

test("revoked senders, removed projects and moved workspaces block running and queued answers", async (t) => {
  for (const queued of [false, true])
    for (const change of ["user", "project", "workspace"])
      await t.test(change + (queued ? " before send" : " before completion"), async (t) => {
        const { cfg, store } = fixture(t),
          route = cfg.routes[0]!,
          agents = new Agents();
        const project = { projectId: "project", repository: "example/product", name: "product" };
        route.reviewers = {};
        route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
        store.setJob("om_request", "completed", "agent-a", null);
        store.accept(
          {
            messageId: "om_job",
            conversation: "om_job",
            routeId: route.id,
            senderType: "user",
            senderId: "ou_person",
            text: "task",
          },
          true,
          true,
        );
        const job = store.getJob("om_job")!;
        store.chooseProject(job, { project, pr: null });
        store.recordWorkspace(job, identity());
        store.setJob("om_job", "running", "agent-a", "anchor");
        agents.result = { state: "completed", text: "private" };
        const sent: string[] = [];
        const worker = new Worker(
          cfg,
          store,
          agents,
          {
            send: async (_route, d) => {
              sent.push(d.id);
              return "om_reply";
            },
          },
          () => {},
        );
        if (queued) await worker.dispatchTick();
        if (change === "user") route.userIds = [];
        if (change === "project") route.tasks.projects = [];
        if (change === "workspace")
          t.mock.method(agents, "describe", async () => ({
            ...identity(),
            workspaceId: "elsewhere",
          }));
        await worker.tick();
        assert.deepEqual(sent, []);
        assert.equal(
          queued ? store.delivery("result:om_job:0")?.state : store.getJob("om_job")?.state,
          "failed",
        );
      });
});

test("a queued progress card survives permission waiting and resumes live edits", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  cfg.routes[0]!.chatType = "p2p";
  store.setJob("om_request", "completed", "agent-a", null);
  store.accept({
    messageId: "om_next",
    conversation: "om_next",
    routeId: "team",
    senderType: "user",
    senderId: "ou_person",
    text: "task",
    privateReceipt: true,
  });
  store.setJob("om_next", "permission", "agent-a", "anchor");
  store.notify(store.getJob("om_next")!, "progress:live", "stale");
  const edits: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async (_r, d) => {
        edits.push(d.text);
        return "om_card";
      },
    },
    () => {},
  );
  await worker.deliverTick();
  assert.match(edits[0]!, /权限/);
  const feedback = new TaskFeedback(
    cfg,
    store,
    {
      react: async () => "id",
      removeReaction: async () => {},
      updateProgress: async (_id, text) => {
        edits.push(text);
      },
    },
    () => {},
  );
  store.setJob("om_next", "running", "agent-a", "anchor");
  await feedback.tick();
  assert.match(edits[1]!, /正在思考/);
});

test("project selection never includes failed or revoked root instructions", async (t) => {
  for (const state of ["waiting_project", "failed", "unknown"] as const)
    await t.test(state, async (t) => {
      const { cfg, store } = fixture(t),
        route = cfg.routes[0]!,
        agents = new Agents();
      const project = { projectId: "project", repository: "example/product", name: "product" };
      route.reviewers = {};
      route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
      store.setJob("om_request", "completed", "agent-a", null);
      const input = { conversation: "om_job", routeId: route.id, senderType: "user" as const };
      store.accept(
        { ...input, messageId: "om_job", senderId: "ou_person", text: "old instructions" },
        true,
        true,
      );
      store.setJob("om_job", state, null, null);
      route.userIds = ["ou_other"];
      store.accept(
        { ...input, messageId: "om_choose", senderId: "ou_other", text: "product" },
        true,
      );
      const prompts: string[] = [];
      t.mock.method(agents, "send", async (_agent, _id, prompt) => {
        prompts.push(prompt);
      });
      const worker = new Worker(cfg, store, agents, { send: async () => "om_sent" }, () => {});
      await worker.dispatchTick();
      assert.deepEqual(prompts, []);
      if (state === "waiting_project") assert.equal(store.getJob("om_choose")?.state, "failed");
    });
});

test("Paseo disconnection lets only a live status card through", async (t) => {
  const { cfg, store } = fixture(t),
    agents = new Agents();
  cfg.routes[0]!.chatType = "p2p";
  store.accept({
    messageId: "om_live",
    routeId: "team",
    conversation: "om_live",
    senderId: "ou_person",
    senderType: "user",
    text: "task",
    privateReceipt: true,
  });
  const job = store.getJob("om_live")!;
  store.notify(job, "progress:live", "stale");
  store.setJob(job.messageId, "permission", "agent-a", "anchor");
  store.notify(job, "permission", "private");
  const sent: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async (_route, d) => {
        sent.push(d.text);
        return "om_card";
      },
    },
    () => {},
  );
  await worker.deliverTick(false);
  await worker.deliverTick(false);
  assert.deepEqual(sent, ["**与 Paseo 的连接中断，等待恢复**"]);
  await worker.deliverTick(true);
  assert.equal(sent[1], "private");
});

test("overlapping delivery scans cannot reuse a pending check or undo a newer input", async (t) => {
  for (const superseded of [false, true])
    await t.test(superseded ? "newer input" : "single write", async (t) => {
      const { cfg, store } = fixture(t),
        agents = new Agents();
      store.bind("team", "om_request", "agent-a");
      store.setJob("om_request", "running", "agent-a", "turn");
      store.complete(store.getJob("om_request")!, ["answer"], identity());
      let verify = 0,
        sent = 0;
      const pending = Promise.withResolvers<ReturnType<typeof identity>>();
      t.mock.method(agents, "describe", async () =>
        ++verify === 1 ? pending.promise : identity(),
      );
      const worker = new Worker(
        cfg,
        store,
        agents,
        {
          send: async () => {
            sent++;
            return "om_sent";
          },
        },
        () => {},
      );
      const first = worker.deliverTick();
      await worker.deliverTick();
      if (superseded)
        store.accept({
          routeId: "team",
          conversation: "om_request",
          senderType: "user",
          senderId: "ou_person",
          messageId: "om_next",
          text: "update",
        });
      pending.reject(Error("late timeout"));
      await first;
      assert.equal(verify, 1);
      assert.equal(sent, 0);
      const id = "result:om_request:0";
      assert.equal(store.delivery(id)?.state, superseded ? "superseded" : "queued");
      if (!superseded) {
        store.retry(id, 0, "due");
        await worker.deliverTick();
        assert.equal(store.delivery(id)?.state, "sent");
        assert.equal(sent, 1);
      }
    });
});

test("unclassified pre-submit errors back off instead of hot-looping and are logged", async (t) => {
  const { store, cfg } = fixture(t),
    agents = new Agents();
  const events: [string, Record<string, string | number> | undefined][] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    { send: async () => "om_notice" },
    (event, fields) => events.push([event, fields]),
  );
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const anchor = t.mock.method(agents, "anchor", async () => {
    throw new Error("socket hang up");
  });
  await worker.dispatchTick();
  assert.equal(anchor.mock.callCount(), 1);
  assert.equal(store.getJob("om_request")?.state, "queued");
  assert.equal(store.getJob("om_request")?.error, "waiting_transient");
  assert.equal(store.getJob("om_request")?.readyAt, now + 10000);
  const deferred = events.filter(([event]) => event === "agent_dispatch_deferred");
  assert.equal(deferred.length, 1);
  assert.match(String(deferred[0]![1]?.error), /socket hang up/);
  // Hot-loop prevention: ticks before the backoff deadline must not re-attempt.
  now += 9999;
  await worker.dispatchTick();
  await worker.dispatchTick();
  assert.equal(anchor.mock.callCount(), 1);
  // After the deadline the attempt resumes, with growing backoff.
  now += 1;
  await worker.dispatchTick();
  assert.equal(anchor.mock.callCount(), 2);
  assert.equal(store.getJob("om_request")?.readyAt, now + 30000);
  // Exhaustion ends in a recoverable failure instead of a silent infinite loop.
  for (const delay of [30000, 120000, 600000]) {
    now += delay;
    await worker.dispatchTick();
  }
  assert.equal(anchor.mock.callCount(), 5);
  assert.equal(store.getJob("om_request")?.state, "failed");
  assert.equal(store.getJob("om_request")?.error, "retry_exhausted_transient");
  assert.deepEqual(agents.sent, []);
});

test("a shared question gets one notice only when pre-submit retries run out", async (t) => {
  const { store, cfg } = fixture(t);
  const agents = new Agents();
  cfg.routes[0]!.automaticWorkspaceId = "workspace-agent-a";
  cfg.routes[0]!.agent = { kind: "per-thread", provider: "codex", modeId: "auto", cwd: "/project" };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(agents, "anchor", async () => {
    throw new Error("socket hang up");
  });
  const notices: string[] = [];
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async (_, d) => {
        notices.push(d.text);
        return "om_sent";
      },
    },
    () => {},
  );
  for (const delay of [10000, 30000, 120000, 600000]) {
    await worker.tick();
    assert.equal(notices.length, 0);
    now += delay;
  }
  await worker.tick();
  await worker.tick();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /重试已结束，问题未提交/);
  assert.deepEqual(agents.sent, []);
});

test("shared chat failures give the maintainer a request reference without forwarding internal details", async (t) => {
  for (const outcome of ["mixed", "failure", "empty", "permission", "lost"] as const) {
    const { store, cfg } = fixture(t);
    const route = cfg.routes[0]!;
    route.automaticWorkspaceId = "workspace-agent-a";
    route.agent = { kind: "per-thread", provider: "codex", modeId: "auto", cwd: "/project" };
    const agents = new Agents();
    agents.unknown = outcome === "lost";
    agents.result =
      outcome === "permission"
        ? { state: "permission" }
        : outcome === "empty"
          ? { state: "completed", text: " " }
          : {
              state: "unknown",
              code: outcome === "mixed" ? "another_prompt_joined_the_turn" : "sensitive_error",
            };
    const sent: string[] = [];
    const worker = new Worker(
      { ...cfg, englishStatus: outcome === "failure" },
      store,
      agents,
      {
        send: async (_, d) => {
          sent.push(d.text);
          return "om_notice";
        },
      },
      () => {},
    );
    for (let i = 0; i < 4; i++) await worker.tick();
    assert.deepEqual(agents.sent, ["om_request"]);
    assert.equal(sent.length, 1, outcome);
    assert.ok(sent[0]!.includes(shortId("om_request")), sent[0]);
    assert.match(sent[0]!, outcome === "failure" ? /owner/ : /维护者/);
    assert.doesNotMatch(sent[0]!, /agent-a|sensitive_error|om_request|another_prompt/);
    assert.equal(store.attention(route.id)[0]!.id, "om_request");
  }
});

test("mixed inputs get a single localizable notice without replay or forwarding", async (t) => {
  for (const englishStatus of [false, true]) {
    const { store, cfg } = fixture(t);
    const agents = new Agents();
    agents.result = { state: "unknown", code: "another_prompt_joined_the_turn" };
    const sent: string[] = [];
    const worker = new Worker(
      { ...cfg, englishStatus },
      store,
      agents,
      {
        send: async (_r, d) => {
          sent.push(d.text);
          return "om_notice";
        },
      },
      () => {},
    );
    for (let i = 0; i < 4; i++) await worker.tick();
    assert.equal(store.getJob("om_request")?.error, "another_prompt_joined_the_turn");
    assert.deepEqual(agents.sent, ["om_request"]);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, englishStatus ? /before resubmitting/ : /先不要重发/);
    assert.ok(sent[0]!.includes(shortId("om_request")));
    assert.doesNotMatch(sent[0]!, /agent-a|another_prompt_joined_the_turn/);
  }
});

test("private questions leave the original answer and control cursor intact", async (t) => {
  const { privateFollowUp } = await import("../server/service.js");
  for (const inline of [true, false])
    await t.test(inline ? "during work" : "next turn", async (t) => {
      const { cfg, store } = fixture(t);
      const route = cfg.routes[0]!;
      route.chatType = "p2p";
      const agents = new Agents();
      const replies: string[] = [];
      const worker = new Worker(
        cfg,
        store,
        agents,
        {
          send: async (_r, d) => {
            replies.push(d.replyTo + " " + d.text);
            return "om_sent" + replies.length;
          },
        },
        () => {},
      );
      await worker.tick();
      const q = {
        messageId: "om_q",
        routeId: "team",
        conversation: "om_request",
        privateReceipt: true as const,
        senderId: "ou_person",
        senderType: "user" as const,
        text: "追问：17.6 是否兼容？",
      };
      for (const text of [
        "停止",
        "先不要发布可以吗？",
        "补充：能否只做本地测试？",
        "改成 17.7",
        "17.6 是否兼容？",
      ]) {
        assert.equal(
          privateFollowUp(store, route, { ...q, text }, true).conversation,
          "om_request",
        );
      }
      assert.equal(privateFollowUp(store, { ...route, chatType: "group" }, q, true), q);
      assert.equal(
        privateFollowUp(store, route, { ...q, senderId: "other" }, true).conversation,
        "om_request",
      );
      assert.equal(privateFollowUp(store, route, q, false).replyOrigin, "om_request");
      assert.equal(
        privateFollowUp(store, route, { ...q, text: "追问：解释刚才的改动" }, true).questionFor,
        "om_request",
      );
      const split = privateFollowUp(store, route, q, true);
      assert.equal(split.questionFor, "om_request");
      assert.equal(split.replyOrigin, undefined);
      assert.equal(store.accept(split), "accepted");
      assert.equal(store.accept(split), "duplicate");
      assert.equal(store.session("team", "om_q"), "agent-a");
      assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), "om_request");
      assert.equal(store.hasPendingSuccessor(store.getJob("om_request")!), false);
      agents.access = "steer";
      await worker.tick();
      assert.deepEqual(agents.sent, ["om_request"]);
      if (inline) {
        const update = await worker.readUpdates(route, "agent-a", "om_request");
        assert.deepEqual(update.messages, []);
        assert.equal(update.sideQuestion?.text, q.text);
        assert.deepEqual(await worker.readUpdates(route, "agent-a", "om_request"), update);
        const receipt = update.sideQuestion!.answerPrefix.slice("【飞书答疑:".length, -1);
        agents.result = { state: "running", sideReply: { receipt: "wrong", text: "wrong" } };
        await worker.tick();
        assert.equal(replies.length, 0);
        agents.result = { state: "running", sideReply: { receipt, text: "side answer" } };
        await worker.tick();
        await worker.tick();
        assert.deepEqual(replies, ["om_q side answer"]);
        assert.equal(store.getJob("om_request")?.state, "running");
        assert.deepEqual(await worker.readUpdates(route, "agent-a", "om_request"), {
          messages: [],
        });
      }
      agents.access = "idle";
      agents.result = { state: "completed", text: "main result" };
      await worker.tick();
      assert.equal(store.getJob("om_request")?.state, "completed");
      if (!inline) {
        agents.result = { state: "completed", text: "side answer" };
        await worker.tick();
        await worker.tick();
      }
      assert.deepEqual(replies.sort(), ["om_q side answer", "om_request main result"]);
      assert.deepEqual(agents.sent, inline ? ["om_request"] : ["om_request", "om_q"]);
    });
});

function privateCommands(t: TestContext) {
  const { cfg, store } = fixture(t);
  store.setJob("om_request", "superseded", null, null);
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  const agents = new Agents();
  const replies = new Map<string, string>();
  const worker = new Worker(
    cfg,
    store,
    agents,
    {
      send: async (_r, d) => {
        assert.ok(d.replyTo);
        assert.deepEqual(d.mentions, []);
        assert.ok(!replies.has(d.replyTo));
        replies.set(d.replyTo, d.text);
        return "out_" + d.replyTo;
      },
    },
    () => {},
  );
  const input = (id: string, text: string): Incoming => ({
    messageId: id,
    conversation: id,
    routeId: route.id,
    senderId: "ou_person",
    senderType: "user",
    privateReceipt: true,
    text,
  });
  const add = (text: string, root?: string) => {
    const j = input(randomUUID(), text);
    if (root) j.conversation = root;
    const key = commandKey(route, j);
    assert.ok(key);
    assert.equal(store.acceptCommand(j, key), true);
    assert.equal(store.acceptCommand(j, key), false);
    return { key, j };
  };
  const ask = async (text: string, root?: string, connected = true) => {
    const { j, key } = add(text, root);
    await Promise.all([worker.deliverTick(connected), worker.deliverTick(connected)]);
    assert.equal(store.delivery(key)?.state, "sent");
    return replies.get(j.messageId)!;
  };
  const start = (id: string, text: string, agent = "agent-a") => {
    store.accept(input(id, text));
    store.bind(route.id, id, agent);
    store.setJob(id, "running", agent, "anchor");
    return store.getJob(id)!;
  };
  return { cfg, route, store, agents, worker, replies, input, add, ask, start };
}

test("owner queries are isolated from active work, input merging and the model queue", async (t) => {
  const { cfg, route, store, agents, ask, input, start } = privateCommands(t);
  const original = start("one", "check deployment");
  store.matchProgress("one", 1, "workspace-agent-a", "public step");
  const shortcuts = await ask("/help");
  assert.match(shortcuts, /\/status.*\/tasks[\s\S]*\/result[\s\S]*\/stop/);
  assert.doesNotMatch(shortcuts, /\/(ask|queue|recent|projects|workspaces|bg)\b/);
  assert.match(await ask("当前状态？", "one"), /执行中.*check deployment[\s\S]*public step/);
  const offline = await ask("/status", undefined, false);
  assert.match(offline, /连接中断/);
  assert.doesNotMatch(offline, /public step|执行中/);
  assert.deepEqual(store.getJob("one"), original);
  assert.equal(store.hasPendingSuccessor(original), false);
  assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), "one");
  assert.equal(store.outputFence("team", "one", "one", "agent-a"), undefined);
  cfg.hidePrivateProgressDetails = true;
  assert.doesNotMatch(await ask("/status"), /public step/);
  store.accept(input("two", "next task"));
  store.accept(input("three", "later task"));
  cfg.hidePrivateProgressDetails = false;
  const status = await ask("/status");
  assert.match(status, /check deployment[\s\S]*public step[\s\S]*next task[\s\S]*later task/);
  assert.doesNotMatch(status, /\/queue/);
  store.accept({ ...input("foreign", "other person's data"), senderId: "ou_else" });
  store.accept({ ...input("another", "another robot"), routeId: "elsewhere" });
  start("wrong", "wrong agent", "agent-b");
  assert.doesNotMatch(await ask("/status"), /other person|another robot|wrong agent/);
  for (const text of ["/queue", "排队列表", "／QUEUE？", "/queue 2", "/queueing", "/stauts"]) {
    assert.match(await ask(text), /不支持.*未提交.*\/help/);
  }
  const list = await ask("我的任务");
  assert.match(list, /check deployment/);
  assert.doesNotMatch(list, /other person|another robot|wrong agent|\/status|排队列表/);
  assert.equal(agents.sends, 0);
  for (const text of [
    "/stop",
    "发送 /help 给我",
    "我的任务是什么",
    "/tmp/log.txt 帮我看下",
    "/api/v1/pods",
    "https://example.com/help",
  ])
    assert.equal(commandKey(route, input("raw", text)), undefined);
  const help = input("h", "帮助");
  assert.equal(commandKey({ ...route, chatType: "group" }, help), undefined);
  assert.equal(commandKey({ ...route, userIds: ["ou_person", "ou_else"] }, help), undefined);
  assert.equal(commandKey(route, { ...help, senderType: "bot" }), undefined);
  assert.equal(commandKey(route, { ...help, mediaKind: "file" }), undefined);
  assert.equal(commandKey(route, { ...help, senderId: "ou_else" }), undefined);
});

test("DM follow-ups show the archive topic and keep request-specific result IDs after a retry", async (t) => {
  const { store, ask, input } = privateCommands(t);
  for (const id of ["root", "follow"]) {
    const job = {
      ...input(id, id === "root" ? "/task verify" : "continue"),
      conversation: "root",
      ...(id === "root" ? { newTask: true as const, detached: true as const } : {}),
    };
    store.accept(job);
    store.bind(job.routeId, "root", "agent-a");
    store.setJob(id, "running", "agent-a", "anchor");
    store.complete(store.getJob(id)!, [id + " answer"], identity());
    const part = "result:" + id + ":0";
    store.sending(part);
    store.retry(part, 0, "timeout", true);
    store.sending(part);
    store.sent(part, "om_" + id);
  }
  const list = await ask("/tasks");
  assert.ok(list.includes(shortId("root")) && list.includes(shortId("follow")), list);
  assert.equal(list.match(/verify/g)?.length, 1);
  for (const id of ["root", "follow"])
    assert.match(await ask("/result " + shortId(id)), new RegExp(id + " answer"));
});

test("only completely acknowledged owner replies can be read back, even with an older failed send", async (t) => {
  const { store, agents, ask, start } = privateCommands(t);
  const id = shortId("ok");
  store.complete(start("ok", "previous"), ["first answer", "second answer"], identity());
  store.sent("result:ok:0", "a");
  assert.doesNotMatch(await ask("/result"), /first answer|second answer/);
  store.sent("result:ok:1", "b");
  assert.match(await ask("最近结果"), new RegExp("first answer[\\s\\S]*/result " + id + " 2"));
  assert.match(await ask("/result " + id + " 2"), /second answer/);
  assert.match(await ask("/result #bad"), /用法/);
  start("lost", "mixed messages");
  store.setJob("lost", "unknown", "agent-a", "anchor", "another_prompt_joined_the_turn");
  assert.match(await ask("/result"), /未确认.*Paseo/);
  assert.doesNotMatch(await ask("/result " + shortId("lost")), /first answer|second answer/);
  store.complete(start("broken", "partial"), ["private", "unfinished"], identity());
  store.sent("result:broken:0", "c");
  store.deliveryFailed("result:broken:1", "unknown", "lost_ack");
  assert.doesNotMatch(await ask("/result"), /private|unfinished|first answer/);
  assert.match(await ask("/result " + id), /first answer/);
  agents.describe = async () => ({ ...identity(), workspaceId: "moved" });
  assert.doesNotMatch(await ask("/result " + id), /first answer/);
  assert.equal(store.deliveryBlocked("team"), true);
  assert.equal(agents.sends, 0);
});

test("a command cannot follow a changed destination or replay an uncertain send", async (t) => {
  const { route, worker, store, add, replies } = privateCommands(t);
  const first = add("/tasks");
  route.chatId = "oc_changed";
  await worker.deliverTick();
  assert.equal(store.delivery(first.key)?.state, "failed");
  const second = add("/status");
  store.sending(second.key);
  store.retry(second.key, 0, "lost_ack", true);
  await worker.deliverTick();
  assert.equal(store.delivery(second.key)?.state, "unknown");
  assert.equal(replies.size, 0);
  assert.equal(store.deliveryBlocked("team"), false);
  assert.equal(store.pendingDeliveries("team"), 0);
});

test("command reply quotes the query in ordinary chat and escapes mention markup", async (t) => {
  const { cfg, store, route, agents, add, start } = privateCommands(t);
  store.complete(start("base", "private task"), ['<at user_id="all"></at>'], identity());
  store.sent("result:base:0", "sent");
  const { j, key } = add("/result", "base");
  const transport = new Feishu(cfg, "unused", () => {}, store);
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: {
      items: [
        {
          message_id: j.messageId,
          root_id: "base",
          chat_id: route.chatId,
        },
      ],
    },
  }));
  const writes: Array<{
    path: { message_id: string };
    data: { reply_in_thread: boolean; msg_type: string; content: string };
  }> = [];
  t.mock.method(transport.client.im.v1.message, "reply", async (req: unknown) => {
    writes.push(req as (typeof writes)[number]);
    return { code: 0, data: { message_id: "om_receipt", chat_id: route.chatId } };
  });
  await new Worker(cfg, store, agents, transport, () => {}).deliverTick();
  assert.equal(store.delivery(key)?.state, "sent");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path.message_id, j.messageId);
  assert.equal(writes[0].data.reply_in_thread, false);
  assert.equal(writes[0].data.msg_type, "text");
  assert.match(writes[0].data.content, /&lt;at/);
});

function queryFlow(t: TestContext, failure?: "lost" | "rejected") {
  const f = privateCommands(t);
  const { cfg, store, agents, route } = f;
  const transport = new Feishu(cfg, "unused", () => {}, store);
  const api = transport.client.im.v1.message;
  const sends: Array<{ msg_type: string; content: string; reply_in_thread?: boolean }> = [];
  const patches: string[] = [];
  t.mock.method(api, "get", async ({ path }) => ({
    code: 0,
    data: { items: [{ message_id: path.message_id, chat_id: route.chatId }] },
  }));
  t.mock.method(api, "reply", async ({ data }) => {
    sends.push(data);
    if (sends.length === 1 && failure === "rejected") return { code: 230099 };
    if (failure === "lost") throw new Error("timeout");
    return { code: 0, data: { message_id: "om_sent_" + sends.length, chat_id: route.chatId } };
  });
  t.mock.method(api, "patch", async ({ path, data }) => {
    assert.equal(path.message_id, "om_sent_1");
    patches.push(data.content);
    return { code: 0 };
  });
  const pending: Promise<void>[] = [];
  const worker = new Worker(cfg, store, agents, transport, () => {});
  const cards = new CommandCards(
    cfg,
    store,
    (route, j, name, page) => worker.command(route, j, true, name, page),
    (id, content) => transport.updateQuery(id, content),
    (route, j, target) => worker.requestCardStop(route, j, target),
    (p) => pending.push(p),
  );
  function event(op: string, page?: number) {
    const content = patches.at(-1) ?? sends[0]!.content;
    const columns = JSON.parse(content).body.elements.flatMap(
      (e: { columns?: unknown[] }) => e.columns ?? [],
    );
    const values = columns.map(
      (c: { elements: Array<{ behaviors: Array<{ value: Record<string, unknown> }> }> }) =>
        c.elements[0]!.behaviors[0]!.value,
    );
    const value = values.find(
      (v: Record<string, unknown>) => v.op === op && (page === undefined || v.page === page),
    );
    assert.ok(value, "expected " + op);
    return {
      app_id: cfg.feishu.appId,
      tenant_key: cfg.feishu.tenantKey,
      operator: { open_id: "ou_person", tenant_key: cfg.feishu.tenantKey },
      context: { open_chat_id: route.chatId, open_message_id: "om_sent_1" },
      action: { tag: "button", value },
    };
  }
  async function click(e: ReturnType<typeof event>) {
    const response = cards.click(e);
    await Promise.all(pending.splice(0));
    return response?.toast.content;
  }
  return { ...f, worker, sends, patches, event, click };
}

test("the owner navigates and refreshes one private command card without prompting", async (t) => {
  const { store, worker, agents, add, sends, patches, input, event, click } = queryFlow(t);
  for (let i = 1; i <= 6; i++) store.accept(input("task" + i, "queued " + i));
  add("/help");
  await worker.deliverTick();
  assert.equal(sends[0]?.msg_type, "interactive");
  assert.equal(sends[0]?.reply_in_thread, false);
  assert.doesNotMatch(sends[0]!.content, /\/queue|排队列表/);
  const tasks = event("tasks");
  assert.equal(
    await click({
      ...tasks,
      action: { ...tasks.action, value: { ...tasks.action.value, op: "queue" } },
    }),
    undefined,
  );
  for (const bad of [
    { ...tasks, app_id: "wrong" },
    { ...tasks, tenant_key: "other" },
    { ...tasks, operator: { ...tasks.operator, open_id: "other" } },
    { ...tasks, operator: { ...tasks.operator, tenant_key: "other" } },
    { ...tasks, context: { ...tasks.context, open_chat_id: "wrong" } },
    { ...tasks, context: { ...tasks.context, open_message_id: "om_copy" } },
  ])
    assert.match((await click(bad))!, /失效/);
  assert.equal(patches.length, 0);
  await click(tasks);
  assert.match(patches.at(-1)!, /1\/2/);
  assert.match(patches.at(-1)!, /queued 6/);
  await click(event("status"));
  assert.match(patches.at(-1)!, /queued 1/);
  assert.doesNotMatch(patches.at(-1)!, /queued 6/);
  await click(event("status", 1));
  assert.match(patches.at(-1)!, /2\/2/);
  assert.match(patches.at(-1)!, /queued 6/);
  store.setJob("task6", "failed", null, null);
  await click(event("status", 1));
  assert.match(patches.at(-1)!, /queued 1/);
  assert.doesNotMatch(patches.at(-1)!, /queued 6/);
  assert.equal(sends.length, 1);
  assert.equal(agents.sends, 0);
});

test("a repeated result callback posts just one verified native reply", async (t) => {
  const { store, worker, start, add, sends, event, click } = queryFlow(t);
  store.complete(start("base", "summarize"), ["**confirmed**"], identity());
  store.sent("result:base:0", "om_base");
  add("/help");
  await worker.deliverTick();
  const result = event("result");
  await click(result);
  await click(result);
  await worker.deliverTick();
  assert.deepEqual(
    sends.map((d) => d.msg_type),
    ["interactive", "post"],
  );
  assert.match(sends[1]!.content, /confirmed/);
  assert.equal(sends[1]!.reply_in_thread, false);
});

test("stop buttons need fresh owner confirmation for the exact turn; only the stop cursor advances", async (t) => {
  for (const when of ["cancel", "expired", "changed", "success"]) {
    await t.test(when, async (t) => {
      const { store, worker, route, agents, start, add, patches, event, click } = queryFlow(t);
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const original = start("om_active", "active work");
      store.setJob(
        original.messageId,
        "running",
        "agent-a",
        await agents.anchor("agent-a", original.messageId),
      );
      agents.access = "steer";
      add("/status");
      await worker.deliverTick();
      const stop = event("stop");
      await click(stop);
      assert.match(patches.at(-1)!, /确认停止/);
      assert.equal(store.pendingInputs(original).length, 0);
      const confirm = event("confirm");
      if (when === "cancel") await click(event("status"));
      if (when === "expired") now += 60001;
      if (when === "changed")
        store.setJob(original.messageId, "running", "agent-a", "different-turn");
      const answer = await click(confirm);
      if (when !== "success") {
        assert.match(answer!, /失效/);
        assert.equal(store.pendingInputs(original).length, 0);
        return;
      }
      assert.match(answer!, /已请求停止/);
      assert.match((await click(confirm))!, /失效/);
      assert.equal(store.pendingInputs(original).length, 1);
      await click(event("status"));
      assert.match(patches.at(-1)!, /已请求停止/);
      assert.doesNotMatch(patches.at(-1)!, /"op":"stop"/);
      const updates = await worker.readUpdates(route, "agent-a", original.messageId);
      assert.equal(updates.messages[0]?.stop, true);
      assert.equal(updates.messages.length, 1);
      assert.equal(agents.sends, 0);
      const cursor = updates.messages[0]!.messageId;
      await click(event("status"));
      assert.match(patches.at(-1)!, /已请求停止/);
      assert.doesNotMatch(patches.at(-1)!, /暂无任务|card-stop:/);
      agents.result = { state: "completed", text: "not forwarded" };
      await worker.dispatchTick();
      assert.equal(store.delivery("stopped:" + cursor)?.replyTo, "om_active");
      assert.ok(!store.pendingFeedback().some((r) => r.id === cursor));
    });
  }
});

test("a rejected command card falls back to text once; an ambiguous write stays unconfirmed", async (t) => {
  for (const failure of ["rejected", "lost"] as const) {
    const { add, worker, sends, store } = queryFlow(t, failure);
    const { key } = add("/help");
    await worker.deliverTick();
    await worker.deliverTick();
    if (failure === "lost") {
      assert.deepEqual(
        sends.map((s) => s.msg_type),
        ["interactive"],
      );
      assert.equal(store.delivery(key)?.state, "unknown");
    } else {
      assert.deepEqual(
        sends.map((s) => s.msg_type),
        ["interactive", "text"],
      );
      assert.equal(store.delivery(key)?.resultFormat, "text");
      assert.equal(store.delivery(key)?.state, "sent");
      assert.match(sends[1]!.content, /\/tasks/);
    }
    assert.equal(store.deliveryBlocked("team"), false);
  }
});

test("a private multipart task only settles after all the separate native replies arrive", async (t) => {
  const { store, worker, start, cfg, sends } = queryFlow(t);
  const job = start("om_input", "hello");
  store.notify(job, "progress:live", "working");
  store.sent("progress:live:om_input", "om_progress");
  store.complete(job, ["first", "second"], identity());
  const updates: string[] = [];
  const feedback = new TaskFeedback(
    cfg,
    store,
    {
      react: async () => "reaction",
      removeReaction: async () => {},
      updateProgress: async (card, content) => {
        assert.equal(card, "om_progress");
        updates.push(content);
      },
    },
    () => {},
  );
  await worker.deliverTick();
  await feedback.tick();
  assert.equal(sends.length, 1);
  assert.equal(
    updates.some((s) => s.includes("已完成")),
    false,
  );
  await worker.deliverTick();
  await feedback.tick();
  assert.deepEqual(
    sends.map((s) => s.msg_type),
    ["post", "post"],
  );
  assert.match(updates.at(-1)!, /已完成/);
  assert.doesNotMatch(updates.join(""), /first|second/);
  const simple = start("om_next", "ok?");
  store.complete(simple, ["收到"], identity());
  await worker.deliverTick();
  assert.equal(sends.at(-1)?.msg_type, "text");
});

test("later group mentions run and deliver after a broken multipart answer", async (t) => {
  for (const state of ["unknown", "failed"] as const)
    await t.test(state, async (t) => {
      const { store, cfg } = fixture(t);
      const route = cfg.routes[0]!;
      route.automaticWorkspaceId = "workspace-agent-a";
      route.agent = { kind: "per-thread", provider: "codex", modeId: "auto", cwd: cfg.stateDir };
      store.setJob("om_request", "completed", "agent-a", "anchor");
      const question = (messageId: string): Incoming => ({
        routeId: "team",
        messageId,
        senderId: "ou_person",
        senderType: "user",
        text: "hello",
        conversation: "group-chat",
      });
      store.accept(question("om_first"));
      store.bind("team", "group-chat", "agent-a");
      store.setJob("om_first", "running", "agent-a", "anchor");
      store.complete(store.getJob("om_first")!, ["one", "two"], identity());
      const head = "result:om_first:0";
      store.sending(head);
      store.deliveryFailed(head, state, "simulated");
      store.accept(question("om_second"));
      const agents = new Agents();
      agents.result = { state: "completed", text: "next answer" };
      const sent: string[] = [];
      const worker = new Worker(
        cfg,
        store,
        agents,
        {
          send: async (_route, d) => {
            sent.push(d.id);
            return "om_ack";
          },
        },
        () => {},
      );
      for (let i = 0; i < 4; i++) await worker.tick();
      assert.deepEqual(agents.sent, ["om_second"]);
      assert.deepEqual(sent, ["result:om_second:0"]);
      assert.equal(store.resultState("om_second"), "sent");
      assert.equal(store.delivery(head)?.state, state);
      assert.equal(store.delivery("result:om_first:1")?.state, "superseded");
      assert.equal(store.pendingDeliveries("team"), 0);
    });
});

test("a follow-up during archive waits for the host and stays in its original topic", async (t) => {
  const { store, cfg } = fixture(t);
  const route = cfg.routes[0]!;
  route.automaticWorkspaceId = "workspace-agent-a";
  route.agent = { kind: "per-thread", provider: "codex", modeId: "auto", cwd: cfg.stateDir };
  store.setJob("om_request", "completed", "agent-a", "anchor");
  const root: Incoming = {
    messageId: "om_bg",
    routeId: route.id,
    senderType: "user",
    senderId: "ou_person",
    conversation: "om_bg",
    newTask: true,
    detached: true,
    text: "/task review",
  };
  store.accept(root);
  store.bind(route.id, "om_bg", "agent-a");
  store.setJob("om_bg", "completed", "agent-a", "anchor");
  store.accept({
    messageId: "om_follow",
    routeId: route.id,
    senderType: "user",
    senderId: "ou_person",
    conversation: "om_bg",
    text: "more",
  });
  const agents = new Agents();
  let busy = true;
  Object.assign(agents, { archiving: (id: string) => busy && id === "agent-a" });
  const worker = new Worker(cfg, store, agents, { send: async () => "om_ack" }, () => {});
  await worker.dispatchTick();
  assert.equal(store.getJob("om_follow")?.state, "queued");
  assert.deepEqual(agents.sent, []);
  busy = false;
  await worker.dispatchTick();
  assert.deepEqual(agents.sent, ["om_follow"]);
  assert.equal(store.getJob("om_follow")?.agentId, "agent-a");
});
