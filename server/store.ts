import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { WorkspacePin, WorkspaceOption } from "./workspaces.js";
import type { TaskTarget } from "./tasks.js";
import type { AgentIdentity, MessageSource, StoredSource } from "./source.js";
import { retryDelay, type Interruption } from "./recovery.js";
import { progressFrame } from "./progress.js";
import { GROUP_CHAT } from "./config.js";
import { stopCommand } from "./inbound.js";

export interface Incoming {
  messageId: string;
  routeId: string;
  conversation: string;
  threadId?: string;
  replyOrigin?: string;
  senderId: string;
  senderType: "user" | "bot";
  text: string;
  mediaKind?: "images" | "merge_forward" | "file";
  privateReceipt?: true;
  detached?: true;
  newTask?: true;
  questionFor?: string;
}
export type JobState =
  | "queued"
  | "waiting_project"
  | "routed"
  | "dispatching"
  | "running"
  | "permission"
  | "superseded"
  | "completed"
  | "failed"
  | "unknown"
  | "abandoned";
export interface Job extends Incoming {
  assistantQuestion?: string;
  autoRouteKey?: string;
  readyAt?: number;
  state: JobState;
  agentId: string | null;
  anchor: string | null;
  error: string | null;
}
export interface Delivery {
  id: string;
  routeId: string;
  conversation: string | null;
  replyTo: string | null;
  text: string;
  mentions: string[];
  state: string;
  attempts: number;
  createdAt: number;
  nextAt: number;
  messageId: string | null;
  documentPath?: string;
  proactiveEpoch?: number;
  resultFormat?: "interactive" | "post" | "text";
  progressCardId?: string;
  choiceLabels?: string[];
  commandCard?: string;
  groupQuery?: { name: "tasks" | "status"; senderId: string };
  approval?: import("./approval-card.js").ApprovalCard;
  progressSummary?: { elapsedMs: number; details: string };
  writeUnconfirmed?: true;
  error?: string;
  source: StoredSource;
}
// Mentions share an agent but each has its own reply. Keep live deliveries ordered,
// and keep the broken answer for inspection without holding later mentions.
const blockingFailure = `state IN ('unknown','failed') AND id NOT LIKE 'progress:%' AND id NOT LIKE 'bot_limit:%' AND id NOT LIKE 'directory:%' AND id NOT LIKE 'group-info:%' AND id NOT LIKE 'command:%'
   AND (conversation IS NOT '${GROUP_CHAT}' OR reply_to IS NULL)`;
// The dashboard and offline operator commands must agree, including after a stop.
const recoveryCommand = `CASE WHEN i.state='failed' AND i.sender_type='user' AND i.anchor IS NULL
  AND NOT EXISTS (SELECT 1 FROM inbox newer WHERE newer.route_id=i.route_id AND newer.conversation=i.conversation
    AND newer.rowid>i.rowid)
  AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.reply_to=i.message_id AND o.route_id=i.route_id
    AND (o.id LIKE 'result:%' OR o.state IN ('unknown','sending')))
  THEN CASE
    WHEN i.retry_count>0 AND i.error IN ('retry_exhausted_quota','retry_exhausted_network',
      'retry_exhausted_rate_limited','retry_exhausted_busy','retry_exhausted_transient') THEN 'retry-dispatch'
    WHEN i.error='workspace_create_failed' AND i.agent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.route_id=i.route_id AND c.key=i.conversation AND c.agent_id IS NOT NULL)
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.route_id=i.route_id AND t.root=i.conversation
        AND t.choice_message=i.message_id AND t.project_id IS NOT NULL AND t.workspace_id IS NULL)
      THEN 'retry-workspace'
  END END`;

// An idle, separate SQLite transaction owns the runtime, even with HTTP disabled.
// A process exit releases the lease without a stale lock file or PID reuse hazard.
export function acquireLease(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lease = new DatabaseSync(join(dir, "runtime.lock.sqlite"));
  try {
    lease.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch {
    lease.close();
    throw new Error("bridge_already_running");
  }
  return () => lease.close();
}

export interface GroupRecord {
  mode: "chat" | "thread";
  id: string;
  chatId: string;
  policy: string;
  state: "pending" | "active" | "blocked";
  firstMessage: string | null;
}
export class Store {
  private db: DatabaseSync;
  constructor(
    dir: string,
    identity: string,
    private readonly englishStatus = false,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = join(dir, "bridge.sqlite");
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS shared_dms(
        chatId TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, policy TEXT NOT NULL,
        sender TEXT NOT NULL, firstMessage TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_groups(
        chatId TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, policy TEXT NOT NULL,
        state TEXT NOT NULL, firstMessage TEXT);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS private_assistants(agent_id TEXT PRIMARY KEY, route_id TEXT UNIQUE NOT NULL,
        owner TEXT NOT NULL, workspace_id TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS conversations(route_id TEXT NOT NULL, key TEXT NOT NULL,
        agent_id TEXT, bot_turns INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(route_id,key));
      CREATE TABLE IF NOT EXISTS inbox(message_id TEXT PRIMARY KEY, route_id TEXT NOT NULL,
        conversation TEXT NOT NULL, sender_id TEXT NOT NULL, sender_type TEXT NOT NULL,
        text TEXT NOT NULL, state TEXT NOT NULL, agent_id TEXT, anchor TEXT, error TEXT,
        created_at INTEGER NOT NULL, media_kind TEXT);
      CREATE TABLE IF NOT EXISTS task_feedback(message_id TEXT PRIMARY KEY, reaction_id TEXT);
      CREATE TABLE IF NOT EXISTS reviewer_waits(route_id TEXT NOT NULL, root TEXT NOT NULL,
        reviewer TEXT NOT NULL, request TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(route_id,root));
      CREATE TABLE IF NOT EXISTS paused_bot_messages(message_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS correction_reads(after_id TEXT NOT NULL, message_id TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS correction_cursor ON correction_reads(after_id);
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, route_id TEXT NOT NULL,
        conversation TEXT, reply_to TEXT, text TEXT NOT NULL, mentions TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        next_at INTEGER NOT NULL, message_id TEXT, error TEXT);
      CREATE TABLE IF NOT EXISTS outbox_documents(id TEXT PRIMARY KEY REFERENCES outbox(id),
        data BLOB NOT NULL, file_key TEXT);
      CREATE TABLE IF NOT EXISTS thread_roots(route_id TEXT NOT NULL,thread_id TEXT NOT NULL,
        root TEXT NOT NULL, PRIMARY KEY(route_id,thread_id));
      CREATE TABLE IF NOT EXISTS tasks(route_id TEXT NOT NULL, root TEXT NOT NULL, project_id TEXT, project_name TEXT,
        pr INTEGER, choice_message TEXT, workspace_id TEXT, workspace_name TEXT, PRIMARY KEY(route_id,root));
      CREATE TABLE IF NOT EXISTS workspace_pins(
        route_id TEXT NOT NULL, root TEXT NOT NULL, owner TEXT NOT NULL, project_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL, origin TEXT, request TEXT NOT NULL, dispatch TEXT NOT NULL, PRIMARY KEY(route_id,root));
      CREATE TABLE IF NOT EXISTS workspace_choices(
        route_id TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL, message_id TEXT NOT NULL,
        options TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(route_id,owner,scope));
      CREATE INDEX IF NOT EXISTS conversations_agent ON conversations(agent_id);
      CREATE INDEX IF NOT EXISTS outbox_reply ON outbox(reply_to);
      CREATE INDEX IF NOT EXISTS outbox_topic ON outbox(route_id,conversation,reply_to);
      CREATE INDEX IF NOT EXISTS inbox_topic_order ON inbox(route_id,conversation);
      DROP INDEX IF EXISTS inbox_topic;
      CREATE TABLE IF NOT EXISTS terminals(agent_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        state TEXT NOT NULL, PRIMARY KEY(agent_id,turn_id));
      CREATE INDEX IF NOT EXISTS inbox_queue ON inbox(state, created_at);
      CREATE INDEX IF NOT EXISTS outbox_queue ON outbox(state,next_at);
      CREATE INDEX IF NOT EXISTS outbox_message ON outbox(route_id,message_id) WHERE message_id IS NOT NULL;
    `);
    const old = this.db.prepare("SELECT value FROM metadata WHERE key=?").get("identity") as
      | { value: string }
      | undefined;
    if (old && old.value !== identity) {
      this.db.close();
      throw new Error(
        "State belongs to another app, daemon, or listener; use its original configuration",
      );
    }
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES (?,?)").run("identity", identity);
    const feedbackColumns = this.db.prepare("PRAGMA table_info(task_feedback)").all();
    for (const [name, declaration] of Object.entries({
      patch_attempt: "INTEGER NOT NULL DEFAULT 0",
      patch_due: "INTEGER NOT NULL DEFAULT 0",
      patch_state: "TEXT",
      reacted: "INTEGER NOT NULL DEFAULT 0",
      active_at: "INTEGER",
      last_seq: "INTEGER",
      issue: "TEXT",
      issue_at: "INTEGER",
      progress_since: "INTEGER",
      progress_workspace: "TEXT",
      progress_activity: "TEXT",
      progress_milestone: "TEXT",
      progress_detail: "TEXT",
    })) {
      if (!feedbackColumns.some((column) => column.name === name))
        this.db.exec(`ALTER TABLE task_feedback ADD COLUMN ${name} ${declaration}`);
    }
    // Preserve isolation for every group enrolled before conversation mode.
    if (
      !this.db
        .prepare("PRAGMA table_info(auto_groups)")
        .all()
        .some((c) => c.name === "mode")
    )
      this.db.exec("ALTER TABLE auto_groups ADD COLUMN mode TEXT NOT NULL DEFAULT 'thread'");
    const outboxColumns = this.db.prepare("PRAGMA table_info(outbox)").all();
    if (!outboxColumns.some((column) => column.name === "source"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN source TEXT");
    if (!outboxColumns.some((column) => column.name === "document_path"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN document_path TEXT");
    if (!outboxColumns.some((column) => column.name === "result_format"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN result_format TEXT");
    if (!outboxColumns.some((column) => column.name === "proactive_epoch"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN proactive_epoch INTEGER");
    if (!outboxColumns.some((column) => column.name === "group_query"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN group_query TEXT");
    if (!outboxColumns.some((column) => column.name === "write_unconfirmed")) {
      this.transaction(() => {
        this.db.exec(`ALTER TABLE outbox ADD COLUMN write_unconfirmed INTEGER NOT NULL DEFAULT 0;
          UPDATE outbox SET write_unconfirmed=1 WHERE id LIKE 'result:%' AND attempts>0
            AND (state IN ('queued','unknown') OR (state='failed' AND EXISTS (
              SELECT 1 FROM task_feedback f WHERE f.message_id=outbox.reply_to)))`);
      });
    }
    // Older builds kept the ambiguity flag after a successful result retry.
    // Don't relax the separate callback checks for approvals or command cards.
    this.db.exec(`UPDATE outbox SET write_unconfirmed=0 WHERE id LIKE 'result:%'
      AND state='sent' AND message_id IS NOT NULL AND message_id!=''
      AND error IS NULL AND write_unconfirmed=1`);
    const inboxColumns = this.db.prepare("PRAGMA table_info(inbox)").all();
    for (const [name, type] of Object.entries({
      media_kind: "TEXT",
      merged_into: "TEXT",
      reply_origin: "TEXT",
      question_for: "TEXT",
      question_receipt: "TEXT",
      detached: "INTEGER NOT NULL DEFAULT 0",
      new_task: "INTEGER NOT NULL DEFAULT 0",
      assistant_question: "TEXT",
      auto_route_key: "TEXT",
      dispatch_after: "INTEGER",
      private_receipt: "INTEGER NOT NULL DEFAULT 0",
      retry_count: "INTEGER NOT NULL DEFAULT 0",
    })) {
      if (!inboxColumns.some((column) => column.name === name))
        this.db.exec("ALTER TABLE inbox ADD COLUMN " + name + " " + type);
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS inbox_questions ON inbox(question_for) WHERE question_for IS NOT NULL",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS inbox_batch ON inbox(merged_into)");
    if (
      !this.db
        .prepare("PRAGMA table_info(tasks)")
        .all()
        .some((column) => column.name === "workspace_attempt")
    )
      this.db.exec("ALTER TABLE tasks ADD COLUMN workspace_attempt INTEGER NOT NULL DEFAULT 0");
    // A crash around the dispatch ACK cannot be distinguished from a successful dispatch.
    // Never replay that request; reconnect observation only for positively acknowledged turns.
    for (const job of this.jobs(["dispatching"])) this.finishDispatch(job, "unknown");
    // An older release could leave multiple live owners or a still-observed
    // predecessor behind a lost ACK. Do not publish either as a fresh result.
    this.db.exec(`UPDATE inbox AS old SET state='unknown',error='successor_ack_unknown'
      WHERE old.state IN ('running','permission') AND EXISTS (
        SELECT 1 FROM inbox newer WHERE newer.route_id=old.route_id AND newer.conversation=old.conversation
        AND newer.agent_id=old.agent_id AND newer.rowid>old.rowid AND newer.state='unknown' AND newer.error='dispatch_ack_unknown');
      UPDATE inbox AS old SET state='superseded',error=NULL WHERE old.state IN ('running','permission') AND EXISTS (
        SELECT 1 FROM inbox newer WHERE newer.route_id=old.route_id AND newer.conversation=old.conversation
        AND newer.agent_id=old.agent_id AND newer.rowid>old.rowid AND newer.state IN ('running','permission','completed'));`);
    // Alpha 1 left the unsent parts of ambiguous group replies queued indefinitely.
    for (const head of this.db
      .prepare(
        "SELECT id FROM outbox WHERE conversation=? AND state='unknown' AND id LIKE 'result:%'",
      )
      .all(GROUP_CHAT))
      this.discardResultTail(String(head.id));
    this.db
      .prepare("UPDATE outbox SET state='queued',write_unconfirmed=1 WHERE state='sending'")
      .run();
  }
  close(): void {
    this.db.close();
  }
  sharedDMs(policy: string, identity: string, allowed: Set<string>) {
    // Retain the full policy digest for older builds. A legacy row can only
    // acquire the narrower DM identity while its original policy still matches.
    return this.transaction(() => {
      const rows = this.db
        .prepare("SELECT chatId,id,sender,firstMessage,policy FROM shared_dms")
        .all() as unknown as {
        chatId: string;
        id: string;
        sender: string;
        firstMessage: string;
        policy: string;
      }[];
      const previous = this.db
        .prepare("SELECT value FROM metadata WHERE key='direct-policy'")
        .get()?.value;
      const retained = rows.filter((row) => {
        if (
          allowed.has(row.sender) &&
          (row.policy === policy || previous === JSON.stringify([row.policy, identity]))
        )
          return true;
        this.db.prepare("DELETE FROM shared_dms WHERE id=?").run(row.id);
        return false;
      });
      this.db.prepare("UPDATE shared_dms SET policy=? WHERE policy<>?").run(policy, policy);
      this.db
        .prepare("INSERT OR REPLACE INTO metadata VALUES ('direct-policy',?)")
        .run(JSON.stringify([policy, identity]));
      return retained;
    });
  }
  isDirectRoot(route: string, root: string) {
    return !!this.db
      .prepare("SELECT 1 FROM shared_dms WHERE id=? AND firstMessage=?")
      .get(route, root);
  }
  bindDM(chatId: string, id: string, policy: string, sender: string, firstMessage: string) {
    this.db
      .prepare("INSERT INTO shared_dms(chatId,id,policy,sender,firstMessage) VALUES (?,?,?,?,?)")
      .run(chatId, id, policy, sender, firstMessage);
  }
  autoGroups(): GroupRecord[] {
    return this.db
      .prepare("SELECT * FROM auto_groups ORDER BY rowid")
      .all() as unknown as GroupRecord[];
  }
  putGroup(row: GroupRecord) {
    this.db
      .prepare(`INSERT INTO auto_groups(chatId,id,policy,state,firstMessage,mode) VALUES (?,?,?,?,?,?)
      ON CONFLICT(chatId) DO UPDATE SET id=excluded.id, policy=excluded.policy,
        state=excluded.state, firstMessage=excluded.firstMessage, mode=excluded.mode`)
      .run(row.chatId, row.id, row.policy, row.state, row.firstMessage, row.mode);
  }
  bindRoute(routeId: string, descriptor: string): void {
    const key = `route:${routeId}`;
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(key) as
      | { value: string }
      | undefined;
    if (previous && previous.value !== descriptor)
      throw new Error("Route destination or agent changed; use a new route ID");
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES (?,?)").run(key, descriptor);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  waitingForReviewer(route: string, root: string, sender: string, parent?: string): boolean {
    const row = this.db
      .prepare(`SELECT request FROM reviewer_waits WHERE route_id=? AND root=?
      AND reviewer=? AND expires>?`)
      .get(route, root, sender, Date.now());
    return Boolean(row && (!parent || row.request === parent));
  }
  // Record the receipt and its reply atomically, without touching the conversation,
  // correction cursor, queue limits, or the current turn's output fence.
  groupNotice(input: Incoming, text: string, query?: Delivery["groupQuery"] | "unbound") {
    const id = "group-info:" + input.messageId;
    if (this.delivery(id) || this.getJob(input.messageId)) return;
    this.requestDelivery({
      id,
      routeId: input.routeId,
      conversation: query === "unbound" ? null : input.conversation,
      ...(query && query !== "unbound" ? { groupQuery: query } : {}),
      replyTo: input.messageId,
      text,
      mentions: [],
      source: { kind: "bridge" },
    });
  }
  recentGroupTasks(input: Incoming, list: boolean) {
    return this.db
      .prepare(`SELECT r.message_id,r.text,i.state,i.error,i.message_id AS latest_id,m.value AS archived
      FROM inbox r LEFT JOIN metadata m ON m.key='task-archive:'||r.message_id
      JOIN inbox i ON i.rowid=(
      SELECT MAX(rowid) FROM inbox WHERE route_id=r.route_id AND conversation=r.conversation
      AND state!='routed')
      WHERE r.route_id=? AND r.sender_id=? AND r.new_task=1 AND ((? AND m.value IS NULL) OR (?=0 AND r.conversation=?))
      ORDER BY i.rowid DESC LIMIT 5`)
      .all(input.routeId, input.senderId, Number(list), Number(list), input.conversation);
  }
  acceptCommand(input: Incoming, id: string) {
    return this.transaction(() => {
      const { messageId, routeId, conversation } = input;
      const inserted = this.db
        .prepare(`INSERT OR IGNORE INTO inbox
        (message_id,route_id,conversation,sender_id,sender_type,text,state,created_at,private_receipt,detached,reply_origin)
        VALUES (?,?,?,?,?,?,'routed',?,1,1,?)`)
        .run(
          messageId,
          routeId,
          messageId,
          input.senderId,
          input.senderType,
          input.text,
          Date.now(),
          conversation === messageId ? null : conversation,
        );
      if (!inserted.changes) return false;
      this.requestDelivery({
        id,
        routeId,
        conversation: messageId,
        replyTo: messageId,
        text: "",
        mentions: [],
        source: { kind: "bridge" },
      });
      return true;
    });
  }

  privateJobs(route: string, owner: string) {
    return this.db
      .prepare(`SELECT i.*,f.issue,f.progress_workspace FROM inbox i
      LEFT JOIN task_feedback f USING(message_id)
      WHERE i.route_id=? AND i.sender_id=? AND i.sender_type='user' AND i.private_receipt=1
      AND i.state NOT IN ('routed','superseded')
      AND NOT EXISTS(SELECT 1 FROM metadata m WHERE m.key='task-archive:'||i.conversation)
      ORDER BY i.state IN ('running','permission','dispatching','queued','waiting_project') DESC, i.rowid DESC
      LIMIT 200`)
      .all(route, owner)
      .map((row) => ({
        ...this.job(row),
        createdAt: Number(row.created_at),
        issue: row.issue,
        workspace: typeof row.progress_workspace === "string" ? row.progress_workspace : undefined,
      }));
  }

  resultParts(id: string) {
    return this.db
      .prepare("SELECT * FROM outbox WHERE reply_to=? AND id LIKE 'result:%' ORDER BY rowid")
      .all(id)
      .map((row) => this.out(row));
  }

  accept(
    input: Incoming,
    review = false,
    startTask = false,
    collectMs = 0,
  ): "accepted" | "duplicate" | "bot_limit" {
    return this.transaction(() => {
      if (
        this.db
          .prepare(
            "SELECT 1 FROM inbox WHERE message_id=? UNION ALL SELECT 1 FROM paused_bot_messages WHERE message_id=?",
          )
          .get(input.messageId, input.messageId)
      )
        return "duplicate";
      if (review)
        this.db
          .prepare("DELETE FROM reviewer_waits WHERE route_id=? AND root=?")
          .run(input.routeId, input.conversation);
      // Review threads belong to independent Paseo sessions. Only a human in this
      // thread can resume it. Persist rejected IDs so a redelivery cannot resume it.
      if (review && input.senderType === "bot") {
        const last = this.db
          .prepare(`SELECT message_id,sender_type FROM inbox
          WHERE route_id=? AND conversation=? ORDER BY rowid DESC LIMIT 5`)
          .all(input.routeId, input.conversation);
        if (last.length === 5 && last.every((row) => row.sender_type === "bot")) {
          this.db.prepare("INSERT INTO paused_bot_messages VALUES (?)").run(input.messageId);
          const replyTo = String(last[0]!.message_id);
          const id = "bot_limit:" + replyTo;
          if (!this.delivery(id) && this.reviewRequest(input.routeId, input.conversation)) {
            this.requestDelivery({
              id,
              routeId: input.routeId,
              conversation: input.conversation,
              replyTo,
              text: this.englishStatus
                ? "Paused after five consecutive bot messages. An authorized member must reply in this topic to continue."
                : "已连续收到 5 条机器人消息，后续消息暂停接收。请由获授权的成员在本话题回复并说明下一步。",
              mentions: [],
              source: { kind: "bridge" },
            });
          }
          return "bot_limit";
        }
      }
      const queued = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM inbox WHERE route_id=? AND state IN ('queued','dispatching','running','permission','unknown')",
        )
        .get(input.routeId) as { n: number };
      if (queued.n >= 100) throw new Error("inbox_capacity_exceeded");
      // A bot cannot bypass the loop budget by starting another thread. Only an allowed human resets it.
      if (!review) {
        const bots = this.db
          .prepare(`SELECT COUNT(*) AS n FROM inbox WHERE route_id=? AND sender_type='bot'
          AND rowid>COALESCE((SELECT MAX(rowid) FROM inbox WHERE route_id=? AND sender_type='user'),0)`)
          .get(input.routeId, input.routeId) as { n: number };
        if (input.senderType === "bot" && bots.n >= 2) return "bot_limit";
        this.db
          .prepare("INSERT OR IGNORE INTO conversations(route_id,key) VALUES (?,?)")
          .run(input.routeId, input.conversation);
        const row = this.db
          .prepare("SELECT bot_turns FROM conversations WHERE route_id=? AND key=?")
          .get(input.routeId, input.conversation) as { bot_turns: number };
        if (input.senderType === "bot" && row.bot_turns >= 2) return "bot_limit";
        this.db
          .prepare("UPDATE conversations SET bot_turns=? WHERE route_id=? AND key=?")
          .run(
            input.senderType === "user" ? 0 : row.bot_turns + 1,
            input.routeId,
            input.conversation,
          );
      }
      const now = Date.now();
      let readyAt: number | null = null;
      if (
        collectMs &&
        input.senderType === "user" &&
        !input.mediaKind &&
        !stopCommand(input) &&
        (input.privateReceipt || startTask || this.task(input.routeId, input.conversation))
      ) {
        const previous = this.db
          .prepare(`SELECT message_id,sender_id,state,dispatch_after,error FROM inbox
          WHERE route_id=? AND conversation=? ORDER BY rowid DESC LIMIT 1`)
          .get(input.routeId, input.conversation);
        if (
          previous?.state === "queued" &&
          !previous.error &&
          previous.sender_id === input.senderId &&
          Number(previous.dispatch_after) > now
        ) {
          // The first input owns the deadline. Keep originals and move the reply target atomically.
          readyAt = Number(previous.dispatch_after);
          this.db
            .prepare(`UPDATE inbox SET state='superseded',merged_into=?,dispatch_after=NULL
            WHERE message_id=? OR merged_into=?`)
            .run(input.messageId, previous.message_id!, previous.message_id!);
        } else if (
          !previous ||
          !["queued", "dispatching", "running", "permission"].includes(String(previous.state))
        ) {
          readyAt = now + collectMs;
        }
      }
      this.db
        .prepare(`INSERT INTO inbox(message_id,route_id,conversation,sender_id,sender_type,text,state,created_at,media_kind,dispatch_after,private_receipt,reply_origin,detached,new_task)
        VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?,?,?)`)
        .run(
          input.messageId,
          input.routeId,
          input.conversation,
          input.senderId,
          input.senderType,
          input.text,
          now,
          input.mediaKind ?? null,
          readyAt,
          Number(Boolean(input.privateReceipt)),
          input.replyOrigin ?? null,
          Number(!!input.detached),
          Number(!!input.newTask),
        );
      if (review && input.senderType === "user") {
        // Do not announce a pause that has already ended while the notice was queued.
        this.db
          .prepare(`UPDATE outbox SET state='superseded',error='review_resumed'
          WHERE route_id=? AND conversation=? AND id LIKE 'bot_limit:%' AND state='queued' AND attempts=0`)
          .run(input.routeId, input.conversation);
      }
      if (input.questionFor) {
        const owner = this.getJob(input.questionFor);
        if (
          !owner?.agentId ||
          owner.routeId !== input.routeId ||
          owner.senderId !== input.senderId ||
          !input.privateReceipt ||
          !input.detached ||
          input.conversation !== input.messageId ||
          this.session(owner.routeId, owner.conversation) !== owner.agentId ||
          owner.state !== "running"
        )
          throw new Error("private_question_owner_changed");
        this.bind(input.routeId, input.conversation, owner.agentId);
        this.db
          .prepare("UPDATE inbox SET question_for=?,agent_id=? WHERE message_id=?")
          .run(owner.messageId, owner.agentId, input.messageId);
      }
      if (input.conversation !== GROUP_CHAT)
        this.releaseOutdatedOutputs(input.routeId, input.conversation);
      if (startTask)
        this.db
          .prepare("INSERT INTO tasks(route_id,root) VALUES (?,?)")
          .run(input.routeId, input.conversation);
      if (
        input.senderType === "user" &&
        (input.privateReceipt ||
          startTask ||
          this.task(input.routeId, input.conversation) ||
          this.independentTask(input.routeId, input.conversation))
      )
        this.db.prepare("INSERT INTO task_feedback(message_id) VALUES (?)").run(input.messageId);
      if (input.threadId) this.rememberThread(input.routeId, input.threadId, input.conversation);
      return "accepted";
    });
  }
  private job(row: Record<string, unknown>): Job {
    return {
      messageId: String(row.message_id),
      routeId: String(row.route_id),
      conversation: String(row.conversation),
      senderId: String(row.sender_id),
      senderType: row.sender_type as Job["senderType"],
      ...(typeof row.question_for === "string" ? { questionFor: row.question_for } : {}),
      ...(row.new_task === 1 ? { newTask: true as const } : {}),
      ...(row.detached === 1 ? { detached: true as const } : {}),
      ...(row.private_receipt === 1 ? { privateReceipt: true as const } : {}),
      text: String(row.text),
      ...(row.media_kind === "file" ||
      row.media_kind === "images" ||
      row.media_kind === "merge_forward"
        ? { mediaKind: row.media_kind }
        : {}),
      ...(typeof row.auto_route_key === "string" ? { autoRouteKey: row.auto_route_key } : {}),
      ...(typeof row.assistant_question === "string"
        ? { assistantQuestion: row.assistant_question }
        : {}),
      ...(typeof row.dispatch_after === "number" ? { readyAt: row.dispatch_after } : {}),
      state: row.state as JobState,
      agentId: row.agent_id as string | null,
      anchor: row.anchor as string | null,
      error: row.error as string | null,
    };
  }
  jobs(states: JobState[]): Job[] {
    const slots = states.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM inbox WHERE state IN (${slots}) ORDER BY rowid`)
      .all(...states)
      .map((row) => this.job(row));
  }
  getJob(id: string): Job | undefined {
    const row = this.db.prepare("SELECT * FROM inbox WHERE message_id=?").get(id);
    return row ? this.job(row) : undefined;
  }
  setJob(
    id: string,
    state: JobState,
    agentId: string | null,
    anchor: string | null,
    error: string | null = null,
  ): void {
    this.db
      .prepare("UPDATE inbox SET state=?,agent_id=?,anchor=?,error=? WHERE message_id=?")
      .run(state, agentId, anchor, error, id);
  }
  deferDispatch(job: Job, reason: Interruption): void {
    const row = this.db
      .prepare("SELECT retry_count FROM inbox WHERE message_id=?")
      .get(job.messageId);
    const delay = retryDelay(reason, Number(row?.retry_count));
    const changed = this.db
      .prepare(`UPDATE inbox SET state=?,anchor=NULL,error=?,dispatch_after=?,retry_count=retry_count+1
      WHERE message_id=? AND state IN ('queued','dispatching')`)
      .run(
        delay ? "queued" : "failed",
        (delay ? "waiting_" : "retry_exhausted_") + reason,
        delay ? Date.now() + delay : null,
        job.messageId,
      );
    if (!changed.changes) throw new Error("dispatch_not_retryable");
  }
  owner(routeId: string, conversation: string, agentId: string): Job | undefined {
    const rows = this.db
      .prepare(`SELECT * FROM inbox WHERE route_id=? AND conversation=? AND agent_id=?
      AND state IN ('running','permission') ORDER BY rowid DESC LIMIT 2`)
      .all(routeId, conversation, agentId);
    // Legacy databases can contain overlapping dispatches without a predecessor chain.
    return rows.length === 1 ? this.job(rows[0]!) : undefined;
  }
  dispatchUncertain(agentId: string, includeInFlight = true): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM inbox WHERE agent_id=? AND
      ((state='dispatching' AND ?=1) OR (state='unknown' AND error='dispatch_ack_unknown')) LIMIT 1`)
        .get(agentId, Number(includeInFlight)),
    );
  }
  hasPendingSuccessor(job: Job): boolean {
    // Another mention is a new turn. Drain the active answer before dispatching it.
    if (job.conversation === GROUP_CHAT) return false;
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM inbox WHERE route_id=? AND conversation=?
      AND rowid>(SELECT rowid FROM inbox WHERE message_id=?) AND state IN ('queued','dispatching') LIMIT 1`)
        .get(job.routeId, job.conversation, job.messageId),
    );
  }
  // A question has its own reply target and never advances the correction cursor.
  pendingQuestion(owner: Job, offer = false) {
    const row = this.db
      .prepare(`SELECT * FROM inbox WHERE question_for=? AND route_id=? AND sender_id=? AND agent_id=?
      AND state='queued' AND private_receipt=1 AND sender_type='user' AND conversation=message_id ORDER BY rowid LIMIT 1`)
      .get(owner.messageId, owner.routeId, owner.senderId, owner.agentId);
    if (!row) return;
    const job = this.job(row);
    if (
      this.hasPendingSuccessor(job) ||
      this.session(job.routeId, job.conversation) !== owner.agentId
    )
      return;
    if (!row.question_receipt && offer) {
      row.question_receipt = randomUUID();
      this.db
        .prepare("UPDATE inbox SET question_receipt=? WHERE message_id=?")
        .run(row.question_receipt, job.messageId);
    }
    if (typeof row.question_receipt === "string") return { job, receipt: row.question_receipt };
  }

  completeQuestion(owner: Job, receipt: string, text: string, actor: AgentIdentity) {
    this.transaction(() => {
      const question = this.pendingQuestion(owner);
      if (
        !question ||
        question.receipt !== receipt ||
        this.hasPendingSuccessor(owner) ||
        actor.agentId !== owner.agentId ||
        this.getJob(owner.messageId)?.state !== "running"
      )
        return;
      const job = question.job;
      this.requestDelivery({
        id: "result:" + job.messageId + ":0",
        routeId: job.routeId,
        conversation: job.conversation,
        replyTo: job.messageId,
        text,
        mentions: [],
        source: { kind: "agent", agent: actor },
      });
      this.setJob(job.messageId, "completed", actor.agentId, null);
    });
  }
  openPrivateTopic(
    routeId: string,
    senderId: string,
    agentId: string,
    includePinned = false,
  ): string | undefined {
    if (this.dispatchUncertain(agentId, false)) return;
    const roots = this.db
      .prepare(`SELECT DISTINCT i.conversation FROM inbox i
      LEFT JOIN conversations c ON c.route_id=i.route_id AND c.key=i.conversation
      WHERE i.route_id=? AND i.sender_type='user' AND i.sender_id=?
        AND i.state IN ('queued','dispatching','running','permission')
        AND NOT EXISTS(SELECT 1 FROM inbox root WHERE root.message_id=i.conversation AND root.detached=1 AND (root.question_for IS NULL OR i.state='queued'))
        AND (COALESCE(c.agent_id,i.agent_id)=? OR
          (? AND EXISTS(SELECT 1 FROM workspace_pins p WHERE p.route_id=i.route_id AND p.root=i.conversation AND p.owner=i.sender_id)) OR
          (c.agent_id IS NULL AND i.agent_id IS NULL AND i.state='queued' AND
            (i.message_id=i.conversation OR EXISTS (SELECT 1 FROM inbox root
              WHERE root.message_id=i.conversation AND root.merged_into=i.message_id))))
      LIMIT 2`)
      .all(routeId, senderId, agentId, Number(includePinned));
    return roots.length === 1 ? String(roots[0]!.conversation) : undefined;
  }
  batch(job: Job): Job[] {
    const earlier = this.db
      .prepare("SELECT * FROM inbox WHERE merged_into=? ORDER BY rowid")
      .all(job.messageId);
    return [...earlier.map((row) => this.job(row)), job];
  }
  originalTask(root: string): Job | undefined {
    const row = this.db
      .prepare(`SELECT * FROM inbox WHERE message_id=(
      SELECT COALESCE(merged_into,message_id) FROM inbox WHERE message_id=?)`)
      .get(root);
    return row ? this.job(row) : undefined;
  }
  pendingInputs(job: Job): Job[] {
    if (job.conversation === GROUP_CHAT) return [];
    return this.db
      .prepare(`SELECT * FROM inbox WHERE route_id=? AND conversation=? AND state='queued'
      AND rowid>(SELECT rowid FROM inbox WHERE message_id=?) ORDER BY rowid`)
      .all(job.routeId, job.conversation, job.messageId)
      .map((row) => this.job(row));
  }
  readReceipt(afterId: string): Job[] {
    return this.db
      .prepare(`SELECT i.* FROM correction_reads r JOIN inbox i ON i.message_id=r.message_id
      WHERE r.after_id=? ORDER BY i.rowid`)
      .all(afterId)
      .map((row) => this.job(row));
  }
  claimInputs(owner: Job, inputs: Job[], anchor: string): void {
    this.transaction(() => {
      const last = inputs.at(-1);
      if (
        !last ||
        !owner.agentId ||
        !this.db
          .prepare(`UPDATE inbox SET state='superseded',error=NULL
        WHERE message_id=? AND agent_id=? AND state IN ('running','permission') AND anchor=?`)
          .run(owner.messageId, owner.agentId, owner.anchor).changes
      )
        throw new Error("correction_check_unavailable");
      const claim = this.db.prepare(`UPDATE inbox SET state=?,agent_id=?,anchor=?,error=NULL
        WHERE message_id=? AND route_id=? AND conversation=? AND state='queued'`);
      const remember = this.db.prepare(
        "INSERT INTO correction_reads(after_id,message_id) VALUES (?,?)",
      );
      for (const job of inputs) {
        if (
          !claim.run(
            job === last ? "running" : "superseded",
            owner.agentId,
            job === last ? anchor : null,
            job.messageId,
            owner.routeId,
            owner.conversation,
          ).changes
        )
          throw new Error("correction_check_unavailable");
        remember.run(owner.messageId, job.messageId);
      }
    });
  }
  idleStop(stop: Job, idleAgent: string | null): void {
    this.transaction(() => {
      this.db
        .prepare(`UPDATE inbox SET state='superseded',error=NULL WHERE route_id=? AND conversation=?
        AND rowid<(SELECT rowid FROM inbox WHERE message_id=?) AND state IN ('queued','waiting_project')`)
        .run(stop.routeId, stop.conversation, stop.messageId);
      if (idleAgent)
        this.db
          .prepare(`UPDATE inbox SET state='superseded',error=NULL WHERE route_id=? AND conversation=?
        AND agent_id=? AND state IN ('running','permission') AND rowid<(SELECT rowid FROM inbox WHERE message_id=?)`)
          .run(stop.routeId, stop.conversation, idleAgent, stop.messageId);
      this.setJob(stop.messageId, "completed", idleAgent, null);
      this.notify(
        stop,
        "not_running",
        this.englishStatus
          ? "Earlier queued messages in this topic were cancelled. No active turn could be safely stopped. Other work and sent messages are unchanged."
          : "已取消本话题中更早的待提交消息。没有已确认可停止的本话题活动轮次；未中断其他工作，也未撤回已发送的飞书消息。",
      );
    });
  }
  finishDispatch(job: Job, outcome: "running" | "unknown", daemonQueued = false): void {
    this.transaction(() => {
      if (
        !this.db
          .prepare(`UPDATE inbox SET state=?,error=? WHERE message_id=? AND state='dispatching'`)
          .run(outcome, outcome === "unknown" ? "dispatch_ack_unknown" : null, job.messageId)
          .changes
      )
        throw new Error("dispatch_receipt_not_pending");
      // A historically quoted private message must be re-read on a proven
      // pre-submit rejection; only bind that origin at the dispatch boundary.
      if (job.agentId && !this.session(job.routeId, job.conversation))
        this.bind(job.routeId, job.conversation, job.agentId);
      // The predecessor and its successor must never be observable as owners of the same result.
      // With a lost ACK either prompt may own the turn: quarantine both, even after restart.
      this.db
        .prepare(`UPDATE inbox SET state=?,error=? WHERE route_id=? AND conversation=? AND agent_id=?
        AND rowid<(SELECT rowid FROM inbox WHERE message_id=?) AND state IN ('running','permission')`)
        .run(
          outcome === "unknown" ? "unknown" : "superseded",
          outcome === "unknown" ? "successor_ack_unknown" : null,
          job.routeId,
          job.conversation,
          job.agentId,
          job.messageId,
        );
      if (outcome === "unknown")
        this.notify(
          job,
          "unknown",
          this.englishStatus
            ? `Confirmation unavailable. Check agent ${job.agentId} in Paseo. No retry or result forwarding occurred.`
            : `Paseo 的操作确认不明，未自动重试或转发本轮结果。请在 Paseo 核对 Agent ${job.agentId}。`,
        );
      // Queue admission can be momentary even for an idle Agent. Keep it on the card.
      else if (daemonQueued) this.observeActivity(job.messageId, null, "queued");
    });
  }
  automaticRoute(agentId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT route_id FROM conversations WHERE agent_id=? AND route_id GLOB 'automatic-????????-????-????-????-????????????' LIMIT 1",
      )
      .get(agentId);
    return typeof row?.route_id === "string" ? row.route_id : undefined;
  }
  session(routeId: string, key: string): string | undefined {
    const row = this.db
      .prepare("SELECT agent_id FROM conversations WHERE route_id=? AND key=?")
      .get(routeId, key) as { agent_id: string | null } | undefined;
    return row?.agent_id ?? undefined;
  }
  replyOrigin(routeId: string, messageId: string) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(i.reply_origin,d.firstMessage) AS reply_origin FROM inbox i
         LEFT JOIN shared_dms d ON d.id=i.route_id AND d.sender=i.sender_id AND i.detached=1 AND i.state='routed'
         WHERE i.route_id=? AND i.message_id=? AND i.conversation=i.message_id AND i.private_receipt=1`,
      )
      .get(routeId, messageId);
    return typeof row?.reply_origin === "string" ? row.reply_origin : undefined;
  }
  // Query cards have independent outbox receipts. Replies to those cards still
  // belong to the task that requested them, including after a process restart.
  private topicForReceipt(routeId: string, receipt: string) {
    const origin = this.replyOrigin(routeId, receipt);
    return origin && (this.independentTask(routeId, origin) || this.isDirectRoot(routeId, origin))
      ? origin
      : receipt;
  }
  conversationForMessage(routeId: string, messageId: string): string | undefined {
    const incoming = this.db
      .prepare("SELECT conversation FROM inbox WHERE route_id=? AND message_id=?")
      .get(routeId, messageId) as { conversation: string } | undefined;
    if (incoming) return this.topicForReceipt(routeId, incoming.conversation);
    const notice = this.delivery("group-info:" + messageId);
    if (notice?.routeId === routeId && notice.replyTo === messageId && notice.conversation)
      return notice.conversation;
    const outgoing = this.db
      .prepare("SELECT conversation FROM outbox WHERE route_id=? AND message_id=?")
      .get(routeId, messageId) as { conversation: string | null } | undefined;
    return outgoing ? this.topicForReceipt(routeId, outgoing.conversation ?? messageId) : undefined;
  }
  privateThread(routeId: string, conversation: string | null, inThread = false): boolean {
    if (!conversation) return false;
    conversation = this.topicForReceipt(routeId, conversation);
    // The default DM agent spans the main chat and any manually opened topics.
    // A historical thread on this agent says nothing about today's reply target.
    if (this.isDirectRoot(routeId, conversation)) return inThread;
    return !!(
      this.independentTask(routeId, conversation) ||
      this.workspacePin(routeId, conversation) ||
      this.db
        .prepare("SELECT 1 FROM thread_roots WHERE route_id=? AND root=? LIMIT 1")
        .get(routeId, conversation)
    );
  }
  private rememberThread(routeId: string, threadId: string, root: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO thread_roots(route_id,thread_id,root) VALUES (?,?,?)")
      .run(routeId, threadId, root);
  }
  activeConversation(routeId: string, reference: string, isThreadId = false): string | undefined {
    const root = isThreadId
      ? this.db
          .prepare("SELECT root FROM thread_roots WHERE route_id=? AND thread_id=?")
          .get(routeId, reference)?.root
      : this.conversationForMessage(routeId, reference);
    // Waiting for project selection also makes a task an active thread, before it has an agent.
    return typeof root === "string" &&
      (this.session(routeId, root) ||
        this.task(routeId, root) ||
        this.independentTask(routeId, root))
      ? root
      : undefined;
  }
  pendingDeliveries(routeId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM outbox WHERE route_id=? AND id NOT LIKE 'command:%' AND id NOT LIKE 'group-info:%' AND (state IN ('queued','sending') OR (${blockingFailure}))`,
      )
      .get(routeId) as { n: number };
    return row.n;
  }
  deliveryBlocked(routeId: string, conversation?: string): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM outbox o WHERE route_id=? AND (${blockingFailure})
          AND (? IS NULL OR o.conversation IS ? OR NOT EXISTS (
            SELECT 1 FROM inbox i WHERE i.route_id=o.route_id AND i.new_task=1
            AND i.message_id IN (o.conversation,?))) LIMIT 1`)
        .get(routeId, conversation ?? null, conversation ?? null, conversation ?? null),
    );
  }
  bind(routeId: string, key: string, agentId: string): void {
    const old = this.session(routeId, key);
    if (old && old !== agentId) throw new Error("Conversation already belongs to another agent");
    this.db
      .prepare(
        "INSERT INTO conversations(route_id,key,agent_id) VALUES (?,?,?) ON CONFLICT(route_id,key) DO UPDATE SET agent_id=excluded.agent_id",
      )
      .run(routeId, key, agentId);
  }
  requestDelivery(input: {
    id: string;
    routeId: string;
    conversation: string | null;
    replyTo: string | null;
    text: string;
    mentions: string[];
    source: MessageSource;
    groupQuery?: Delivery["groupQuery"];
    document?: { path: string; data: Buffer };
  }): Delivery {
    const insert = () => {
      const now = Date.now();
      const epoch =
        input.conversation === null && input.source.kind === "agent"
          ? this.proactiveEpoch(input.routeId, input.source.agent.agentId)
          : null;
      const result = this.db
        .prepare(`INSERT INTO outbox(id,route_id,conversation,reply_to,text,mentions,state,created_at,next_at,source,document_path,proactive_epoch,group_query)
        VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .run(
          input.id,
          input.routeId,
          input.conversation,
          input.replyTo,
          input.text,
          JSON.stringify(input.mentions),
          now,
          now,
          JSON.stringify(input.source),
          input.document?.path ?? null,
          epoch,
          input.groupQuery ? JSON.stringify(input.groupQuery) : null,
        );
      const delivery = this.delivery(input.id)!;
      if (!result.changes) {
        if (
          delivery.routeId !== input.routeId ||
          delivery.replyTo !== input.replyTo ||
          delivery.conversation !== input.conversation ||
          delivery.text !== input.text ||
          delivery.documentPath !== input.document?.path ||
          JSON.stringify(delivery.mentions) !== JSON.stringify(input.mentions) ||
          JSON.stringify(delivery.source) !== JSON.stringify(input.source)
        )
          throw new Error("Idempotency key already belongs to a different request");
      } else if (input.document) {
        this.db
          .prepare("INSERT INTO outbox_documents(id,data) VALUES (?,?)")
          .run(input.id, input.document.data);
      }
      return delivery;
    };
    // Text has a single atomic write (also used inside job transactions); files require both rows.
    return input.document ? this.transaction(insert) : insert();
  }
  complete(
    job: Job,
    parts: string[],
    agent: AgentIdentity,
    options?: WorkspaceOption[],
    questionId?: string,
    buttons?: WorkspaceOption[],
  ): void {
    this.transaction(() => {
      if (
        !["running", "permission"].includes(this.getJob(job.messageId)?.state ?? "") ||
        this.hasPendingSuccessor(job)
      )
        return;
      if (buttons) this.saveChoices(job, "card:" + job.conversation, buttons);
      if (options) this.saveChoices(job, "", options);
      if (questionId)
        this.db
          .prepare("UPDATE inbox SET assistant_question=? WHERE message_id=?")
          .run(questionId, job.messageId);
      for (const [index, text] of parts.entries()) {
        this.requestDelivery({
          id: `result:${job.messageId}:${buttons ? "pick" : index}`,
          routeId: job.routeId,
          conversation: job.conversation,
          replyTo: job.messageId,
          text: parts.length > 1 ? `[${index + 1}/${parts.length}] ${text}` : text,
          mentions: [],
          source: { kind: "agent", agent },
        });
      }
      this.setJob(job.messageId, "completed", job.agentId, job.anchor);
    });
  }
  notify(job: Job, kind: string, text: string): void {
    // Button events have an internal cursor only. Quote the verified task message.
    const origin =
      job.messageId.startsWith("card-stop:") && stopCommand(job)
        ? this.getJob(job.messageId.slice("card-stop:".length))
        : undefined;
    const replyTo =
      origin &&
      origin.privateReceipt &&
      origin.senderId === job.senderId &&
      origin.routeId === job.routeId &&
      origin.conversation === job.conversation
        ? origin.messageId
        : job.messageId;
    this.requestDelivery({
      id: `${kind}:${job.messageId}`,
      routeId: job.routeId,
      conversation: job.conversation,
      replyTo,
      text,
      mentions: [],
      source: { kind: "bridge" },
    });
  }
  private out(row: Record<string, unknown>): Delivery {
    return {
      id: String(row.id),
      routeId: String(row.route_id),
      conversation: row.conversation as string | null,
      replyTo: row.reply_to as string | null,
      text: String(row.text),
      mentions: JSON.parse(String(row.mentions)) as string[],
      state: String(row.state),
      attempts: Number(row.attempts),
      createdAt: Number(row.created_at),
      nextAt: Number(row.next_at),
      messageId: row.message_id as string | null,
      source: row.source ? (JSON.parse(String(row.source)) as StoredSource) : { kind: "legacy" },
      ...(typeof row.group_query === "string"
        ? { groupQuery: JSON.parse(row.group_query) as NonNullable<Delivery["groupQuery"]> }
        : {}),
      ...(row.write_unconfirmed ? { writeUnconfirmed: true as const } : {}),
      ...(row.result_format === "interactive" ||
      row.result_format === "post" ||
      row.result_format === "text"
        ? { resultFormat: row.result_format }
        : {}),
      ...(typeof row.document_path === "string" ? { documentPath: row.document_path } : {}),
      ...(typeof row.proactive_epoch === "number" ? { proactiveEpoch: row.proactive_epoch } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
    };
  }
  delivery(id: string): Delivery | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id=?").get(id);
    return row ? this.out(row) : undefined;
  }
  proactiveEpoch(routeId: string, agentId: string): number {
    // A top-level send has no quoted input. Pin it to the agent's accepted input order in this room,
    // including across token refreshes, ambiguous transport retries, and process restarts.
    const row = this.db
      .prepare(`SELECT MAX(i.rowid) AS epoch FROM inbox i JOIN conversations c
      ON c.route_id=i.route_id AND c.key=i.conversation WHERE c.route_id=? AND c.agent_id=?`)
      .get(routeId, agentId);
    return Number(row?.epoch ?? 0);
  }
  // Intake rowid is the durable acceptance order; timestamps can tie or move backwards.
  outputFence(
    routeId: string,
    conversation: string | null,
    replyTo: string | null,
    agentId: string,
    epoch = 0,
  ): string | undefined {
    if (conversation === null) {
      // The task agent cannot prove which input authorized a new top-level post in its task room.
      if (
        this.db
          .prepare(`SELECT 1 FROM tasks t JOIN conversations c ON c.route_id=t.route_id AND c.key=t.root
        WHERE t.route_id=? AND c.agent_id=? LIMIT 1`)
          .get(routeId, agentId)
      )
        return "task_reply_to_required";
      if (epoch !== this.proactiveEpoch(routeId, agentId)) return "newer_topic_input";
      if (
        this.db
          .prepare(`SELECT 1 FROM inbox i JOIN conversations c ON c.route_id=i.route_id AND c.key=i.conversation
        WHERE c.route_id=? AND c.agent_id=? AND i.state IN ('queued','dispatching','running','permission','unknown') LIMIT 1`)
          .get(routeId, agentId)
      )
        return "active_topic_reply_to_required";
      return;
    }
    // Consecutive mentions share context, but each answer belongs to its own accepted input.
    if (conversation === GROUP_CHAT) {
      const target = replyTo && this.getJob(replyTo);
      return target &&
        target.routeId === routeId &&
        target.conversation === conversation &&
        target.agentId === agentId &&
        target.state === "completed" &&
        this.session(routeId, conversation) === agentId
        ? undefined
        : "newer_topic_input";
    }
    const latest = this.db
      .prepare(`SELECT * FROM inbox WHERE route_id=? AND conversation=?
      ORDER BY rowid DESC LIMIT 1`)
      .get(routeId, conversation);
    if (!latest) return;
    if (latest.message_id !== replyTo) return "newer_topic_input";
    if (stopCommand(this.job(latest))) return "topic_stopped";
  }
  retireOutput(delivery: Pick<Delivery, "id" | "attempts" | "state">, possiblySent = false): void {
    this.transaction(() => this.retireOutputRow(delivery, possiblySent));
  }
  private retireOutputRow(
    delivery: Pick<Delivery, "id" | "attempts" | "state">,
    possiblySent: boolean,
  ): void {
    // A retry or crash may follow a successful create/reply without a receipt. Never call it unsent.
    const unconfirmed = possiblySent || delivery.attempts > 0 || delivery.state === "unknown";
    this.db
      .prepare(
        `UPDATE outbox SET state=?,error=? WHERE id=? AND state IN ('queued','sending','unknown','failed')`,
      )
      .run(
        unconfirmed ? "superseded_unconfirmed" : "superseded",
        unconfirmed ? "newer_topic_input_delivery_unconfirmed" : "newer_topic_input",
        delivery.id,
      );
    this.db.prepare("DELETE FROM outbox_documents WHERE id=?").run(delivery.id);
  }
  private releaseOutdatedOutputs(routeId: string, conversation: string): void {
    // Called in the acceptance transaction. In-flight requests settle on their own; never overwrite a receipt.
    const rows = this.db
      .prepare(`SELECT id,attempts,state FROM outbox WHERE route_id=?
      AND state IN ('queued','unknown','failed') AND json_extract(source,'$.kind')='agent'
      AND (conversation=? OR (conversation IS NULL AND json_extract(source,'$.agent.agentId')=(
        SELECT agent_id FROM conversations WHERE route_id=? AND key=?)))`)
      .all(routeId, conversation, routeId, conversation);
    for (const row of rows)
      this.retireOutputRow(
        { id: String(row.id), attempts: Number(row.attempts), state: String(row.state) },
        false,
      );
  }
  documentData(id: string): Buffer {
    const data = this.db.prepare("SELECT data FROM outbox_documents WHERE id=?").get(id)?.data;
    if (!(data instanceof Uint8Array)) throw new Error("document_data_missing");
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  documentFileKey(id: string): string | undefined {
    const key = this.db
      .prepare("SELECT file_key FROM outbox_documents WHERE id=?")
      .get(id)?.file_key;
    return typeof key === "string" ? key : undefined;
  }
  setDocumentFileKey(id: string, fileKey: string): void {
    if (
      !this.db.prepare("UPDATE outbox_documents SET file_key=? WHERE id=?").run(fileKey, id).changes
    )
      throw new Error("document_data_missing");
  }
  private recovery(id: string) {
    return this.db
      .prepare(`SELECT ${recoveryCommand} AS command,private_receipt,route_id,conversation
      FROM inbox i WHERE message_id=?`)
      .get(id);
  }
  retryDispatch(id: string): boolean {
    return this.transaction(() => {
      const row = this.recovery(id);
      if (row?.command !== "retry-dispatch") return false;
      this.db
        .prepare(`UPDATE inbox SET state='queued',retry_count=0,error=NULL,dispatch_after=NULL
        WHERE message_id=?`)
        .run(id);
      if (row.private_receipt || this.task(String(row.route_id), String(row.conversation)))
        this.db.prepare("INSERT OR IGNORE INTO task_feedback(message_id) VALUES (?)").run(id);
      return true;
    });
  }
  retryWorkspace(id: string): boolean {
    return this.transaction(() => {
      const row = this.recovery(id);
      if (row?.command !== "retry-workspace") return false;
      this.db
        .prepare(
          "UPDATE tasks SET workspace_attempt=workspace_attempt+1 WHERE route_id=? AND root=?",
        )
        .run(String(row.route_id), String(row.conversation));
      this.setJob(id, "queued", null, null);
      this.db.prepare("INSERT OR IGNORE INTO task_feedback(message_id) VALUES (?)").run(id);
      return true;
    });
  }
  task(routeId: string, root: string) {
    return this.db
      .prepare(
        "SELECT project_id AS projectId, pr, choice_message AS choiceMessage, workspace_id AS workspaceId, workspace_attempt AS workspaceAttempt FROM tasks WHERE route_id=? AND root=?",
      )
      .get(routeId, root) as
      | {
          projectId: string | null;
          pr: number | null;
          choiceMessage: string | null;
          workspaceId: string | null;
          workspaceAttempt: number;
        }
      | undefined;
  }
  chooseProject(job: Job, target: TaskTarget): void {
    this.db
      .prepare(
        "UPDATE tasks SET project_id=?,project_name=?,pr=?,choice_message=? WHERE route_id=? AND root=? AND project_id IS NULL",
      )
      .run(
        target.project.projectId,
        target.project.name,
        target.pr,
        job.messageId,
        job.routeId,
        job.conversation,
      );
  }
  // A confirmed archive hides the topic from lists without redirecting its replies.
  // Message IDs are unique across the entire inbox for this bot.
  setTaskArchived(root: string, archived: boolean) {
    const key = "task-archive:" + root;
    if (archived)
      this.db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES (?, '1')").run(key);
    else this.db.prepare("DELETE FROM metadata WHERE key=?").run(key);
  }
  taskArchived(root: string) {
    return !!this.db.prepare("SELECT 1 FROM metadata WHERE key=?").get("task-archive:" + root);
  }
  // Only the original /task binding can be cleaned up. Recheck after preview,
  // including pending Feishu writes, other session bindings and follow-ups.
  finishedTasks(route: string, root?: string) {
    const rows = this.db
      .prepare(`SELECT r.message_id AS root,r.sender_id AS owner,c.agent_id AS agent,
      i.message_id AS latest,i.created_at AS at
      FROM inbox r JOIN conversations c ON c.route_id=r.route_id AND c.key=r.message_id
      JOIN inbox i ON i.rowid=(SELECT MAX(rowid) FROM inbox WHERE route_id=r.route_id
        AND conversation=r.message_id AND state!='routed')
      WHERE r.route_id=? AND (? IS NULL OR r.message_id=?) AND r.new_task=1 AND r.detached=1
        AND r.message_id=r.conversation AND r.sender_type='user'
        AND i.state='completed' AND i.agent_id=c.agent_id AND i.sender_id=r.sender_id
        AND NOT EXISTS(SELECT 1 FROM metadata m WHERE m.key='task-archive:'||r.message_id)
        AND NOT EXISTS(SELECT 1 FROM conversations b WHERE b.agent_id=c.agent_id AND b.rowid!=c.rowid
          AND (b.route_id!=r.route_id OR NOT EXISTS(SELECT 1 FROM outbox a WHERE a.route_id=r.route_id
            AND a.conversation=r.message_id AND a.message_id=b.key AND a.state='sent')))
        AND NOT EXISTS(SELECT 1 FROM inbox j WHERE j.route_id=r.route_id AND j.conversation=r.message_id
          AND (j.sender_id!=r.sender_id OR (j.state NOT IN ('completed','superseded','routed') AND j.error IS NOT 'task_archived')))
        AND NOT EXISTS(SELECT 1 FROM outbox o WHERE o.route_id=r.route_id AND o.conversation=r.message_id
          AND (o.state NOT IN ('sent','superseded') OR o.write_unconfirmed=1))
      ORDER BY i.rowid`)
      .all(route, root ?? null, root ?? null) as unknown as {
      root: string;
      owner: string;
      agent: string;
      latest: string;
      at: number;
    }[];
    return rows.filter((row) => ["sent", "stopped"].includes(this.resultState(row.latest)));
  }

  independentTask(route: string, root: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM inbox WHERE route_id=? AND message_id=? AND conversation=message_id AND new_task=1",
      )
      .get(route, root);
  }
  workspacePin(route: string, root: string) {
    return this.db
      .prepare(
        "SELECT owner,project_id AS projectId,workspace_id AS workspaceId,origin,request,dispatch FROM workspace_pins WHERE route_id=? AND root=?",
      )
      .get(route, root) as WorkspacePin | undefined;
  }

  reserveAssistant(route: string, owner: string, agent: string) {
    const used = this.db
      .prepare("SELECT 1 FROM conversations WHERE agent_id=? AND route_id<>? LIMIT 1")
      .get(agent, route);
    const foreign = this.db
      .prepare(
        "SELECT 1 FROM inbox WHERE agent_id=? AND (sender_type<>'user' OR sender_id<>?) LIMIT 1",
      )
      .get(agent, owner);
    if (used || foreign || this.privateWorkspaceRoute(agent))
      throw new Error("assistant_agent_already_used");
    this.db
      .prepare("INSERT OR IGNORE INTO private_assistants(agent_id,route_id,owner) VALUES (?,?,?)")
      .run(agent, route, owner);
    if (
      !this.db
        .prepare("SELECT 1 FROM private_assistants WHERE agent_id=? AND route_id=? AND owner=?")
        .get(agent, route, owner)
    )
      throw new Error("assistant_owner_changed");
  }
  assistant(agent: string) {
    return this.db
      .prepare(
        "SELECT route_id AS route,owner,workspace_id AS workspace FROM private_assistants WHERE agent_id=?",
      )
      .get(agent) as { route: string; owner: string; workspace: string | null } | undefined;
  }
  bindAssistant(agent: string, workspace: string) {
    if (
      this.db
        .prepare(
          "UPDATE private_assistants SET workspace_id=? WHERE agent_id=? AND (workspace_id IS NULL OR workspace_id=?)",
        )
        .run(workspace, agent, workspace).changes !== 1
    )
      throw new Error("assistant_workspace_changed");
  }
  assistantWorkspaces() {
    return new Set(
      this.db
        .prepare("SELECT workspace_id FROM private_assistants WHERE workspace_id IS NOT NULL")
        .all()
        .map((r) => String(r.workspace_id)),
    );
  }
  privateWorkspaceRoute(agent: string): string | undefined {
    const row = this.db
      .prepare(`SELECT p.route_id FROM workspace_pins p JOIN conversations c ON c.route_id=p.route_id AND c.key=p.root
      WHERE p.origin IS NULL AND c.agent_id=? LIMIT 1`)
      .get(agent);
    return row ? String(row.route_id) : undefined;
  }
  privateAgentUsed(route: string, owner: string, workspaceId: string) {
    return !!this.db
      .prepare(`SELECT 1 FROM workspace_pins p JOIN conversations c ON c.route_id=p.route_id AND c.key=p.root
      WHERE p.route_id=? AND p.owner=? AND p.workspace_id=? AND c.agent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM inbox r WHERE r.message_id=p.root AND r.new_task=1) LIMIT 1`)
      .get(route, owner, workspaceId);
  }
  // The canonical group binding always belongs to the task's first thread.
  workspaceHistory(route: string, owner: string) {
    return this.db
      .prepare(`SELECT t.root AS origin,t.project_id AS projectId,t.workspace_id AS workspaceId,t.pr,
      c.agent_id AS agentId FROM tasks t JOIN conversations c ON c.route_id=t.route_id AND c.key=t.root
      JOIN inbox i ON i.message_id=t.root AND i.route_id=t.route_id
      LEFT JOIN workspace_pins p ON p.route_id=t.route_id AND p.root=t.root
      WHERE t.route_id=? AND i.sender_type='user' AND i.sender_id=? AND p.root IS NULL
      AND c.agent_id IS NOT NULL AND t.workspace_id IS NOT NULL`)
      .all(route, owner) as Array<{
      origin: string;
      projectId: string;
      workspaceId: string;
      pr: number | null;
      agentId: string;
    }>;
  }
  // A participant owns their questions, not the whole group thread. Only use
  // single-part answers with a matching sender, workspace and delivery receipt.
  deliveredAnswers(
    route: string,
    owner: string,
    server: string,
    project: string,
    workspace: string,
  ) {
    return this.db
      .prepare(`SELECT o.id, i.text AS question, o.text AS answer, o.created_at AS created
      FROM tasks t JOIN conversations c ON c.route_id=t.route_id AND c.key=t.root
      JOIN inbox i ON i.route_id=t.route_id AND i.conversation=t.root AND i.agent_id=c.agent_id
      JOIN outbox o ON o.route_id=i.route_id AND o.conversation=i.conversation AND o.reply_to=i.message_id
        AND o.id='result:'||i.message_id||':0'
      WHERE t.route_id=? AND t.project_id=? AND t.workspace_id=? AND i.sender_id=?
        AND i.sender_type='user' AND i.media_kind IS NULL AND i.state='completed' AND i.anchor IS NOT NULL
        AND o.state='sent' AND o.message_id IS NOT NULL AND o.write_unconfirmed=0
        AND json_extract(o.source,'$.kind')='agent' AND json_extract(o.source,'$.agent.serverId')=?
        AND json_extract(o.source,'$.agent.agentId')=c.agent_id
        AND json_extract(o.source,'$.agent.workspaceId')=t.workspace_id
        AND NOT EXISTS(SELECT 1 FROM outbox part WHERE part.id='result:'||i.message_id||':1')
      ORDER BY i.rowid DESC LIMIT 20`)
      .all(route, project, workspace, owner, server) as Array<{
      id: string;
      question: string;
      answer: string;
      created: number;
    }>;
  }
  recentWorkspaces(route: string, owner: string) {
    return this.db
      .prepare(`SELECT COALESCE(p.workspace_id,t.workspace_id) AS id,MAX(i.rowid) AS last
      FROM inbox i LEFT JOIN workspace_pins p ON p.route_id=i.route_id AND p.root=i.conversation
      LEFT JOIN tasks t ON t.route_id=i.route_id AND t.root=i.conversation
      WHERE i.route_id=? AND i.sender_id=? AND i.sender_type='user' AND i.state='completed' AND i.anchor IS NOT NULL
      AND (p.workspace_id IS NOT NULL OR t.workspace_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM inbox root WHERE root.message_id=i.conversation AND root.new_task=1)
      AND (p.dispatch IS NULL OR i.rowid>=(SELECT rowid FROM inbox WHERE message_id=p.dispatch))
      GROUP BY COALESCE(p.workspace_id,t.workspace_id) ORDER BY last DESC`)
      .all(route, owner)
      .map((r) => String(r.id));
  }
  workspaceChoices(job: Job, scope: string) {
    const row = this.db
      .prepare(
        "SELECT message_id,options FROM workspace_choices WHERE route_id=? AND owner=? AND scope=? AND expires>?",
      )
      .get(job.routeId, job.senderId, scope, Date.now());
    if (!row) return;
    return {
      request: String(row.message_id),
      options: JSON.parse(String(row.options)) as WorkspaceOption[],
    };
  }
  cardOptions(job: Job) {
    const saved = this.workspaceChoices(job, "card:" + job.conversation);
    return saved?.request === job.messageId ? saved.options : undefined;
  }
  private saveChoices(job: Job, scope: string, options?: WorkspaceOption[]) {
    this.db
      .prepare(
        "DELETE FROM workspace_choices WHERE expires<=? OR (route_id=? AND owner=? AND scope=?)",
      )
      .run(Date.now(), job.routeId, job.senderId, scope);
    if (options?.length)
      this.db
        .prepare("INSERT INTO workspace_choices VALUES (?,?,?,?,?,?)")
        .run(
          job.routeId,
          job.senderId,
          scope,
          job.messageId,
          JSON.stringify(options),
          Date.now() + 10 * 60_000,
        );
  }
  assistantQuestions(job: Job, agent: string) {
    return this.db
      .prepare(`WITH eligible AS (
        SELECT rowid AS seq,message_id,text,assistant_question FROM inbox i
        WHERE route_id=? AND conversation=? AND sender_id=? AND sender_type='user'
        AND agent_id=? AND state='completed' AND media_kind IS NULL AND length(text)<=1000
        AND rowid<(SELECT rowid FROM inbox WHERE message_id=?)
        AND NOT EXISTS(SELECT 1 FROM inbox part WHERE part.merged_into=i.message_id)
      ), recent AS (SELECT * FROM eligible ORDER BY seq DESC LIMIT 6)
      SELECT message_id,text FROM eligible WHERE message_id IN (SELECT message_id FROM recent)
        OR message_id=(SELECT assistant_question FROM recent WHERE assistant_question IS NOT NULL ORDER BY seq DESC LIMIT 1)
      ORDER BY seq DESC`)
      .all(job.routeId, job.conversation, job.senderId, agent, job.messageId)
      .map((r) => ({ id: String(r.message_id), text: String(r.text) }));
  }
  assistantTasks(route: string, owner: string, latestPerTopic = false) {
    return this.db
      .prepare(`SELECT p.workspace_id AS workspace,p.project_id AS project,i.state,i.created_at AS started,
        substr(o.text,1,320) AS excerpt
      FROM workspace_pins p JOIN inbox i ON i.route_id=p.route_id AND i.conversation=p.root
      LEFT JOIN outbox o ON o.id='result:'||i.message_id||':0' AND o.route_id=p.route_id AND o.conversation=p.root
        AND i.state='completed' AND o.state='sent' AND o.reply_to=i.message_id
      WHERE p.route_id=? AND p.owner=? AND p.origin IS NULL AND i.sender_type='user' AND i.sender_id=p.owner
      AND i.rowid>=(SELECT rowid FROM inbox WHERE message_id=p.dispatch)
      AND i.state NOT IN ('superseded','routed')
      AND (?=0 OR NOT EXISTS (SELECT 1 FROM inbox newer WHERE newer.route_id=i.route_id
        AND newer.conversation=i.conversation AND newer.sender_id=i.sender_id AND newer.sender_type='user'
        AND newer.state NOT IN ('superseded','routed') AND newer.rowid>i.rowid))
      ORDER BY i.state IN ('queued','dispatching','running','permission') DESC, i.rowid DESC LIMIT 30`)
      .all(route, owner, Number(latestPerTopic)) as Array<{
      workspace: string;
      project: string;
      state: string;
      started: number;
      excerpt: string | null;
    }>;
  }
  directAnswer(job: Job, policy: string, text: string) {
    this.transaction(() => {
      this.notify(job, "directory:" + policy, text);
      this.setJob(job.messageId, "routed", null, null);
    });
  }
  workspaceAnswer(
    job: Job,
    scope: string,
    policy: string,
    text: string,
    options?: WorkspaceOption[],
  ) {
    this.transaction(() => {
      this.saveChoices(job, scope, options);
      this.notify(job, "directory:" + policy, text);
      this.setJob(job.messageId, "routed", null, null);
    });
  }
  // Move only the current turn. Keep the Feishu message, thread and progress
  // card intact, so a crash cannot duplicate the request or publish a proposal.
  handoff(job: Job, target: WorkspaceOption, questionId?: string, cardId?: string) {
    return this.transaction(() => {
      if (!job.agentId || !job.anchor || this.hasPendingSuccessor(job)) return;
      const current = this.getJob(job.messageId);
      if (cardId !== undefined) {
        const receipt = this.delivery("result:" + job.messageId + ":pick");
        if (
          !cardId ||
          receipt?.state !== "sent" ||
          receipt.messageId !== cardId ||
          receipt.routeId !== job.routeId ||
          receipt.conversation !== job.conversation ||
          receipt.replyTo !== job.messageId ||
          receipt.source.kind !== "agent" ||
          receipt.source.agent.agentId !== job.agentId ||
          this.outputFence(job.routeId, job.conversation, job.messageId, job.agentId) ||
          !this.cardOptions(job)?.some(
            (w) =>
              w.workspaceId === target.workspaceId &&
              w.projectId === target.projectId &&
              w.key === target.key,
          )
        )
          return;
      }
      if (
        !current ||
        !(cardId
          ? current.state === "completed"
          : ["running", "permission"].includes(current.state)) ||
        current.agentId !== job.agentId ||
        current.anchor !== job.anchor
      )
        return;
      const assistant = this.assistant(job.agentId);
      if (
        assistant?.route !== job.routeId ||
        assistant.owner !== job.senderId ||
        job.senderType !== "user" ||
        this.session(job.routeId, job.conversation) !== job.agentId ||
        this.workspacePin(job.routeId, job.conversation)
      )
        throw new Error("invalid_assistant_handoff");
      this.db
        .prepare("UPDATE conversations SET agent_id=NULL WHERE route_id=? AND key=? AND agent_id=?")
        .run(job.routeId, job.conversation, job.agentId);
      this.db
        .prepare("INSERT INTO workspace_pins VALUES(?,?,?,?,?,NULL,?,?)")
        .run(
          job.routeId,
          job.conversation,
          job.senderId,
          target.projectId,
          target.workspaceId,
          job.messageId,
          job.messageId,
        );
      this.db
        .prepare(`UPDATE inbox SET state='queued',agent_id=NULL,anchor=NULL,error=NULL,
        dispatch_after=NULL,retry_count=0,assistant_question=?,auto_route_key=? WHERE message_id=?`)
        .run(questionId ?? null, target.key, job.messageId);
      this.db
        .prepare(`UPDATE task_feedback SET progress_since=NULL,progress_workspace=NULL,progress_activity=NULL,progress_milestone=NULL,
        progress_detail=NULL,last_seq=NULL,issue=NULL,issue_at=NULL,active_at=NULL WHERE message_id=?`)
        .run(job.messageId);
      if (cardId) {
        this.saveChoices(job, "card:" + job.conversation);
        this.db
          .prepare("INSERT OR IGNORE INTO task_feedback(message_id) VALUES (?)")
          .run(job.messageId);
      }
      this.saveChoices(job, "");
      return true;
    });
  }
  // Before the first worker binding there is no external submission. Leave
  // the assistant available for a correction, without replaying the failed turn.
  cancelHandoff(job: Job, code: string) {
    return this.transaction(() => {
      const assistant = this.db
        .prepare("SELECT agent_id FROM private_assistants WHERE route_id=? AND owner=?")
        .get(job.routeId, job.senderId);
      if (
        !assistant ||
        this.session(job.routeId, job.conversation) ||
        this.getJob(job.messageId)?.state !== "queued" ||
        !this.db
          .prepare(
            "DELETE FROM workspace_pins WHERE route_id=? AND root=? AND dispatch=? AND owner=? AND origin IS NULL",
          )
          .run(job.routeId, job.conversation, job.messageId, job.senderId).changes
      )
        return false;
      this.bind(job.routeId, job.conversation, String(assistant.agent_id));
      this.setJob(job.messageId, "failed", null, null, code);
      this.notify(
        job,
        "destination_unavailable",
        this.englishStatus
          ? "Workspace unavailable. Request not submitted. Retry later or specify the task name."
          : "暂时无法连接到对应的工作区，这次请求没有提交。请稍后重试或补充任务名称。",
      );
      return true;
    });
  }
  chooseBackground(job: Job, policy: string, card: string, index: number) {
    return this.transaction(() => {
      const selected = this.cardOptions(job)?.[index];
      const receipt = this.delivery("directory:" + policy + ":" + job.messageId);
      if (
        !selected ||
        !card ||
        receipt?.state !== "sent" ||
        receipt.writeUnconfirmed ||
        receipt.source.kind !== "bridge" ||
        receipt.routeId !== job.routeId ||
        receipt.messageId !== card ||
        receipt.replyTo !== job.messageId ||
        receipt.conversation !== job.messageId ||
        job.conversation !== job.messageId ||
        !job.detached ||
        !job.privateReceipt ||
        job.senderType !== "user" ||
        this.getJob(job.messageId)?.state !== "routed" ||
        this.session(job.routeId, job.conversation) ||
        this.workspacePin(job.routeId, job.conversation) ||
        this.db
          .prepare("SELECT 1 FROM inbox WHERE route_id=? AND conversation=? AND message_id<>?")
          .get(job.routeId, job.conversation, job.messageId)
      )
        return;
      this.insertPin({ ...job, autoRouteKey: selected.key }, "card:" + job.conversation, {
        owner: job.senderId,
        workspaceId: selected.workspaceId,
        projectId: selected.projectId,
        origin: null,
        request: job.messageId,
        dispatch: job.messageId,
      });
      this.setJob(job.messageId, "queued", null, null);
      this.db
        .prepare("INSERT OR IGNORE INTO task_feedback(message_id) VALUES (?)")
        .run(job.messageId);
      return true;
    });
  }
  pinWorkspace(job: Job, scope: string, pin: WorkspacePin, task?: TaskTarget) {
    this.transaction(() => this.insertPin(job, scope, pin, task));
  }
  private insertPin(job: Job, scope: string, pin: WorkspacePin, task?: TaskTarget) {
    if (this.session(job.routeId, job.conversation)) throw new Error("workspace_already_bound");
    this.db
      .prepare("INSERT INTO workspace_pins VALUES(?,?,?,?,?,?,?,?)")
      .run(
        job.routeId,
        job.conversation,
        job.senderId,
        pin.projectId,
        pin.workspaceId,
        pin.origin,
        pin.request,
        pin.dispatch,
      );
    if (task) this.chooseProject(job, task);
    if (job.autoRouteKey)
      this.db
        .prepare("UPDATE inbox SET auto_route_key=? WHERE message_id=?")
        .run(job.autoRouteKey, job.messageId);
    if (job.newTask) return;
    this.db
      .prepare("DELETE FROM workspace_choices WHERE route_id=? AND owner=? AND scope=?")
      .run(job.routeId, job.senderId, scope);
  }
  askProject(job: Job, names: string[]): void {
    this.transaction(() => {
      this.notify(
        job,
        "project",
        this.englishStatus
          ? "Reply in this topic with a project name or a PR link. Projects: " + names.join(", ")
          : "请在本话题回复项目名或一个 PR 链接。可选项目：" + names.join("、"),
      );
      this.setJob(job.messageId, "waiting_project", null, null);
    });
  }
  recordWorkspace(job: Job, agent: AgentIdentity): void {
    this.transaction(() => {
      this.bind(job.routeId, job.conversation, agent.agentId);
      this.db
        .prepare("UPDATE tasks SET workspace_id=?,workspace_name=? WHERE route_id=? AND root=?")
        .run(agent.workspaceId, agent.workspaceName, job.routeId, job.conversation);
      this.db
        .prepare(
          "UPDATE inbox SET state='routed' WHERE route_id=? AND conversation=? AND state='waiting_project'",
        )
        .run(job.routeId, job.conversation);
    });
  }
  // Only messages enrolled at intake have feedback rows. Never replay historical reactions.
  pendingFeedback() {
    return this.db
      .prepare(`SELECT i.message_id AS id, i.route_id AS route, i.state, i.error, i.created_at AS created, i.dispatch_after AS nextAttempt,
        f.patch_attempt AS attempts, f.patch_due AS due, f.patch_state AS patchState, f.reacted,
        COALESCE(f.active_at,i.created_at) AS activeAt, f.issue, f.issue_at AS issueAt,
        i.agent_id AS agent, COALESCE(t.workspace_id,f.progress_workspace) AS workspaceId, f.progress_since AS progressSince,
        pin.owner AS pinOwner, pin.project_id AS pinProject, i.sender_id AS sender, f.progress_activity AS activity, f.progress_milestone AS milestone, t.project_id AS project, f.reaction_id AS reaction,
        NOT EXISTS(SELECT 1 FROM inbox j WHERE j.route_id=i.route_id AND j.conversation=i.conversation
          AND j.rowid>i.rowid) AS latest, CASE WHEN p.state='sent' AND p.error IS NOT 'progress_card_closed' AND p.message_id<>i.message_id
            THEN p.message_id END AS card, p.state AS cardState
      FROM task_feedback f JOIN inbox i ON i.message_id=f.message_id
      LEFT JOIN tasks t ON t.route_id=i.route_id AND t.root=i.conversation
      LEFT JOIN workspace_pins pin ON pin.route_id=i.route_id AND pin.root=i.conversation
      LEFT JOIN outbox p ON p.id=CASE WHEN i.auto_route_key IS NOT NULL AND EXISTS(
        SELECT 1 FROM outbox card WHERE card.id='result:'||i.message_id||':pick'
        AND card.state='sent' AND card.result_format IS NULL) THEN 'result:'||i.message_id||':pick'
        ELSE 'progress:live:'||i.message_id END AND p.route_id=i.route_id
        AND p.conversation=i.conversation AND p.reply_to=i.message_id
        AND (json_extract(p.source,'$.kind')='bridge' OR p.id='result:'||i.message_id||':pick')
      ORDER BY f.rowid`)
      .all() as Array<{
      id: string;
      route: string;
      state: JobState;
      error: string | null;
      created: number;
      nextAttempt: number | null;
      pinOwner: string | null;
      pinProject: string | null;
      sender: string;
      activity: string | null;
      milestone: string | null;
      project: string | null;
      attempts: number;
      due: number;
      patchState: string | null;
      reacted: number;
      activeAt: number;
      issue: string | null;
      issueAt: number | null;
      agent: string | null;
      workspaceId: string | null;
      progressSince: number | null;
      reaction: string | null;
      latest: number;
      card: string | null;
      cardState: string | null;
    }>;
  }
  resultState(id: string): "sent" | "pending" | "uncertain" | "stopped" | "obsolete" {
    const rows = this.db
      .prepare(`SELECT id,state,message_id FROM outbox WHERE reply_to=?
      AND (id LIKE 'result:%' OR id LIKE 'stopped:%' OR id LIKE 'not_running:%')`)
      .all(id);
    if (
      rows.some((r) =>
        ["failed", "unknown", "abandoned", "superseded_unconfirmed"].includes(String(r.state)),
      )
    )
      return "uncertain";
    if (rows.some((r) => r.state === "superseded")) return "obsolete";
    if (!rows.length) return "uncertain";
    if (rows.some((r) => r.state !== "sent" || !r.message_id)) return "pending";
    if (rows.length === 1 && rows[0]?.id === "result:" + id + ":pick") return "obsolete";
    return rows.some((r) => String(r.id).startsWith("result:")) ? "sent" : "stopped";
  }
  matchProgress(
    id: string,
    since: number | null,
    workspace?: string | null,
    activity: string | null = null,
    milestone: string | null = null,
  ): void {
    this.db
      .prepare(`UPDATE task_feedback SET
      progress_detail=CASE WHEN progress_since IS ? AND progress_workspace IS ? THEN progress_detail END,
      progress_since=?,progress_workspace=?,progress_activity=?,progress_milestone=? WHERE message_id=?
      AND (progress_since IS NOT ? OR progress_workspace IS NOT ? OR progress_activity IS NOT ? OR progress_milestone IS NOT ?)`)
      .run(
        since,
        workspace ?? null,
        since,
        workspace ?? null,
        activity,
        milestone,
        id,
        since,
        workspace ?? null,
        activity,
        milestone,
      );
  }
  rememberProgressDetail(
    id: string,
    since: number,
    workspace: string,
    detail: string | null,
  ): void {
    this.db
      .prepare(`UPDATE task_feedback SET progress_detail=? WHERE message_id=?
      AND progress_since=? AND progress_workspace=? AND progress_detail IS NOT ?`)
      .run(detail, id, since, workspace, detail);
  }
  // Use the public snapshot for this request. A later turn may already own the workspace log.
  progressSummary(id: string, workspace: string, completed: number): Delivery["progressSummary"] {
    const row = this.db
      .prepare(`SELECT i.created_at,f.progress_detail,f.progress_activity,f.progress_milestone
      FROM task_feedback f JOIN inbox i USING(message_id)
      WHERE f.message_id=? AND f.progress_workspace=? AND f.progress_since IS NOT NULL`)
      .get(id, workspace);
    if (!row) return;
    const details = [
      progressFrame(row.progress_milestone as string | null, row.progress_detail as string | null),
      row.progress_activity,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (details) return { elapsedMs: Math.max(0, completed - Number(row.created_at)), details };
  }
  observeActivity(
    id: string,
    seq: number | null,
    issue: "queued" | "unavailable" | "permission" | null,
  ): void {
    this.db
      .prepare(`UPDATE task_feedback SET
      active_at=CASE WHEN ? IS NOT NULL AND (last_seq IS NOT ? OR issue='permission') THEN ? ELSE active_at END,
      last_seq=COALESCE(?,last_seq),issue_at=CASE WHEN issue IS NOT ? THEN ? ELSE issue_at END,issue=?
      WHERE message_id=? AND ((? IS NOT NULL AND last_seq IS NOT ?) OR issue IS NOT ?)`)
      .run(seq, seq, Date.now(), seq, issue, Date.now(), issue, id, seq, seq, issue);
  }
  currentFeedback(id: string, state: JobState): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM inbox i JOIN task_feedback f USING(message_id) WHERE message_id=? AND state=?
      AND NOT EXISTS(SELECT 1 FROM inbox j WHERE j.route_id=i.route_id AND j.conversation=i.conversation AND j.rowid>i.rowid)`)
        .get(id, state),
    );
  }
  closeProgress(id: string, card: string): void {
    this.db
      .prepare(`UPDATE outbox SET error='progress_card_closed' WHERE id IN (?,?) AND state='sent'
      AND message_id=? AND reply_to=?`)
      .run("progress:live:" + id, "result:" + id + ":pick", card, id);
  }
  patchRetry(id: string, state: string, attempts: number, terminal = false): void {
    // Only a terminal edit needs durable exponential backoff. Live frames replace each other.
    const delay = terminal ? Math.min(3600000, 3000 * 2 ** Math.min(attempts - 1, 11)) : 3000;
    const due = attempts ? Date.now() + delay : 0;
    this.db
      .prepare(
        "UPDATE task_feedback SET patch_attempt=?, patch_due=?, patch_state=? WHERE message_id=?",
      )
      .run(attempts, due, state, id);
  }
  reacted(id: string): void {
    this.db.prepare("UPDATE task_feedback SET reacted=1 WHERE message_id=?").run(id);
  }
  rememberReaction(id: string, reaction: string): void {
    this.db.prepare("UPDATE task_feedback SET reaction_id=? WHERE message_id=?").run(reaction, id);
  }
  finishFeedback(id: string): void {
    this.db.prepare("DELETE FROM task_feedback WHERE message_id=?").run(id);
  }
  tasks(routeId: string) {
    return this.db
      .prepare(`SELECT t.root, t.project_name AS project,t.pr,t.workspace_name AS workspace,
      t.workspace_id AS workspaceId,c.agent_id AS agentId,i.state,i.error,i.created_at AS updatedAt,
      f.active_at AS activeAt,f.issue AS observation,f.patch_attempt AS pendingEdits,
      o.state AS deliveryState,o.error AS deliveryError,
      CASE WHEN o.id LIKE 'result:%' THEN '任务答复' WHEN o.id LIKE 'started:%' OR o.id LIKE 'progress:%' THEN '接单通知'
        WHEN o.id LIKE 'project:%' THEN '询问项目' WHEN o.id IS NOT NULL THEN '状态通知' END AS deliveryKind
      FROM tasks t LEFT JOIN conversations c ON c.route_id=t.route_id AND c.key=t.root
      JOIN inbox i ON i.rowid=(SELECT j.rowid FROM inbox j WHERE j.route_id=t.route_id AND j.conversation=t.root ORDER BY j.rowid DESC LIMIT 1)
      LEFT JOIN task_feedback f ON f.message_id=i.message_id
      LEFT JOIN outbox o ON o.rowid=(SELECT d.rowid FROM outbox d WHERE d.route_id=t.route_id AND d.conversation=t.root
        AND d.reply_to=i.message_id ORDER BY d.rowid DESC LIMIT 1)
      WHERE t.route_id=? ORDER BY i.rowid DESC LIMIT 50`)
      .all(routeId);
  }
  reviewRequest(routeId: string, messageId: string): Delivery | undefined {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE route_id=? AND message_id=? AND id LIKE 'plugin:%'")
      .get(routeId, messageId);
    return row ? this.out(row) : undefined;
  }
  due(): Delivery[] {
    return this.db
      .prepare(`SELECT * FROM outbox AS current WHERE state='queued' AND next_at<=?
      AND (current.id LIKE 'command:%' OR current.id LIKE 'group-info:%' OR NOT EXISTS(
        SELECT 1 FROM outbox AS earlier WHERE earlier.route_id=current.route_id
        AND earlier.id NOT LIKE 'command:%' AND earlier.id NOT LIKE 'group-info:%'
        AND (earlier.conversation IS current.conversation OR (
          NOT EXISTS(SELECT 1 FROM inbox i WHERE i.new_task=1 AND i.route_id=current.route_id
            AND i.message_id IN (current.conversation,earlier.conversation))
          AND NOT EXISTS(SELECT 1 FROM tasks WHERE route_id=current.route_id AND root=current.conversation)
          AND NOT EXISTS(SELECT 1 FROM tasks WHERE route_id=earlier.route_id AND root=earlier.conversation)))
        AND earlier.rowid<current.rowid AND (earlier.state IN ('queued','sending') OR (${blockingFailure}))))
      ORDER BY current.id LIKE 'command:%' DESC, rowid LIMIT 20`)
      .all(Date.now())
      .map((row) => this.out(row));
  }
  commandTextFallback(id: string) {
    return (
      this.db
        .prepare(`UPDATE outbox SET result_format='text' WHERE id=? AND id LIKE 'command:%'
      AND state='sending' AND message_id IS NULL AND write_unconfirmed=0 AND result_format IN ('post','interactive')`)
        .run(id).changes === 1
    );
  }
  sending(id: string, format?: Delivery["resultFormat"], groupText?: string): void {
    // A retry must not switch from editing a card to posting a second message if scopes change.
    this.db
      .prepare(
        `UPDATE outbox SET state='sending',attempts=attempts+1,result_format=COALESCE(result_format,?),
         text=COALESCE(?,text),group_query=NULL WHERE id=?`,
      )
      .run(format ?? null, groupText ?? null, id);
  }
  sent(id: string, messageId: string, threadId?: string, reviewer?: string): void {
    this.transaction(() => {
      const delivery = this.delivery(id);
      if (!delivery) throw new Error("delivery_missing");
      if (!messageId) throw new Error("receipt_missing");
      this.db
        .prepare(`UPDATE outbox SET state='sent',message_id=?,error=NULL,
          write_unconfirmed=CASE WHEN id LIKE 'result:%' THEN 0 ELSE write_unconfirmed END WHERE id=?`)
        .run(messageId, id);
      if (delivery.documentPath !== undefined)
        this.db.prepare("DELETE FROM outbox_documents WHERE id=?").run(id);
      if (
        delivery.id.startsWith("plugin:") &&
        delivery.source.kind === "agent" &&
        !delivery.documentPath
      ) {
        const root = delivery.conversation ?? messageId;
        this.db
          .prepare("DELETE FROM reviewer_waits WHERE route_id=? AND root=?")
          .run(delivery.routeId, root);
        // A reply may have raced the HTTP receipt. Never arm a second turn for it.
        if (
          reviewer &&
          delivery.mentions[0] === reviewer &&
          !this.outputFence(delivery.routeId, root, delivery.replyTo, delivery.source.agent.agentId)
        ) {
          this.db
            .prepare("INSERT INTO reviewer_waits VALUES (?,?,?,?,?)")
            .run(delivery.routeId, root, reviewer, messageId, Date.now() + 60 * 60_000);
        }
      }
      if (threadId)
        this.rememberThread(
          delivery.routeId,
          threadId,
          this.topicForReceipt(delivery.routeId, delivery.conversation ?? messageId),
        );
      if (delivery.source.kind === "agent" && id !== "result:" + delivery.replyTo + ":pick") {
        this.bind(
          delivery.routeId,
          delivery.conversation ?? messageId,
          delivery.source.agent.agentId,
        );
        this.bind(delivery.routeId, messageId, delivery.source.agent.agentId);
      }
    });
  }
  // Keep the part, target, order and UUID. Never revive a failed or superseded result.
  fallbackResult(id: string, format: "post" | "text", code: string): void {
    const changed = this.db
      .prepare(`UPDATE outbox SET state='queued',result_format=?,next_at=?,error=?
      WHERE id=? AND id LIKE 'result:%' AND state='sending' AND message_id IS NULL
        AND (result_format IS NULL OR result_format='interactive' OR (result_format='post' AND ?='text'))`)
      .run(format, Date.now(), code, id, format);
    if (!changed.changes) throw new Error("invalid_result_fallback");
  }
  retry(id: string, delay: number, code: string, unconfirmed = false): void {
    this.db
      .prepare(`UPDATE outbox SET state='queued',next_at=?,error=?,
      write_unconfirmed=MAX(write_unconfirmed,?) WHERE id=?`)
      .run(Date.now() + delay, code, Number(unconfirmed), id);
  }
  deliveryFailed(id: string, state: "failed" | "unknown", code: string): void {
    this.transaction(() => {
      if (
        state === "failed" &&
        (id.startsWith("result:") || id.startsWith("plugin:")) &&
        this.delivery(id)?.writeUnconfirmed
      )
        state = "unknown";
      this.db.prepare("UPDATE outbox SET state=?,error=? WHERE id=?").run(state, code, id);
      if (state === "failed" || this.delivery(id)?.conversation === GROUP_CHAT)
        this.discardResultTail(id);
    });
  }
  private discardResultTail(id: string): void {
    if (!id.startsWith("result:")) return;
    // Never release the unsent tail of a broken multipart answer on its own.
    this.db
      .prepare(`UPDATE outbox SET state='superseded',error='earlier_result_part_failed'
      WHERE id LIKE 'result:%' AND state='queued' AND attempts=0 AND EXISTS (
        SELECT 1 FROM outbox head WHERE head.id=? AND head.rowid<outbox.rowid
          AND head.route_id=outbox.route_id AND head.reply_to=outbox.reply_to)`)
      .run(id);
  }
  abandon(kind: "inbox" | "outbox", id: string): boolean {
    const key = kind === "inbox" ? "message_id" : "id";
    return this.transaction(() => {
      const changed =
        this.db
          .prepare(`UPDATE ${kind} SET state='abandoned',error='operator_abandoned_without_replay'
        WHERE ${key}=? AND state IN ('unknown','failed')`)
          .run(id).changes > 0;
      if (changed && kind === "outbox") this.discardResultTail(id);
      return changed;
    });
  }
  recordTerminal(
    agentId: string,
    turnId: string,
    state: "completed" | "failed" | "canceled" | Interruption,
  ): void {
    this.db
      .prepare(`INSERT INTO terminals VALUES (?,?,?) ON CONFLICT(agent_id,turn_id)
      DO UPDATE SET state=CASE WHEN terminals.state=excluded.state THEN terminals.state ELSE 'conflict' END`)
      .run(agentId, turnId, state);
  }
  terminal(agentId: string, turnId: string): string | undefined {
    const row = this.db
      .prepare("SELECT state FROM terminals WHERE agent_id=? AND turn_id=?")
      .get(agentId, turnId) as { state: string } | undefined;
    return row?.state;
  }
  counts(routeId?: string): Record<string, number> {
    const result: Record<string, number> = {};
    for (const table of ["inbox", "outbox"]) {
      const rows = routeId
        ? this.db
            .prepare(`SELECT state,COUNT(*) AS count FROM ${table} WHERE route_id=? GROUP BY state`)
            .all(routeId)
        : this.db.prepare(`SELECT state,COUNT(*) AS count FROM ${table} GROUP BY state`).all();
      for (const row of rows) result[`${table}.${String(row.state)}`] = Number(row.count);
    }
    return result;
  }
  attention(routeId: string): Record<string, unknown>[] {
    // An unresolved failure can be much older than the recent activity window.
    return this.db
      .prepare(`SELECT * FROM (
      SELECT 'inbox' AS direction,i.message_id AS id,i.state,i.error,i.conversation,
        COALESCE(i.agent_id,c.agent_id) AS agentId,i.created_at AS createdAt,
        i.retry_count AS attempts,i.dispatch_after AS nextAt,${recoveryCommand} AS recovery
      FROM inbox i LEFT JOIN conversations c ON c.route_id=i.route_id AND c.key=i.conversation
      WHERE i.route_id=? AND (i.state IN ('failed','unknown','permission','waiting_project')
        OR (i.state='queued' AND i.error GLOB 'waiting_*' AND i.dispatch_after IS NOT NULL))
      UNION ALL
      SELECT 'outbox',id,state,error,conversation,json_extract(source,'$.agent.agentId'),created_at,attempts,next_at,NULL
      FROM outbox WHERE route_id=? AND (state IN ('failed','unknown')
        OR (state='queued' AND attempts>0 AND error IS NOT NULL))
    ) ORDER BY state='queued',createdAt DESC`)
      .all(routeId, routeId);
  }
  activity(routeId: string): Record<string, unknown>[] {
    // Explicit projections keep message bodies, sender identities and timeline anchors out of the UI.
    return this.db
      .prepare(`SELECT direction,id,state,agentId,workspaceId,workspaceName,conversation,messageId,createdAt,attempts,error FROM (
      SELECT 'inbox' AS direction,message_id AS id,state,agent_id AS agentId,NULL AS workspaceId,NULL AS workspaceName,conversation,
        message_id AS messageId,created_at AS createdAt,0 AS attempts,error,rowid AS seq
        FROM inbox WHERE route_id=?
      UNION ALL
      SELECT 'outbox',id,state,json_extract(source,'$.agent.agentId'),json_extract(source,'$.agent.workspaceId'),
        json_extract(source,'$.agent.workspaceName'),conversation,message_id,created_at,attempts,error,rowid
        FROM outbox WHERE route_id=?
      ) ORDER BY createdAt DESC,direction,seq DESC LIMIT 50`)
      .all(routeId, routeId);
  }
  bindings(routeId: string): Record<string, unknown>[] {
    return this.db
      .prepare(`SELECT key AS conversation,agent_id AS agentId FROM conversations
      WHERE route_id=? AND agent_id IS NOT NULL ORDER BY rowid DESC LIMIT 50`)
      .all(routeId);
  }
}
