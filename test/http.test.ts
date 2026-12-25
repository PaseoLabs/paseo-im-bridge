import { pluginAction } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";
import { Store } from "../server/store.js";
import { listen, type HttpContext } from "../server/http.js";
import { config, identity } from "./helpers.js";
import { DestinationUnavailableError } from "../server/source.js";
import { Paseo } from "../server/paseo.js";
import { configSchema } from "../server/config.js";
import { DeliveryError } from "../server/worker.js";

test("HTTP bearer scope, mentions, reply binding and idempotency fail closed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-http-"));
  const store = new Store(dir, "test");
  let context: HttpContext | undefined;
  const server = await listen(0, () => context);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const cfg = config(dir, address.port),
    token = "test-token-".repeat(5);
  context = {
    config: cfg,
    secrets: { appSecret: "test", tokens: new Map([["FEISHU_TEAM_TOKEN", token]]) },
    store,
    ready: () => true,
    status: () => ({ connected: true }),
    validateReply: async () => {},
    describeAgent: async (id) => identity(id),
  };
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${address.port}`;
  const send = (input: object, auth = token, origin?: string) =>
    fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${auth}`,
        "content-type": "application/json",
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify(input),
    });
  const request = { idempotencyKey: "request_001", text: "hello", mentions: ["ou_owner"] };
  assert.equal((await send(request, "wrong")).status, 401);
  assert.equal((await send(request, token, "https://untrusted.example")).status, 403);
  assert.equal((await send({ ...request, mentions: ["all"] })).status, 403);
  assert.equal((await send({ ...request, replyTo: "om_unbound" })).status, 403);
  assert.equal((await send(request)).status, 202);
  assert.equal((await send(request)).status, 200);
  assert.equal((await send({ ...request, text: "changed" })).status, 409);
  assert.equal(store.pendingDeliveries("team"), 1);
  store.requestDelivery({
    id: "outbound:other:private_001",
    routeId: "other",
    conversation: null,
    replyTo: null,
    text: "private",
    mentions: [],
    source: { kind: "bridge" },
  });
  const unknown = await fetch(`${base}/v1/messages/private_001`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(unknown.status, 404);
  const status = await fetch(`${base}/v1/status`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const data = await status.json();
  assert.equal(data.counts["outbox.queued"], 1);
  cfg.routes[0]!.senders.push({ agentId: "agent-b", tokenEnv: "AGENT_B_TOKEN" });
  const tokenB = "agent-b-token-".repeat(4);
  context.secrets.tokens.set("AGENT_B_TOKEN", tokenB);
  assert.equal((await send({ ...request, agentId: "agent-b" })).status, 400);
  const statusB = () =>
    fetch(`${base}/v1/messages/${request.idempotencyKey}`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
  assert.equal((await statusB()).status, 404);
  const resultB = await send(request, tokenB);
  assert.equal(resultB.status, 202);
  const deliveryB = await resultB.json();
  assert.deepEqual(deliveryB.source, { kind: "agent", agent: identity("agent-b") });
  assert.notEqual(deliveryB.id, `outbound:team:agent-a:${request.idempotencyKey}`);
  assert.equal((await statusB()).status, 200);
  store.sent(`outbound:team:agent-a:${request.idempotencyKey}`, "om_agent_a");
  const reply = { ...request, idempotencyKey: "reply_001", replyTo: "om_agent_a" };
  assert.equal((await send(reply, tokenB)).status, 403);
  assert.equal((await send(reply)).status, 202);
  t.mock.method(context, "describeAgent", async (id: string) => ({
    ...identity(id),
    agentName: "Renamed",
  }));
  const retry = await send(request);
  assert.equal(retry.status, 200);
  assert.deepEqual((await retry.json()).source, { kind: "agent", agent: identity() });
  t.mock.method(context, "describeAgent", async () => {
    throw new DestinationUnavailableError("agent_unavailable");
  });
  assert.equal((await send({ ...request, idempotencyKey: "archived_001" })).status, 410);
  assert.equal(store.delivery("outbound:team:agent-a:archived_001"), undefined);
  await assert.rejects(
    listen(address.port, () => undefined),
    { code: "EADDRINUSE" },
  );
});

test("credential sends respect accepted room input, including in-flight replies and restarted proactive sends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-fence-")),
    cfg = config(dir),
    route = cfg.routes[0]!;
  let store = new Store(dir, "test");
  const agentId = "agent-a",
    token = "fixture-token";
  const context: HttpContext = {
    config: cfg,
    store,
    secrets: { appSecret: "fixture", tokens: new Map([["FEISHU_TEAM_TOKEN", token]]) },
    ready: () => true,
    status: () => ({}),
    describeAgent: async (id) => identity(id),
    validateReply: async () => {},
  };
  const server = await listen(0, () => context),
    address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (input: object) =>
    fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  const accept = (messageId: string, conversation: string) =>
    store.accept({
      routeId: route.id,
      messageId,
      conversation,
      senderType: "user",
      senderId: "ou_person",
      text: "new order",
    });
  accept("om_root", "om_root");
  store.bind(route.id, "om_root", agentId);
  accept("om_other", "om_other");
  store.bind(route.id, "om_other", agentId);
  const original = { idempotencyKey: "first_output", replyTo: "om_root", text: "first answer" };
  const queued = await (await post(original)).json();
  const ambiguous = await (
    await post({ ...original, idempotencyKey: "unconfirmed_output" })
  ).json();
  store.sending(ambiguous.id);
  store.deliveryFailed(ambiguous.id, "unknown", "feishu_transport_unconfirmed");
  const other = await (
    await post({ ...original, idempotencyKey: "other_topic", replyTo: "om_other" })
  ).json();
  store.setJob("om_root", "running", agentId, "anchor");
  const job = store.getJob("om_root")!;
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
  assert.equal(store.delivery("outbound:team:agent-a:racing_output"), undefined);
  assert.equal(store.delivery(queued.id)?.state, "superseded");
  assert.equal(store.delivery(ambiguous.id)?.state, "superseded_unconfirmed");
  assert.equal(store.delivery("result:om_root:0")?.state, "superseded");
  assert.equal(store.delivery("permission:om_root")?.state, "queued");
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
  for (const id of ["om_corrected", "om_other"]) store.setJob(id, "completed", agentId, "anchor");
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

test("dashboard is read-only, route-scoped and never exposes bodies or credentials", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-dashboard-"));
  const store = new Store(dir, "test");
  let context: HttpContext | undefined;
  const server = await listen(0, () => context);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const cfg = config(dir, address.port),
    token = "dashboard-route-token-".repeat(3);
  cfg.routes.push({
    ...cfg.routes[0]!,
    id: "other",
    chatId: "oc_other_private",
    senders: [{ agentId: "other-agent", tokenEnv: "OTHER_TOKEN" }],
  });
  context = {
    config: cfg,
    secrets: {
      appSecret: "app-secret-never-expose",
      tokens: new Map([
        ["FEISHU_TEAM_TOKEN", token],
        ["OTHER_TOKEN", "other-token-".repeat(4)],
      ]),
    },
    store,
    ready: () => true,
    status: () => ({ feishu: "connected", paseo: { connected: true } }),
    validateReply: async () => {},
    describeAgent: async (id) => identity(id),
  };
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.accept({
    messageId: "om_own",
    routeId: "team",
    conversation: "om_own",
    senderId: "ou_private_sender",
    senderType: "user",
    text: "inbound-private-body",
  });
  store.setJob("om_own", "unknown", "agent-a", "private-timeline-anchor", "dispatch_ack_unknown");
  store.bind("team", "om_own", "agent-a");
  store.bind("other", "other-conversation", "other-agent");
  store.requestDelivery({
    id: "own-delivery",
    routeId: "team",
    conversation: "om_own",
    replyTo: "om_own",
    text: "outbound-private-body",
    mentions: [],
    source: { kind: "agent", agent: identity() },
  });
  store.requestDelivery({
    id: "other-delivery",
    routeId: "other",
    conversation: null,
    replyTo: null,
    text: "other-private-body",
    mentions: [],
    source: { kind: "bridge" },
  });
  const base = `http://127.0.0.1:${address.port}`,
    url = `${base}/ui/api/snapshot`;
  const headers = { authorization: `Bearer ${token}`, origin: base };
  const inspect = base + "/ui/api/feishu";
  const viewer = "viewer-".repeat(6);
  context.secrets.viewers = new Map([["other", viewer]]);
  context.inspectFeishu = async (route) => ({ route: route.id });
  assert.equal((await fetch(inspect)).status, 401);
  assert.equal((await fetch(inspect, { headers })).status, 403);
  const readOnly = { ...headers, authorization: "Bearer " + viewer };
  assert.deepEqual(await (await fetch(inspect, { headers: readOnly })).json(), { route: "other" });
  assert.equal((await fetch(inspect, { method: "POST", headers: readOnly })).status, 405);
  assert.equal((await fetch(url)).status, 401);
  assert.equal(
    (await fetch(url, { headers: { ...headers, authorization: "Bearer wrong" } })).status,
    401,
  );
  assert.equal(
    (await fetch(url, { headers: { ...headers, origin: "https://untrusted.example" } })).status,
    403,
  );
  assert.equal((await fetch(url, { headers: { ...headers, origin: "null" } })).status, 403);
  const wrongHostStatus = await new Promise<number>((resolve, reject) => {
    const request = get(url, { headers: { ...headers, host: "untrusted.example" } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
  });
  assert.equal(wrongHostStatus, 403);
  assert.equal((await fetch(url, { method: "POST", headers })).status, 405);
  assert.equal(
    (await fetch(`${base}/v1/messages`, { method: "POST", headers, body: "{}" })).status,
    403,
  );
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  const body = await response.text(),
    data = JSON.parse(body);
  assert.equal(data.route.id, "team");
  assert.deepEqual(data.bindings, [{ conversation: "om_own", agentId: "agent-a" }]);
  assert.deepEqual(data.counts, { "inbox.unknown": 1, "outbox.queued": 1 });
  assert.equal(data.attention.length, 1);
  assert.equal(data.attention[0].id, "om_own");
  assert.equal(data.attention[0].agentId, "agent-a");
  assert.equal(data.attention[0].error, "dispatch_ack_unknown");
  assert.deepEqual((await (await fetch(url, { headers: readOnly })).json()).attention, []);
  assert.match(await page.text(), /异常处理/);
  new Function(await (await fetch(base + "/ui/app.js")).text());
  assert.equal(
    data.activity.find((row: { id: string }) => row.id === "om_own").error,
    "dispatch_ack_unknown",
  );
  assert.equal(
    data.activity.find((row: { id: string }) => row.id === "own-delivery").state,
    "queued",
  );
  for (const secret of [
    token,
    "app-secret-never-expose",
    cfg.feishu.appId,
    "ou_private_sender",
    "private-timeline-anchor",
    "inbound-private-body",
    "outbound-private-body",
    "other-private-body",
    "other-conversation",
    "other-agent",
    "oc_other_private",
  ])
    assert.equal(body.includes(secret), false, `must not expose ${secret}`);
  assert.equal(store.pendingDeliveries("team"), 1);
});

test("concurrent identity lookups cannot exceed route outbox capacity", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-capacity-")),
    store = new Store(dir, "test");
  let context: HttpContext | undefined;
  const server = await listen(0, () => context),
    address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = config(dir, address.port),
    token = "capacity-token-".repeat(4);
  let entered = 0,
    release!: () => void,
    bothEntered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    bothEntered = resolve;
  });
  context = {
    config: cfg,
    secrets: { appSecret: "unused", tokens: new Map([["FEISHU_TEAM_TOKEN", token]]) },
    store,
    ready: () => true,
    status: () => ({}),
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
    fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey, text: "next" }),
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
    paseo: { ...base.paseo, pluginTokenFile: "test.token" },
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
  const token = "fixture-legacy";
  const context: HttpContext = {
    config: cfg,
    store,
    secrets: { appSecret: "unused", tokens: new Map([["FEISHU_TEAM_TOKEN", token]]) },
    ready: () => true,
    status: () => ({}),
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
  const server = await listen(0, () => context),
    address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${address.port}/v1/messages`;
  const post = (input: object, route = "tasks", id = actor.agentId, credential?: string) =>
    credential
      ? fetch(url, {
          method: "POST",
          headers: {
            authorization: "Bearer " + credential,
            "content-type": "application/json",
            ...(route ? { "x-paseo-feishu-route": route, "x-paseo-feishu-agent": id } : {}),
          },
          body: JSON.stringify(input),
        })
      : pluginAction(context, route, id, { kind: "send", input });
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
  accept("team", "om_legacy");
  store.bind("team", "om_legacy", actor.agentId);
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
  assert.equal((await post(input, "tasks", actor.agentId, token)).status, 401);
  assert.equal(
    (await post({ ...input, replyTo: "om_legacy" }, "", actor.agentId, token)).status,
    403,
  );
  assert.equal((await post({ ...input, replyTo: "om_other" }, "reviews")).status, 403);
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
  assert.equal((await post(text, "tasks", "another-agent")).status, 202);
  store.setJob("om_other", "completed", actor.agentId, "anchor");
  assert.equal((await post(text, "reviews")).status, 202);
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
