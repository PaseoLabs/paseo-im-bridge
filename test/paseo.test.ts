import { configSchema } from "../server/config.js";
import { Worker } from "../server/worker.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paseo } from "../server/paseo.js";
import { Store } from "../server/store.js";
import { TurnAccessChanged, type TimelineEvidence, type TurnAnchor } from "../server/timeline.js";
import { config, identity } from "./helpers.js";
import { DestinationUnavailableError } from "../server/source.js";

function history(text: string) {
  const entries: TimelineEvidence["entries"] = [
    {
      provider: "codex",
      item: { type: "user_message", text: "request", clientMessageId: "om_request" },
      turnId: "turn-a",
      timestamp: "2026-10-24T00:00:00Z",
      seqStart: 11,
      seqEnd: 11,
      sourceSeqRanges: [{ startSeq: 11, endSeq: 11 }],
      collapsed: [],
    },
    {
      provider: "codex",
      item: { type: "assistant_message", text },
      turnId: "turn-a",
      timestamp: "2026-10-24T00:00:01Z",
      seqStart: 12,
      seqEnd: 12,
      sourceSeqRanges: [{ startSeq: 12, endSeq: 12 }],
      collapsed: [],
    },
  ];
  return {
    agentId: "agent-a",
    epoch: "epoch-a",
    reset: false,
    staleCursor: false,
    gap: false,
    hasNewer: false,
    hasOlder: false,
    window: { minSeq: 1, maxSeq: 12, nextSeq: 13 },
    entries,
    agent: {
      id: "agent-a",
      status: "running",
      activeTurn: { turnId: "turn-a" },
      pendingPermissions: [] as unknown[],
      capabilities: { supportsToolInvocations: true, supportsMcpServers: true },
    },
  };
}

test("completion received during history fetch cannot promote interim text to the final answer", async (t) => {
  for (const snapshot of ["interim", "absent", "blank"] as const)
    for (const finalReadFails of [false, true]) {
      await t.test(
        `${snapshot}: ${finalReadFails ? "post-terminal read failure" : "post-terminal final history"}`,
        async (t) => {
          const dir = mkdtempSync(join(tmpdir(), "feishu-paseo-"));
          const store = new Store(dir, "test");
          t.after(() => {
            store.close();
            rmSync(dir, { recursive: true, force: true });
          });
          const adapter = new Paseo(config(dir), store, () => {});
          let first = true;
          // Replace only the transport. Exercise the real adapter and durable terminal lookup.
          Reflect.set(adapter, "client", {
            isConnected: true,
            getLastServerInfoMessage: () => ({ serverId: "server-a" }),
            subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
            fetchAgentTimeline: async () => {
              if (first) {
                first = false;
                const capturedBeforeCompletion = history(
                  snapshot === "blank" ? "" : "interim progress, not the answer",
                );
                if (snapshot === "absent") capturedBeforeCompletion.entries.pop();
                // A later stream frame is persisted before the waiting RPC continuation resumes.
                store.recordTerminal("agent-a", "turn-a", "completed");
                return capturedBeforeCompletion;
              }
              if (finalReadFails) throw new Error("history temporarily unavailable");
              return history("actual completed answer");
            },
          });
          const anchor = JSON.stringify({
            agentId: "agent-a",
            messageId: "om_request",
            epoch: "epoch-a",
            seq: 10,
            since: Date.now(),
          });
          if (finalReadFails)
            await assert.rejects(
              adapter.observe("agent-a", anchor),
              /history temporarily unavailable/,
            );
          else
            assert.deepEqual(await adapter.observe("agent-a", anchor), {
              state: "completed",
              text: "actual completed answer",
            });
        },
      );
    }
});

test("registered sender reply never falls back or recreates an unavailable original Agent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-target-")),
    store = new Store(dir, "test"),
    cfg = config(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  cfg.routes[0]!.senders.push({ agentId: "agent-b", tokenEnv: "TOKEN_B" });
  const adapter = new Paseo(cfg, store, () => {}),
    fetched: string[] = [],
    loaded: string[] = [];
  let unavailable = false,
    creates = 0;
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchAgent: async (id: string) => {
      fetched.push(id);
      return unavailable ? null : { agent: { id, archivedAt: null, labels: {} } };
    },
    fetchAgentTimeline: async (id: string) => {
      loaded.push(id);
      return {};
    },
    createAgent: async () => {
      creates++;
      throw new Error("must not create replacement");
    },
  });
  assert.equal(await adapter.ensure(cfg.routes[0]!, "om_from_b", "agent-b"), "agent-b");
  assert.deepEqual(fetched, ["agent-b"]);
  assert.deepEqual(loaded, ["agent-b"]);
  unavailable = true;
  for (const kind of ["existing", "per-thread"] as const) {
    if (kind === "per-thread")
      cfg.routes[0]!.agent = { kind, provider: "codex", cwd: "/tmp", modeId: "auto" };
    await assert.rejects(
      adapter.ensure(cfg.routes[0]!, "om_from_b", "agent-b"),
      (error) => error instanceof DestinationUnavailableError && error.code === "agent_unavailable",
    );
  }
  await assert.rejects(
    adapter.ensure(cfg.routes[0]!, "om_from_b", "unregistered"),
    (error) =>
      error instanceof DestinationUnavailableError && error.code === "agent_not_authorized",
  );
  assert.equal(creates, 0);
  assert.deepEqual(loaded, ["agent-b"]);
  assert.equal(fetched.includes("agent-a"), false);
});

test("source identity uses exact live daemon Agent and workspace, rejecting archived or missing metadata", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-identity-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {});
  const actor = identity("agent-b");
  const agent = {
    id: actor.agentId,
    title: actor.agentName,
    workspaceId: actor.workspaceId,
    archivedAt: null as string | null,
  };
  const workspace = {
    id: actor.workspaceId,
    title: actor.workspaceName,
    name: "fallback",
    archivingAt: null as string | null,
  };
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchAgent: async () => ({ agent }),
    fetchWorkspaces: async () => ({
      entries: [{ ...workspace, id: `${workspace.id}-other` }, workspace],
    }),
  });
  assert.deepEqual(await adapter.describe("agent-b"), actor);
  agent.archivedAt = "2026-01-01";
  await assert.rejects(adapter.describe("agent-b"), DestinationUnavailableError);
  agent.archivedAt = null;
  workspace.archivingAt = "2026-01-01";
  await assert.rejects(adapter.describe("agent-b"), DestinationUnavailableError);
  workspace.archivingAt = null;
  workspace.id = "another-workspace";
  await assert.rejects(adapter.describe("agent-b"), DestinationUnavailableError);
});

test("workspace attribution follows pagination and requires an exact ID even if filtering is not applied", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-workspaces-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {}),
    actor = identity();
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchAgent: async () => ({
      agent: {
        id: actor.agentId,
        title: actor.agentName,
        workspaceId: actor.workspaceId,
        archivedAt: null,
      },
    }),
    fetchWorkspaces: async (options: { page: { cursor?: string } }) =>
      options.page.cursor === "next"
        ? {
            entries: [
              {
                id: actor.workspaceId,
                title: actor.workspaceName,
                name: "fallback",
                archivingAt: null,
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          }
        : {
            entries: [{ id: "another", name: "wrong", archivingAt: null }],
            pageInfo: { hasMore: true, nextCursor: "next" },
          },
  });
  assert.deepEqual(await adapter.describe(actor.agentId), actor);
});

test("a PR workspace uses the matched project, deterministic IDs and its returned worktree path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-pr-")),
    store = new Store(dir, "test"),
    cfg = config(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const route = cfg.routes[0]!;
  const project = { name: "product", projectId: "prj_product", repository: "example/product" };
  route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
  const adapter = new Paseo(cfg, store, () => {});
  let workspaceId = "",
    created = 0,
    agent: Record<string, unknown> | undefined;
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchAgent: async () => (agent ? { agent } : null),
    createWorkspace: async (input: { workspaceId: string; source: object }) => {
      created++;
      workspaceId = input.workspaceId;
      assert.deepEqual(input.source, {
        kind: "worktree",
        projectId: "prj_product",
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number: 72 },
      });
      return {
        workspace: {
          id: workspaceId,
          projectId: project.projectId,
          workspaceDirectory: "/host/worktree",
        },
      };
    },
    createAgent: async (input: {
      agentId: string;
      workspaceId: string;
      cwd: string;
      labels: object;
    }) => {
      assert.equal(input.cwd, "/host/worktree");
      assert.equal(input.workspaceId, workspaceId);
      agent = { id: input.agentId, workspaceId, labels: input.labels };
      return agent;
    },
  });
  const target = { project, pr: 72 };
  const id = await adapter.ensure(route, "topic", undefined, target);
  assert.equal(await adapter.ensure(route, "topic", undefined, target), id);
  assert.equal(await adapter.ensure(route, "topic", id, target), id);
  assert.equal(created, 1);
});

test("operator recovery keeps the topic but does not reuse its failed daemon receipt or replay ambiguous sends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-recover-")),
    store = new Store(dir, "test"),
    cfg = config(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const route = cfg.routes[0]!,
    project = { name: "api", projectId: "prj_api", repository: "example/api" },
    target = { project, pr: 7 };
  route.tasks = { provider: "codex", modeId: "auto", projects: [project] };
  store.accept(
    {
      messageId: "root",
      conversation: "root",
      routeId: route.id,
      senderId: "ou_person",
      senderType: "user",
      text: "design",
    },
    false,
    true,
  );
  store.chooseProject(store.getJob("root")!, target);
  const attempts: Array<{ workspaceId: string; idempotencyKey: string }> = [];
  let failed = true;
  const adapter = new Paseo(cfg, store, () => {});
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchAgent: async () => null,
    createWorkspace: async (input: (typeof attempts)[number]) => {
      attempts.push(input);
      return failed
        ? { error: "forge failed" }
        : {
            workspace: {
              id: input.workspaceId,
              projectId: project.projectId,
              workspaceDirectory: dir,
            },
          };
    },
    createAgent: async (input: { agentId: string; workspaceId: string; labels: object }) => ({
      ...input,
      id: input.agentId,
    }),
  });
  await assert.rejects(adapter.ensure(route, "root", undefined, target), /workspace_create_failed/);
  store.setJob("root", "unknown", "agent", "anchor", "dispatch_ack_unknown");
  assert.equal(store.retryWorkspace("root"), false);
  store.setJob("root", "failed", null, null, "workspace_create_failed");
  assert.equal(store.retryWorkspace("root"), true);
  assert.equal(store.retryWorkspace("root"), false);
  failed = false;
  await adapter.ensure(route, "root", undefined, target);
  assert.notEqual(attempts[0]!.workspaceId, attempts[1]!.workspaceId);
  assert.notEqual(attempts[0]!.idempotencyKey, attempts[1]!.idempotencyKey);
  assert.equal(store.getJob("root")?.state, "queued");
});

test("cooperative access requires a live exclusively owned turn and a capable provider; never replaces on refusal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-access-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {});
  const page = history("work"),
    owner = JSON.stringify({
      agentId: "agent-a",
      messageId: "om_request",
      seq: 10,
      epoch: "epoch-a",
      since: Date.now(),
      idleBoundary: true,
    });
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({
      serverId: "server-a",
      features: { nonAgentMessageQueue: true },
    }),
    fetchAgent: async () => ({ agent: page.agent }),
    fetchAgentTimeline: async () => page,
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    sendAgentMessage: () => assert.fail("must not use steer-or-replace"),
    cancelAgent: () => assert.fail("unguarded stop"),
  });
  assert.equal(await adapter.turnAccess("agent-a", null), "wait");
  assert.equal(await adapter.turnAccess("agent-a", owner), "steer");
  const claimed = JSON.parse(
    (await adapter.correctionAnchor("agent-a", "om_new", owner))!,
  ) as TurnAnchor;
  assert.equal(claimed.cooperative?.rootId, "om_request");
  assert.equal(claimed.cooperative?.afterSeq, 12);
  assert.equal(await adapter.correctionAnchor("agent-a", "om_next", JSON.stringify(claimed)), null);
  page.entries.push({
    ...page.entries[1]!,
    seqStart: 13,
    seqEnd: 13,
    item: {
      type: "tool_call",
      name: "paseo.feishu_check_updates",
      callId: "check",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                receipt: claimed.cooperative!.receipt,
                messages: [{ messageId: "om_new" }],
              }),
            },
          ],
        },
      },
    },
  });
  page.window = { minSeq: 1, maxSeq: 13, nextSeq: 14 };
  const next = JSON.parse(
    (await adapter.correctionAnchor("agent-a", "om_next", JSON.stringify(claimed)))!,
  ) as TurnAnchor;
  assert.equal(next.cooperative?.rootId, "om_request");
  assert.equal(next.cooperative?.turnId, "turn-a");
  assert.equal(next.cooperative?.afterSeq, 13);
  assert.notEqual(next.cooperative?.receipt, claimed.cooperative?.receipt);
  page.agent.pendingPermissions.push({});
  assert.equal(await adapter.turnAccess("agent-a", owner), "permission");
  assert.equal(await adapter.correctionAnchor("agent-a", "om_new", owner), null);
  page.agent.pendingPermissions.pop();
  page.agent.capabilities.supportsMcpServers = false;
  assert.equal(await adapter.turnAccess("agent-a", owner), "wait");
  await assert.rejects(adapter.send("agent-a", "om_new", "work"), TurnAccessChanged);
  page.agent.capabilities.supportsMcpServers = true;
  page.agent.activeTurn.turnId = "different";
  assert.equal(await adapter.turnAccess("agent-a", owner), "wait");
  page.agent.activeTurn.turnId = "turn-a";
  page.entries.push({
    ...page.entries[0]!,
    item: { type: "user_message", text: "joined", clientMessageId: "not-from-this-topic" },
  });
  assert.equal(await adapter.turnAccess("agent-a", owner), "wait");
  assert.equal(await adapter.correctionAnchor("agent-a", "om_new", owner), null);
});

test("idle admissions use the host user queue even if another turn races; old hosts never fall back to interrupt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-queue-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {});
  let supported = false,
    sends = 0;
  const page = history("");
  page.entries.length = 0;
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({
      serverId: "server-a",
      features: { nonAgentMessageQueue: supported, agentMessageQueue: supported },
    }),
    fetchAgent: async () => ({
      agent: { id: "agent-a", status: "idle", activeTurn: null, pendingPermissions: [] },
    }),
    sendAgentMessage: async (agentId: string, text: string, options: unknown) => {
      sends++;
      assert.equal(agentId, "agent-a");
      assert.equal(text, "work");
      assert.deepEqual(options, { messageId: "om_request", activeTurnBehavior: "queue" });
      return { deliveryStatus: "queued", messageId: "om_request" };
    },
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    fetchAgentTimeline: async () => page,
    listAgentQueue: async () => ({ held: false, items: sends ? [{ id: "om_request" }] : [] }),
  });
  await assert.rejects(adapter.send("agent-a", "om_request", "work"), TurnAccessChanged);
  assert.equal(sends, 0);
  supported = true;
  assert.equal(await adapter.send("agent-a", "om_request", "work"), "queued");
  assert.equal(sends, 1);
  assert.equal(await adapter.turnAccess("agent-a", null), "wait");
  const oldAnchor = JSON.stringify({
    agentId: "agent-a",
    messageId: "om_request",
    epoch: "epoch-a",
    seq: 10,
    since: 0,
  });
  assert.deepEqual(await adapter.observe("agent-a", oldAnchor), { state: "running" });
});

test("live tool activity follows only the verified prompt and starts over after a delivered correction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-activity-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {});
  const page = history("private");
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    fetchAgentTimeline: async () => page,
  });
  const base = {
    routeId: "team",
    conversation: "om_request",
    senderType: "user" as const,
    senderId: "ou_person",
    privateReceipt: true as const,
    text: "question",
  };
  const anchor = {
    agentId: "agent-a",
    messageId: "om_request",
    epoch: "epoch-a",
    seq: 10,
    since: 0,
  };
  const add = (seq: number, name: string, output: unknown = null) =>
    page.entries.push({
      ...page.entries[0]!,
      seqStart: seq,
      seqEnd: seq,
      item: {
        type: "tool_call",
        name,
        callId: String(seq),
        status: "completed",
        error: null,
        detail: { type: "unknown", input: "secret", output },
      },
    });
  store.accept({ ...base, messageId: "om_request" });
  add(13, "web_search");
  add(14, "web_search");
  await adapter.observe("agent-a", JSON.stringify(anchor));
  assert.equal(store.pendingFeedback()[0]?.activity, "查资料 ×2");
  store.accept({ ...base, messageId: "om_new" });
  const receipt = "a7c20dbf-1a74-4e8f-b1ac-3c5e2b50ffa7";
  const correction = JSON.stringify({
    ...anchor,
    messageId: "om_new",
    cooperative: { rootId: "om_request", turnId: "turn-a", afterSeq: 14, receipt },
  });
  add(15, "shell");
  await adapter.observe("agent-a", correction);
  assert.equal(store.pendingFeedback()[1]?.activity, null);
  add(16, "paseo.feishu_check_updates", { receipt, messages: [{ messageId: "om_new" }] });
  add(17, "apply_patch");
  await adapter.observe("agent-a", correction);
  assert.equal(store.pendingFeedback()[1]?.activity, "修改文件");
  assert.equal(store.pendingFeedback()[0]?.activity, "查资料 ×2");
});

test("a failed or released timeline subscription is replaced without replaying the turn", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-resubscribe-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new Paseo(config(dir), store, () => {});
  const listeners: Array<(event: unknown) => void> = [];
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: (_id: string, listener: (event: unknown) => void) => {
      listeners.push(listener);
      return {
        ready: listeners.length === 1 ? Promise.reject(Error("timeout")) : Promise.resolve(),
        release: async () => {},
      };
    },
    fetchAgentTimeline: async () => history("interim"),
  });
  const observe = () =>
    adapter.observe(
      "agent-a",
      JSON.stringify({
        agentId: "agent-a",
        messageId: "om_request",
        epoch: "epoch-a",
        seq: 10,
        since: 0,
      }),
    );
  await assert.rejects(observe(), /timeout/);
  await observe();
  await observe();
  assert.equal(listeners.length, 2);
  const error = { type: "agent.timeline.error", payload: { agentId: "agent-a", error: "closed" } };
  listeners[1]!(error);
  await observe();
  listeners[1]!(error);
  await observe();
  assert.equal(listeners.length, 3);
});

function timelineFixture(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-events-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const logs: string[] = [];
  const port = new Paseo(config(dir), store, (code) => logs.push(code));
  const released: string[] = [];
  const listeners: Array<(type: string) => void> = [];
  Reflect.set(port, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: (agentId: string, listener: (message: unknown) => void) => {
      listeners.push((type) =>
        listener({ type: "agent_stream", payload: { agentId, event: { type, turnId: "turn-a" } } }),
      );
      return {
        ready: Promise.resolve(),
        release: async () => {
          released.push(agentId);
        },
      };
    },
    fetchAgentTimeline: async (id: string) => {
      const page = history("confirmed " + id);
      return { ...page, agentId: id, agent: { ...page.agent, id } };
    },
    close: async () => {},
  });
  const observe = (agentId: string) =>
    port.observe(
      agentId,
      JSON.stringify({
        agentId,
        messageId: "om_request",
        epoch: "epoch-a",
        seq: 10,
        since: Date.now(),
      }),
    );
  return { store, port, listeners, logs, observe, released };
}

test("failed terminal persistence affects only the corresponding turn and never authorizes a stale success", async (t) => {
  const f = timelineFixture(t);
  await Promise.all([f.observe("agent-a"), f.observe("agent-b")]);
  const original = f.store.recordTerminal.bind(f.store);
  original("agent-a", "turn-a", "completed");
  t.mock.method(f.store, "recordTerminal", (...args: Parameters<Store["recordTerminal"]>) => {
    if (args[0] === "agent-a") throw Error("simulated write failure");
    original(...args);
  });
  f.listeners[0]!("turn_failed");
  f.listeners[1]!("turn_completed");
  assert.equal(f.port.capabilities().connected, true);
  assert.deepEqual(f.logs, ["paseo_terminal_persistence_failed"]);
  assert.deepEqual(await f.observe("agent-a"), {
    state: "unknown",
    code: "terminal_persistence_failed",
  });
  assert.deepEqual(await f.observe("agent-b"), { state: "completed", text: "confirmed agent-b" });
  t.mock.restoreAll();
  assert.deepEqual(await f.observe("agent-a"), {
    state: "unknown",
    code: "conflicting_terminal_events",
  });
});

test("a transient terminal write is retried before publishing a verified response", async (t) => {
  const f = timelineFixture(t);
  await f.observe("agent-a");
  t.mock.method(
    f.store,
    "recordTerminal",
    () => {
      throw Error("temporary");
    },
    { times: 1 },
  );
  f.listeners[0]!("turn_completed");
  assert.equal(f.store.terminal("agent-a", "turn-a"), undefined);
  assert.deepEqual(await f.observe("agent-a"), { state: "completed", text: "confirmed agent-a" });
  assert.equal(f.store.terminal("agent-a", "turn-a"), "completed");
});

test("idle subscriptions release once, active agents stay subscribed, and stale callbacks are ignored", async (t) => {
  const f = timelineFixture(t);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  await Promise.all([f.observe("agent-a"), f.observe("agent-b")]);
  now += 59000;
  f.port.releaseIdle(() => false);
  assert.deepEqual(f.released, []);
  now += 1001;
  f.port.releaseIdle((id) => id === "agent-b");
  f.port.releaseIdle((id) => id === "agent-b");
  assert.deepEqual(f.released, ["agent-a"]);
  await f.observe("agent-b");
  await f.observe("agent-a");
  assert.equal(f.listeners.length, 3);
  f.listeners[0]!("turn_failed");
  assert.equal(f.store.terminal("agent-a", "turn-a"), undefined);
  f.listeners[2]!("turn_completed");
  assert.deepEqual(await f.observe("agent-a"), { state: "completed", text: "confirmed agent-a" });
  await f.port.close();
  f.listeners[1]!("turn_canceled");
  assert.equal(f.store.terminal("agent-b", "turn-a"), undefined);
});

test("only explicitly listed private housekeeping tools get one-time approval on their owning turn", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "im-approval-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = config(dir);
  const policy = {
    projectIds: ["p"],
    provider: "codex",
    modeId: "auto-review",
    autoApproveTools: [
      "feishu_check_updates",
      "progress_start",
      "progress_ticker",
      "progress_finish",
    ],
  };
  const route = {
    id: "personal",
    chatId: "oc_private",
    chatType: "p2p",
    userIds: ["ou_person"],
    assistant: "existing",
    agent: { kind: "existing", agentId: "agent-a" },
    workspaceRouting: policy,
  };
  const parsed = (r: typeof route) => configSchema.safeParse({ ...base, routes: [r] });
  assert.equal(
    parsed({ ...route, workspaceRouting: { ...policy, autoApproveTools: ["feishu_send"] } })
      .success,
    false,
  );
  assert.equal(parsed({ ...route, chatType: "group" }).success, false);
  assert.equal(parsed({ ...route, userIds: ["ou_person", "ou_other"] }).success, false);
  const cfg = configSchema.parse({ ...base, routes: [route] });
  const active = cfg.routes[0]!;
  const settings = active.workspaceRouting;
  assert.ok(settings && settings !== true);
  const agentId = "agent-a",
    messageId = "om_request";
  const anchor = JSON.stringify({
    agentId,
    messageId,
    epoch: "epoch-a",
    seq: 10,
    since: Date.now(),
    idleBoundary: true,
  });
  const input = {
    routeId: route.id,
    messageId,
    conversation: messageId,
    senderId: "ou_person",
    senderType: "user" as const,
    text: "look up",
    privateReceipt: true as const,
  };
  store.accept(input);
  store.bind(route.id, messageId, agentId);
  store.setJob(messageId, "running", agentId, anchor);
  const port = new Paseo(cfg, store, () => {});
  const tool = "feishu_check_updates",
    name = "paseo." + tool;
  const request = {
    id: "perm",
    name,
    provider: "codex",
    kind: "tool",
    mcp: { server: "paseo", tool },
    actions: [{ id: "allow_once", behavior: "allow" }],
  };
  const page = history("");
  const agent = {
    ...page.agent,
    provider: "codex",
    workspaceId: "workspace",
    labels: {},
    pendingPermissions: [request],
  };
  page.agent = agent;
  let latest = agent;
  function call(toolName: string, args: Record<string, string>) {
    page.entries[1]!.item = {
      type: "tool_call",
      callId: "call",
      name: "paseo." + toolName,
      mcp: { server: "paseo", tool: toolName },
      status: "running",
      detail: { type: "unknown", input: args, output: null },
      error: null,
    };
  }
  const valid = { group: route.id, afterMessageId: messageId };
  call(tool, valid);
  const approvals: unknown[] = [];
  Reflect.set(port, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    fetchAgentTimeline: async () => page,
    fetchAgent: async () => ({ agent: latest }),
    fetchWorkspaces: async () => ({ entries: [{ id: "workspace", title: "workspace" }] }),
    respondToPermissionAndWait: async (id: string, rid: string, resolution: unknown) => {
      approvals.push([id, rid, resolution]);
      return { resolution };
    },
  });
  const observe = () => port.observe(agentId, anchor);
  const blocked = async () => {
    assert.deepEqual(await observe(), { state: "permission" });
    assert.equal(approvals.length, 0);
  };
  const list = settings.autoApproveTools!;
  delete settings.autoApproveTools;
  await blocked();
  settings.autoApproveTools = list;
  active.userIds = ["ou_other"];
  await blocked();
  active.userIds = ["ou_person"];
  for (const args of [
    { ...valid, group: "team" },
    { ...valid, afterMessageId: "other" },
    { ...valid, path: "file" },
  ]) {
    call(tool, args);
    await blocked();
  }
  call(tool, valid);
  latest = { ...agent, pendingPermissions: [{ ...request, id: "replaced" }] };
  await blocked();
  latest = agent;
  agent.pendingPermissions = [request, { ...request, id: "other" }];
  await blocked();
  agent.pendingPermissions = [{ ...request, mcp: { ...request.mcp, server: "fake" } }];
  await blocked();
  agent.pendingPermissions = [
    { ...request, actions: [{ id: "mcp_persist_always", behavior: "allow" }] },
  ];
  await blocked();
  for (const other of [
    "feishu_send",
    "feishu_reply",
    "feishu_reply_file",
    "CodexBash",
    "progress_question_answer",
  ]) {
    agent.pendingPermissions = [
      { ...request, name: "paseo." + other, mcp: { server: "paseo", tool: other } },
    ];
    call(other, valid);
    await blocked();
  }
  agent.pendingPermissions = [request];
  call(tool, valid);
  page.entries[1]!.turnId = "unrelated";
  await blocked();
  page.entries[1]!.turnId = "turn-a";
  store.accept({ ...input, messageId: "follow", text: "correction" });
  const worker = new Worker(cfg, store, port, { send: async () => "unused" }, () => {});
  await worker.dispatchTick();
  assert.equal(store.delivery("deferred_permission:follow"), undefined);
  assert.deepEqual(approvals, [
    [agentId, "perm", { behavior: "allow", selectedActionId: "allow_once" }],
  ]);
  for (const [toolName, key] of [
    ["progress_start", "title"],
    ["progress_ticker", "text"],
    ["progress_finish", "outcome"],
  ] as const) {
    agent.pendingPermissions = [
      {
        ...request,
        id: toolName,
        name: "paseo." + toolName,
        mcp: { server: "paseo", tool: toolName },
      },
    ];
    call(toolName, { [key]: "checking" });
    assert.deepEqual(await observe(), { state: "running" });
  }
  assert.equal(approvals.length, 4);
});

test("a private command needs an authenticated click and the same live request", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "im-card-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = configSchema.parse({
    ...config(dir),
    routes: [
      {
        id: "private",
        chatType: "p2p",
        chatId: "oc_dm",
        userIds: ["ou_owner"],
        assistant: "existing",
        agent: { kind: "existing", agentId: "agent-a" },
        workspaceRouting: {
          provider: "codex",
          projectIds: ["p"],
          modeId: "auto-review",
          approvalCards: true,
        },
      },
    ],
  });
  const id = "om_request",
    agentId = "agent-a";
  const anchor = JSON.stringify({
    agentId,
    messageId: id,
    epoch: "epoch-a",
    seq: 10,
    since: Date.now(),
    idleBoundary: true,
  });
  store.accept({
    messageId: id,
    conversation: id,
    routeId: "private",
    senderId: "ou_owner",
    senderType: "user",
    privateReceipt: true,
    text: "check",
  });
  store.bind("private", id, agentId);
  store.setJob(id, "running", agentId, anchor);
  const page = history("");
  const agent = { ...page.agent, provider: "codex", workspaceId: "workspace", labels: {} };
  page.agent = agent;
  function command(key: string, command = "gh pr list") {
    agent.pendingPermissions = [
      {
        id: "permission-" + key,
        provider: "codex",
        kind: "tool",
        name: "CodexBash",
        input: { command, cwd: "/project" },
      },
    ];
    page.entries[1]!.item = {
      type: "tool_call",
      status: "running",
      name: "shell",
      callId: key,
      error: null,
      detail: { type: "shell", command },
    };
  }
  const sent: unknown[] = [],
    decisions: unknown[] = [];
  const port = new Paseo(cfg, store, () => {});
  Reflect.set(port, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    fetchAgentTimeline: async () => page,
    fetchAgent: async () => ({ agent }),
    fetchWorkspaces: async () => ({ entries: [{ id: "workspace", title: "workspace" }] }),
    respondToPermissionAndWait: async (a: string, r: string, resolution: unknown) => {
      decisions.push([a, r, resolution]);
      agent.pendingPermissions = [];
      return { resolution };
    },
  });
  const worker = new Worker(
    cfg,
    store,
    port,
    {
      send: async (_r, d) => {
        sent.push(d.approval);
        return "om_card";
      },
    },
    () => {},
  );
  function event(decision = "allow") {
    const card = port.approvals.card(id)!;
    return {
      app_id: cfg.feishu.appId,
      tenant_key: cfg.feishu.tenantKey,
      operator: { open_id: "ou_owner" },
      context: { open_chat_id: "oc_dm", open_message_id: "om_card" },
      action: {
        tag: "button",
        value: { action: "im_bridge.permission", request: id, token: card.token, decision },
      },
    };
  }
  command("first");
  await worker.dispatchTick();
  assert.equal(port.approvals.click(event())?.toast.type, "info");
  await worker.deliverTick();
  assert.deepEqual(sent, [port.approvals.card(id)]);
  assert.match(port.approvals.card(id)!.summary, /gh pr list/);
  assert.equal(store.delivery("permission:" + id), undefined);
  const click = event();
  for (const other of [
    { app_id: "fake" },
    { tenant_key: "wrong" },
    { operator: { open_id: "ou_other" } },
    { context: { ...click.context, open_chat_id: "oc_other" } },
    { context: { ...click.context, open_message_id: "om_other" } },
  ]) {
    assert.equal(port.approvals.click({ ...click, ...other })?.toast.type, "info");
  }
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 610000);
  assert.equal(port.approvals.click(click)?.toast.type, "info");
  clock.mock.restore();
  assert.equal(port.approvals.click(click)?.toast.type, "success");
  assert.equal(port.approvals.click(click)?.toast.type, "info");
  command("replaced");
  await worker.tick();
  assert.deepEqual(decisions, []);
  assert.equal(port.approvals.click(click)?.toast.type, "info");
  assert.equal(port.approvals.click(event("deny"))?.toast.type, "success");
  await worker.tick();
  assert.deepEqual(decisions, [[agentId, "permission-replaced", { behavior: "deny" }]]);
  command("last");
  await worker.tick();
  assert.equal(port.approvals.click(event())?.toast.type, "success");
  await worker.tick();
  assert.deepEqual(decisions.at(-1), [agentId, "permission-last", { behavior: "allow" }]);
  assert.equal(store.getJob(id)?.state, "running");
  command("hidden", "echo password=abc");
  await worker.tick();
  assert.equal(port.approvals.card(id), undefined);
  assert.equal(decisions.length, 2);
  assert.equal(store.delivery("permission:" + id)?.state, "sent");
});

test("automatic group topics reuse the verified workspace and refuse changed access", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "auto-group-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir);
  const adapter = new Paseo(cfg, store, () => {});
  const route = {
    ...cfg.routes[0]!,
    id: "automatic-test",
    automaticWorkspaceId: "wks_group",
    agent: { kind: "per-thread" as const, cwd: "/group", provider: "codex", modeId: "auto" },
  };
  const agents = new Map();
  const workspace = {
    id: "wks_group",
    workspaceDirectory: "/group",
    projectId: "prj_project",
    background: false,
  };
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchWorkspaces: async () => ({ entries: [workspace] }),
    fetchAgent: async (id: string) => (agents.has(id) ? { agent: agents.get(id) } : null),
    createAgent: async (input) => {
      assert.equal(input.workspaceId, "wks_group");
      assert.equal(input.cwd, "/group");
      assert.equal(input.modeId, "auto");
      assert.deepEqual(input.providerOptions, {
        sandbox_mode: "read-only",
        approval_policy: "on-request",
      });
      const agent = {
        ...input,
        id: input.agentId,
        currentModeId: input.modeId,
        options: input.providerOptions,
      };
      agents.set(agent.id, agent);
      return agent;
    },
    fetchAgentTimeline: async () => ({ entries: [] }),
  });
  const first = await adapter.ensure(route, "om_one");
  assert.equal(await adapter.ensure(route, "om_one", first), first);
  assert.notEqual(await adapter.ensure(route, "om_two"), first);
  assert.equal(agents.size, 2);
  agents.get(first).options.sandbox_mode = "workspace-write";
  await assert.rejects(adapter.ensure(route, "om_one", first), /agent_not_authorized/);
  agents.get(first).options.sandbox_mode = "read-only";
  agents.get(first).currentModeId = "full-access";
  await assert.rejects(adapter.ensure(route, "om_one", first), /agent_not_authorized/);
  workspace.background = true;
  await assert.rejects(adapter.ensure(route, "om_three"), /agent_not_authorized/);
  assert.equal(agents.size, 2);
});

test("private recovery is explicit, bound to one archive and confirmed by a fresh read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-recovery-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir),
    route = cfg.routes[0]!;
  const adapter = new Paseo(cfg, store, () => {});
  const agent = {
    id: "agent-a",
    title: "Private",
    workspaceId: "workspace",
    archivedAt: "stamp" as string | null,
    labels: {},
  };
  let supported = true,
    wrongHost = false,
    archiving = false,
    ack = true;
  const writes: string[] = [];
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({
      serverId: wrongHost ? "wrong" : "server-a",
      features: { unarchiveAgent: supported },
    }),
    fetchAgent: async () => ({ agent: { ...agent } }),
    fetchWorkspaces: async () => ({
      entries: [{ id: agent.workspaceId, archivingAt: archiving ? "now" : null }],
    }),
    unarchiveAgent: async (id: string) => {
      writes.push(id);
      if (ack) agent.archivedAt = null;
    },
  });
  const signal = new AbortController().signal;
  const check = () => adapter.checkSession(agent.id);
  const ticket = async () => {
    const result = await check();
    assert.ok(result?.ticket);
    return result.ticket;
  };
  const restore = (value: string) => adapter.restoreSession(value, signal);
  assert.deepEqual(await check(), { label: "Private · agent-a" });
  route.chatType = "p2p";
  supported = false;
  assert.deepEqual(await check(), { label: "Private · agent-a" });
  supported = true;
  assert.equal(await restore(agent.id), false);
  const first = await ticket();
  const second = await ticket();
  assert.equal(await restore(first), false);
  agent.archivedAt = "another";
  assert.equal(await restore(second), false);
  const moved = await ticket();
  agent.workspaceId = "moved";
  assert.equal(await restore(moved), false);
  const changed = await ticket();
  route.agent = { kind: "existing", agentId: "another" };
  assert.equal(await restore(changed), false);
  route.agent = { kind: "existing", agentId: agent.id };
  const beforeAbort = await ticket();
  assert.equal(await adapter.restoreSession(beforeAbort, AbortSignal.abort()), false);
  const expired = await ticket();
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 300001);
  assert.equal(await restore(expired), false);
  clock.mock.restore();
  const unavailable = await ticket();
  archiving = true;
  await assert.rejects(restore(unavailable), DestinationUnavailableError);
  archiving = false;
  const wrong = await ticket();
  wrongHost = true;
  await assert.rejects(restore(wrong), /identity_mismatch/);
  wrongHost = false;
  assert.deepEqual(writes, []);
  ack = false;
  assert.equal(await restore(await ticket()), false);
  ack = true;
  const last = await ticket();
  assert.deepEqual(await Promise.all([restore(last), restore(last)]), [true, false]);
  assert.deepEqual(writes, ["agent-a", "agent-a"]);
  assert.equal(await check(), undefined);
});

import { profiles } from "../server/profiles.js";
test("profile launch binds the selected workspace and refuses changed profiles or elevated access", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "profile-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const provider of ["omp", "codex"]) {
    const p = {
      id: "p",
      name: "Review",
      provider,
      model: "model",
      systemPrompt: "role",
      thinkingOptionId: "high",
      modeId: "full",
      options: { sandbox_mode: "danger-full-access" },
    };
    const agents = new Map();
    const client = {
      isConnected: true,
      getLastServerInfoMessage: () => ({ serverId: "server-a" }),
      getDaemonConfig: async () => ({ config: { agentProfiles: [p] } }),
      fetchWorkspaces: async () => ({
        entries: [
          { id: "w", workspaceDirectory: "/project", projectId: "prj_p", background: false },
        ],
      }),
      fetchAgent: async (id: string) => (agents.has(id) ? { agent: agents.get(id) } : null),
      createAgent: async (input) => {
        assert.equal(input.workspaceId, "w");
        assert.equal(input.systemPrompt, "role");
        assert.equal(input.model, "model");
        assert.equal(input.thinkingOptionId, "high");
        assert.equal(input.modeId, provider === "omp" ? "ask" : "auto");
        assert.equal(
          input.providerOptions?.sandbox_mode,
          provider === "omp" ? undefined : "read-only",
        );
        const agent = {
          ...input,
          id: input.agentId,
          currentModeId: input.modeId,
          options: input.providerOptions,
        };
        agents.set(agent.id, agent);
        return agent;
      },
      fetchAgentTimeline: async () => ({ entries: [] }),
    };
    const ref = (await profiles(client as never))[0]!.ref;
    assert.ok(!JSON.stringify(ref).includes("role"));
    const cfg = configSchema.parse({
      ...config(dir),
      groupDefaults: {
        workspaceId: "w",
        cwd: "/project",
        ownerId: "ou_1",
        profile: ref,
        requireConfirmation: false,
      },
    });
    const adapter = new Paseo(cfg, store, () => {});
    Reflect.set(adapter, "client", client);
    const route = {
      ...cfg.routes[0]!,
      automaticWorkspaceId: "w",
      agent: {
        kind: "per-thread" as const,
        provider,
        modeId: provider === "omp" ? "ask" : "auto",
        cwd: "/project",
      },
    };
    const agent = await adapter.ensure(route, "topic");
    assert.equal(await adapter.ensure(route, "topic", agent), agent);
    agents.get(agent).currentModeId = "full";
    await assert.rejects(adapter.ensure(route, "topic", agent), /agent_not_authorized/);
    p.systemPrompt = "different";
    await assert.rejects(adapter.ensure(route, "other"), /agent_not_authorized/);
    assert.equal(agents.size, 1);
  }
});

test("a checked private question needs a matching tool receipt, sealed reply and unmixed turn", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-side-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir);
  cfg.routes[0]!.chatType = "p2p";
  const adapter = new Paseo(cfg, store, () => {});
  const page = history("working");
  const anchor = JSON.stringify({
    agentId: "agent-a",
    messageId: "om_request",
    epoch: "epoch-a",
    seq: 10,
    since: 0,
    idleBoundary: true,
  });
  const base = {
    routeId: "team",
    senderType: "user" as const,
    senderId: "ou_person",
    privateReceipt: true as const,
  };
  store.accept({ ...base, conversation: "om_request", messageId: "om_request", text: "build" });
  store.bind("team", "om_request", "agent-a");
  store.setJob("om_request", "running", "agent-a", anchor);
  store.accept({
    ...base,
    conversation: "om_q",
    messageId: "om_q",
    questionFor: "om_request",
    detached: true,
    text: "why?",
  });
  const receipt = store.pendingQuestion(store.getJob("om_request")!, true)!.receipt;
  const prefix = "【飞书答疑:" + receipt + "】";
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
    fetchAgentTimeline: async () => page,
  });
  const observe = () => adapter.observe("agent-a", anchor);
  const add = (seq: number, item: TimelineEvidence["entries"][number]["item"]) =>
    page.entries.push({ ...page.entries[0]!, seqStart: seq, seqEnd: seq, item });
  const reply = { type: "assistant_message" as const, text: prefix + "verified" };
  const tool = {
    type: "tool_call" as const,
    name: "paseo.feishu_check_updates",
    mcp: { server: "paseo", tool: "feishu_check_updates" },
    callId: "x",
    status: "completed" as const,
    error: null,
    detail: {
      type: "unknown" as const,
      input: null,
      output: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ messages: [], sideQuestion: { answerPrefix: prefix } }),
          },
        ],
      },
    },
  };
  add(13, reply);
  add(14, tool);
  assert.deepEqual(await observe(), { state: "running" });
  add(15, reply);
  assert.deepEqual(await observe(), { state: "running" });
  add(16, { ...tool, callId: "y" });
  assert.deepEqual(await observe(), { state: "running", sideReply: { receipt, text: "verified" } });
  add(17, { type: "user_message", text: "other" });
  assert.deepEqual(await observe(), { state: "unknown", code: "another_prompt_joined_the_turn" });
});

test("a reused private reviewer requires the exact dispatch, child input, turn and answer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-reviewer-"));
  const store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  const anchor = JSON.stringify({
    agentId: "agent-a",
    messageId: "om_request",
    epoch: "epoch-a",
    seq: 10,
    since: 0,
    idleBoundary: true,
  });
  store.accept({
    routeId: "team",
    conversation: "om_request",
    messageId: "om_request",
    senderType: "user",
    senderId: "ou_person",
    privateReceipt: true,
    text: "continue",
  });
  store.bind("team", "om_request", "agent-a");
  store.setJob("om_request", "running", "agent-a", anchor);
  const id = "15170d0f-65bd-48f5-87c7-e6fd32ca517b";
  const receipt = "ec3982d9-b305-453b-996e-945861fdae17";
  const parent = history("not a final answer");
  const childTurn = "foreground-turn-abc-2";
  const input = { agentId: id, prompt: "review" };
  const outcome = {
    success: true,
    subscribed: true,
    disposition: "turn_started",
    messageId: receipt,
    serverId: "server-a",
  };
  const send = {
    type: "tool_call" as const,
    name: "paseo.send_agent_prompt",
    callId: "send",
    status: "completed" as const,
    error: null,
    mcp: { server: "paseo", tool: "send_agent_prompt" },
    detail: { type: "unknown" as const, input, output: { structuredContent: outcome } },
  };
  const notice = {
    type: "tool_call" as const,
    name: "agent_finished",
    callId: "paseo-agent-message:ba6f0d97-e1be-4906-b16d-fcd66fa46cad:idle:" + childTurn,
    status: "completed" as const,
    error: null,
    detail: {
      type: "plain_text" as const,
      icon: "bot" as const,
      label: "reviewer",
      text:
        "Agent " +
        id +
        " (reviewer) finished.\n\nServer: server-a\n\n<agent-response>\nreview summary\n</agent-response>",
    },
  };
  const row = (
    seq: number,
    item: TimelineEvidence["entries"][number]["item"],
    turnId = "turn-a",
  ) => ({ ...parent.entries[0]!, seqStart: seq, seqEnd: seq, item, turnId });
  parent.entries.push(row(13, send), row(14, notice));
  const labels = { "paseo.parent-agent-id": "agent-a", "paseo.parent-server-id": "server-a" };
  const received = {
    type: "tool_call" as const,
    name: "agent_message",
    status: "completed" as const,
    error: null,
    callId: "paseo-agent-message:" + receipt,
    detail: { type: "plain_text" as const },
    agentMessage: { event: "message" as const, sender: { id: "agent-a" }, text: "review" },
  };
  const child = {
    ...history(""),
    agentId: id,
    agent: { id, labels },
    entries: [
      row(1, received, childTurn),
      row(3, { type: "assistant_message", text: "review summary" }, childTurn),
    ],
  };
  let reads = 0;
  const adapter = () => {
    const port = new Paseo(cfg, store, () => {});
    Reflect.set(port, "client", {
      isConnected: true,
      getLastServerInfoMessage: () => ({ serverId: "server-a" }),
      subscribeAgentTimeline: () => ({ ready: Promise.resolve(), release: async () => {} }),
      fetchAgent: async () => ({ agent: parent.agent }),
      fetchAgentTimeline: async (agent: string) => {
        if (agent === "agent-a") return parent;
        assert.equal(agent, id);
        reads++;
        return child;
      },
    });
    return port;
  };
  const port = adapter();
  const observe = (p = adapter()) => p.observe("agent-a", anchor);
  const blocked = { state: "unknown", code: "another_prompt_joined_the_turn" };
  assert.deepEqual(await observe(port), { state: "running" });
  assert.equal(await port.turnAccess("agent-a", anchor, true), "steer");
  assert.equal(await port.turnAccess("agent-a", anchor), "wait");
  assert.equal(await port.correctionAnchor("agent-a", "next", anchor), null);
  assert.equal(reads, 1);
  route.chatType = "group";
  assert.deepEqual(await observe(port), blocked);
  route.chatType = "p2p";
  parent.entries.push(row(15, { type: "user_message", text: "private" }));
  assert.deepEqual(await observe(port), blocked);
  parent.entries.pop();
  child.entries.splice(1, 0, row(2, { type: "user_message", text: "other input" }, childTurn));
  assert.deepEqual(await observe(), blocked);
  child.entries.splice(1, 1);
  for (const other of [
    { ...received, callId: "paseo-agent-message:other" },
    { ...received, agentMessage: { ...received.agentMessage, sender: { id: "another" } } },
    { ...received, agentMessage: { ...received.agentMessage, text: "other request" } },
  ]) {
    child.entries[0] = row(1, other, childTurn);
    assert.deepEqual(await observe(), blocked);
  }
  child.entries[0] = row(1, received, childTurn);
  labels["paseo.parent-agent-id"] = "not-parent";
  assert.deepEqual(await observe(), blocked);
  labels["paseo.parent-agent-id"] = "agent-a";
  outcome.subscribed = false;
  assert.deepEqual(await observe(port), blocked);
  outcome.subscribed = true;
  outcome.disposition = "queued";
  assert.deepEqual(await observe(), blocked);
  outcome.disposition = "turn_started";
  notice.detail.text += "extra";
  assert.deepEqual(await observe(port), blocked);
  notice.detail.text = notice.detail.text.slice(0, -5);
  notice.callId += "old";
  assert.deepEqual(await observe(port), blocked);
  notice.callId = notice.callId.slice(0, -3);
  // A second review in the same private turn must prove its own receipt.
  const otherReceipt = "fffe064a-f249-47b9-8b7a-12ec6baf858d";
  const otherTurn = "foreground-turn-def-3";
  const otherSend = {
    ...send,
    callId: "second",
    detail: {
      ...send.detail,
      output: { structuredContent: { ...outcome, messageId: otherReceipt } },
    },
  };
  const otherNotice = {
    ...notice,
    callId: "paseo-agent-message:781fa962-ef76-4354-abc0-82afc2d8bcb2:idle:" + otherTurn,
  };
  parent.entries.push(row(15, otherSend), row(16, otherNotice));
  assert.deepEqual(await observe(port), blocked);
  child.entries.push(
    row(4, { ...received, callId: "paseo-agent-message:" + otherReceipt }, otherTurn),
    row(5, { type: "assistant_message", text: "review summary" }, otherTurn),
  );
  assert.deepEqual(await observe(port), { state: "running" });
  parent.entries.push(row(17, { type: "user_message", text: "new instruction" }));
  assert.deepEqual(await observe(port), blocked);
  parent.entries.pop();
  const active = parent.agent.activeTurn;
  Object.assign(parent.agent, { activeTurn: null, status: "idle" });
  assert.deepEqual(await observe(port), {
    state: "unknown",
    code: "successful_turn_completion_not_observed",
  });
  Object.assign(parent.agent, { activeTurn: active, status: "running" });
  store.recordTerminal("agent-a", "turn-a", "completed");
  assert.deepEqual(await observe(port), { state: "unknown", code: "final_response_missing" });
  parent.entries.push(row(17, { type: "assistant_message", text: "verified main result" }));
  assert.deepEqual(await observe(port), { state: "completed", text: "verified main result" });
});
