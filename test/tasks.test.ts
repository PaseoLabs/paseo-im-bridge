import { pluginAction } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, event, identity } from "./helpers.js";
import { configSchema } from "../server/config.js";
import { normalizeEvent } from "../server/inbound.js";
import { Store } from "../server/store.js";
import { selectTarget, taskTitle } from "../server/tasks.js";
import { Worker, type AgentPort } from "../server/worker.js";
import { listen } from "../server/http.js";

const projects = ["paseo", "api"].map((name) => ({
  name,
  projectId: "project-" + name,
  repository: "example/" + name,
}));
const policy = { projects, provider: "codex", modeId: "auto" };
test("workspace names describe the original request or the linked GitHub item", async () => {
  const target = { project: projects[1]!, pr: null };
  const noLookup = async () => {
    throw Error("offline");
  };
  assert.equal(await taskTitle("排查控制面组件\n调度失败", target), "排查控制面组件 调度失败");
  const issue = "分析一下 https://github.com/example/api/issues/42";
  assert.equal(
    await taskTitle(issue, target, async (repo, n) => {
      assert.equal(repo, "example/api");
      assert.equal(n, "42");
      return "控制面调度失败";
    }),
    "控制面调度失败 #42",
  );
  assert.equal(await taskTitle(issue, target, noLookup), "分析一下 #42");
  assert.equal(
    await taskTitle("https://github.com/example/api/pull/7", { ...target, pr: 7 }, noLookup),
    "PR #7",
  );
});

test("PR routing matches repository and refuses mixed, unknown and ambiguous targets", async () => {
  const withDefault = { ...policy, defaultProject: "api" };
  assert.equal(selectTarget(withDefault, "hello", true)?.project.name, "api");
  assert.equal(selectTarget(withDefault, "paseo 或 api", true), undefined);
  assert.equal(
    selectTarget(withDefault, "https://github.com/foreign/paseo/pull/12", true),
    undefined,
  );
  assert.equal(
    selectTarget(
      withDefault,
      "https://github.com/example/paseo/pull/12 和 https://github.com/example/api/pull/3",
      true,
    ),
    undefined,
  );
  assert.deepEqual(selectTarget(policy, "看下 https://github.com/example/paseo/pull/12。", true), {
    project: projects[0],
    pr: 12,
  });
});

test("group tasks survive restart, clarify in-thread, isolate parallel PRs and scope the viewer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-tasks-"));
  const base = config(dir);
  const cfg = configSchema.parse({
    ...base,
    paseo: { ...base.paseo, pluginTokenFile: "plugin.token" },
    routes: [
      {
        id: "team",
        chatId: "oc_team",
        chatType: "group",
        reviewers: {},
        userIds: ["ou_person"],
        allowGroupUserReplies: true,
        tasks: policy,
      },
    ],
  });
  let store = new Store(dir, "fixture");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const intake = (
    id: string,
    text: string,
    parent?: string,
    sender = "ou_person",
    threadId?: string,
    mention = !parent,
  ) => {
    const raw = event();
    raw.sender.sender_id.open_id = sender;
    const result = normalizeEvent(
      {
        ...raw,
        message: {
          ...raw.message,
          message_id: id,
          parent_id: parent,
          thread_id: threadId,
          mentions: mention ? raw.message.mentions : [],
          content: JSON.stringify({ text }),
        },
      },
      cfg,
      "ou_self",
      (r, m, isThreadId) => store.activeConversation(r, m, isThreadId),
    );
    if (result)
      store.accept(
        result.incoming,
        true,
        result.incoming.messageId === result.incoming.conversation,
      );
  };
  const prompts = new Map<string, string>();
  const messages: string[] = [];
  const busy = new Set<string>();
  const agents: AgentPort = {
    async ensure(_r, root, known, target) {
      assert.ok(target);
      return known ?? "agent-" + root;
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
    async anchor(_id, m) {
      return m;
    },
    async send(id, m, prompt) {
      assert.ok(!busy.has(id));
      prompts.set(m, prompt);
    },
    async observe(id, m) {
      return { state: "completed", text: "result for " + m + " on " + id };
    },
  };
  const worker = () =>
    new Worker(
      cfg,
      store,
      agents,
      {
        async send(_route, d) {
          messages.push(d.id);
          return "sent-" + d.id;
        },
      },
      () => {},
    );
  intake("foreign", "paseo", undefined, "ou_visitor");
  assert.equal(store.getJob("foreign"), undefined);
  intake("a", "原始任务");
  intake("b", "https://github.com/example/api/pull/32", undefined, "ou_person", "omt_b");
  await worker().tick();
  assert.equal(store.getJob("a")?.state, "waiting_project");
  assert.equal(store.task("team", "b")?.pr, 32);
  store.close();
  store = new Store(dir, "fixture");
  intake("choice", "paseo", "sent-project:a");
  intake("choice", "paseo", "sent-project:a");
  busy.add("agent-a");
  await worker().tick();
  assert.equal(store.getJob("choice")?.state, "queued");
  busy.clear();
  await worker().tick();
  assert.match(prompts.get("choice")!, /原始任务/);
  intake("b2", "继续", undefined, "ou_person", "omt_b", false);
  await worker().tick();
  await worker().tick();
  assert.equal(store.getJob("b2")?.agentId, "agent-b");
  assert.equal(store.getJob("choice")?.agentId, "agent-a");
  assert.equal(messages.filter((x) => x === "result:choice:0").length, 1);
  const token = "view-".repeat(8);
  const context = {
    config: cfg,
    store,
    secrets: { appSecret: "secret", tokens: new Map(), viewers: new Map([["team", token]]) },
    ready: () => true,
    status: () => ({}),
    describeAgent: async (id: string) => identity(id),
    validateReply: async () => {},
  };
  const server = await listen(0, () => context);
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const headers = { authorization: "Bearer " + token };
  const snapshot = await (await fetch(url + "/ui/api/snapshot", { headers })).json();
  assert.equal(snapshot.tasks.length, 2);
  assert.equal(snapshot.tasks.find((x: any) => x.root === "b").pr, 32);
  assert.ok(!JSON.stringify(snapshot).includes("原始任务"));
  assert.equal((await fetch(url + "/v1/messages", { method: "POST", headers })).status, 401);
  const postToTopic = (agent: string) =>
    pluginAction(context, "team", agent, {
      kind: "send",
      input: { text: "来自 Paseo 的补充", replyTo: "choice", idempotencyKey: "continuation" },
    });
  assert.equal((await postToTopic("agent-b")).status, 403);
  assert.equal((await postToTopic("agent-a")).status, 202);
  await worker().tick();
  assert.equal(store.delivery("plugin:team:agent-a:continuation")?.conversation, "a");
});

test("a Feishu rich-text PR mention keeps its link destination", async () => {
  const cfg = config("/unused");
  const raw = event();
  raw.message.message_type = "post";
  raw.message.content = JSON.stringify({
    title: "请评审",
    content: [
      [
        { tag: "at", user_id: "@_user_1" },
        { tag: "a", text: "改动", href: "https://github.com/example/api/pull/7" },
      ],
    ],
  });
  const msg = normalizeEvent(raw, cfg, "ou_self");
  assert.equal(selectTarget(policy, msg!.incoming.text, true)?.pr, 7);
  raw.message.mentions = [];
  assert.equal(normalizeEvent(raw, cfg, "ou_self"), undefined);
});

test("route Platform components to their repositories and shared work to the coordination project", async () => {
  const hub = {
    name: "platform",
    repository: "owner/platform",
    projectId: "hub",
    aliases: ["Example Platform"],
  };
  const api = {
    name: "backend",
    repository: "example/backend",
    projectId: "api",
    aliases: ["APIServer"],
    coordinationProject: "platform",
  };
  const ui = {
    name: "platform-console",
    repository: "example/platform-console",
    projectId: "ui",
    aliases: ["Console"],
    coordinationProject: "platform",
  };
  const policy = { provider: "codex", modeId: "auto", projects: [hub, api, ui] };
  for (const [text, project] of [
    ["查 Platform 的升级影响", hub],
    ["Example Platform 发布评估", hub],
    ["修 Platform Console 的筛选", ui],
    ["看 https://github.com/example/platform-console/issues/9", ui],
    ["定位 example/platform-console 的问题", ui],
    ["Platform 的 Console 和 APIServer 一起升级", hub],
    ["APIServer 跨仓协作", hub],
    ["Console 和 https://github.com/example/backend/pull/42", api],
    [
      "https://github.com/example/backend/pull/42 和 https://github.com/example/platform-console/pull/7",
      hub,
    ],
  ] as const)
    assert.deepEqual(selectTarget(policy, text, true), {
      project,
      pr: text.endsWith("/42") ? 42 : null,
    });
  assert.equal(selectTarget(policy, "检查 other-console 服务", true), undefined);
  assert.equal(
    selectTarget(policy, "Platform https://github.com/unknown/foo/pull/42", true),
    undefined,
  );
});

test("an explicit pull request keeps its repository and number regardless of subject", () => {
  const billing = { name: "billing", repository: "example/billing", projectId: "billing" };
  const cfg = { ...policy, defaultProject: "billing", projects: [...projects, billing] };
  assert.deepEqual(
    selectTarget(cfg, "Billing changes https://github.com/example/api/pull/7", true),
    { project: projects[1], pr: 7 },
  );
});
