import { pluginAction } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.js";
import type { BridgeContext } from "../server/actions.js";
import { config, identity } from "./helpers.js";
import { DestinationUnavailableError } from "../server/source.js";
import { Paseo } from "../server/paseo.js";
import { configSchema } from "../server/config.js";
import { DeliveryError } from "../server/worker.js";

test("plugin sends respect accepted room input, including in-flight replies and restarted proactive sends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-fence-")),
    cfg = config(dir),
    route = cfg.routes[0]!;
  let store = new Store(dir, "test");
  const agentId = "agent-a";
  Object.assign(route, {
    agent: undefined,
    reviewers: {},
    proactiveWorkspaceIds: ["workspace-agent-a"],
  });
  const context: BridgeContext = {
    config: cfg,
    store,
    ready: () => true,
    describeAgent: async (id) => identity(id),
    validateReply: async () => {},
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (input: object) => pluginAction(context, route.id, agentId, { kind: "send", input });
  const accept = (messageId: string, conversation: string) =>
    store.accept(
      {
        routeId: route.id,
        messageId,
        conversation,
        senderType: "user",
        senderId: "ou_person",
        text: "new order",
      },
      true,
      false,
    );
  for (const root of ["om_root", "om_other"]) {
    const id = "plugin:team:agent-a:" + root;
    store.requestDelivery({
      id,
      routeId: route.id,
      conversation: null,
      replyTo: null,
      text: "question",
      mentions: [],
      source: { kind: "agent", agent: identity() },
    });
    store.sent(id, root);
    accept(root + "-reply", root);
  }
  const original = {
    idempotencyKey: "first_output",
    replyTo: "om_root-reply",
    text: "first answer",
  };
  const queued = await (await post(original)).json();
  const ambiguous = await (
    await post({ ...original, idempotencyKey: "unconfirmed_output" })
  ).json();
  store.sending(ambiguous.id);
  store.deliveryFailed(ambiguous.id, "unknown", "feishu_transport_unconfirmed");
  const other = await (
    await post({ ...original, idempotencyKey: "other_topic", replyTo: "om_other-reply" })
  ).json();
  store.setJob("om_root-reply", "running", agentId, "anchor");
  const job = store.getJob("om_root-reply")!;
  store.complete(job, ["automatic final"], identity());
  store.notify(job, "permission", "approval needed");
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  context.validateReply = async () => {
    entered.resolve();
    await resume.promise;
  };
  const late = post({ ...original, idempotencyKey: "racing_output" });
  await entered.promise;
  accept("om_corrected", "om_root");
  resume.resolve();
  const refused = await late;
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "newer_topic_input" });
  assert.equal(store.delivery("plugin:team:agent-a:racing_output"), undefined);
  assert.equal(store.delivery(queued.id)?.state, "superseded");
  assert.equal(store.delivery(ambiguous.id)?.state, "superseded_unconfirmed");
  assert.equal(store.delivery("result:om_root-reply:0")?.state, "superseded");
  assert.equal(store.delivery("permission:om_root-reply")?.state, "queued");
  assert.equal(store.delivery(other.id)?.state, "queued");
  assert.equal(store.deliveryBlocked(route.id), false);
  assert.equal((await (await post(original)).json()).state, "superseded"); // idempotent status, not a replay
  assert.equal((await post({ ...original, idempotencyKey: "different_key" })).status, 409);
  const proactive = { idempotencyKey: "proactive_output", text: "new outbound request" };
  const noQuote = await post(proactive);
  assert.equal(noQuote.status, 409);
  assert.deepEqual(await noQuote.json(), { error: "active_topic_reply_to_required" });
  assert.equal(
    (await post({ ...original, idempotencyKey: "current_key", replyTo: "om_corrected" })).status,
    202,
  );
  for (const id of ["om_corrected", "om_other-reply"])
    store.setJob(id, "completed", agentId, "anchor");
  const idle = await post(proactive);
  assert.equal(idle.status, 202);
  const { id } = await idle.json();
  store.sending(id);
  context.describeAgent = async (caller) => {
    accept("om_arrived", "om_root");
    store.setJob("om_arrived", "completed", agentId, "anchor");
    return identity(caller);
  };
  const raced = await post({ ...proactive, idempotencyKey: "new_proactive" });
  assert.equal(raced.status, 409);
  assert.deepEqual(await raced.json(), { error: "newer_topic_input" });
  store.close();
  context.store = store = new Store(dir, "test");
  const recovered = store.delivery(id)!;
  assert.equal(recovered.state, "queued");
  assert.equal(
    store.outputFence(route.id, null, null, agentId, recovered.proactiveEpoch),
    "newer_topic_input",
  );
  store.retireOutput(recovered);
  assert.equal(store.delivery(id)?.state, "superseded_unconfirmed");
});

test("concurrent identity lookups cannot exceed route outbox capacity", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-capacity-")),
    store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir);
  Object.assign(cfg.routes[0]!, {
    agent: undefined,
    reviewers: {},
    proactiveWorkspaceIds: ["workspace-agent-a"],
  });
  let entered = 0,
    release!: () => void,
    bothEntered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    bothEntered = resolve;
  });
  const context: BridgeContext = {
    config: cfg,
    store,
    ready: () => true,
    validateReply: async () => {},
    describeAgent: async (id) => {
      if (++entered === 2) bothEntered();
      await gate;
      return identity(id);
    },
  };
  for (let index = 0; index < 99; index++)
    store.requestDelivery({
      id: `existing-${index}`,
      routeId: "team",
      conversation: null,
      replyTo: null,
      text: "existing",
      mentions: [],
      source: { kind: "bridge" },
    });
  const send = (idempotencyKey: string) =>
    pluginAction(context, "team", "agent-a", {
      kind: "send",
      input: { idempotencyKey, text: "next" },
    });
  const first = send("capacity_a"),
    second = send("capacity_b");
  await ready;
  release();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [202, 429]);
  assert.equal(store.pendingDeliveries("team"), 100);
});

// A minimal Word package with content types, document relationship and a one-paragraph body.
const word = Buffer.from(
  `
UEsDBBQAAAAIAIGShF33S4B1wgAAAHYBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QuQ7CMAyGX6XKiqgRAwOiLMAKDLyAlbpt
RC7FLsfbk3INCBjt//gsLw7XSFxcnPVcqU4kzgFYd+SQyxDJZ6UJyaHkMbUQUR+xJZhOJjPQwQt5GcvQoZaLNTXYWyk2l7xmE3yl
EllWxephHFiVwhit0ShZh5OvPyjjJ6HMybuHOxN5lA0KvhIG5TfgmdudKCVTU7HHJFt02QXnkGqog+5dTpb/a77cGZrGaHrnh7aY
giZm41tny7fi0PjX/XB/9/IGUEsDBBQAAAAIAIGShF1hey9DiQAAAPIAAAALAAAAX3JlbHMvLnJlbHONzzsOAiEQBuCrEA6ws1pY
GKCy2dZ4AQLDIy6PDBj19lJYrMbCcuaffH9GnHHVPZbcQqyNPdKam+Sh93oEaCZg0m0qFfNIXKGk+xjJQ9Xmqj3Cfp4PQFuDK7E1
2WIlp8XuOLs8K/5jF+eiwVMxt4S5/6j4uhiyJo9d8nshC/a9ngbLQQn4eFG9AFBLAwQUAAAACACBkoRdMR40z3cAAACiAAAAEQAA
AHdvcmQvZG9jdW1lbnQueG1sRc7BCsMgDAbgVxl9gKXssIM4T3sRp7YVGiNJit3br3aMXb6QP4TENhMpbJiKXnZci5j2GBbVagAk
LAm9XKmmcswmYvR6tDxDI46VKSSRXGZc4TaOd0Cfy+BsMy+K715rhzvqnr8zU95142Shp10+raffTfh/5T5QSwECFAMUAAAACACB
koRd90uAdcIAAAB2AQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAIAIGShF1hey9DiQAA
APIAAAALAAAAAAAAAAAAAACAAfMAAABfcmVscy8ucmVsc1BLAQIUAxQAAAAIAIGShF0xHjTPdwAAAKIAAAARAAAAAAAAAAAAAACA
AaUBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAABLAgAAAAA=
`,
  "base64",
);

test("a Word snapshot can only enter its plugin Agent’s verified local task topic", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-document-")),
    store = new Store(dir, "test");
  const workspaceDirectory = mkdtempSync(join(dir, "worktree-"));
  const base = config(dir),
    project = { name: "docs", projectId: "project-docs", repository: "example/docs" };
  const cfg = configSchema.parse({
    ...base,
    routes: [
      ...base.routes,
      {
        id: "tasks",
        chatId: "oc_tasks",
        chatType: "group",
        reviewers: {},
        userIds: ["ou_person"],
        tasks: { projects: [project], provider: "codex", modeId: "auto" },
      },
      { id: "reviews", chatId: "oc_reviews", chatType: "group", reviewers: {} },
    ],
  });
  const actor = identity(),
    agent = {
      id: actor.agentId,
      title: actor.agentName,
      workspaceId: actor.workspaceId,
      archivedAt: null as string | null,
    };
  const workspace = {
    id: actor.workspaceId,
    name: actor.workspaceName,
    workspaceDirectory,
    workspaceKind: "worktree",
    projectId: project.projectId,
    archivingAt: null as string | null,
  };
  const daemon = { serverId: cfg.paseo.serverId };
  const home = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(() => {
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
  });
  const localIdentity = join(dir, "server-id");
  writeFileSync(localIdentity, daemon.serverId);
  const adapter = new Paseo(cfg, store, () => {});
  let lookups = 0,
    validations = 0,
    rejectReply = false;
  Reflect.set(adapter, "client", {
    isConnected: true,
    getLastServerInfoMessage: () => daemon,
    fetchAgent: async () => {
      lookups++;
      return { agent };
    },
    fetchWorkspaces: async () => ({ entries: [workspace] }),
  });
  const context: BridgeContext = {
    config: cfg,
    store,
    ready: () => true,
    describeAgent: (id) => adapter.describe(id),
    describeTaskWorkspace: (id, w, p) => adapter.describeTaskWorkspace(id, w, p),
    validateReply: async (route, message, root) => {
      validations++;
      assert.equal(route.id, "tasks");
      assert.equal(message, "om_followup");
      assert.equal(root, "om_task");
      if (rejectReply) throw new DeliveryError("permanent", "invalid_reply");
    },
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (input: object, route = "tasks", id = actor.agentId) =>
    pluginAction(context, route, id, { kind: "send", input });
  const accept = (routeId: string, messageId: string, conversation = messageId, start = false) =>
    store.accept(
      {
        routeId,
        messageId,
        conversation,
        senderId: "ou_person",
        senderType: "user",
        text: "fixture",
      },
      true,
      start,
    );
  accept("tasks", "om_task", "om_task", true);
  accept("tasks", "om_followup", "om_task");
  accept("tasks", "om_review");
  store.bind("tasks", "om_review", actor.agentId);
  accept("reviews", "om_other");
  store.bind("reviews", "om_other", actor.agentId);
  const input = {
    idempotencyKey: "document_001",
    documentPath: "report.docx",
    replyTo: "om_followup",
  };
  for (const extra of [
    { text: "body" },
    { recipient: "someone" },
    { reviewer: "someone" },
    { mentions: [] },
    { chatId: "another" },
    { workspaceDirectory },
    { data: "bytes" },
  ])
    assert.equal((await post({ ...input, ...extra })).status, 400);
  assert.equal(
    (await post({ documentPath: "report.docx", idempotencyKey: "document_001" })).status,
    400,
  );
  assert.equal((await post({ ...input, replyTo: "om_other-reply" }, "reviews")).status, 403);
  assert.equal((await post({ ...input, replyTo: "om_review" })).status, 403);
  assert.equal((await post({ ...input, replyTo: "om_unbound" })).status, 403);
  assert.equal((await post(input)).status, 403);
  store.bind("tasks", "om_task", actor.agentId);
  assert.equal((await post(input)).status, 403); // Task not yet assigned a workspace.
  const job = store.getJob("om_task")!;
  store.chooseProject(job, { project, pr: null });
  store.recordWorkspace(job, actor);
  assert.equal((await post(input, "tasks", "other-agent")).status, 403);
  const localUrl = cfg.paseo.url;
  cfg.paseo.url = "wss://elsewhere.example/ws";
  assert.equal((await post(input)).status, 403);
  cfg.paseo.url = localUrl;
  writeFileSync(localIdentity, "a-different-daemon");
  assert.equal((await post(input)).status, 403);
  assert.equal(lookups, 0);
  writeFileSync(localIdentity, daemon.serverId);
  agent.workspaceId = workspace.id = "another-workspace";
  assert.equal((await post(input)).status, 403);
  agent.workspaceId = workspace.id = actor.workspaceId;
  workspace.workspaceKind = "directory";
  assert.equal((await post(input)).status, 403);
  workspace.workspaceKind = "worktree";
  workspace.projectId = "another-project";
  assert.equal((await post(input)).status, 403);
  workspace.projectId = project.projectId;
  agent.archivedAt = "archived";
  assert.equal((await post(input)).status, 403);
  agent.archivedAt = null;
  assert.equal(validations, 0);
  rejectReply = true;
  assert.equal((await post(input)).status, 409); // Check the live Feishu target before opening a missing file.
  rejectReply = false;
  assert.equal((await post(input)).status, 400);
  const path = join(workspaceDirectory, input.documentPath);
  writeFileSync(path, word);
  const concurrent = await Promise.all([post(input), post(input)]);
  assert.deepEqual(concurrent.map((result) => result.status).sort(), [200, 202]);
  const status = await concurrent[0]!.json();
  assert.deepEqual(status.source, { kind: "agent", agent: actor });
  assert.equal(JSON.stringify(status).includes("report.docx"), false);
  assert.equal(store.delivery(status.id)?.conversation, "om_task");
  assert.deepEqual(store.documentData(status.id), word);
  rmSync(path);
  const attachment = { ...input, documentPath: "report.yaml", idempotencyKey: "attachment_001" };
  writeFileSync(join(workspaceDirectory, attachment.documentPath), "status: processed");
  assert.equal((await post(attachment)).status, 400);
  assert.equal((await post({ ...attachment, taskFile: true }, "tasks", "other-agent")).status, 403);
  const sentFile = await post({ ...attachment, taskFile: true });
  assert.equal(sentFile.status, 202);
  const fileId = (await sentFile.json()).id;
  assert.equal(store.delivery(fileId)?.conversation, "om_task");
  assert.equal(store.documentData(fileId).toString(), "status: processed");
  const beforeReplay = validations;
  assert.equal((await post(input)).status, 200);
  assert.equal((await post({ ...input, documentPath: "absent.docx" })).status, 409);
  assert.equal((await post({ ...input, replyTo: "om_task" })).status, 409);
  assert.equal(
    (
      await post({
        idempotencyKey: input.idempotencyKey,
        replyTo: input.replyTo,
        text: "substitute",
      })
    ).status,
    409,
  );
  assert.equal(validations, beforeReplay);
  assert.equal(
    (
      await pluginAction(context, "tasks", "other-agent", {
        kind: "receipt",
        key: input.idempotencyKey,
      })
    ).status,
    404,
  );
  // An accepted correction fences new Word submissions during Feishu lookup, and releases the old snapshot.
  context.validateReply = async () => {
    accept("tasks", "om_correction", "om_task");
  };
  writeFileSync(path, word);
  const stale = await post({ ...input, idempotencyKey: "document_race" });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "newer_topic_input" });
  assert.equal(store.delivery("plugin:tasks:agent-a:document_race"), undefined);
  assert.equal((await (await post(input)).json()).state, "superseded");
  assert.throws(() => store.documentData(status.id), /document_data_missing/);
  context.validateReply = async () => {};
  context.describeAgent = async (id) => identity(id);
  const text = { idempotencyKey: "plugin_text", text: "revised answer" };
  const refused = await post({ ...text, replyTo: "om_task" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "newer_topic_input" });
  const noQuote = await post(text);
  assert.equal(noQuote.status, 409);
  assert.deepEqual(await noQuote.json(), { error: "task_reply_to_required" });
  assert.equal((await post(text, "tasks", "another-agent")).status, 403);
  store.setJob("om_other", "completed", actor.agentId, "anchor");
  assert.equal((await post(text, "reviews")).status, 403);
  assert.equal((await post({ ...text, replyTo: "om_correction" })).status, 202);
  store.accept(
    {
      routeId: "tasks",
      conversation: "om_task",
      messageId: "om_stop",
      senderType: "user",
      senderId: "ou_person",
      text: "/stop",
    },
    true,
  );
  assert.equal(store.delivery("plugin:tasks:agent-a:plugin_text")?.state, "superseded");
  const stopped = await post({ ...text, idempotencyKey: "after_stop", replyTo: "om_stop" });
  assert.equal(stopped.status, 409);
  assert.deepEqual(await stopped.json(), { error: "topic_stopped" });
});
