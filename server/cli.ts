#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createHostClient } from "@getpaseo/client/node";
import { loadConfig, readTokenFile } from "./config.js";
import { stateIdentity } from "./service.js";
import { configurationPath, pluginOptions } from "./plugin-config.js";
import { startMcp } from "./mcp.js";
import { bridgeRequest, listen } from "./http.js";
import * as lark from "@larksuiteoapi/node-sdk";
import { inspectFeishu } from "./diagnostics.js";
import { Store, acquireLease } from "./store.js";

const help = `paseo-im-bridge
  setup                                Connect a new bot to private chat or groups
  setup-groups                         Enable groups for an existing single-owner bot
  inspect-feishu [--config FILE]         Read-only permissions and configured group bots
  doctor [--config FILE]                 Read-only Paseo identity check
  token --token-file FILE              Create a new private outbound token; never print it
  mcp --url http://127.0.0.1:PORT --token-file FILE
  send --url URL --token-file FILE --key KEY --text-file FILE [--mention ou_ID ...] [--reply-to om_ID]
  status --url URL --token-file FILE [--key KEY]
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
    url: { type: "string" },
    "token-file": { type: "string" },
    key: { type: "string" },
    "text-file": { type: "string" },
    mention: { type: "string", multiple: true },
    "reply-to": { type: "string" },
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
  if (command === "setup" || command === "setup-groups") {
    if (args.config) throw new Error("default_setup_only");
    return (await import("./setup.js")).setup(command === "setup-groups");
  }
  if (command === "token") {
    const file = resolve(required(args["token-file"]));
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ created: file }));
    return;
  }
  if (command === "mcp") {
    await startMcp(required(args.url), required(args["token-file"]));
    return;
  }
  if (command === "send" || command === "status") {
    const url = required(args.url),
      token = readTokenFile(required(args["token-file"]));
    if (command === "send") {
      const result = await bridgeRequest(url, token, "/v1/messages", {
        idempotencyKey: required(args.key),
        text: readFileSync(required(args["text-file"]), "utf8"),
        mentions: args.mention ?? [],
        ...(args["reply-to"] ? { replyTo: args["reply-to"] } : {}),
      });
      console.log(JSON.stringify(result));
    } else {
      if (args.key && !/^[A-Za-z0-9_-]{8,128}$/.test(args.key)) throw new Error("invalid_key");
      console.log(
        JSON.stringify(
          await bridgeRequest(url, token, args.key ? `/v1/messages/${args.key}` : "/v1/status"),
        ),
      );
    }
    return;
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
    const { compatibilityHttp, secrets } = pluginOptions(file, config);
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
          compatibilityHttp,
          senderCredentials: secrets.tokens.size,
          viewerCredentials: secrets.viewers?.size ?? 0,
        }),
      );
      if (!identityMatches) process.exitCode = 2;
    } finally {
      await client.close();
    }
    return;
  }
  if (command === "abandon" || command === "retry-workspace" || command === "retry-dispatch") {
    const kind = args.kind;
    if (command === "abandon" && kind !== "inbox" && kind !== "outbox")
      throw new Error("invalid_kind");
    const reservation = await listen(config.port, () => undefined);
    let store: Store | undefined;
    let release: (() => void) | undefined;
    try {
      release = acquireLease(config.stateDir);
      store = new Store(config.stateDir, stateIdentity(config));
      const id = required(args.id);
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
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
    }
    return;
  }
  throw new Error("unknown_command");
}
void main().catch((error) => {
  const code =
    error instanceof Error && /^[a-z][a-z0-9_]+$/.test(error.message)
      ? error.message
      : "bridge_command_failed";
  log(code, {});
  process.exitCode = 1;
});
