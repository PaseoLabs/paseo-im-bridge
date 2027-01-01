import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newTaskInput,
  taskCommand,
  commandKey,
  manualGroupNotice,
  groupNotice,
} from "../server/chat-commands.js";
import { config } from "./helpers.js";
import { configSchema } from "../server/config.js";
import { Paseo } from "../server/paseo.js";
import { Store, type Delivery } from "../server/store.js";
import { Worker } from "../server/worker.js";
import { shortId, workspaceCatalog } from "../server/workspaces.js";
const project = { projectId: "p", name: "control", repository: "sample/control" };
const policy = { provider: "codex", modeId: "review" };
const personal = {
  id: "im",
  chatType: "p2p",
  chatId: "oc_a",
  agent: { kind: "existing", agentId: "default" },
  userIds: ["ou_one"],
  workspaceRouting: { ...policy, projectIds: ["p"] },
};
const group = {
  id: "im",
  chatType: "group",
  chatId: "oc_b",
  reviewers: {},
  userIds: ["ou_one", "ou_two"],
  tasks: { ...policy, projects: [project] },
};

function entry(id: string, title: string) {
  return {
    id,
    title,
    name: id,
    projectId: "p",
    projectDisplayName: "control",
    branch: "main",
    workspaceDirectory: "/shared/path",
    workspaceKind: "worktree",
    status: "done",
    archivingAt: null as string | null,
    internal: false,
    background: false,
  };
}
type Actor = {
  provider?: string;
  providerOptions?: Record<string, string>;
  modeId?: string;
  agentId: string;
  workspaceId: string;
  title: string;
  labels: Record<string, string>;
};
function fixture(t: TestContext, groups = false) {
  const dir = mkdtempSync(join(tmpdir(), "im-routing-"));
  const cfg = configSchema.parse({ ...config(dir), routes: [groups ? group : personal] });
  const route = cfg.routes[0]!;
  let db = new Store(dir, "test");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const agents = new Map<string, Actor>();
  const entries = [
    entry("a", "Redis metrics"),
    entry("b", "Redis memory"),
    { ...entry("c", "Hidden private"), projectId: "q" },
  ];
  const sends: { agent: string; text: string }[] = [];
  const replies: string[] = [];
  const deliveries: Delivery[] = [];
  let created = 0;
  const response = { text: "finished" };
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server-a" }),
    fetchWorkspaces: async (options: {
      filter?: { idPrefix?: string };
      page?: { cursor?: string };
    }) => {
      if (options.filter?.idPrefix)
        return { entries: entries.filter((e) => e.id === options.filter?.idPrefix) };
      return options.page?.cursor
        ? { entries: entries.slice(1) }
        : { entries: entries.slice(0, 1), pageInfo: { hasMore: true, nextCursor: "2" } };
    },
    fetchAgent: async (id: string) => {
      const agent = agents.get(id);
      if (!agent) throw new Error("Agent not found: " + id);
      return { agent: { ...agent, id, options: agent.providerOptions } };
    },
    fetchAgentTimeline: async () => ({ error: null }),
    createWorkspace: async (input: {
      workspaceId: string;
      title: string;
      source?: { path?: string };
    }) => {
      const w = entry(input.workspaceId, input.title);
      if (input.source?.path) w.workspaceDirectory = input.source.path;
      entries.push(w);
      return { workspace: w };
    },
    createAgent: async (input: Actor) => {
      created++;
      agents.set(input.agentId, input);
      return { ...input, id: input.agentId, options: input.providerOptions };
    },
  };
  function worker() {
    const port = new Paseo(cfg, db, () => {});
    Reflect.set(port, "client", client);
    port.turnAccess = async () => "idle";
    port.anchor = async (_a, m) => m;
    port.send = async (agent, _m, text) => {
      sends.push({ agent, text });
    };
    port.observe = async () => ({ state: "completed", text: response.text });
    return new Worker(
      cfg,
      db,
      port,
      {
        send: async (_r, d) => {
          deliveries.push(d);
          replies.push(d.text);
          return d.progressCardId ?? "out-" + d.id;
        },
      },
      () => {},
    );
  }
  function accept(id: string, text: string, root = id, senderId = "ou_one") {
    db.accept(
      {
        messageId: id,
        conversation: root,
        text,
        senderId,
        senderType: "user",
        routeId: route.id,
        ...(groups ? {} : { privateReceipt: true as const }),
      },
      groups,
      groups && root === id,
    );
  }
  async function message(id: string, text: string, root = id, senderId = "ou_one") {
    accept(id, text, root, senderId);
    const w = worker();
    await w.tick();
    await w.tick();
  }
  return {
    cfg,
    response,
    route,
    client,
    entries,
    sends,
    replies,
    deliveries,
    agents,
    worker,
    message,
    accept,
    get created() {
      return created;
    },
    get db() {
      return db;
    },
    restart() {
      db.close();
      db = new Store(dir, "test");
    },
  };
}

test("workspace routing requires explicit scope and single private owner", () => {
  const base = config("/tmp/test");
  for (const route of [
    { ...personal, userIds: ["ou_one", "ou_two"] },
    { ...personal, botIds: ["bot"] },
    { ...personal, workspaceRouting: true },
    { ...personal, workspaceCommands: true },
    { ...group, workspaceRouting: true },
    { ...personal, assistant: "managed" },
    { ...personal, assistant: "existing" },
    ...[
      "autoRoute",
      "approvalCards",
      "autoApproveTools",
      "historyRoutes",
      "reviewLogin",
      "projectAliases",
    ].map((field) => ({
      ...personal,
      workspaceRouting: { ...personal.workspaceRouting, [field]: true },
    })),
    { ...group, workspaceRouting: personal.workspaceRouting },
  ]) {
    assert.throws(() => configSchema.parse({ ...base, routes: [route] }));
  }
});

test("workspace grants do not turn chat into a workspace picker", (t) => {
  const f = fixture(t);
  const dm = f.route;
  const manual = fixture(t, true).route;
  const input = {
    routeId: "im",
    senderId: "ou_one",
    senderType: "user" as const,
    privateReceipt: true,
    conversation: "x",
    messageId: "x",
  };
  for (const text of [
    "/bg build: inspect",
    "/projects",
    "/confirm 12345678 1",
    "排队列表",
    "项目列表",
    "工作区列表",
    "工作区列表 Redis",
    "我的项目",
    "最近任务",
    "继续 #abcdef01",
    "确认 1234abcd 1",
  ]) {
    const message = { ...input, text };
    assert.ok(commandKey(dm, message), text);
    assert.ok(manualGroupNotice(manual, message), text);
    assert.ok(groupNotice(f.db, message), text);
  }
  for (const text of [
    "继续",
    "继续 Redis",
    "选择 2",
    "继续检查日志",
    "我的项目怎么运行？",
    "/stop",
    "/etc/log.txt",
    "/tmp 下的日志在哪",
    "/etc 里面有配置吗",
    "/Users contains which folders?",
  ]) {
    const message = { ...input, text };
    assert.equal(commandKey(dm, message), undefined, text);
    assert.equal(manualGroupNotice(manual, message), undefined, text);
    assert.equal(groupNotice(f.db, message), undefined, text);
  }
});

test("catalog is paginated, read only and restricted to active permitted workspaces", async (t) => {
  const f = fixture(t);
  f.entries.push(
    { ...entry("d", "Hidden archived"), archivingAt: "now" },
    { ...entry("e", "Hidden bg"), background: true },
    { ...entry("f", "Hidden internal"), internal: true },
  );
  const rows = await workspaceCatalog(f.client, f.route);
  assert.deepEqual(rows.map((w) => w.id).sort(), ["a", "b"]);
  assert.equal(f.created, 0);
  assert.equal(f.sends.length, 0);
});

test("a group follow-up uses its own thread after restart without searching other projects", async (t) => {
  const f = fixture(t, true);
  await f.message("root", "control 修复备份");
  assert.equal(f.created, 1);
  f.restart();
  await f.message("follow", "继续 Redis", "root");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1]?.agent, f.sends[0]?.agent);
  assert.equal(f.db.workspacePin("im", "root"), undefined);
});

test("private continuation instructions stay with the current agent even if a workspace title matches", async (t) => {
  const f = fixture(t);
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  f.entries[1]!.title = "发布 PG 17.6";
  await f.message("normal", "继续发布 PG 17.6");
  assert.equal(f.created, 0);
  assert.equal(f.sends[0]?.agent, "default");
  assert.match(f.sends[0]!.text, /继续发布 PG 17.6/);
  assert.equal(f.db.workspacePin("im", "normal"), undefined);
  await f.message("explicit", "继续 Redis");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1]?.agent, "default");
});

test("private /task creates a fresh parallel agent per root without changing the default or replaying on restart", async (t) => {
  const f = fixture(t);
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  f.entries[0]!.status = "running";
  const input = (id: string, text: string) => ({
    messageId: id,
    conversation: id,
    routeId: "im",
    senderId: "ou_one",
    senderType: "user" as const,
    text,
    privateReceipt: true as const,
  });
  const a = newTaskInput(f.route, input("om_a", "/task check PR 1"))!;
  const b = newTaskInput(f.route, input("om_b", "新任务：检查 PR 2"))!;
  assert.equal(f.db.accept(a), "accepted");
  assert.equal(f.db.accept(a), "duplicate");
  f.db.accept(b);
  assert.ok(f.db.privateThread("im", "om_a"));
  f.accept("om_plain", "hi");
  const worker = f.worker();
  await worker.tick();
  assert.equal(
    f.sends.length,
    3,
    JSON.stringify([f.db.getJob("om_a"), f.db.getJob("om_b"), f.replies]),
  );
  assert.equal(new Set(f.sends.map((s) => s.agent)).size, 3);
  assert.equal(f.db.session("im", "om_plain"), "default");
  assert.equal(f.db.openPrivateTopic("im", "ou_one", "default"), "om_plain");
  const id = f.db.session("im", "om_a")!;
  assert.ok(id && id !== "default");
  assert.ok(
    f.sends.some(
      (s) => s.agent === id && s.text.includes("check PR 1") && !s.text.includes("/task"),
    ),
  );
  assert.equal(f.agents.get(id)?.workspaceId, "a");
  assert.equal(f.agents.get(id)?.providerOptions?.sandbox_mode, "read-only");
  assert.equal(f.created, 2);
  f.response.text = "first";
  await worker.tick();
  f.restart();
  f.response.text = "second";
  await f.message("om_resume", "go on", "om_a");
  assert.equal(f.sends.at(-1)?.agent, id);
  await f.message("om_default", "hello");
  assert.equal(f.sends.at(-1)?.agent, "default");
  assert.equal(f.created, 2);
  assert.equal(f.entries.length, 3);
  assert.equal(f.sends.length, 5);
  assert.equal(f.db.openPrivateTopic("im", "ou_one", "default"), undefined);
  for (const [index, text] of ["／HELP？", "我的任务", "当前状态"].entries()) {
    const query = {
      ...input("om_view" + index, text),
      ...(index === 2 ? { conversation: "om_b" } : {}),
    };
    f.db.acceptCommand(query, commandKey(f.route, query)!);
    await f.worker().deliverTick();
    const answer = f.replies.at(-1)!;
    assert.doesNotMatch(answer, /工作区|项目列表|\/resume|\/projects|\/recent|\/workspaces/);
    if (index === 0) assert.match(answer, /原话题[\s\S]*主窗口/);
    if (index === 1) {
      assert.equal(answer.match(/check PR 1/g)?.length, 1);
      assert.match(answer, /检查 PR 2/);
      assert.doesNotMatch(answer, /go on/);
    }
    if (index === 2) {
      assert.match(answer, /本话题[\s\S]*检查 PR 2/);
      assert.doesNotMatch(answer, /check PR 1/);
    }
  }
  assert.equal(f.sends.length, 5);
  const q = { ...input("om_q", "/result"), conversation: "om_b" };
  f.db.acceptCommand(q, commandKey(f.route, q)!);
  await f.worker().deliverTick();
  assert.match(f.replies.at(-1)!, /first/);
  assert.doesNotMatch(f.replies.at(-1)!, /second/);
  assert.equal(f.db.conversationForMessage("im", "om_q"), "om_b");
  assert.equal(f.db.conversationForMessage("im", "out-" + commandKey(f.route, q)), "om_b");
  for (const bad of [
    { ...a, threadId: "omt_1" },
    { ...a, conversation: "om_other" },
    { ...a, senderId: "ou_else" },
    input("om_3", "/task"),
    input("om_4", "/new test"),
  ])
    assert.equal(newTaskInput(f.route, bad), undefined);
  assert.equal(taskCommand("/tasks"), undefined);
  assert.equal(taskCommand("新任务有什么进展"), undefined);
  assert.equal(taskCommand("／task：检查进度"), "检查进度");
});

test("archive confirmation is bound to one delivered /task and a fresh idle host snapshot", async (t) => {
  const f = fixture(t);
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  const create = async (id: string) => {
    f.db.accept(
      newTaskInput(f.route, {
        routeId: "im",
        conversation: id,
        messageId: id,
        text: "/task inspect",
        senderId: "ou_one",
        senderType: "user",
        privateReceipt: true,
      })!,
    );
    const worker = f.worker();
    await worker.tick();
    await worker.tick();
    const agent = f.db.session("im", id)!;
    Object.assign(f.agents.get(agent)!, {
      status: "idle",
      pendingPermissions: [],
      updatedAt: "v1",
    });
    return agent;
  };
  const agent = await create("om_first");
  assert.equal(f.db.resultState("om_first"), "sent");
  await f.message("om_normal", "ordinary");
  const port = new Paseo(f.cfg, f.db, () => {});
  let queued = false,
    child = false;
  const archived: string[] = [];
  Object.assign(f.client, {
    getLastServerInfoMessage: () => ({
      serverId: "server-a",
      features: { agentMessageQueue: true, unarchiveAgent: true },
    }),
    fetchAgents: async () => ({ entries: child ? [{}] : [] }),
    listAgentQueue: async () => ({ items: queued ? [{}] : [] }),
    archiveAgent: async (id: string) => {
      archived.push(id);
      Object.assign(f.agents.get(id)!, { archivedAt: "now" });
      return { archivedAt: "now" };
    },
  });
  Reflect.set(port, "client", f.client);
  const signal = new AbortController().signal;
  const run = (tickets?: string[]) => port.taskArchive.run("im", tickets, signal);
  const session = f.agents.get(agent)!;
  const preview = await run();
  assert.deepEqual(
    preview.items.map((i) => i.agent),
    [agent],
  );
  assert.ok(!JSON.stringify(preview).includes("inspect"));
  const ticket = preview.items[0]!.ticket;
  assert.equal((await run([agent])).skipped, 1);
  Object.assign(session, { updatedAt: "v2" });
  assert.equal((await run([ticket])).skipped, 1);
  Object.assign(session, { updatedAt: "v1" });
  assert.equal((await run([ticket])).skipped, 1);
  for (const blocker of [
    { status: "running" },
    { pendingPermissions: [{}] },
    { backgroundWork: { count: 1 } },
    { nextTurnPending: true },
    { activeTurn: { turnId: "x" } },
    { workspaceId: "moved" },
    { labels: {} },
  ]) {
    const before = { ...session };
    Object.assign(session, blocker);
    assert.deepEqual((await run()).items, []);
    for (const key of Object.keys(blocker)) Reflect.deleteProperty(session, key);
    Object.assign(session, before);
  }
  queued = true;
  assert.deepEqual((await run()).items, []);
  queued = false;
  child = true;
  assert.deepEqual((await run()).items, []);
  child = false;
  const stale = (await run()).items[0]!;
  const second = await create("om_second");
  const next = (await run()).items.find((i) => i.agent === second)!;
  f.accept("om_more", "continue", "om_first");
  assert.equal((await run([stale.ticket])).skipped, 1);
  assert.deepEqual(archived, []);
  const confirmed = await run([next.ticket, next.ticket]);
  assert.equal(confirmed.archived, 1);
  assert.equal(confirmed.skipped, 1);
  assert.deepEqual(archived, [second]);
  assert.equal(f.db.session("im", "om_normal"), "default");
  assert.equal(f.db.session("im", "om_second"), second);
  assert.equal(f.db.taskArchived("om_second"), true);
  f.restart();
  assert.ok(!f.db.privateJobs("im", "ou_one").some((j) => j.conversation === "om_second"));
  const sent = f.sends.length;
  await f.message("om_try", "continue", "om_second");
  assert.equal(f.db.getJob("om_try")?.error, "task_archived");
  assert.ok(f.replies.some((r) => r.includes("已归档")));
  Reflect.deleteProperty(f.agents.get(second)!, "archivedAt");
  await f.message("om_restored", "continue", "om_second");
  assert.equal(f.sends.at(-1)?.agent, second);
  assert.equal(f.db.taskArchived("om_second"), false);
  assert.equal(
    f.sends.slice(sent, -1).some((s) => s.agent === second || s.agent === "default"),
    false,
  );
  assert.equal(f.created, 2);
});

test("a revoked project cannot deliver an independent task result or accept a follow-up", async (t) => {
  const f = fixture(t);
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  const input = newTaskInput(f.route, {
    senderType: "user",
    senderId: "ou_one",
    routeId: "im",
    messageId: "req",
    conversation: "req",
    privateReceipt: true,
    text: "/task inspect",
  })!;
  f.db.accept(input);
  await f.worker().dispatchTick();
  assert.equal(f.sends.length, 1);
  f.route.workspaceRouting!.projectIds = ["other"];
  await f.worker().tick();
  assert.equal(f.db.delivery("result:req:0"), undefined);
  await f.message("no", "continue", "req");
  assert.equal(f.sends.length, 1);
});
test("an incomplete catalog cannot authorize an independent task", async (t) => {
  const f = fixture(t);
  f.client.fetchWorkspaces = async () => ({
    entries: f.entries.slice(0, 1),
    pageInfo: { hasMore: true, nextCursor: "x" },
  });
  await assert.rejects(workspaceCatalog(f.client, f.route), /pagination_stalled/);
});
