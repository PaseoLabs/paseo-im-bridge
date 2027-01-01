import { groupNotice } from "../server/chat-commands.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, type Incoming } from "../server/store.js";
import { identity } from "./helpers.js";

const incoming = (messageId: string, senderType: "user" | "bot" = "user"): Incoming => ({
  messageId,
  routeId: "team",
  conversation: messageId,
  senderId: "ou_person",
  senderType,
  text: "request",
});
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-store-"));
  const store = new Store(dir, "app:tenant:server:18767");
  t.after(() => {
    try {
      store.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir };
}

test("acceptance is durable and message replay cannot create another job", (t) => {
  const { store, dir } = fixture(t);
  assert.equal(store.accept(incoming("message-a")), "accepted");
  assert.equal(store.accept(incoming("message-a")), "duplicate");
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(reopened.accept(incoming("message-a")), "duplicate");
    assert.equal(reopened.jobs(["queued"]).length, 1);
    assert.throws(() => new Store(dir, "another-app"), /another app/);
  } finally {
    reopened.close();
  }
});

test("legacy text jobs and queued media survive inbox migration and restart without changing replay semantics", (t) => {
  const { store, dir } = fixture(t);
  store.accept(incoming("old-text"));
  store.close();
  const legacy = new DatabaseSync(join(dir, "bridge.sqlite"));
  try {
    legacy.exec("ALTER TABLE inbox DROP COLUMN media_kind");
  } finally {
    legacy.close();
  }
  const migrated = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(migrated.getJob("old-text")?.text, "request");
    assert.equal(migrated.getJob("old-text")?.mediaKind, undefined);
    for (const kind of ["images", "merge_forward"] as const) {
      assert.equal(
        migrated.accept({ ...incoming(kind), mediaKind: kind, text: "图文" }),
        "accepted",
      );
    }
  } finally {
    migrated.close();
  }
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(reopened.accept(incoming("images")), "duplicate");
    assert.deepEqual(
      reopened.jobs(["queued"]).map((job) => [job.messageId, job.mediaKind, job.text]),
      [
        ["old-text", undefined, "request"],
        ["images", "images", "图文"],
        ["merge_forward", "merge_forward", "图文"],
      ],
    );
  } finally {
    reopened.close();
  }
});

test("crash at dispatch boundary is unknown, never queued for replay", (t) => {
  const { store, dir } = fixture(t);
  store.accept(incoming("message-a"));
  store.setJob("message-a", "dispatching", "agent-a", "anchor");
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(reopened.getJob("message-a")?.state, "unknown");
    assert.deepEqual(reopened.jobs(["queued"]), []);
    assert.equal(reopened.abandon("inbox", "message-a"), true);
    assert.equal(reopened.getJob("message-a")?.state, "abandoned");
  } finally {
    reopened.close();
  }
});

test("bot budget cannot be bypassed with new roots or duplicates", (t) => {
  const { store } = fixture(t);
  assert.equal(store.accept(incoming("bot-1", "bot")), "accepted");
  assert.equal(store.accept(incoming("bot-1", "bot")), "duplicate");
  assert.equal(store.accept(incoming("bot-2", "bot")), "accepted");
  assert.equal(store.accept(incoming("bot-3", "bot")), "bot_limit");
  assert.equal(store.accept(incoming("human-reset")), "accepted");
  assert.equal(store.accept(incoming("bot-3", "bot")), "accepted");
});

test("multipart results are atomic, ordered, and blocked behind uncertain head", (t) => {
  const { store } = fixture(t);
  store.accept(incoming("message-a"));
  store.setJob("message-a", "running", "agent-a", "anchor");
  const job = store.getJob("message-a")!;
  store.complete(job, ["first", "second"], identity());
  assert.equal(store.getJob("message-a")?.state, "completed");
  assert.deepEqual(
    store.due().map((d) => d.text),
    ["[1/2] first"],
  );
  store.retry("result:message-a:0", 60000, "rate_limit");
  assert.deepEqual(store.due(), []);
  store.deliveryFailed("result:message-a:0", "unknown", "ack_lost");
  assert.deepEqual(store.due(), []);
  store.sent("result:message-a:0", "om_sent");
  assert.deepEqual(
    store.due().map((d) => d.text),
    ["[2/2] second"],
  );
  assert.equal(store.conversationForMessage("team", "om_sent"), "message-a");
  assert.equal(store.conversationForMessage("other", "om_sent"), undefined);
});

test("idempotency key conflict rejects changed content and target", (t) => {
  const { store } = fixture(t);
  const input = {
    id: "request-a",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "one",
    mentions: [],
    source: { kind: "bridge" as const },
  };
  const first = store.requestDelivery(input);
  assert.deepEqual(store.requestDelivery(input), first);
  assert.throws(() => store.requestDelivery({ ...input, text: "two" }), /different request/);
  assert.throws(() => store.requestDelivery({ ...input, routeId: "other" }), /different request/);
});

test("document retries use the first snapshot and uploaded key across restart, then release the bytes on send", (t) => {
  const { store, dir } = fixture(t);
  const request = {
    id: "plugin:report",
    routeId: "team",
    conversation: "root",
    replyTo: "reply",
    text: "",
    mentions: [],
    source: { kind: "agent" as const, agent: identity() },
  };
  const path = "reports/final.docx";
  const data = Buffer.from("first snapshot");
  const first = store.requestDelivery({ ...request, document: { path, data } });
  data.fill(0);
  const replay = { ...request, document: { path, data: Buffer.from("changed on disk") } };
  assert.equal(first.documentPath, path);
  assert.deepEqual(store.requestDelivery(replay), first);
  assert.deepEqual(store.due(), [first]);
  assert.equal(store.documentData(first.id).toString(), "first snapshot");
  assert.equal(store.documentFileKey(first.id), undefined);
  store.sending(first.id);
  store.setDocumentFileKey(first.id, "file_uploaded");
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    const [pending] = reopened.due();
    assert.equal(pending?.documentPath, path);
    assert.equal(pending?.attempts, 1);
    assert.equal(reopened.documentData(first.id).toString(), "first snapshot");
    assert.equal(reopened.documentFileKey(first.id), "file_uploaded");
    reopened.sent(first.id, "om_sent");
    assert.throws(() => reopened.documentData(first.id), /document_data_missing/);
    const receipt = reopened.requestDelivery(replay);
    assert.equal(receipt.documentPath, path);
    assert.equal(receipt.state, "sent");
    assert.equal(receipt.messageId, "om_sent");
    assert.throws(() => reopened.documentData(first.id), /document_data_missing/);
    assert.throws(() => reopened.requestDelivery(request), /different request/);
    assert.throws(
      () =>
        reopened.requestDelivery({
          ...replay,
          document: { ...replay.document, path: "other.docx" },
        }),
      /different request/,
    );
    assert.deepEqual(reopened.due(), []);
  } finally {
    reopened.close();
  }
});

test("legacy text outbox remains readable and cannot become a file with the same idempotency key", (t) => {
  const { store, dir } = fixture(t);
  const input = {
    id: "original",
    routeId: "team",
    conversation: "root",
    replyTo: "reply",
    text: "",
    mentions: [],
    source: { kind: "bridge" as const },
  };
  const text = store.requestDelivery(input);
  store.close();
  const db = new DatabaseSync(join(dir, "bridge.sqlite"));
  try {
    db.exec("DROP TABLE outbox_documents; ALTER TABLE outbox DROP COLUMN document_path");
  } finally {
    db.close();
  }
  const migrated = new Store(dir, "app:tenant:server:18767");
  try {
    assert.deepEqual(migrated.requestDelivery(input), text);
    assert.deepEqual(migrated.due(), [text]);
    const document = { path: "file.docx", data: Buffer.from("snapshot") };
    assert.throws(() => migrated.requestDelivery({ ...input, document }), /different request/);
    assert.throws(() => migrated.documentData(input.id), /document_data_missing/);
    assert.equal(
      migrated.requestDelivery({ ...input, id: "new", document }).documentPath,
      document.path,
    );
  } finally {
    migrated.close();
  }
});

test("failed attachment snapshot insertion does not leave a queued receipt or reserve the key", (t) => {
  const { store, dir } = fixture(t);
  const db = new DatabaseSync(join(dir, "bridge.sqlite"));
  const input = {
    id: "plugin:report",
    routeId: "team",
    conversation: "root",
    replyTo: "reply",
    text: "",
    mentions: [],
    source: { kind: "bridge" as const },
    document: { path: "file.docx", data: Buffer.from("snapshot") },
  };
  try {
    db.exec(`CREATE TRIGGER fail_snapshot BEFORE INSERT ON outbox_documents
      BEGIN SELECT RAISE(ABORT,'snapshot_insert_failed'); END`);
    assert.throws(() => store.requestDelivery(input), /snapshot_insert_failed/);
    assert.equal(store.delivery(input.id), undefined);
    db.exec("DROP TRIGGER fail_snapshot");
    assert.equal(store.requestDelivery(input).state, "queued");
    assert.deepEqual(store.documentData(input.id), input.document.data);
  } finally {
    db.close();
  }
});

test("failed multipart insertion rolls back all parts and completion state", (t) => {
  const { store } = fixture(t);
  store.accept(incoming("message-a"));
  store.setJob("message-a", "running", "agent-a", "anchor");
  store.requestDelivery({
    id: "result:message-a:1",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "conflict",
    mentions: [],
    source: { kind: "bridge" },
  });
  assert.throws(
    () => store.complete(store.getJob("message-a")!, ["first", "second"], identity()),
    /different request/,
  );
  assert.equal(store.delivery("result:message-a:0"), undefined);
  assert.equal(store.getJob("message-a")?.state, "running");
});

test("same-millisecond messages retain acceptance order across restart", (t) => {
  const { store, dir } = fixture(t);
  t.mock.method(Date, "now", () => 123456789);
  store.accept(incoming("om_z"));
  store.accept(incoming("om_a"));
  assert.deepEqual(
    store.jobs(["queued"]).map((job) => job.messageId),
    ["om_z", "om_a"],
  );
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.deepEqual(
      reopened.jobs(["queued"]).map((job) => job.messageId),
      ["om_z", "om_a"],
    );
  } finally {
    reopened.close();
  }
});

test("full inbox fails intake instead of acknowledging an unpersisted request", (t) => {
  const { store } = fixture(t);
  for (let index = 0; index < 100; index++) store.accept(incoming(`message-${index}`));
  assert.throws(() => store.accept(incoming("overflow")), /inbox_capacity_exceeded/);
  assert.equal(store.getJob("overflow"), undefined);
  assert.equal(store.accept(incoming("message-0")), "duplicate");
  store.setJob("message-0", "completed", "agent-a", "anchor");
  assert.equal(store.accept(incoming("overflow")), "accepted");
  assert.equal(store.getJob("overflow")?.state, "queued");
});

test("dashboard activity is bounded, ordered and isolated between routes", (t) => {
  const { store } = fixture(t);
  let now = 1000;
  t.mock.method(Date, "now", () => now++);
  for (let index = 0; index < 55; index++)
    store.requestDelivery({
      id: `delivery-${index}`,
      routeId: "team",
      conversation: null,
      replyTo: null,
      text: "private",
      mentions: [],
      source: { kind: "bridge" },
    });
  store.requestDelivery({
    id: "other-delivery",
    routeId: "other",
    conversation: null,
    replyTo: null,
    text: "other-private",
    mentions: [],
    source: { kind: "bridge" },
  });
  store.accept(incoming("latest-inbound"));
  const rows = store.activity("team");
  assert.equal(rows.length, 50);
  assert.equal(rows[0]?.id, "latest-inbound");
  assert.equal(rows[1]?.id, "delivery-54");
  assert.equal(rows[49]?.id, "delivery-6");
  assert.equal(
    rows.some((row) => row.id === "other-delivery"),
    false,
  );
  assert.equal(
    rows.some((row) => "text" in row || "sender_id" in row || "anchor" in row),
    false,
  );
  assert.deepEqual(store.activity("unconfigured"), []);
});

test("sent source binding survives restart and cannot be reassigned to another Agent", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-binding-"));
  let store = new Store(dir, "test");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.requestDelivery({
    id: "origin",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "hello",
    mentions: [],
    source: { kind: "agent", agent: identity("agent-b") },
  });
  store.sent("origin", "om_origin");
  store.close();
  store = new Store(dir, "test");
  assert.equal(store.session("team", "om_origin"), "agent-b");
  assert.deepEqual(store.delivery("origin")?.source, { kind: "agent", agent: identity("agent-b") });
  assert.throws(() => store.bind("team", "om_origin", "agent-a"), /another agent/);
  store.requestDelivery({
    id: "reply",
    routeId: "team",
    conversation: "om_origin",
    replyTo: "om_origin",
    text: "reply",
    mentions: [],
    source: { kind: "agent", agent: identity("agent-b") },
  });
  store.sent("reply", "om_second");
  assert.equal(store.session("team", "om_second"), "agent-b");
  assert.equal(store.conversationForMessage("team", "om_second"), "om_origin");
  assert.equal(store.session("other", "om_origin"), undefined);
});

test("a lost successor ACK quarantines both possible owners across restart, not another topic", (t) => {
  const { store, dir } = fixture(t);
  for (const id of ["first", "other", "second"])
    store.accept({ ...incoming(id), conversation: id === "second" ? "first" : id });
  store.setJob("first", "running", "agent-a", "a1");
  store.setJob("other", "running", "agent-a", "other");
  store.setJob("second", "dispatching", "agent-a", "a2");
  store.close();
  const recovered = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(recovered.dispatchUncertain("agent-a"), true);
    assert.equal(recovered.getJob("first")?.error, "successor_ack_unknown");
    assert.equal(recovered.getJob("other")?.state, "running");
    assert.equal(recovered.getJob("second")?.error, "dispatch_ack_unknown");
    assert.equal(recovered.delivery("unknown:second")?.state, "queued");
    recovered.abandon("inbox", "second");
    recovered.complete(recovered.getJob("first")!, ["ambiguous"], identity());
    assert.equal(recovered.delivery("result:first:0"), undefined);
  } finally {
    recovered.close();
  }
});

test("private continuation requires a unique open topic for the exact human and destination", (t) => {
  const { store } = fixture(t);
  store.accept(incoming("first"));
  assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), "first");
  assert.equal(store.openPrivateTopic("team", "ou_other", "agent-a"), undefined);
  store.bind("team", "first", "agent-a");
  store.setJob("first", "permission", "agent-a", "anchor");
  store.accept(incoming("second"));
  assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), undefined);
  store.bind("team", "second", "agent-b");
  assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), "first");
  store.setJob("first", "completed", "agent-a", "anchor");
  assert.equal(store.openPrivateTopic("team", "ou_person", "agent-a"), undefined);
});

test("a batch claim and its replay receipt commit atomically and survive restart", (t) => {
  const { store, dir } = fixture(t);
  for (const id of ["root", "a", "b"]) store.accept({ ...incoming(id), conversation: "root" });
  store.setJob("root", "running", "agent-a", "anchor");
  const owner = store.getJob("root")!,
    pending = store.pendingInputs(owner);
  store.setJob("b", "failed", null, null);
  assert.throws(
    () => store.claimInputs(owner, pending, "new-anchor"),
    /correction_check_unavailable/,
  );
  assert.equal(store.getJob("root")?.state, "running");
  assert.equal(store.getJob("a")?.state, "queued");
  assert.deepEqual(store.readReceipt("root"), []);
  store.setJob("b", "queued", null, null);
  store.claimInputs(owner, pending, "new-anchor");
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.deepEqual(
      reopened.readReceipt("root").map((j) => [j.messageId, j.state]),
      [
        ["a", "superseded"],
        ["b", "running"],
      ],
    );
    assert.equal(reopened.owner("team", "root", "agent-a")?.anchor, "new-anchor");
    assert.equal(reopened.getJob("root")?.state, "superseded");
  } finally {
    reopened.close();
  }
});

test("review loop pauses once per thread, survives restart and ignores replay after human intervention", (t) => {
  const { store, dir } = fixture(t);
  store.requestDelivery({
    id: "plugin:review",
    routeId: "team",
    conversation: null,
    replyTo: null,
    text: "review",
    mentions: ["ou_partner"],
    source: { kind: "agent", agent: identity() },
  });
  store.sent("plugin:review", "root");
  const bot = (n: number) => ({
    ...incoming("reply-" + n, "bot"),
    conversation: "root",
    senderId: "ou_partner",
  });
  for (let n = 1; n <= 5; n++) assert.equal(store.accept(bot(n), true), "accepted");
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  t.after(() => reopened.close());
  assert.equal(reopened.accept(bot(6), true), "bot_limit");
  assert.equal(reopened.accept({ ...bot(7), conversation: "parallel" }, true), "accepted");
  assert.equal(
    reopened.accept({ ...incoming("human"), conversation: "parallel" }, true),
    "accepted",
  );
  assert.equal(reopened.accept(bot(8), true), "bot_limit");
  assert.equal(reopened.pendingDeliveries("team"), 1);
  assert.deepEqual(reopened.due()[0]?.mentions, []);
  assert.equal(reopened.due()[0]?.replyTo, "reply-5");
  assert.equal(reopened.accept({ ...incoming("resume"), conversation: "root" }, true), "accepted");
  assert.equal(reopened.pendingDeliveries("team"), 0);
  assert.equal(reopened.accept(bot(6), true), "duplicate");
  assert.equal(reopened.accept(bot(9), true), "accepted");
});

test("abandoning an unconfirmed result never releases the remaining parts on their own", (t) => {
  const { store } = fixture(t);
  store.accept(incoming("head"));
  store.setJob("head", "running", "agent-a", "anchor");
  store.complete(store.getJob("head")!, ["first", "second"], identity());
  store.deliveryFailed("result:head:0", "unknown", "lost");
  assert.equal(store.abandon("outbox", "result:head:0"), true);
  assert.equal(store.delivery("result:head:1")?.state, "superseded");
  assert.deepEqual(store.due(), []);
});

test("manual recovery only requeues the latest exhausted preflight once", (t) => {
  const { store } = fixture(t);
  for (const id of ["eligible", "stale", "submitted", "uncertain"]) {
    store.accept(incoming(id));
    for (let n = 0; n < 4; n++) store.deferDispatch(store.getJob(id)!, "busy");
  }
  store.accept({ ...incoming("later"), conversation: "stale" });
  store.setJob("submitted", "failed", "agent-a", "anchor", "retry_exhausted_busy");
  store.setJob("uncertain", "unknown", "agent-a", null, "dispatch_ack_unknown");
  for (const id of ["stale", "submitted", "uncertain"])
    assert.equal(store.retryDispatch(id), false);
  assert.equal(store.retryDispatch("eligible"), true);
  assert.equal(store.retryDispatch("eligible"), false);
  assert.equal(store.getJob("eligible")?.state, "queued");
  store.deferDispatch(store.getJob("eligible")!, "busy");
  assert.equal(store.getJob("eligible")?.error, "waiting_busy");
  assert.equal(
    store.attention("team").find((item) => item.id === "eligible")?.nextAt,
    store.getJob("eligible")?.readyAt,
  );
});

test("the dashboard and recovery commands refuse a workspace creation after a stop", (t) => {
  const { store } = fixture(t);
  store.accept(incoming("om_first"), true, true);
  const project = { projectId: "project", name: "app", repository: "example/app" };
  store.chooseProject(store.getJob("om_first")!, { project, pr: null });
  store.setJob("om_first", "failed", null, null, "workspace_create_failed");
  const command = () => store.attention("team").find((i) => i.id === "om_first")?.recovery;
  assert.equal(command(), "retry-workspace");
  store.accept({ ...incoming("om_stop"), conversation: "om_first", text: "/stop" }, true);
  store.idleStop(store.getJob("om_stop")!, null);
  assert.equal(command(), null);
  assert.equal(store.retryWorkspace("om_first"), false);
  assert.equal(store.getJob("om_first")?.state, "failed");
});

test("retry-dispatch restores private feedback even when no card was opened", (t) => {
  const { store } = fixture(t);
  store.accept({ ...incoming("om_private"), privateReceipt: true });
  for (let n = 0; n < 4; n++) store.deferDispatch(store.getJob("om_private")!, "busy");
  store.finishFeedback("om_private");
  assert.equal(store.attention("team")[0]?.recovery, "retry-dispatch");
  assert.equal(store.retryDispatch("om_private"), true);
  assert.equal(store.pendingFeedback()[0]?.id, "om_private");
});

test("legacy groups retain topic mode and a mode change survives reopening", (t) => {
  const { store, dir } = fixture(t);
  store.close();
  const legacy = new DatabaseSync(join(dir, "bridge.sqlite"));
  legacy.exec(
    "ALTER TABLE auto_groups DROP COLUMN mode; INSERT INTO auto_groups VALUES('oc_old','r','p','active',NULL)",
  );
  legacy.close();
  const db = new Store(dir, "app:tenant:server:18767");
  const [old] = db.autoGroups();
  assert.equal(old!.mode, "thread");
  db.putGroup({ ...old!, mode: "chat" });
  db.close();
  const next = new Store(dir, "app:tenant:server:18767");
  assert.deepEqual({ ...next.autoGroups()[0] }, { ...old, mode: "chat" });
  next.close();
});
test("group questions stay separate and a status request cannot suppress a task answer", (t) => {
  const { store } = fixture(t);
  const first = { ...incoming("om_a"), conversation: "group-chat" };
  store.accept(first);
  store.bind("team", "group-chat", "agent-a");
  store.setJob("om_a", "running", "agent-a", "anchor");
  const active = store.getJob("om_a")!;
  store.accept({ ...first, messageId: "om_b", senderId: "ou_other" });
  assert.deepEqual(store.pendingInputs(active), []);
  assert.equal(store.hasPendingSuccessor(active), false);
  store.complete(active, ["first"], identity());
  store.accept({ ...first, messageId: "om_c" });
  assert.equal(store.outputFence("team", "group-chat", "om_a", "agent-a"), undefined);
  assert.equal(store.outputFence("team", "group-chat", "om_a", "other"), "newer_topic_input");
  assert.equal(store.delivery("result:om_a:0")?.state, "queued");
  const task = {
    ...incoming("om_task"),
    text: "/task check",
    newTask: true as const,
    detached: true as const,
  };
  store.accept(task);
  store.setJob("om_task", "running", "agent-b", "anchor");
  assert.equal(
    store.pendingFeedback().some((f) => f.id === "om_task"),
    true,
  );
  store.groupNotice({ ...task, messageId: "om_q", text: "/status" }, "running");
  assert.equal(store.currentFeedback("om_task", "running"), true);
  assert.equal(store.outputFence("team", "om_task", "om_task", "agent-b"), undefined);
  assert.equal(store.conversationForMessage("team", "om_q"), "om_task");
});

test("upgrade isolates an ambiguous group reply without releasing its tail or bypassing topic ordering", (t) => {
  const { store, dir } = fixture(t);
  for (const id of ["first", "next", "topic"]) {
    const conversation = id === "topic" ? id : "group-chat";
    store.accept({ ...incoming(id), conversation });
    store.setJob(id, "running", "agent-a", "anchor");
    store.complete(store.getJob(id)!, ["one", "two"], identity());
  }
  assert.deepEqual(
    store.due().map((d) => d.id),
    ["result:first:0"],
  );
  store.sending("result:first:0");
  assert.deepEqual(store.due(), []);
  store.close();
  const legacy = new DatabaseSync(join(dir, "bridge.sqlite"));
  legacy.exec("UPDATE outbox SET state='unknown',error='lost' WHERE id='result:first:0'");
  legacy.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  t.after(() => reopened.close());
  assert.equal(reopened.delivery("result:first:0")?.state, "unknown");
  assert.equal(reopened.delivery("result:first:1")?.state, "superseded");
  assert.equal(reopened.deliveryBlocked("team", "group-chat"), false);
  for (const part of [0, 1]) {
    const id = "result:next:" + part;
    assert.deepEqual(
      reopened.due().map((d) => d.id),
      [id],
    );
    reopened.sent(id, "ack-" + part);
  }
  reopened.deliveryFailed("result:topic:0", "unknown", "lost");
  assert.equal(reopened.deliveryBlocked("team", "topic"), true);
  assert.deepEqual(reopened.due(), []);
  assert.equal(reopened.delivery("result:topic:1")?.state, "queued");
});

test("group commands show the latest follow-up receipt and bypass a blocked task", (t) => {
  const { store } = fixture(t);
  const root = {
    ...incoming("om_task"),
    newTask: true as const,
    detached: true as const,
    text: "/task review PR",
  };
  const query = { ...incoming("om_status"), conversation: root.messageId, text: "/status" };
  const list = { ...query, text: "/tasks", conversation: "group-chat" };
  store.accept(root);
  store.setJob(root.messageId, "running", "agent-a", "anchor");
  store.complete(store.getJob(root.messageId)!, ["first", "last"], identity());
  store.sent("result:om_task:0", "om_a");
  assert.match(groupNotice(store, query)!, /答复发送中 · review PR/);
  assert.match(groupNotice(store, list, true)!, /Sending reply/);
  store.sent("result:om_task:1", "om_b");
  assert.match(groupNotice(store, list)!, /已回复/);
  assert.match(groupNotice(store, query, true)!, /Replied/);
  store.accept({ ...query, messageId: "om_more", text: "follow-up" });
  store.setJob("om_more", "running", "agent-a", "anchor");
  store.complete(store.getJob("om_more")!, ["more"], identity());
  store.deliveryFailed("result:om_more:0", "unknown", "lost");
  assert.match(groupNotice(store, list)!, /答复投递待核对 · review PR/);
  assert.match(groupNotice(store, query, true)!, /Delivery unconfirmed/);
  store.groupNotice(query, groupNotice(store, query)!);
  assert.deepEqual(
    store.due().map((d) => d.id),
    ["group-info:om_status"],
  );
  assert.equal(store.delivery("result:om_more:0")?.state, "unknown");
  assert.equal(store.deliveryBlocked("team", root.messageId), true);
  assert.doesNotMatch(groupNotice(store, { ...list, senderId: "ou_other" })!, /review PR/);
});

test("archiving waits for the retry receipt after restart and recognizes older confirmed parts", (t) => {
  const { store, dir } = fixture(t);
  const root = { ...incoming("om_restart"), newTask: true as const, detached: true as const };
  store.accept(root);
  store.bind("team", root.messageId, "agent-a");
  store.setJob(root.messageId, "running", "agent-a", "anchor");
  store.complete(store.getJob(root.messageId)!, ["reply"], identity());
  const part = "result:om_restart:0";
  store.sending(part);
  store.close();
  const reopened = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(reopened.delivery(part)?.writeUnconfirmed, true);
    assert.equal(reopened.finishedTasks("team").length, 0);
    reopened.sending(part);
    reopened.sent(part, "om_ack");
    assert.equal(reopened.finishedTasks("team").length, 1);
  } finally {
    reopened.close();
  }
  const legacy = new DatabaseSync(join(dir, "bridge.sqlite"));
  try {
    legacy.prepare("UPDATE outbox SET write_unconfirmed=1 WHERE id=?").run(part);
  } finally {
    legacy.close();
  }
  const upgraded = new Store(dir, "app:tenant:server:18767");
  try {
    assert.equal(upgraded.finishedTasks("team").length, 1);
  } finally {
    upgraded.close();
  }
});

test("a retry stays pending until Feishu acknowledges the same reply", (t) => {
  const { store } = fixture(t);
  const root = {
    ...incoming("om_retry"),
    newTask: true as const,
    detached: true as const,
    text: "/task review PR",
  };
  store.accept(root);
  store.setJob(root.messageId, "running", "agent-a", "anchor");
  store.complete(store.getJob(root.messageId)!, ["answer"], identity());
  const id = "result:om_retry:0";
  store.sending(id);
  store.retry(id, 0, "timeout", true);
  const query = { ...root, text: "/status" };
  assert.match(groupNotice(store, query)!, /答复发送中/);
  store.sending(id);
  store.sent(id, "om_ack");
  assert.match(groupNotice(store, query)!, /已回复/);
  const stop = { ...incoming("om_stop"), conversation: root.messageId, text: "/stop" };
  store.accept(stop);
  store.idleStop(store.getJob(stop.messageId)!, null);
  store.sent("not_running:om_stop", "om_idle");
  assert.match(groupNotice(store, query)!, /停止请求已处理/);
});
