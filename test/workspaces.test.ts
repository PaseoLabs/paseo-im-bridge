import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newTaskInput, taskCommand, commandKey } from "../server/chat-commands.js";
import { config } from "./helpers.js";
import { configSchema } from "../server/config.js";
import { Paseo } from "../server/paseo.js";
import { TaskFeedback } from "../server/feedback.js";
import { handleChoice } from "../server/choice-card.js";
import { Store, type Delivery } from "../server/store.js";
import { Worker } from "../server/worker.js";
import { assistantHome } from "../server/assistant.js";
import { workspaceIntent, shortId, confirmation, routingPolicy } from "../server/workspaces.js";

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
  workspaceRouting: true,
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
function fixture(t: TestContext, groups = false, assistant?: "managed" | "existing") {
  const dir = mkdtempSync(join(tmpdir(), "im-routing-"));
  const privateRoute = assistant
    ? { ...personal, assistant, agent: assistant === "managed" ? undefined : personal.agent }
    : personal;
  const cfg = configSchema.parse({ ...config(dir), routes: [groups ? group : privateRoute] });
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
    { ...group, workspaceRouting: personal.workspaceRouting },
  ]) {
    assert.throws(() => configSchema.parse({ ...base, routes: [route] }));
  }
  assert.equal(workspaceIntent("工作区的分支怎么切换"), undefined);
  assert.equal(workspaceIntent("请解释继续处理的含义"), undefined);
});

test("catalog is paginated, read only and restricted to active permitted workspaces", async (t) => {
  const f = fixture(t);
  f.entries.push(
    { ...entry("d", "Hidden archived"), archivingAt: "now" },
    { ...entry("e", "Hidden bg"), background: true },
    { ...entry("f", "Hidden internal"), internal: true },
  );
  await f.message("q", "工作区列表");
  assert.match(f.replies[0]!, /metrics/);
  assert.match(f.replies[0]!, /memory/);
  assert.doesNotMatch(f.replies[0]!, /Hidden|shared\/path/);
  await f.message("p", "我的项目");
  assert.match(f.replies[1]!, /control · 2/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.created, 0);
});

test("ambiguous selection survives a restart, preserves original instruction and pins the workspace, not the cwd", async (t) => {
  const f = fixture(t);
  await f.message("m", "继续 Redis，检查是否修复");
  assert.match(f.replies[0]!, /选择 1/);
  assert.equal(f.sends.length, 0);
  f.restart();
  f.entries.reverse();
  await f.message("choice", "选择 2");
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0]!.text, /检查是否修复/);
  const id = f.sends[0]!.agent;
  assert.equal(f.agents.get(id)?.workspaceId, "b");
  assert.equal(f.db.session("im", "choice"), id);
  assert.equal(f.db.getJob("choice")?.state, "completed");
  assert.equal(f.replies.at(-1), "finished");
  f.restart();
  await f.message("again", "继续上次的任务");
  assert.equal(f.sends.at(-1)?.agent, id);
  assert.equal(f.created, 1);
  await f.message("follow", "再检查一次", "choice");
  assert.equal(f.sends.at(-1)?.agent, id);
  assert.match(f.sends.at(-1)!.text, /再检查一次/);
  assert.equal(f.sends.length, 3);
  await f.message("r", "最近任务");
  assert.match(f.replies.at(-1)!, /Redis memory/);
  assert.doesNotMatch(f.replies.at(-1)!, /Redis metrics/);
});

test("removed and stale choices do not reassign or create an agent", async (t) => {
  const f = fixture(t);
  await f.message("a", "继续 Redis");
  f.entries.splice(0, 1);
  await f.message("b", "选择 1");
  assert.equal(f.sends.length, 0);
  assert.equal(f.created, 0);
  assert.match(f.replies.at(-1)!, /未找到/);
  await f.message("c", "选择 1");
  assert.equal(f.created, 0);
});

test("revocation blocks queued directory output and prevents reuse of an existing binding", async (t) => {
  const f = fixture(t);
  await f.message("a", "继续 metrics");
  f.accept("list", "/workspaces");
  await f.worker().dispatchTick();
  const policy = f.route.workspaceRouting;
  assert.ok(policy && policy !== true);
  policy.projectIds = ["other"];
  await f.worker().deliverTick();
  assert.equal(f.replies.length, 1);
  f.accept("no", "hello", "a");
  await f.worker().dispatchTick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.db.getJob("no")?.error, "workspace_access_revoked");
});

test("explicit continuation never starts work in a busy workspace or silently replaces an archived agent", async (t) => {
  const f = fixture(t);
  f.entries[0]!.status = "running";
  await f.message("busy", "继续 metrics");
  assert.equal(f.created, 0);
  f.entries[0]!.status = "done";
  await f.message("idle", "继续 metrics");
  f.agents.clear();
  await f.message("lost", "继续 metrics");
  assert.equal(f.created, 1);
  assert.equal(f.sends.length, 1);
});

test("group reuses only the sender's verified task in this route, including across threads", async (t) => {
  const f = fixture(t, true);
  await f.message("root", "control 修复备份");
  assert.equal(f.created, 1);
  const original = f.sends[0]!.agent;
  await f.message("search", "工作区列表");
  assert.match(f.replies.at(-1)!, /修复备份/);
  assert.doesNotMatch(f.replies.at(-1)!, /Redis/);
  await f.message("other", "继续 备份", "other", "ou_two");
  assert.equal(f.sends.length, 1);
  f.restart();
  await f.message("resume", "继续 备份，跑回归");
  assert.equal(f.created, 1);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends.at(-1)!.agent, original);
  assert.equal(f.db.getJob("resume")?.state, "completed");
  assert.equal(f.db.task("im", "root")?.workspaceId, f.db.task("im", "resume")?.workspaceId);
  await f.message("follow", "检查结果", "resume");
  assert.equal(f.sends.length, 3);
  await f.message("unauthorized", "修改", "resume", "ou_two");
  assert.equal(f.sends.length, 3);
});

test("private lookup can grant all projects, never background workspaces, and select by stable display code", async (t) => {
  const f = fixture(t);
  const scope = f.route.workspaceRouting;
  assert.ok(scope && scope !== true);
  scope.projectIds = "all";
  f.entries.push({ ...entry("hidden", "not visible"), background: true });
  await f.message("q", "/workspaces");
  const code = f.replies[0]!.match(/Hidden private.*(#[a-f0-9]{8})/)?.[1];
  assert.ok(code);
  assert.doesNotMatch(f.replies[0]!, /not visible/);
  await f.message("m", "继续 " + code + "，说明当前状态");
  assert.equal(f.agents.get(f.sends[0]!.agent)?.workspaceId, "c");
  assert.equal(f.db.privateWorkspaceRoute(f.sends[0]!.agent), "im");
});

test("expired choices never select a different workspace", async (t) => {
  const f = fixture(t);
  await f.message("m", "继续 Redis");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 610000);
  await f.message("pick", "选择 2");
  assert.equal(f.sends.length, 0);
  assert.equal(f.created, 0);
});

test("a catalog error never falls back to the default project", async (t) => {
  const f = fixture(t, true);
  assert.ok(f.route.tasks);
  f.route.tasks.defaultProject = "control";
  f.client.fetchWorkspaces = async () => {
    throw new Error("connection failed");
  };
  await f.message("m", "继续 metrics");
  assert.match(f.replies.at(-1)!, /暂时无法核对/);
  assert.equal(f.created, 0);
  assert.equal(f.sends.length, 0);
});

test("duplicate cursors never produce a partial unique match", async (t) => {
  const f = fixture(t);
  f.client.fetchWorkspaces = async () => ({
    entries: f.entries.slice(0, 1),
    pageInfo: { hasMore: true, nextCursor: "x" },
  });
  await f.message("m", "继续 Redis");
  assert.equal(f.created, 0);
  assert.match(f.replies.at(-1)!, /暂时无法核对/);
});

test("group PR continuation checks the complete registered repository and original agent labels", async (t) => {
  const f = fixture(t, true);
  await f.message("new", "control issue");
  const old = f.db.originalTask("new")!;
  const actor = f.agents.get(f.sends[0]!.agent)!;
  // Model a previously completed PR task without doing any GitHub title lookup.
  const prior = f.db.workspaceHistory("im", "ou_one")[0]!;
  t.mock.method(f.db, "workspaceHistory", () => [{ ...prior, pr: 42 }]);
  await f.message("wrong", "继续 https://github.com/other/control/pull/42");
  assert.equal(f.sends.length, 1);
  await f.message("right", "继续 https://github.com/sample/control/pull/42");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends.at(-1)!.agent, old.agentId);
  actor.labels.feishuConversation = "foreign";
  await f.message("invalid", "继续 https://github.com/sample/control/pull/42");
  assert.equal(f.sends.length, 2);
  assert.equal(f.created, 1);
});

test("a selection cannot resurrect an archived workspace or change its project", async (t) => {
  for (const changed of [{ archivingAt: "now" }, { internal: true }, { projectId: "unrelated" }]) {
    const f = fixture(t);
    await f.message("q", "继续 Redis");
    Object.assign(f.entries[1]!, changed);
    await f.message("choice", "选择 2");
    assert.equal(f.created, 0);
  }
});

test("group selection is scoped to the initiating user and originating thread", async (t) => {
  const f = fixture(t, true);
  await f.message("task1", "control Redis A");
  await f.message("task2", "control Redis B");
  await f.message("question", "继续 Redis，检查测试");
  const displayed = f.replies
    .at(-1)!
    .split("\n")
    .find((line) => line.startsWith("2."))!;
  assert.match(displayed, /Redis [AB]/);
  const selected = displayed.includes("Redis A") ? f.sends[0]! : f.sends[1]!;
  await f.message("other", "选择 1", "question", "ou_two");
  await f.message("different", "选择 1");
  assert.equal(f.sends.length, 2);
  f.restart();
  await f.message("correct", "选择 2", "question");
  assert.equal(f.sends.length, 3);
  assert.equal(f.sends.at(-1)!.agent, selected.agent);
  assert.match(f.sends.at(-1)!.text, /检查测试/);
});

test("a second quoted message stays on the selected task after restart", async (t) => {
  const f = fixture(t);
  await f.message("m", "继续 Redis，先检查日志");
  await f.message("pick", "选择 1", "m");
  const first = f.sends[0]!.agent;
  f.restart();
  await f.message("next", "继续 memory", "m");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1]!.agent, first);
  assert.equal(f.created, 1);
});

test("a natural continuation retains the complete instruction and still requires a unique title", async (t) => {
  const f = fixture(t);
  f.entries[0]!.title = "分析 Redis 内存增长";
  await f.message("m", "昨天那个 Redis 内存增长的问题，继续分析一下");
  assert.equal(f.created, 1);
  assert.equal(f.agents.get(f.sends[0]!.agent)?.workspaceId, "a");
  assert.match(f.sends[0]!.text, /继续分析一下/);
});

test("a changed branch invalidates a pending choice even if the workspace ID has not changed", async (t) => {
  const f = fixture(t);
  await f.message("m", "继续 Redis");
  f.entries[1]!.branch = "unrelated";
  await f.message("pick", "选择 2");
  assert.equal(f.sends.length, 0);
  assert.equal(f.created, 0);
});

test("a workspace leaving the permitted project cannot deliver a later answer", async (t) => {
  const f = fixture(t);
  f.accept("req", "继续 metrics");
  const w = f.worker();
  await w.dispatchTick();
  assert.equal(f.sends.length, 1);
  f.entries[0]!.projectId = "moved";
  await w.tick();
  assert.equal(f.replies.includes("finished"), false);
  assert.equal(f.db.delivery("result:req:0"), undefined);
});

test("assistant config rejects shared agents, multiple owners, bots, unscoped or remote managed routes", () => {
  const base = config("/tmp/test");
  const managed = { ...personal, agent: undefined, assistant: "managed" };
  const selected = { ...personal, assistant: "existing" };
  for (const route of [
    { ...managed, agent: personal.agent },
    { ...selected, userIds: ["a", "b"] },
    { ...managed, botIds: ["ou_bot"] },
    { ...selected, workspaceRouting: undefined },
    { ...group, assistant: "managed" },
    { ...managed, assistant: "existing" },
  ]) {
    assert.throws(() => configSchema.parse({ ...base, routes: [route] }));
  }
  assert.throws(() =>
    configSchema.parse({
      ...base,
      routes: [selected, { ...personal, id: "other", chatId: "oc_other" }],
    }),
  );
  assert.throws(() =>
    configSchema.parse({
      ...base,
      paseo: { ...base.paseo, url: "wss://host/ws" },
      routes: [managed],
    }),
  );
  const parse = (user: string) =>
    configSchema.parse({ ...base, routes: [{ ...managed, userIds: [user] }] }).routes[0]!.agent;
  assert.notDeepEqual(parse("a"), parse("b"));
});

test("managed assistant wakes on demand and keeps authorized memory across a restart", async (t) => {
  const f = fixture(t, false, "managed");
  await f.message("list", "工作区列表");
  await f.message("a", "偏好：简洁中文");
  await f.message("b", "记住：周一例会");
  await f.message("c", "/project " + shortId("a") + " 先走测试环境");
  await f.message("d", "/note " + shortId("b") + " 性能问题已定位");
  await f.message("e", "/note " + shortId("c") + " Secret");
  assert.match(f.replies.at(-1)!, /有效编号/);
  await f.message("f", "/memory");
  const list = f.replies.at(-1)!;
  assert.match(list, /简洁中文/);
  assert.match(list, /先走测试环境/);
  assert.match(list, /性能问题已定位/);
  assert.doesNotMatch(list, /Secret/);
  assert.equal(f.created, 0);
  const home = assistantHome(f.cfg, f.route);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "USER.md")).mode & 0o777, 0o600);
  assert.match(readFileSync(join(home, "AGENTS.md"), "utf8"), /private Paseo assistant/);
  await f.message("ask", "概括一下目前的项目");
  assert.equal(f.created, 1);
  const first = f.sends[0]!;
  assert.match(first.text, /周一例会/);
  assert.match(first.text, /Redis metrics/);
  assert.match(first.text, /性能问题已定位/);
  assert.doesNotMatch(first.text, /Hidden|shared\/path|Feishu · Assistant/);
  f.restart();
  const key = list.match(/([a-f0-9]{12}) · 记忆 · 周一例会/)?.[1];
  assert.ok(key);
  await f.message("forget", "/forget " + key);
  f.entries[1]!.archivingAt = "now";
  await f.message("again", "我的偏好呢");
  assert.equal(f.created, 1);
  assert.equal(f.sends[1]?.agent, first.agent);
  assert.match(f.sends[1]!.text, /简洁中文/);
  assert.doesNotMatch(f.sends[1]!.text, /周一例会|性能问题已定位|Redis memory/);
  await f.message("unauthorized", "/memory", "unauthorized", "ou_two");
  assert.equal(f.db.getJob("unauthorized")?.error, "sender_revoked");
});

test("assistant proposal requires a bound confirmation and delegates the unmodified request once", async (t) => {
  const f = fixture(t, false, "managed");
  await f.message("memo", "/prefer PRIVATE_SENTINEL");
  f.response.text = JSON.stringify({ propose: [shortId("b"), shortId("a")] });
  await f.message("m", "请排查 Redis 内存");
  assert.equal(f.sends.length, 1);
  const confirm = "确认 " + confirmation("m") + " 1";
  assert.ok(f.replies.at(-1)?.includes(confirm));
  assert.equal(f.db.workspacePin("im", "m"), undefined);
  f.restart();
  f.response.text = "task result sample";
  await f.message("yes", confirm);
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!.text, /请排查 Redis 内存/);
  assert.doesNotMatch(f.sends[1]!.text, /PRIVATE_SENTINEL|propose|确认 /);
  assert.equal(f.agents.get(f.sends[1]!.agent)?.workspaceId, "b");
  assert.notEqual(f.sends[0]!.agent, f.sends[1]!.agent);
  await f.message("twice", confirm);
  assert.equal(f.sends.length, 2);
  await f.message("status", "查一下刚才任务的状态");
  assert.match(f.sends[2]!.text, /"state":"completed"/);
  assert.equal(f.sends[2]!.agent, f.sends[0]!.agent);
  assert.match(f.sends[2]!.text, /task result sample/);
  await f.message("other", "天气怎么样");
  assert.doesNotMatch(f.sends[3]!.text, /task result sample/);
});

test("assistant proposals cannot override ownership, expiry, project authorization or workspace changes", async (t) => {
  for (const scenario of [
    "ordinary pick",
    "wrong code",
    "archived",
    "renamed",
    "hidden",
    "expired",
    "revoked",
    "extra field",
  ]) {
    const f = fixture(t, false, "managed");
    f.response.text = JSON.stringify({
      propose: [shortId(scenario === "hidden" ? "c" : "a")],
      ...(scenario === "extra field" ? { text: "injected" } : {}),
    });
    await f.message("req", "查一下恢复任务");
    if (scenario === "archived") f.entries[0]!.archivingAt = "now";
    if (scenario === "renamed") f.entries[0]!.title = "changed";
    if (scenario === "revoked") {
      const policy = f.route.workspaceRouting;
      assert.ok(policy && policy !== true);
      policy.projectIds = ["q"];
    }
    const now = Date.now();
    if (scenario === "expired") t.mock.method(Date, "now", () => now + 610000);
    await f.message(
      "answer",
      scenario === "ordinary pick"
        ? "选择 1"
        : "确认 " + confirmation(scenario === "wrong code" ? "other" : "req") + " 1",
    );
    t.mock.restoreAll();
    assert.equal(f.sends.length, 1, scenario);
    assert.equal(f.db.workspacePin("im", "answer"), undefined, scenario);
  }
});

test("existing assistant stays in its original workspace and cannot be transferred to a new owner", async (t) => {
  const f = fixture(t, false, "existing");
  const actor = { agentId: "default", workspaceId: "a", title: "Owner", labels: {} };
  f.agents.set("default", actor);
  await f.message("pre", "工作区列表");
  assert.doesNotMatch(f.replies[0]!, /Redis metrics/);
  await f.message("ask", "早");
  assert.equal(f.sends[0]?.agent, "default");
  assert.equal(f.created, 0);
  assert.doesNotMatch(f.sends[0]!.text, /Redis metrics/);
  f.restart();
  assert.throws(
    () => f.db.reserveAssistant("im", "ou_other", "default"),
    /owner_changed|already_used/,
  );
  actor.workspaceId = "b";
  await f.message("changed", "晚");
  assert.equal(f.sends.length, 1);
});

test("missing or substituted assistant never gets silently recreated", async (t) => {
  for (const lost of [true, false]) {
    const f = fixture(t, false, "managed");
    await f.message("ask", "你好");
    f.restart();
    if (lost) f.agents.clear();
    else f.agents.get(f.sends[0]!.agent)!.labels.feishuAssistant = "other";
    await f.message("next", "还在吗");
    assert.equal(f.created, 1);
    assert.equal(f.sends.length, 1);
  }
});

test("memory rejects symlinks and RPC failures cannot authorize creation", async (t) => {
  const f = fixture(t, false, "managed");
  const home = assistantHome(f.cfg, f.route);
  const file = join(home, "MEMORY.md");
  rmSync(file);
  symlinkSync(join(home, "AGENTS.md"), file);
  await f.message("save", "/remember broken");
  assert.match(f.replies[0]!, /无法安全访问/);
  assert.doesNotMatch(readFileSync(join(home, "AGENTS.md"), "utf8"), /broken/);
  f.client.fetchAgent = async () => {
    throw new Error("Agent not found: unrelated");
  };
  await f.message("error", "hello");
  assert.equal(f.created, 0);
  assert.equal(f.entries.length, 3);
});

test("private aliases scope fuzzy queries to the intended project and keep the original message", async (t) => {
  const f = fixture(t, false, "managed");
  const settings = f.route.workspaceRouting;
  assert.ok(settings && settings !== true);
  settings.projectAliases = { p: ["KBE", "企业版"], q: ["PrivateAlias"] };
  await f.message("info", "告诉我项目简称");
  assert.match(f.sends[0]!.text, /企业版/);
  assert.doesNotMatch(f.sends[0]!.text, /PrivateAlias/);
  await f.message("lookup", "工作区列表 企业版");
  assert.match(f.replies.at(-1)!, /Redis metrics/);
  settings.projectIds = "all";
  f.entries[2]!.title = "KBE Redis memory";
  await f.message("go", "继续 ｋｂｅ Redis memory，检查进度");
  assert.equal(f.db.workspacePin("im", "go")?.workspaceId, "b");
  assert.match(f.sends.at(-1)!.text, /继续 ｋｂｅ Redis memory，检查进度/);
  settings.projectIds = ["q"];
  await f.message("gone", "继续 KBE Redis memory");
  assert.equal(f.db.workspacePin("im", "gone"), undefined);
  assert.match(f.replies.at(-1)!, /未找到/);
});

test("shared aliases require selection and alias edits invalidate earlier candidates", async (t) => {
  const f = fixture(t);
  const settings = f.route.workspaceRouting;
  assert.ok(settings && settings !== true);
  settings.projectIds = "all";
  settings.projectAliases = { p: ["data"], q: ["Data"] };
  f.entries[2]!.title = "Redis memory";
  await f.message("both", "继续 Data Redis memory");
  assert.equal(f.sends.length, 0);
  assert.match(f.replies[0]!, /选择 1/);
  settings.projectAliases = { q: ["data"] };
  await f.message("old", "选择 1");
  assert.equal(f.sends.length, 0);
  await f.message("new", "继续 data");
  assert.equal(f.db.workspacePin("im", "new")?.workspaceId, "c");
});

test("an assistant follow-up previews and delegates only the selected question and current request", async (t) => {
  const f = fixture(t, false, "existing");
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  await f.message("root", "你好");
  await f.message("topic", "迁移有哪些注意事项", "root");
  await f.message("aside", "无关的私聊内容", "root");
  f.response.text = JSON.stringify({ propose: [shortId("b")], question: shortId("topic") });
  await f.message("follow", "从迁移工作区核实并答复", "root");
  const confirm = "确认 " + confirmation("follow") + " 1";
  const preview = f.replies.at(-1)!;
  assert.ok(preview.includes(confirm), preview);
  assert.match(preview, /迁移有哪些注意事项[\s\S]*从迁移工作区核实并答复/);
  assert.doesNotMatch(preview, /无关|我的项目/);
  assert.ok(f.sends.at(-1)!.text.includes(shortId("topic")));
  f.restart();
  f.response.text = "done";
  await f.message("confirmed", confirm);
  const worker = f.sends.at(-1)!;
  assert.equal(f.agents.get(worker.agent)?.workspaceId, "b");
  assert.match(worker.text, /迁移有哪些注意事项[\s\S]*从迁移工作区核实并答复/);
  assert.doesNotMatch(worker.text, /无关|我的项目|确认 |propose/);
  assert.equal(f.db.session("im", "root"), "default");
  await f.message("duplicate", confirm);
  assert.equal(f.sends.length, 5);
});

test("assistant follow-ups accept plain proposals but never import questions from another thread", async (t) => {
  const f = fixture(t, false, "managed");
  await f.message("other", "PRIVATE_SENTINEL");
  await f.message("root", "你好");
  f.response.text = JSON.stringify({ propose: [shortId("a")], question: shortId("other") });
  await f.message("bad", "核实一下", "root");
  assert.equal(f.db.workspaceChoices(f.db.getJob("bad")!, ""), undefined);
  assert.doesNotMatch(f.sends.at(-1)!.text, /PRIVATE_SENTINEL/);
  f.response.text = JSON.stringify({ propose: [shortId("a")] });
  await f.message("new", "查一下 Redis 监控", "root");
  assert.ok(f.replies.at(-1)?.includes("确认 " + confirmation("new") + " 1"));
});

test("a collected text request is previewed and handed off together on confirmation inside the thread", async (t) => {
  const f = fixture(t, false, "managed");
  await f.message("root", "你好");
  const input = {
    senderType: "user" as const,
    senderId: "ou_one",
    privateReceipt: true as const,
    routeId: "im",
    conversation: "root",
  };
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  f.db.accept({ ...input, messageId: "first", text: "查一下 Redis" }, false, false, 1000);
  f.db.accept({ ...input, messageId: "last", text: "只看内存" }, false, false, 1000);
  t.mock.restoreAll();
  t.mock.method(Date, "now", () => now + 1100);
  f.response.text = JSON.stringify({ propose: [shortId("b")] });
  const w = f.worker();
  await w.tick();
  await w.tick();
  assert.match(f.replies.at(-1)!, /查一下 Redis\n只看内存/);
  f.response.text = "done";
  f.db.accept({
    ...input,
    messageId: "yes",
    conversation: "yes",
    replyOrigin: "root",
    text: "确认 " + confirmation("last") + " 1",
  });
  await w.tick();
  await w.tick();
  assert.equal(f.db.replyOrigin("im", "yes"), "root");
  assert.equal(f.db.replyOrigin("other", "yes"), undefined);
  assert.match(f.sends.at(-1)!.text, /查一下 Redis\\n只看内存/);
  assert.equal(f.db.workspacePin("im", "yes")?.workspaceId, "b");
});

function automatic(t: TestContext) {
  const f = fixture(t, false, "managed");
  const policy = f.route.workspaceRouting;
  assert.ok(policy && policy !== true);
  policy.autoRoute = true;
  return Object.assign(f, { policy });
}

test("automatic handoff keeps the question, reaction and topic through restart without a confirmation", async (t) => {
  const f = automatic(t);
  await f.message("note", "/prefer PRIVATE_SENTINEL");
  await f.message("root", "迁移有哪些注意事项");
  const assistant = f.sends[0]!.agent;
  f.response.text = JSON.stringify({ propose: [shortId("b")], question: shortId("root") });
  await f.message("check", "从迁移会话核实并答复", "root");
  assert.deepEqual(f.replies, ["已保存。", "finished"]);
  assert.equal(f.db.getJob("check")?.state, "queued");
  assert.equal(f.db.workspaceChoices(f.db.getJob("check")!, ""), undefined);
  f.restart();
  const w = f.worker();
  f.response.text = "核实结果";
  await w.tick();
  await w.tick();
  const target = f.sends[2]!;
  assert.equal(f.agents.get(target.agent)?.workspaceId, "b");
  assert.match(target.text, /迁移有哪些注意事项[\s\S]*从迁移会话核实并答复/);
  assert.doesNotMatch(target.text, /PRIVATE_SENTINEL|propose|确认 /);
  assert.equal(f.replies.at(-1), "核实结果");
  await f.message("follow", "第二项呢", "root");
  assert.equal(f.sends[3]?.agent, target.agent);
  await f.message("other", "你好");
  assert.equal(f.sends[4]?.agent, assistant);
  assert.equal(f.sends.length, 5);
});

test("automatic routing asks one plain question for ambiguous requests, with no code or second selection", async (t) => {
  const f = automatic(t);
  f.response.text = JSON.stringify({ propose: [shortId("a"), shortId("b")] });
  await f.message("root", "帮忙检查 Redis");
  assert.match(f.replies[0]!, /Redis metrics.*Redis memory/);
  assert.doesNotMatch(f.replies[0]!, /确认|#|选择|分钟|main/);
  assert.equal(f.db.workspacePin("im", "root"), undefined);
  f.response.text = JSON.stringify({ propose: [shortId("b")], question: shortId("root") });
  await f.message("clarify", "查内存", "root");
  f.response.text = "done";
  const w = f.worker();
  await w.tick();
  await w.tick();
  assert.equal(f.replies.length, 2);
  assert.equal(f.replies[1], "done");
  assert.match(f.sends.at(-1)!.text, /帮忙检查 Redis[\s\S]*查内存/);
});

test("automatic routing rechecks the target before dispatch and never falls back to another agent", async (t) => {
  for (const change of ["archived", "renamed", "revoked", "disabled"]) {
    const f = automatic(t);
    f.response.text = JSON.stringify({ propose: [shortId("a")] });
    await f.message("root", "查一下监控");
    assert.equal(f.db.getJob("root")?.state, "queued");
    if (change === "archived") f.entries[0]!.archivingAt = "now";
    if (change === "renamed") f.entries[0]!.title = "different";
    if (change === "revoked") f.policy.projectIds = ["q"];
    if (change === "disabled") f.policy.autoRoute = false;
    await f.worker().tick();
    assert.equal(f.sends.length, 1, change);
    assert.equal(f.db.getJob("root")?.state, "failed", change);
    assert.equal(f.db.workspacePin("im", "root"), undefined);
    assert.equal(f.db.session("im", "root"), f.sends[0]!.agent);
  }
});

test("automatic routing distinguishes ordinary speech from explicit commands", async (t) => {
  const f = automatic(t);
  assert.equal(workspaceIntent("继续查一下刚才的迁移问题", f.route), undefined);
  assert.equal(workspaceIntent("继续 #abcd1234", f.route)?.kind, "resume");
  assert.equal(workspaceIntent("/resume Redis", f.route)?.kind, "resume");
  assert.equal(workspaceIntent("我的项目", f.route)?.kind, "projects");
  assert.equal(workspaceIntent("继续", f.route)?.kind, "resume");
  assert.equal(
    configSchema.safeParse({ ...f.cfg, routes: [{ ...personal, workspaceRouting: f.policy }] })
      .success,
    false,
  );
  f.response.text = JSON.stringify({ propose: [shortId("b")] });
  await f.message("question", "继续查一下刚才的迁移问题");
  f.response.text = "done";
  const w = f.worker();
  await w.tick();
  await w.tick();
  assert.deepEqual(f.replies, ["done"]);
  assert.equal(f.agents.get(f.sends.at(-1)!.agent)?.workspaceId, "b");
});

test("automatic routing rejects unexpected text and references to another thread", async (t) => {
  const f = automatic(t);
  await f.message("other", "PRIVATE");
  await f.message("root", "hello");
  for (const [i, data] of [
    { question: shortId("other") },
    { text: "injected" },
    { propose: [shortId("c")] },
  ].entries()) {
    f.response.text = JSON.stringify({ propose: [shortId("b")], ...data });
    await f.message("bad" + i, "查一下", "root");
    assert.equal(f.db.workspacePin("im", "root"), undefined);
    assert.equal(f.db.session("im", "root"), f.sends[0]!.agent);
    assert.doesNotMatch(f.replies.at(-1)!, /确认|PRIVATE|injected|propose/);
  }
});

test("automatic handoff does not run a stale proposal if another input arrived during verification", async (t) => {
  const f = automatic(t);
  f.response.text = JSON.stringify({ propose: [shortId("b")] });
  f.accept("root", "查内存");
  const w = f.worker();
  await w.tick();
  const current = f.db.getJob("root")!;
  f.accept("next", "暂停", "root");
  f.db.handoff(current, { workspaceId: "b", projectId: "p", key: "test" });
  assert.equal(f.db.workspacePin("im", "root"), undefined);
  assert.equal(f.db.getJob("root")?.state, "running");
});

test("a recent clarification keeps the original question in scope beyond the last six turns", async (t) => {
  const f = automatic(t);
  await f.message("root", "迁移有哪些注意事项");
  for (let i = 0; i < 5; i++) await f.message("f" + i, "再说说", "root");
  f.response.text = JSON.stringify({
    propose: [shortId("a"), shortId("b")],
    question: shortId("root"),
  });
  await f.message("clarify", "核实", "root");
  f.response.text = JSON.stringify({ propose: [shortId("b")], question: shortId("root") });
  await f.message("last", "查内存", "root");
  assert.ok(f.sends.at(-1)?.text.includes(shortId("root")));
  assert.equal(f.db.getJob("last")?.state, "queued");
  assert.equal(f.db.workspacePin("im", "root")?.workspaceId, "b");
});

function clickEvent(request = "root", index = 1) {
  return {
    app_id: "cli_0123456789abcdef",
    tenant_key: "tenant-a",
    operator: { open_id: "ou_one", tenant_key: "tenant-a" },
    context: { open_chat_id: "oc_a", open_message_id: "out-result:" + request + ":pick" },
    action: { tag: "button", value: { action: "im_bridge.choose", request, index } },
  };
}

test("one button resumes the original question once after restart and posts a separate answer", async (t) => {
  const f = automatic(t);
  await f.message("q", "迁移有哪些注意事项");
  f.response.text = JSON.stringify({
    propose: [shortId("a"), shortId("b")],
    question: shortId("q"),
  });
  await f.message("ask", "核实一下", "q");
  assert.deepEqual(f.deliveries.at(-1)?.choiceLabels, [
    "control · Redis metrics",
    "control · Redis memory",
  ]);
  f.restart();
  const click = clickEvent("ask");
  assert.equal(handleChoice(f.cfg, f.db, click).toast.type, "success");
  assert.equal(handleChoice(f.cfg, f.db, clickEvent("ask", 0)).toast.type, "info");
  assert.equal(f.db.workspacePin("im", "q")?.workspaceId, "b");
  assert.equal(
    f.db.pendingFeedback().find((item) => item.id === "ask")?.card,
    click.context.open_message_id,
  );
  f.response.text = "核实结果";
  const w = f.worker();
  await w.tick();
  await w.tick();
  assert.equal(f.sends.length, 3);
  assert.match(f.sends.at(-1)!.text, /迁移有哪些注意事项[\s\S]*核实一下/);
  assert.equal(f.replies.at(-1), "核实结果");
  assert.equal(f.deliveries.at(-1)?.progressCardId, undefined);
  assert.equal(handleChoice(f.cfg, f.db, click).toast.type, "info");
});

test("card selection is bound to the app, tenant, owner, chat, actual delivery, latest request and expiry", async (t) => {
  const f = automatic(t);
  f.response.text = JSON.stringify({ propose: [shortId("a"), shortId("b")] });
  await f.message("root", "核实");
  const event = clickEvent();
  for (const input of [
    { ...event, app_id: "wrong" },
    { ...event, tenant_key: "wrong" },
    { ...event, operator: { open_id: "ou_two" } },
    { ...event, operator: { ...event.operator, tenant_key: "wrong" } },
    { ...event, context: { ...event.context, open_chat_id: "oc_wrong" } },
    { ...event, context: { ...event.context, open_message_id: "other" } },
    clickEvent("root", 2),
    clickEvent("root", -1),
    clickEvent("other"),
    { ...event, action: { ...event.action, value: { ...event.action.value, workspaceId: "c" } } },
  ])
    assert.equal(handleChoice(f.cfg, f.db, input).toast.type, "info");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 610000);
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "info");
  t.mock.restoreAll();
  f.accept("next", "改个问题", "root");
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "info");
  assert.equal(f.db.workspacePin("im", "root"), undefined);
});

test("a selection cannot bypass revoked or renamed workspaces", async (t) => {
  const f = automatic(t);
  f.response.text = JSON.stringify({ propose: [shortId("a"), shortId("b")] });
  await f.message("root", "检查 Redis");
  f.policy.projectIds = ["q"];
  assert.equal(handleChoice(f.cfg, f.db, clickEvent()).toast.type, "info");
  f.policy.projectIds = ["p"];
  f.entries[1]!.title = "unrelated";
  assert.equal(handleChoice(f.cfg, f.db, clickEvent()).toast.type, "success");
  await f.worker().tick();
  assert.equal(f.db.getJob("root")?.state, "failed");
  assert.equal(f.sends.length, 1);
});

test("a progress card can show choices and settle after a separate private result", async (t) => {
  const f = automatic(t);
  f.response.text = JSON.stringify({ propose: [shortId("a"), shortId("b")] });
  f.accept("root", "查一下");
  const w = f.worker();
  await w.tick();
  f.db.notify(f.db.getJob("root")!, "progress:live", "working");
  await w.deliverTick();
  await w.tick();
  const card = "out-progress:live:root";
  assert.equal(f.deliveries.at(-1)?.progressCardId, card);
  const updates: string[] = [];
  const feedback = new TaskFeedback(
    f.cfg,
    f.db,
    {
      react: async (_id, kind) => {
        updates.push(kind);
        return "r";
      },
      removeReaction: async () => {},
      updateProgress: async (_id, text) => {
        updates.push(text);
      },
    },
    () => {},
  );
  await feedback.tick();
  assert.deepEqual(updates, []);
  const event = clickEvent();
  event.context.open_message_id = card;
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "success");
  f.response.text = "result";
  await w.tick();
  await w.tick();
  await feedback.tick();
  assert.equal(f.deliveries.at(-1)?.progressCardId, undefined);
  assert.equal(f.db.delivery("result:root:0")?.state, "sent");
  assert.match(updates[0]!, /已完成/);
  assert.equal(updates[1], "DONE");
});

function recallFixture(t: TestContext) {
  const f = automatic(t);
  f.entries[1]!.title = "星河迁移会话";
  const source = configSchema.parse({ ...config("/tmp/test"), routes: [{ ...group, id: "team" }] })
    .routes[0]!;
  f.cfg.routes.push(source);
  f.policy.historyRoutes = ["team"];
  const add = (
    messageId: string,
    senderId: string,
    answer: string,
    sent = true,
    workspaceId = "b",
  ) => {
    const input = {
      messageId,
      routeId: "team",
      conversation: "thread",
      senderId,
      senderType: "user" as const,
      text: "迁移回切注意事项",
    };
    f.db.accept(input, true, messageId === "thread");
    if (messageId === "thread") {
      f.db.chooseProject(f.db.getJob(messageId)!, { project, pr: null });
      f.db.recordWorkspace(f.db.getJob(messageId)!, {
        agentId: "group-agent",
        workspaceId: "b",
        workspaceName: "old",
        serverId: "server-a",
        agentName: "original",
      });
    }
    f.db.setJob(messageId, "running", "group-agent", "anchor");
    f.db.complete(f.db.getJob(messageId)!, [answer], {
      agentId: "group-agent",
      workspaceId,
      workspaceName: "old",
      serverId: "server-a",
      agentName: "original",
    });
    if (sent) f.db.sent("result:" + messageId + ":0", "out-" + messageId);
    else f.db.deliveryFailed("result:" + messageId + ":0", "unknown", "missing_ack");
  };
  add("thread", "ou_two", "OTHER_USER");
  add("own", "ou_one", "MIGRATION_FACT 开放写入后先回补，验证一致再回切。");
  add("wrong", "ou_one", "WRONG_WORKSPACE", true, "a");
  add("failed", "ou_one", "UNCONFIRMED", false);
  return f;
}

test("a named private question uses one workspace turn with only the sender's acknowledged answers", async (t) => {
  const f = recallFixture(t);
  await f.message("m", "星河迁移有哪些注意事项？");
  assert.equal(f.sends.length, 1);
  const worker = f.sends[0]!;
  assert.equal(f.agents.get(worker.agent)?.workspaceId, "b");
  assert.match(worker.text, /MIGRATION_FACT/);
  assert.doesNotMatch(worker.text, /OTHER_USER|WRONG_WORKSPACE|UNCONFIRMED|propose|group-agent/);
  assert.deepEqual(f.replies, ["finished"]);
  f.restart();
  await f.message("follow", "如果不支持增量呢？", "m");
  assert.equal(f.sends[1]!.agent, worker.agent);
  assert.doesNotMatch(f.sends[1]!.text, /propose/);
  await f.message("new", "助手，汇总最近的进展");
  assert.notEqual(f.sends[2]?.agent, worker.agent);
  assert.doesNotMatch(f.sends[2]!.text, /MIGRATION_FACT/);
});

test("history stays scoped to the selected workspace, current owner access and configured groups", async (t) => {
  const f = recallFixture(t);
  await f.message("m", "继续 " + shortId("b") + "，迁移回切要注意什么？");
  assert.match(f.sends[0]!.text, /MIGRATION_FACT/);
  f.cfg.routes[1]!.userIds = ["ou_two"];
  await f.message("follow", "回切需要注意什么？", "m");
  assert.doesNotMatch(f.sends.at(-1)!.text, /MIGRATION_FACT/);
  f.cfg.routes[1]!.userIds = ["ou_one"];
  await f.message("other", "继续 " + shortId("a") + "，回切需要注意什么？");
  assert.doesNotMatch(f.sends.at(-1)!.text, /MIGRATION_FACT/);
  delete f.policy.historyRoutes;
  await f.message("off", "迁移需要注意什么？", "m");
  assert.doesNotMatch(f.sends.at(-1)!.text, /MIGRATION_FACT/);
});

test("similar titles, an explicit assistant request and unrelated chat do not skip the assistant", async (t) => {
  const f = recallFixture(t);
  f.entries.push(entry("dup", "星河迁移工作区"));
  await f.message("dup", "星河迁移怎么做？");
  f.entries.splice(
    f.entries.findIndex((e) => e.id === "dup"),
    1,
  );
  await f.message("assistant", "助手，星河迁移有哪些注意事项？");
  await f.message("different", "星河迁移和 Redis metrics 有什么区别？");
  await f.message("chat", "早上好");
  assert.equal(f.sends.length, 4);
  assert.equal(new Set(f.sends.map((s) => s.agent)).size, 1);
  for (const s of f.sends) assert.doesNotMatch(s.text, /MIGRATION_FACT/);
});

test("a second queued question does not block a named task or create a second session", async (t) => {
  const f = recallFixture(t);
  f.accept("m", "星河迁移有哪些注意事项？");
  f.accept("next", "全量迁移怎么回切？", "m");
  const w = f.worker();
  await w.tick();
  await w.tick();
  await w.tick();
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[0]!.agent, f.sends[1]!.agent);
  assert.equal(f.agents.get(f.sends[0]!.agent)?.workspaceId, "b");
  assert.equal(f.db.getJob("next")?.state, "completed");
  assert.match(f.sends[0]!.text, /MIGRATION_FACT/);
  assert.doesNotMatch(f.sends[1]!.text, /MIGRATION_FACT/);
  f.accept("other-thread", "星河迁移怎么回切？");
  await w.tick();
  await w.tick();
  assert.match(f.sends[2]!.text, /MIGRATION_FACT/);
});

test("history routes must authorize the same owner and cannot name an arbitrary chat", (t) => {
  const f = recallFixture(t);
  assert.ok(configSchema.safeParse(f.cfg).success);
  f.policy.historyRoutes = ["im"];
  assert.equal(configSchema.safeParse(f.cfg).success, false);
  f.policy.historyRoutes = ["team"];
  f.cfg.routes[1]!.userIds = ["ou_two"];
  assert.equal(configSchema.safeParse(f.cfg).success, false);
});

test("routine private questions use activity without requesting progress writes", async (t) => {
  const f = recallFixture(t);
  f.policy.modeId = "auto-review";
  await f.message("direct", "星河迁移有哪些注意事项？");
  await f.message("again", "继续回答问题", "direct");
  await f.message("assistant", "最近有哪些工作区？");
  assert.equal(f.sends.length, 3);
  for (const { text } of f.sends) {
    assert.doesNotMatch(text, /start a new Paseo Progress|progress_ticker/);
    assert.match(text, /skip the final update check/);
    assert.match(text, /feishu_check_updates/);
    assert.match(text, /Always check before external actions/);
    assert.doesNotMatch(text, /and before your final answer/);
    assert.match(text, /if approval is required/);
  }
  const agent = f.agents.get(f.sends[0]!.agent);
  assert.equal(agent?.modeId, "auto-review");
  await f.message("task", "修复导入功能并补上回归测试", "direct");
  assert.match(f.sends.at(-1)!.text, /progress_ticker/);
  assert.match(f.sends.at(-1)!.text, /and before your final answer/);
});

test("a direct review list can precede the first managed assistant turn", async (t) => {
  const f = fixture(t, false, "managed");
  const policy = f.route.workspaceRouting;
  assert.ok(policy && policy !== true);
  policy.reviewLogin = "alice";
  f.accept("root", "我有哪些 PR 需要 review？");
  f.db.directAnswer(f.db.getJob("root")!, routingPolicy(f.route), "REVIEW_LIST");
  await f.worker().deliverTick();
  assert.equal(f.created, 0);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.replies, ["REVIEW_LIST"]);
  await f.message("follow", "第二个是什么？", "root");
  assert.equal(f.created, 1);
  assert.match(f.sends[0]!.text, /REVIEW_LIST/);
  await f.message("other", "你好");
  assert.doesNotMatch(f.sends[1]!.text, /REVIEW_LIST/);
});

test("private notes resolve exact names and aliases and rank older relevant entries before limits", async (t) => {
  const f = fixture(t, false, "managed");
  const settings = f.route.workspaceRouting;
  assert.ok(settings && settings !== true);
  settings.projectAliases = { p: ["KBE"], q: ["PrivateAlias"] };
  await f.message("project", "记住项目 ｋｂｅ：灰度验证要用蓝区");
  assert.match(f.replies.at(-1)!, /已保存/);
  await f.message("note", "记住工作区 Redis memory：灰度验证已完成");
  await f.message("bad", "记住工作区 Redis：BAD-FUZZY");
  await f.message("secret", "记住项目 PrivateAlias：BAD-PRIVATE");
  await f.message("lookup", "查记忆 KBE 灰度");
  assert.match(f.replies.at(-1)!, /灰度验证要用蓝区/);
  assert.match(f.replies.at(-1)!, /灰度验证已完成/);
  await f.message("all", "我的记忆");
  assert.doesNotMatch(f.replies.at(-1)!, /BAD-/);
  assert.equal(f.created, 0);
  for (let i = 0; i < 45; i++) await f.message("memo" + i, "记住：周例会" + i);
  await f.message("page", "我的记忆 第2页");
  assert.match(f.replies.at(-1)!, /周例会/);
  assert.equal(f.created, 0);
  f.entries.unshift(...Array.from({ length: 125 }, (_, i) => entry("early" + i, "Other " + i)));
  f.restart();
  await f.message("question", "Redis memory 的灰度验证怎么样了？");
  const sent = f.sends[0]!.text;
  assert.match(sent, /灰度验证要用蓝区/);
  assert.match(sent, /灰度验证已完成/);
  assert.match(sent, new RegExp(shortId("b")));
  assert.doesNotMatch(sent, /BAD-/);
  f.entries.find((w) => w.id === "b")!.archivingAt = "now";
  await f.message("gone", "/memory 灰度");
  assert.doesNotMatch(f.replies.at(-1)!, /已完成/);
  assert.match(f.replies.at(-1)!, /蓝区/);
});

test("duplicate project and workspace names cannot redirect scoped writes", async (t) => {
  const f = fixture(t, false, "managed");
  const settings = f.route.workspaceRouting;
  assert.ok(settings && settings !== true);
  settings.projectIds = "all";
  f.entries[2]!.title = "Redis memory";
  await f.message("p", "记住项目 control：ambiguous");
  await f.message("w", "/note Redis memory: ambiguous");
  await f.message("ok", "/project " + shortId("b") + " pinned");
  await f.message("read", "我的记忆");
  assert.doesNotMatch(f.replies.at(-1)!, /ambiguous/);
  assert.match(f.replies.at(-1)!, /pinned/);
  assert.equal(f.created, 0);
});

function independent(f: ReturnType<typeof fixture>, id: string, text: string) {
  f.db.accept({
    messageId: id,
    routeId: f.route.id,
    conversation: id,
    text,
    senderId: "ou_one",
    senderType: "user",
    privateReceipt: true,
    detached: true,
  });
}
test("an explicit background task leaves new chat with the assistant while a reply stays pinned", async (t) => {
  const f = fixture(t, false, "managed");
  await f.message("private", "记住：PRIVATE_SENTINEL");
  const active = () => f.db.openPrivateTopic("im", "ou_one", "default", true);
  independent(f, "bg", "后台 Redis memory：核查压测结果");
  assert.equal(active(), undefined);
  await f.worker().tick();
  assert.equal(f.db.getJob("bg")?.state, "running");
  assert.equal(active(), undefined);
  assert.equal(f.agents.get(f.sends[0]!.agent)?.workspaceId, "b");
  assert.match(f.sends[0]!.text, /核查压测结果/);
  assert.doesNotMatch(f.sends[0]!.text, /后台 Redis|PRIVATE_SENTINEL/);
  f.restart();
  assert.equal(active(), undefined);
  f.db.setJob("bg", "permission", f.sends[0]!.agent, "bg");
  independent(f, "status", "我的任务");
  f.accept("chat", "我的偏好是什么");
  await f.worker().tick();
  assert.match(f.replies.join("\n"), /等待审批 · control · Redis memory/);
  assert.equal(f.sends.length, 2);
  assert.notEqual(f.sends[0]!.agent, f.sends[1]!.agent);
  assert.match(f.sends[1]!.text, /PRIVATE_SENTINEL/);
  await f.worker().tick();
  await f.message("follow", "继续补充", "bg");
  assert.equal(f.sends.at(-1)!.agent, f.sends[0]!.agent);
  await f.message("done", "/tasks");
  assert.equal(f.replies.at(-1)!.match(/已完成/g)?.length, 1);
  f.entries[1]!.archivingAt = "gone";
  await f.message("gone", "我的任务");
  assert.doesNotMatch(f.replies.at(-1)!, /Redis memory/);
  assert.equal(f.sends.length, 3);
});
test("background choices require the owner's actual card and survive restart without auto routing", async (t) => {
  const f = fixture(t, false, "managed");
  independent(f, "bg", "/bg control: verify memory");
  await f.worker().tick();
  assert.equal(f.created, 0);
  assert.equal(f.deliveries.at(-1)?.choiceLabels?.length, 2);
  const event = clickEvent("bg");
  event.context.open_message_id = "out-directory:" + routingPolicy(f.route) + ":bg";
  assert.equal(handleChoice(f.cfg, f.db, clickEvent("bg")).toast.type, "info");
  assert.equal(
    handleChoice(f.cfg, f.db, { ...event, operator: { open_id: "ou_two" } }).toast.type,
    "info",
  );
  f.restart();
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "success");
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "info");
  f.restart();
  await f.worker().tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.agents.get(f.sends[0]!.agent)?.workspaceId, "b");
  assert.match(f.sends[0]!.text, /verify memory/);
  assert.doesNotMatch(f.sends[0]!.text, /\/bg/);
});
test("background requests never guess a partial title or submit a renamed choice", async (t) => {
  const f = fixture(t, false, "managed");
  independent(f, "bad", "后台 Redis：检查");
  await f.worker().tick();
  assert.match(f.replies.at(-1)!, /没有找到/);
  independent(f, "bg", "后台 control：检查");
  await f.worker().tick();
  const event = clickEvent("bg");
  event.context.open_message_id = "out-directory:" + routingPolicy(f.route) + ":bg";
  assert.equal(handleChoice(f.cfg, f.db, event).toast.type, "success");
  f.entries[1]!.title = "changed";
  await f.worker().tick();
  assert.equal(f.db.getJob("bg")?.state, "failed");
  assert.equal(f.created, 0);
  assert.equal(f.sends.length, 0);
});

test("private continuation instructions stay with the current agent even if a workspace title matches", async (t) => {
  const f = fixture(t);
  f.agents.set("default", { agentId: "default", workspaceId: "a", title: "Owner", labels: {} });
  f.entries[1]!.title = "发布 PG 17.6";
  for (const text of [
    "继续发布 PG 17.6",
    "继续检查刚才的结果",
    "继续处理这个问题",
    "接着处理迁移失败的原因",
  ]) {
    assert.equal(workspaceIntent(text, f.route), undefined);
  }
  await f.message("normal", "继续发布 PG 17.6");
  assert.equal(f.created, 0);
  assert.equal(f.sends[0]?.agent, "default");
  assert.match(f.sends[0]!.text, /继续发布 PG 17.6/);
  assert.equal(f.db.workspacePin("im", "normal"), undefined);
  for (const text of [
    "继续",
    "继续上次的任务",
    "继续 Redis",
    "继续处理 Redis",
    "继续#abcd1234",
    "/resume 发布 PG 17.6",
  ]) {
    assert.equal(workspaceIntent(text, f.route)?.kind, "resume", text);
  }
  await f.message("explicit", "/resume does-not-exist");
  assert.equal(f.sends.length, 1);
  assert.match(f.replies.at(-1)!, /未找到/);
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
  assert.equal(f.db.openPrivateTopic("im", "ou_one", "default", true), "om_plain");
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
  assert.equal(f.db.openPrivateTopic("im", "ou_one", "default", true), undefined);
  for (const [index, text] of ["／HELP？", "我的任务", "当前状态"].entries()) {
    const query = {
      ...input("om_view" + index, text),
      ...(index === 2 ? { conversation: "om_b" } : {}),
    };
    f.db.acceptCommand(query, commandKey(f.route, query)!);
    await f.worker().deliverTick();
    const answer = f.replies.at(-1)!;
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
