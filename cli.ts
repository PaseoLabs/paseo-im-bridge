#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import { loadConfig } from "./server/config.js";
import { stateIdentity } from "./server/service.js";
import { configurationPath, pluginOptions } from "./server/plugin-config.js";
import * as lark from "@larksuiteoapi/node-sdk";
import { inspectFeishu } from "./server/diagnostics.js";
import { Store, acquireLease } from "./server/store.js";

const help = `paseo-im-bridge
Connect a bot or enable groups in Paseo → Plugins → IM Bridge → Settings.

  inspect-feishu [--config FILE]            Read-only permissions and configured group bots
  doctor [--config FILE]                    Read-only Paseo identity check
  abandon [--config FILE] --kind inbox|outbox --id ID
  retry-workspace [--config FILE] --id ID   Recover an inspected pre-dispatch workspace failure
  retry-dispatch [--config FILE] --id ID    Recover an exhausted pre-submit retry

When --config is omitted, use the same configuration lookup as the plugin.
abandon, retry-dispatch and retry-workspace require the plugin disabled. Before retry-workspace, verify the failed attempt left no workspace, worktree or Agent.
No command approves Paseo tool permissions or changes daemon configuration.`;
const parsed = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    kind: { type: "string" },
    id: { type: "string" },
    help: { type: "boolean" },
  },
});
function required(value: string | undefined): string {
  if (!value) throw new Error("required_option_missing");
  return value;
}
const log = (event: string, fields?: Record<string, string | number>) => {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
};
async function main(): Promise<void> {
  const command = parsed.positionals[0],
    args = parsed.values;
  if (args.help || !command || command === "help") {
    console.log(help);
    return;
  }
  if (
    parsed.positionals.length !== 1 ||
    !["inspect-feishu", "doctor", "abandon", "retry-workspace", "retry-dispatch"].includes(command)
  ) {
    console.error(help);
    throw new Error("unknown_command");
  }
  const file = args.config ?? configurationPath();
  const config = loadConfig(file);
  if (command === "inspect-feishu") {
    const client = new lark.Client({
      appId: config.feishu.appId,
      appSecret: required(process.env[config.feishu.appSecretEnv]),
      domain: config.feishu.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
    });
    const info = await client.request<{ code: number; bot?: { open_id: string } }>({
      method: "GET",
      url: "/open-apis/bot/v3/info",
      timeout: 10000,
    });
    if (info.code !== 0 || !info.bot?.open_id) throw new Error("feishu_identity_unavailable");
    for (const route of config.routes)
      console.log(
        JSON.stringify({
          route: route.id,
          ...(await inspectFeishu(client, route, info.bot.open_id)),
        }),
      );
    return;
  }
  if (command === "doctor") {
    const { secrets } = pluginOptions(file, config);
    const password = secrets.paseoPassword;
    const client = createHostClient(config.paseo.url, {
      clientId: "im-bridge-doctor",
      clientType: "cli",
      reconnect: { enabled: false },
      connectTimeoutMs: 15000,
      ...(password ? { password } : {}),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      await client.connect();
      const info = client.getLastServerInfoMessage();
      const identityMatches = info?.serverId === config.paseo.serverId;
      console.log(
        JSON.stringify({
          identityMatches,
          feishuSecretConfigured: Boolean(secrets.appSecret),
        }),
      );
      if (!identityMatches) process.exitCode = 2;
    } finally {
      await client.close();
    }
    return;
  }
  const id = required(args.id);
  const kind = args.kind;
  if (command === "abandon" && kind !== "inbox" && kind !== "outbox")
    throw new Error("invalid_kind");
  let store: Store | undefined;
  let release: (() => void) | undefined;
  try {
    release = acquireLease(config.stateDir);
    store = new Store(config.stateDir, stateIdentity(config));
    const changed =
      command === "retry-workspace"
        ? store.retryWorkspace(id)
        : command === "retry-dispatch"
          ? store.retryDispatch(id)
          : (kind === "inbox" || kind === "outbox") && store.abandon(kind, id);
    console.log(
      JSON.stringify(command !== "abandon" ? { requeued: changed } : { abandoned: changed }),
    );
    if (!changed) process.exitCode = 2;
  } finally {
    store?.close();
    release?.();
  }
}
void main().catch((error) => {
  const code =
    error instanceof Error && /^[a-z][a-z0-9_]+$/.test(error.message)
      ? error.message
      : "bridge_command_failed";
  log(code, {});
  process.exitCode = 1;
});
