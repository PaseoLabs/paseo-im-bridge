import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeEvent } from "../server/inbound.js";
import { config, identity, event } from "./helpers.js";
import { Store } from "../server/store.js";
import { TaskFeedback } from "../server/feedback.js";
import { configSchema } from "../server/config.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-feedback-"));
  const base = config(dir);
  const project = { projectId: "project", repository: "owner/repo", name: "repo" };
  const cfg = configSchema.parse({
    ...base,
    routes: [
      {
        id: "team",
        chatType: "group",
        chatId: "oc_team",
        userIds: ["ou_person"],
        reviewers: {},
        tasks: { provider: "codex", modeId: "auto", projects: [project] },
      },
    ],
  });
  let store = new Store(dir, "feedback");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const accept = (id: string) =>
    store.accept(
      {
        routeId: "team",
        messageId: id,
        conversation: "om_a",
        text: "private prompt",
        senderId: "ou_person",
        senderType: "user",
      },
      true,
      id === "om_a",
    );
  const events: string[] = [];
  const port = {
    async react(id: string, emoji: string) {
      events.push(id + " " + emoji);
      return "reaction-" + id;
    },
    async removeReaction(id: string, rid: string) {
      events.push(id + " remove " + rid);
    },
    async updateProgress(id: string, text: string) {
      events.push(id + " " + text);
    },
  };
  const feedback = () => new TaskFeedback(cfg, store, port, (event) => events.push(event));
  accept("om_a");
  const job = store.getJob("om_a")!;
  store.chooseProject(job, { project, pr: null });
  store.recordWorkspace(job, identity());
  store.notify(job, "progress:live", "等待处理");
  store.sent("progress:live:om_a", "om_card");
  store.setJob("om_a", "running", "agent-a", "anchor");
  return {
    store,
    accept,
    events,
    port,
    feedback,
    cfg,
    reopen() {
      store.close();
      store = new Store(dir, "feedback");
      return store;
    },
  };
}

test("a delayed text stop acknowledges the request without claiming completion", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, feedback } = fixture(t);
  store.accept(
    {
      routeId: "team",
      messageId: "om_stop",
      conversation: "om_a",
      text: "／stop",
      senderId: "ou_person",
      senderType: "user",
    },
    true,
  );
  const live = feedback();
  await live.tick();
  assert.equal(store.delivery("progress:live:om_stop"), undefined);
  now += 10_000;
  await live.tick();
  const card = store.delivery("progress:live:om_stop");
  assert.match(card!.text, /已请求停止.*等待确认/);
  assert.doesNotMatch(card!.text, /已停止|正在思考/);
  assert.equal(store.getJob("om_a")?.state, "running");
  store.sent(card!.id, "om_stop_card");
  store.idleStop(store.getJob("om_stop")!, "agent-a");
  await live.tick();
  assert.ok(store.delivery("not_running:om_stop"));
});

test("shared progress cards direct participants to the bot owner", async (t) => {
  const f = fixture(t);
  f.cfg.routes[0]!.automaticWorkspaceId = "work";
  const live = f.feedback();
  f.store.setJob("om_a", "permission", "agent-a", "anchor");
  await live.tick();
  assert.match(f.events.join(" "), /等待机器人维护者审批/);
  f.store.setJob("om_a", "failed", "agent-a", "anchor");
  await live.tick();
  assert.match(f.events.join(" "), /处理失败，请联系机器人维护者核对/);
});

test("English status cards follow task state without leaking prompts", async (t) => {
  const f = fixture(t);
  const live = new TaskFeedback({ ...f.cfg, englishStatus: true }, f.store, f.port, () => {});
  await live.tick();
  assert.match(f.events[0]!, /Thinking/);
  f.store.setJob("om_a", "permission", "agent-a", "anchor");
  await live.tick();
  assert.match(f.events.at(-1)!, /Waiting for approval in Paseo/);
  f.store.complete(f.store.getJob("om_a")!, ["secret answer", "more"], identity());
  f.store.sent("result:om_a:0", "om_reply");
  await live.tick();
  assert.match(f.events.at(-1)!, /Waiting for Feishu delivery confirmation/);
  f.store.sent("result:om_a:1", "om_more");
  await live.tick();
  assert.match(f.events.join(" "), /Elapsed time/);
  assert.doesNotMatch(f.events.join(" "), /private prompt|secret answer|\p{Script=Han}/u);
});

test("processing reaction survives restart and DONE waits for every part of the answer", async (t) => {
  const f = fixture(t);
  let live = f.feedback();
  await live.tick();
  await live.tick();
  assert.equal(f.events.length, 2);
  assert.match(f.events[0]!, /om_card .*正在思考/s);
  assert.equal(f.events[1], "om_a OnIt");
  const store = f.reopen();
  live = f.feedback();
  store.setJob("om_a", "permission", "agent-a", "anchor");
  await live.tick();
  assert.match(f.events.at(-1)!, /权限/);
  store.complete(store.getJob("om_a")!, ["secret part 1", "secret part 2"], identity());
  store.sent("result:om_a:0", "om_one");
  await live.tick();
  assert.match(f.events.at(-1)!, /等待飞书/);
  store.sent("result:om_a:1", "om_two");
  await live.tick();
  await live.tick();
  assert.match(f.events.at(-3)!, /耗时/);
  assert.doesNotMatch(f.events.join(" "), /已送达/);
  assert.deepEqual(f.events.slice(-2), ["om_a remove reaction-om_a", "om_a DONE"]);
  assert.doesNotMatch(f.events.join(" "), /secret|private prompt|anchor/);
  assert.deepEqual(store.pendingFeedback(), []);
});

test("a correction has its own card, uncertain dispatch never reports success", async (t) => {
  const { store, feedback, accept, events } = fixture(t);
  const live = feedback();
  await live.tick();
  accept("om_b");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 10000);
  await live.tick();
  store.setJob("om_a", "superseded", "agent-a", null);
  assert.equal(store.due()[0]?.replyTo, "om_b");
  store.sent("progress:live:om_b", "om_next");
  store.setJob("om_b", "unknown", "agent-a", null);
  events.length = 0;
  await live.tick();
  assert.equal(events.filter((e) => e.startsWith("om_card")).length, 1);
  assert.match(events.join(" "), /om_card .*后续指令/s);
  assert.match(events.join(" "), /om_next .*待核对/s);
  assert.ok(events.includes("om_b ERROR"));
  assert.ok(events.includes("om_a remove reaction-om_a"));
  assert.ok(!events.includes("om_a DONE"));
  assert.equal(store.getJob("om_b")?.state, "unknown");
});

test("feedback errors are isolated and a failed delivery is not marked DONE", async (t) => {
  const { store, feedback, port, events } = fixture(t);
  port.react = async () => {
    throw Error("permission");
  };
  port.updateProgress = async () => {
    throw Error("network");
  };
  const live = feedback();
  await live.tick();
  await live.tick();
  assert.deepEqual(events, ["progress_update_failed", "reaction_unavailable"]);
  store.complete(store.getJob("om_a")!, ["result"], identity());
  store.deliveryFailed("result:om_a:0", "unknown", "timeout");
  port.react = async (_, emoji) => {
    events.push(emoji);
    return "id";
  };
  const now = Date.now();
  await live.tick();
  assert.equal(store.pendingFeedback().length, 1);
  t.mock.method(Date, "now", () => now + 4000);
  await live.tick();
  assert.equal(events.filter((e) => e === "ERROR").length, 1);
  assert.equal(store.delivery("result:om_a:0")?.state, "unknown");
  assert.equal(store.pendingFeedback()[0]?.attempts, 2);
});

test("disabled reactions leave card updates enabled, revoked tasks send nothing", async (t) => {
  const { feedback, cfg, events, store } = fixture(t);
  cfg.routes[0]!.tasks!.reactions = false;
  const live = feedback();
  await live.tick();
  assert.equal(events.length, 1);
  delete cfg.routes[0]!.tasks;
  store.setJob("om_a", "failed", null, null);
  await live.tick();
  assert.equal(events.length, 1);
});

test("terminal card retries across restart without resending the answer or final reaction", async (t) => {
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const live = f.feedback();
  await live.tick();
  f.store.complete(f.store.getJob("om_a")!, ["answer"], identity());
  f.store.sent("result:om_a:0", "om_one");
  const update = f.port.updateProgress;
  f.port.updateProgress = async () => {
    throw Error("timeout");
  };
  await live.tick();
  now += 3000;
  await live.tick();
  const store = f.reopen(),
    restarted = f.feedback();
  f.port.updateProgress = update;
  await restarted.tick();
  assert.equal(store.pendingFeedback()[0]?.attempts, 2);
  now += 6000;
  await restarted.tick();
  assert.equal(f.events.filter((x) => x === "om_a DONE").length, 1);
  assert.match(f.events.at(-1)!, /耗时/);
  assert.equal(store.pendingFeedback().length, 0);
  assert.equal(store.due().length, 0);
});

test("unchanged timeline cannot mask stalls, disconnection and permission waits are distinct", async (t) => {
  const { cfg, store, events, port } = fixture(t);
  let now = Date.now(),
    connected = true;
  t.mock.method(Date, "now", () => now);
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => connected,
  );
  store.observeActivity("om_a", 1, null);
  now += 1200001;
  store.observeActivity("om_a", 1, null);
  await live.tick();
  assert.match(events.join(" "), /20 分钟未观察/);
  store.observeActivity("om_a", 2, null);
  await live.tick();
  assert.match(events.at(-1)!, /正在思考/);
  connected = false;
  await live.tick();
  assert.match(events.at(-1)!, /连接中断/);
  connected = true;
  store.observeActivity("om_a", null, "unavailable");
  now += 31000;
  await live.tick();
  assert.match(events.at(-1)!, /无法获取/);
  store.setJob("om_a", "permission", "agent-a", "anchor");
  now += 1800000;
  await live.tick();
  assert.match(events.at(-1)!, /确认权限/);
  assert.equal(store.getJob("om_a")?.state, "permission");
});

test("progress is matched to a proven turn and stale workspace reads cannot overwrite a correction", async (t) => {
  const { cfg, store, port, events, accept } = fixture(t);
  let calls = 0;
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async (agent, workspace, project, since) => {
      assert.deepEqual(
        [agent, workspace, project, since],
        ["agent-a", "workspace-agent-a", "project", 1234],
      );
      if (++calls === 2) accept("om_b");
      return "步骤完成 " + calls + "/3";
    },
  );
  await live.tick();
  assert.equal(calls, 0);
  store.matchProgress("om_a", 1234);
  await live.tick();
  assert.match(events.at(-1)!, /步骤完成 1\/3/);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 6000);
  await live.tick();
  assert.equal(calls, 2);
  assert.doesNotMatch(events.join(" "), /步骤完成 2\/3/);
});

test("completed cards use only the public snapshot of the matching workspace and turn", async (t) => {
  const { cfg, store, port } = fixture(t);
  const workspace = identity().workspaceId;
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async () => "检查改动",
  );
  store.matchProgress("om_a", 100, workspace, "修改文件");
  await live.tick();
  assert.equal(
    store.progressSummary("om_a", workspace, Date.now())?.details,
    "检查改动\n\n修改文件",
  );
  assert.equal(store.progressSummary("om_a", "other", Date.now()), undefined);
  store.matchProgress("om_a", 101, workspace, "运行命令");
  store.rememberProgressDetail("om_a", 100, workspace, "旧任务");
  assert.equal(store.progressSummary("om_a", workspace, Date.now())?.details, "运行命令");
  store.finishFeedback("om_a");
  assert.equal(store.progressSummary("om_a", workspace, Date.now()), undefined);
});

test("queued delivery stops reading progress before a later run by the same Agent", async (t) => {
  const { cfg, store, events, port } = fixture(t);
  let reads = 0,
    now = Date.now();
  t.mock.method(Date, "now", () => now);
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async () => "步骤 " + ++reads,
  );
  store.matchProgress("om_a", 1234);
  await live.tick();
  assert.equal(reads, 1);
  store.complete(store.getJob("om_a")!, ["answer"], identity());
  now += 6000;
  await live.tick();
  assert.equal(reads, 1);
  assert.equal(events.length, 2);
  assert.match(events[0]!, /步骤 1/);
  assert.equal(events[1], "om_a OnIt");
});

test("known rate limit failures are distinguished from an ambiguous turn", async (t) => {
  const { feedback, store, events } = fixture(t);
  store.setJob("om_a", "failed", "agent-a", "anchor", "turn_rate_limited");
  await feedback().tick();
  assert.match(events.join(" "), /限流/);
  assert.equal(events.at(-1), "om_a ERROR");
});

test("private messages show only a reaction for ten seconds and resume a single card after restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-private-feedback-"));
  let store = new Store(dir, "private");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  const raw = event();
  Object.assign(raw.message, {
    chat_type: "p2p",
    mentions: [],
    content: JSON.stringify({ text: "hello" }),
  });
  const input = normalizeEvent(raw, cfg, "ou_self")!.incoming;
  const events: string[] = [];
  const live = () =>
    new TaskFeedback(
      cfg,
      store,
      {
        async react(id, emoji) {
          events.push(id + " " + emoji);
          return "reaction";
        },
        async removeReaction(id, rid) {
          events.push(id + " remove " + rid);
        },
        async updateProgress(id, text) {
          events.push(id + " " + text);
        },
      },
      () => {},
    );
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.equal(store.accept(input), "accepted");
  await live().tick();
  assert.deepEqual(events, ["om_request OnIt"]);
  now += 9999;
  await live().tick();
  assert.deepEqual(store.due(), []);
  now++;
  await live().tick();
  assert.deepEqual(
    store.due().map((d) => d.id),
    ["progress:live:om_request"],
  );
  store.sent("progress:live:om_request", "om_dm_card");
  store.close();
  store = new Store(dir, "private");
  assert.equal(store.accept(input), "duplicate");
  store.setJob(input.messageId, "dispatching", "agent-a", "anchor");
  store.finishDispatch(store.getJob(input.messageId)!, "running", true);
  await live().tick();
  assert.deepEqual(store.due(), []);
  store.complete(store.getJob(input.messageId)!, ["answer"], identity());
  await live().tick();
  assert.deepEqual(events, ["om_request OnIt", "om_dm_card **等待处理** · 10 秒"]);
  store.sent("result:om_request:0", "om_dm_card");
  await live().tick();
  assert.deepEqual(events, [
    "om_request OnIt",
    "om_dm_card **等待处理** · 10 秒",
    "om_request remove reaction",
    "om_request DONE",
  ]);
  store.accept({ ...input, messageId: "om_failed" });
  store.setJob("om_failed", "failed", null, null, "media_failed");
  await live().tick();
  assert.equal(events.at(-1), "om_failed ERROR");
  store.accept({ ...input, messageId: "om_revoked" });
  route.userIds = [];
  await live().tick();
  assert.equal(events.length, 5);
  assert.deepEqual(store.pendingFeedback(), []);
});

test("a queued receipt updates only the existing card until the Agent starts", async (t) => {
  const { store, feedback, events } = fixture(t);
  const live = feedback();
  store.setJob("om_a", "dispatching", "agent-a", "anchor");
  store.finishDispatch(store.getJob("om_a")!, "running", true);
  await live.tick();
  assert.match(events[0]!, /om_card .*等待处理/s);
  assert.deepEqual(store.due(), []);
  store.observeActivity("om_a", 1, null);
  await live.tick();
  assert.match(events.at(-1)!, /om_card .*正在思考/s);
  assert.deepEqual(store.due(), []);
});

test("group answers keep the original card and mark DONE only after all segments arrive", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, events, feedback, accept } = fixture(t);
  const live = feedback();
  now += 2999;
  await live.tick();
  assert.doesNotMatch(events.join(" "), /· \d+ 秒/);
  now++;
  await live.tick();
  assert.match(events.at(-1)!, /\*\*正在思考\*\* · 3 秒/);
  now += 62000;
  await live.tick();
  assert.match(events.at(-1)!, /· 1 分 5 秒/);
  store.complete(store.getJob("om_a")!, ["one", "two"], identity());
  store.sent("result:om_a:0", "om_card");
  await live.tick();
  assert.ok(!events.includes("om_a DONE"));
  store.sent("result:om_a:1", "om_two");
  accept("om_b");
  await live.tick();
  await live.tick();
  assert.doesNotMatch(events.join(" "), /已送达|等待飞书|耗时/);
  assert.equal(events.filter((e) => e === "om_a DONE").length, 1);
  assert.deepEqual(store.due(), []);
  now += 10000;
  await live.tick();
  assert.deepEqual(
    store.due().map((d) => d.id),
    ["progress:live:om_b"],
  );
  assert.equal(store.pendingFeedback()[0]?.card, null);
});

test("a group answer on the original card survives restart and a failed second part", async (t) => {
  const f = fixture(t);
  f.store.complete(f.store.getJob("om_a")!, ["one", "two"], identity());
  f.store.sent("result:om_a:0", "om_card");
  const store = f.reopen();
  await f.feedback().tick();
  store.deliveryFailed("result:om_a:1", "failed", "rejected");
  await f.feedback().tick();
  assert.deepEqual(f.events, ["om_a OnIt", "om_a remove reaction-om_a", "om_a ERROR"]);
  assert.deepEqual(store.pendingFeedback(), []);
});

test("a failed group result stays visible, including after a follow-up", async (t) => {
  const { store, events, feedback, accept } = fixture(t);
  store.complete(store.getJob("om_a")!, ["answer"], identity());
  store.deliveryFailed("result:om_a:0", "unknown", "timeout");
  accept("om_b");
  await feedback().tick();
  assert.match(events.join(" "), /om_card .*待核对/s);
  assert.ok(events.includes("om_a ERROR"));
});

test("live activity updates without a progress file or a timer tick, and respects disabled sync", async (t) => {
  const { cfg, store, events, feedback } = fixture(t);
  const live = feedback();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 15000);
  await live.tick();
  assert.equal(events[0], "om_card **正在思考** · 15 秒");
  store.matchProgress("om_a", now, null, "查看文件\n搜索 ×3");
  await live.tick();
  assert.equal(events.at(-1), "om_card **正在处理** · 15 秒\n• 查看文件\n• 搜索 ×3…");
  const count = events.length;
  await live.tick();
  assert.equal(events.length, count);
  cfg.routes[0]!.tasks!.progress = false;
  await live.tick();
  assert.equal(events.at(-1), "om_card **正在思考** · 15 秒");
});

test("a late workspace read cannot open a card after the task has completed", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, port, cfg, accept } = fixture(t);
  store.finishFeedback("om_a");
  accept("om_b");
  store.setJob("om_b", "running", "agent-a", "anchor");
  store.matchProgress("om_b", now, identity().workspaceId, "运行命令");
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async () => {
      store.complete(store.getJob("om_b")!, ["done"], identity());
      return "stale information";
    },
  );
  now += 10000;
  await live.tick();
  assert.deepEqual(
    store.due().map((d) => d.id),
    ["result:om_b:0"],
  );
  assert.equal(store.delivery("progress:live:om_b"), undefined);
});

test("a public summary or plan suppresses activity, and permission waits suppress both", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, cfg, port, events } = fixture(t);
  store.matchProgress("om_a", now, identity().workspaceId, "查资料\n搜索 ×3");
  let summary: string | undefined = "已定位问题，正在验证修复。";
  const live = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async () => summary,
  );
  now += 10000;
  await live.tick();
  assert.match(events[0]!, /已定位问题/);
  assert.doesNotMatch(events[0]!, /搜索|查资料/);
  summary = "✅ 分析\n🔵 验证\n已完成 1/2 步";
  now += 5000;
  await live.tick();
  assert.match(events.at(-1)!, /验证/);
  assert.doesNotMatch(events.at(-1)!, /搜索|查资料/);
  summary = undefined;
  now += 5000;
  await live.tick();
  assert.match(events.at(-1)!, /搜索 ×3/);
  store.setJob("om_a", "permission", "agent-a", "anchor");
  await live.tick();
  assert.match(events.at(-1)!, /确认权限/);
  assert.doesNotMatch(events.at(-1)!, /搜索|查资料|验证/);
});

test("live edit failures skip old frames without delaying the newest progress", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, port, events, feedback } = fixture(t);
  const live = feedback(),
    edit = port.updateProgress;
  port.updateProgress = async () => {
    throw Error("transient");
  };
  for (let i = 0; i < 6; i++) {
    store.matchProgress("om_a", 1, null, "搜索 ×" + (i + 1));
    await live.tick();
    now += 3000;
  }
  assert.equal(store.pendingFeedback()[0]?.attempts, 6);
  port.updateProgress = edit;
  store.matchProgress("om_a", 1, null, "验证");
  await live.tick();
  assert.match(events.at(-1)!, /验证/);
  assert.equal(store.pendingFeedback()[0]?.attempts, 0);
});

test("private milestones share a live card with steps, with independent group visibility", async (t) => {
  const { cfg, store, port, events } = fixture(t);
  const route = cfg.routes[0]!;
  cfg.hidePrivateProgressDetails = false;
  cfg.hideProgressDetails = true;
  store.matchProgress("om_a", 1234, "workspace-agent-a", "修改文件", "构建完成");
  const feedback = new TaskFeedback(
    cfg,
    store,
    port,
    () => {},
    () => true,
    async () => "🔵 验证\n已完成 0/1 步",
  );
  await feedback.tick();
  assert.doesNotMatch(events.join(" "), /验证|修改文件|构建完成/);
  route.chatType = "p2p";
  await feedback.tick();
  assert.match(events.at(-1)!, /构建完成\n\n🔵 验证/);
  cfg.hidePrivateProgressDetails = true;
  cfg.hideProgressDetails = false;
  await feedback.tick();
  assert.doesNotMatch(events.at(-1)!, /验证|修改文件|构建完成/);
  route.chatType = "group";
  await feedback.tick();
  assert.match(events.at(-1)!, /验证/);
  assert.doesNotMatch(events.at(-1)!, /构建完成/);
});
