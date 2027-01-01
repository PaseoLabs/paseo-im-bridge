// One-time, offline export for the 0.3.0 release. Never imported by the plugin.
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../server/config.ts";
import { stateIdentity } from "../server/service.ts";
import { Store } from "../server/store.ts";

const [, , backup, configFile] = process.argv;
if (!backup || !configFile || process.argv.length !== 4)
  throw Error("Expected the 0.1.1 backup database and the prepared 0.3.0 config.json");
const config = loadConfig(configFile);
const identity = stateIdentity(config);
const output = config.stateDir;
if (existsSync(output)) throw Error("Choose a new, unused stateDir");
const source = new DatabaseSync(backup, { readOnly: true });
const stage = mkdtempSync(join(dirname(output), ".bridge-export-"));
try {
  source.exec("BEGIN");
  const get = (sql) => source.prepare(sql).get();
  if (
    get("PRAGMA user_version").user_version !== 0 ||
    !get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_choices'") ||
    get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='shared_dms'") ||
    !get("SELECT 1 FROM pragma_table_info('inbox') WHERE name='auto_route_key'") ||
    get("PRAGMA integrity_check").integrity_check !== "ok"
  )
    throw Error("Expected an intact 0.1.1 database");
  const previous = JSON.parse(
    get("SELECT value FROM metadata WHERE key='identity'")?.value ?? "null",
  );
  if (
    !Array.isArray(previous) ||
    previous.length !== 6 ||
    !Number.isInteger(previous[5]) ||
    JSON.stringify(previous.slice(0, 5)) !== identity
  )
    throw Error("Bot, tenant, domain or host mismatch");
  if (
    get(
      "SELECT 1 FROM inbox WHERE state NOT IN ('completed','superseded','routed','abandoned','failed')",
    ) ||
    get(
      "SELECT 1 FROM outbox WHERE state NOT IN ('sent','superseded','abandoned','failed') OR (state='failed' AND write_unconfirmed)",
    ) ||
    get("SELECT 1 FROM task_feedback") ||
    get("SELECT 1 FROM reviewer_waits WHERE expires > unixepoch()*1000")
  )
    throw Error("Resolve unfinished work, feedback and uncertain deliveries in 0.1.1 first");

  for (const route of config.routes) {
    const agent = route.agent;
    if (
      agent?.kind === "existing" &&
      source.prepare("SELECT 1 FROM private_assistants WHERE agent_id=?").get(agent.agentId)
    )
      throw Error("Use a fresh dedicated agent and route for a former assistant");
    const previousRoute = source
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get("route:" + route.id);
    const target = !agent
      ? { kind: "review" }
      : agent.kind === "existing"
        ? { kind: agent.kind, agentId: agent.agentId }
        : { kind: agent.kind, provider: agent.provider, cwd: agent.cwd };
    if (
      previousRoute &&
      previousRoute.value !== JSON.stringify([route.chatId, route.chatType, target])
    )
      throw Error("Route destination changed. Check the prepared configuration.");
  }

  new Store(stage, identity).close();
  const dest = new DatabaseSync(join(stage, "bridge.sqlite"));
  try {
    dest.exec("BEGIN");
    // Keep row order for deduplication, reply ordering and conversation ownership.
    const added = new Set(["question_for", "question_receipt", "new_task", "group_query"]);
    for (const { name } of dest
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY rowid")
      .all()) {
      if (name === "shared_dms" || name === "task_feedback") continue;
      const columns = dest
        .prepare("PRAGMA table_info(" + name + ")")
        .all()
        .map((column) => column.name)
        .filter((key) => !added.has(key));
      const insert = dest.prepare(
        "INSERT INTO " + name + "(" + columns + ") VALUES(" + columns.map(() => "?") + ")",
      );
      for (const row of source
        .prepare("SELECT " + columns + " FROM " + name + " ORDER BY rowid")
        .iterate()) {
        if (name === "metadata" && row.key === "identity") continue;
        insert.run(...columns.map((key) => row[key]));
      }
    }
    // Sharing one group conversation requires fresh approval and a fresh binding.
    dest.exec("UPDATE auto_groups SET state='pending', policy='' WHERE state='active'");
    if (
      dest.prepare("PRAGMA foreign_key_check").get() ||
      dest.prepare("PRAGMA integrity_check").get().integrity_check !== "ok"
    )
      throw Error("Export integrity check failed");
    dest.exec("COMMIT");
  } finally {
    dest.close();
  }
  if (existsSync(output)) throw Error("Output directory already exists");
  renameSync(stage, output);
  console.log("Export complete. Check the configured routes before enabling IM Bridge.");
} finally {
  source.close();
  rmSync(stage, { recursive: true, force: true });
}
