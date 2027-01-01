import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createHostClient } from "@getpaseo/client/node";
import { configSchema, type Config } from "./config.js";
import { privateAgents, groupWorkspaces } from "./destinations.js";
import { configurationPath } from "./plugin-config.js";
import { verifyOwner } from "./pairing.js";
import { feishuSource, savePairing } from "./feishu-setup.js";
import { localHost } from "./local-host.js";
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function t<T extends string>(zh: T, en: T): T {
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
  return /^zh(?:[-_.]|$)/i.test(locale) ? zh : en;
}

type Selection = { workspaceId: string; cwd: string; requireConfirmation: boolean };
async function chooseGroups(
  client: ReturnType<typeof createHostClient>,
  ask: (text: string) => Promise<string>,
) {
  console.log(
    t(
      "新群默认共用本群的 Codex 只读会话。用 /task 开启独立话题。仅你可以发起，答复全群可见。",
      "Each new group shares a read-only Codex session. Use /task for a separate topic. Only you can ask. Everyone in the group can see replies.",
    ),
  );
  const mode = await ask(
    t(
      "群聊接入 [1 直接使用 / 2 新群需确认 / 回车 跳过] > ",
      "Group access [1 automatic / 2 approve each group / Enter to skip] > ",
    ),
  );
  if (!mode) return;
  if (mode !== "1" && mode !== "2") throw new Error("invalid_group_mode");
  const entries: Selection[] = (await groupWorkspaces(client)).map((row, i) => {
    console.log(i + 1, JSON.stringify(row.label));
    return { workspaceId: row.id, cwd: row.cwd, requireConfirmation: mode === "2" };
  });
  if (!entries.length) throw new Error("no_visible_workspace");
  const chosen =
    entries[
      Number(await ask(t("选择用于群聊的工作区编号 > ", "Workspace number for group chats > "))) - 1
    ];
  if (!chosen) throw new Error("invalid_workspace_choice");
  console.log(
    t("群聊工作区", "Group workspace"),
    JSON.stringify(chosen.cwd),
    chosen.requireConfirmation
      ? t("逐群确认", "Approve each new group")
      : t(
          "自动接入，任何你 @ 机器人的群都能看到答复。请勿选择敏感工作区。",
          "Automatic access. Any group where you mention the bot can see replies. Choose a workspace safe to share.",
        ),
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
      t(
        "已存在配置或自定义路径，首次安装向导不会覆盖。为已有机器人开启群聊请运行 npm run setup:groups。",
        "Existing configuration or custom path detected. Setup will not overwrite it. To enable groups on an existing bot, run npm run setup:groups.",
      ),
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
        ? t(
            "为本机已有的飞书机器人启用群聊。手工配置的群保持原样。",
            "Enable groups for the local Feishu bot. Existing manual group rules stay in place.",
          )
        : t(
            "首次连接飞书 · 请使用专用机器人和本机 Paseo。",
            "Connect a dedicated Feishu bot to the local Paseo host.",
          ),
    );
    const { serverId, url } = localHost();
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
        if (
          !groups ||
          (await ask(
            t(
              "确认仅授权当前私聊用户，输入 yes 保存 > ",
              "Only the current private chat owner will be authorized. Type yes to save > ",
            ),
          )) !== "yes"
        )
          return;
        addGroups(file, original, groups);
        console.log(
          t(
            "已备份并保存。运行 paseo plugin reload im-bridge 后将机器人加入群聊，发新消息 @机器人 提问。",
            "Backup created and changes saved. Run paseo plugin reload im-bridge, invite the bot to the group and mention it in a new message.",
          ),
        );
        return;
      }
      const agents = await privateAgents(client);
      console.log(t("0 仅群聊，不绑定私聊会话", "0 Groups only, no private session"));
      agents.forEach((agent, i) => console.log(i + 1, JSON.stringify(agent.label)));
      const selected = await ask(
        t(
          "选择私聊的默认会话编号（请使用专用会话） > ",
          "Dedicated session number for private chat > ",
        ),
      );
      if (selected !== "0") {
        agentId = agents[Number(selected) - 1]?.id;
        if (!agentId) throw new Error("invalid_agent_choice");
      }
      groups = await chooseGroups(client, ask);
      if (!groups && !agentId) throw new Error("choose_a_chat");
    } finally {
      await client.close();
    }
    const appId = await ask(t("飞书 App ID > ", "Feishu App ID > "));
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) throw new Error("invalid_app_id");
    process.stdout.write(t("App Secret（输入时隐藏）> ", "App Secret (hidden) > "));
    muted = true;
    const secret = await ask("");
    muted = false;
    console.log(
      t(
        "\n请启用长连接并订阅 im.message.receive_v1。使用卡片按钮需在回调配置中订阅 card.action.trigger，原地更新还需 im:message:update 权限。配置后发布应用。",
        "\nEnable long connections and subscribe to im.message.receive_v1. For card buttons, subscribe to card.action.trigger in Callback Configuration. Grant im:message:update for in-place updates. Then publish the app.",
      ),
    );
    if (!/^[\w-]+$/.test(secret)) throw new Error("invalid_app_secret");
    if (groups)
      console.log(
        t(
          "请同时开通 im:message.group_at_msg:readonly 群内提及权限。",
          "Also grant im:message.group_at_msg:readonly for group mentions.",
        ),
      );
    const owner = await verifyOwner(
      feishuSource(appId, secret),
      (code) =>
        console.log(
          t(
            "请在 5 分钟内只向新机器人的私聊发送以下验证码。不要在群里发送。\n",
            "Send this code privately to the new bot within five minutes. Keep it out of group chats.\n",
          ) + code,
        ),
      cancel.signal,
      async () => {
        await ask(
          t(
            "长连接已建立。请等待应用发布获批，完成后按回车生成验证码 > ",
            "Connected. Once publication is approved, press Enter to generate a code > ",
          ),
        );
      },
    );
    console.log(
      t(
        "已收到验证码。该账号将可以使用你选定的会话或工作区，消息可能发送给模型提供商。",
        "Code received. This account will have access to the selected session or workspace. Messages may reach your model provider.",
      ),
    );
    if (
      (await ask(
        t(
          "如验证码是你本人在私聊中发送的，输入 yes 保存配置 > ",
          "If you sent the code privately, type yes to save > ",
        ),
      )) !== "yes"
    )
      throw new Error("pairing_cancelled");
    savePairing(file, {
      owner,
      language: t("zh", "en"),
      serverId,
      ...(agentId ? { agentId } : {}),
      ...(groups ? { groups } : {}),
      appId,
      secret,
      url,
    });
    console.log(
      t(
        '已保存。首次安装请运行 paseo plugin install "$PWD"。已安装请运行 paseo plugin reload im-bridge。安装完成后发送测试消息。',
        'Saved. Run paseo plugin install "$PWD" for a new installation or paseo plugin reload im-bridge for an existing one. Then send a test message.',
      ),
    );
  } catch (error) {
    if (groupsOnly) {
      console.error(
        t(
          "请检查本机默认主机、工作区和唯一的私聊授权。已有群聊默认配置或非标准主机请使用手动配置。",
          "Check the default host, workspace and single private owner. Use manual setup for custom hosts or existing group defaults.",
        ),
      );
      throw error;
    }
    console.error(
      t(
        "未完成飞书连接。请检查本机 Paseo、飞书凭据、长连接和私聊权限，再运行 npm run setup。",
        "Connection incomplete. Check local Paseo, Feishu credentials, long connections and private chat permissions. Then run npm run setup again.",
      ),
    );
    throw error;
  } finally {
    rl.close();
  }
}
