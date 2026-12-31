import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createHostClient } from "@getpaseo/client/node";
import { configSchema, type Config } from "./config.js";
import { visible } from "./workspaces.js";
import { configurationPath } from "./plugin-config.js";
import { verifyOwner } from "./pairing.js";
import { feishuSource, savePairing } from "./feishu-setup.js";
const url = "ws://127.0.0.1:6767/ws";
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

type Selection = { workspaceId: string; cwd: string; requireConfirmation: boolean };
async function chooseGroups(
  client: ReturnType<typeof createHostClient>,
  ask: (text: string) => Promise<string>,
) {
  console.log(
    "群聊使用已有工作区，每个话题使用独立的 Codex 只读会话。仅你可以发起，答复全群可见。",
  );
  const mode = await ask("群聊接入 [1 直接使用 / 2 新群需确认 / 回车 跳过] > ");
  if (!mode) return;
  if (mode !== "1" && mode !== "2") throw new Error("invalid_group_mode");
  const entries: Selection[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.fetchWorkspaces({
      filter: { includeInternal: false, includeBackground: false },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const row of page.entries) {
      if (!visible(row) || !row.workspaceDirectory || !isAbsolute(row.workspaceDirectory)) continue;
      entries.push({
        workspaceId: row.id,
        cwd: row.workspaceDirectory,
        requireConfirmation: mode === "2",
      });
      console.log(
        entries.length,
        JSON.stringify(row.title || row.name),
        JSON.stringify(row.workspaceDirectory),
      );
    }
    cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  if (!entries.length) throw new Error("no_visible_workspace");
  const chosen = entries[Number(await ask("选择用于群聊的工作区编号 > ")) - 1];
  if (!chosen) throw new Error("invalid_workspace_choice");
  console.log(
    "群聊工作区",
    JSON.stringify(chosen.cwd),
    chosen.requireConfirmation
      ? "逐群确认"
      : "自动接入，任何你 @ 机器人的群都能看到答复。请勿选择敏感工作区。",
  );
  return chosen;
}

export function addGroups(file: string, original: string, selection: Selection) {
  const raw = JSON.parse(original);
  const ownerId = singleOwner(configSchema.parse(raw));
  raw.groupDefaults = { ...selection, ownerId };
  configSchema.parse(raw);
  const temp = file + ".new";
  const backup = file + ".before-groups";
  const options = { mode: 0o600, flag: "wx" };
  if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== original)
    throw new Error("configuration_changed");
  writeFileSync(temp, JSON.stringify(raw, null, 2) + "\n", options);
  try {
    writeFileSync(backup, original, options);
    if (readFileSync(file, "utf8") !== original) throw new Error("configuration_changed");
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function singleOwner(config: Config) {
  const dms = config.routes.filter((r) => r.chatType === "p2p");
  const dm = dms[0];
  if (
    config.groupDefaults ||
    dms.length !== 1 ||
    dm?.userIds.length !== 1 ||
    dm.botIds.length ||
    dm.senders.length ||
    dm.allowGroupUserReplies ||
    Object.keys(dm.people).length
  )
    throw new Error("single_private_owner_required");
  return dm.userIds[0]!;
}

export async function setup(groupsOnly = false) {
  const file = configurationPath();
  const standard = join(homedir(), ".config", "paseo-im-bridge", "config.json");
  if (
    !groupsOnly &&
    (file !== standard ||
      existsSync(dirname(file)) ||
      existsSync(join(homedir(), ".config", "paseo-feishu-bridge", "config.json")))
  ) {
    console.error(
      "已存在配置或自定义路径，首次安装向导不会覆盖。为已有机器人开启群聊请运行 npm run setup:groups。",
    );
    throw new Error("existing_installation");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("interactive_terminal_required");
  let muted = false;
  const output = new Writable({
    write(chunk, _, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  rl.once("SIGINT", () => cancel.abort());
  rl.once("close", () => cancel.abort());
  const ask = async (text: string) => (await rl.question(text, { signal: cancel.signal })).trim();
  try {
    const original = groupsOnly ? readFileSync(file, "utf8") : undefined;
    const existing = original !== undefined ? configSchema.parse(JSON.parse(original)) : undefined;
    if (existing) singleOwner(existing);
    console.log(
      groupsOnly
        ? "为本机已有的飞书机器人启用群聊。手工配置的群保持原样。"
        : "首次连接飞书 · 请使用专用机器人和本机 Paseo。",
    );
    const serverId = readFileSync(
      join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "server-id"),
      "utf8",
    ).trim();
    if (
      existing &&
      (existing.paseo.url !== url ||
        existing.paseo.serverId !== serverId ||
        existing.paseo.passwordEnv)
    )
      throw new Error("manual_setup_required");
    const client = createHostClient(url, {
      clientId: "im-bridge-setup",
      clientType: "cli",
      reconnect: { enabled: false },
      connectTimeoutMs: 10000,
      logger,
    });
    let agentId: string | undefined;
    let groups: Selection | undefined;
    try {
      await client.connect();
      if (client.getLastServerInfoMessage()?.serverId !== serverId)
        throw new Error("wrong_paseo_host");
      if (original !== undefined) {
        groups = await chooseGroups(client, ask);
        if (!groups || (await ask("确认仅授权当前私聊用户，输入 yes 保存 > ")) !== "yes") return;
        addGroups(file, original, groups);
        console.log(
          "已备份并保存。运行 paseo plugin reload im-bridge 后将机器人加入群聊，发新消息 @机器人 提问。",
        );
        return;
      }
      const page = await client.fetchAgents({
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 20 },
      });
      const agents = page.entries.map((entry) => entry.agent).filter((agent) => !agent.archivedAt);
      console.log("0 仅群聊，不绑定私聊会话");
      agents.forEach((agent, i) =>
        console.log(i + 1, JSON.stringify(agent.title || agent.provider), agent.id.slice(0, 8)),
      );
      const selected = await ask("选择私聊的默认会话编号（请使用专用会话） > ");
      if (selected !== "0") {
        agentId = agents[Number(selected) - 1]?.id;
        if (!agentId) throw new Error("invalid_agent_choice");
      }
      groups = await chooseGroups(client, ask);
      if (!groups && !agentId) throw new Error("choose_a_chat");
    } finally {
      await client.close();
    }
    const appId = await ask("飞书 App ID > ");
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) throw new Error("invalid_app_id");
    process.stdout.write("App Secret（输入时隐藏）> ");
    muted = true;
    const secret = await ask("");
    muted = false;
    console.log("\n请在飞书后台启用长连接、订阅 im.message.receive_v1 并发布应用。");
    if (!/^[\w-]+$/.test(secret)) throw new Error("invalid_app_secret");
    if (groups) console.log("请同时开通 im:message.group_at_msg:readonly 群内提及权限。");
    const owner = await verifyOwner(
      feishuSource(appId, secret),
      (code) =>
        console.log("请在 5 分钟内只向新机器人的私聊发送以下验证码。不要在群里发送。\n" + code),
      cancel.signal,
    );
    console.log("已收到验证码。该账号将可以使用你选定的会话或工作区，消息可能发送给模型提供商。");
    if ((await ask("如验证码是你本人在私聊中发送的，输入 yes 保存配置 > ")) !== "yes")
      throw new Error("pairing_cancelled");
    savePairing(file, {
      owner,
      serverId,
      ...(agentId ? { agentId } : {}),
      ...(groups ? { groups } : {}),
      appId,
      secret,
      url,
    });
    console.log(
      '已保存。首次安装请运行 paseo plugin install "$PWD"。已安装请运行 paseo plugin reload im-bridge。安装完成后发送测试消息。',
    );
  } catch (error) {
    if (groupsOnly) {
      console.error(
        "请检查本机默认主机、工作区和唯一的私聊授权。已有群聊默认配置或非标准主机请使用手动配置。",
      );
      throw error;
    }
    console.error(
      "未完成飞书连接。请检查本机 Paseo、飞书凭据、长连接和私聊权限，再运行 npm run setup。",
    );
    throw error;
  } finally {
    rl.close();
  }
}
