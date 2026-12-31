import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createHostClient } from "@getpaseo/client/node";
import { configurationPath } from "./plugin-config.js";
import { verifyOwner } from "./pairing.js";
import { feishuSource, savePairing } from "./feishu-setup.js";
const url = "ws://127.0.0.1:6767/ws";
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export async function setup() {
  const file = join(homedir(), ".config", "paseo-im-bridge", "config.json");
  if (
    configurationPath() !== file ||
    existsSync(dirname(file)) ||
    existsSync(join(homedir(), ".config", "paseo-feishu-bridge", "config.json"))
  ) {
    console.error("已存在配置或自定义路径。向导只用于首次安装，不会覆盖现有配置。");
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
    console.log("首次连接飞书 · 仅限新建的专用机器人和本机 Paseo。请先在 Paseo 新建一个专用会话。");
    const serverId = readFileSync(
      join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "server-id"),
      "utf8",
    ).trim();
    const client = createHostClient(url, {
      clientId: "im-bridge-setup",
      clientType: "cli",
      reconnect: { enabled: false },
      connectTimeoutMs: 10000,
      logger,
    });
    let agentId: string;
    try {
      await client.connect();
      if (client.getLastServerInfoMessage()?.serverId !== serverId)
        throw new Error("wrong_paseo_host");
      const page = await client.fetchAgents({
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 20 },
      });
      const agents = page.entries.map((entry) => entry.agent).filter((agent) => !agent.archivedAt);
      if (!agents.length) throw new Error("create_dedicated_agent_first");
      agents.forEach((agent, i) =>
        console.log(i + 1, JSON.stringify(agent.title || agent.provider), agent.id.slice(0, 8)),
      );
      const selected = agents[Number(await ask("选择私聊的默认会话编号（请使用专用会话） > ")) - 1];
      if (!selected) throw new Error("invalid_agent_choice");
      agentId = selected.id;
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
    const owner = await verifyOwner(
      feishuSource(appId, secret),
      (code) =>
        console.log("请在 5 分钟内只向新机器人的私聊发送以下验证码。不要在群里发送。\n" + code),
      cancel.signal,
    );
    console.log("已收到验证码。该私聊将获得所选会话的权限，消息可能发送给模型提供商。");
    if ((await ask("如验证码是你本人在私聊中发送的，输入 yes 保存配置 > ")) !== "yes")
      throw new Error("pairing_cancelled");
    savePairing(file, { owner, serverId, agentId, appId, secret, url });
    console.log(
      '已保存。首次安装请运行 paseo plugin install "$PWD"。已安装请运行 paseo plugin reload im-bridge。然后私聊机器人发送「请回复连接成功」。',
    );
  } catch (error) {
    console.error(
      "未完成飞书连接。请检查本机 Paseo、飞书凭据、长连接和私聊权限，再运行 npm run setup。",
    );
    throw error;
  } finally {
    rl.close();
  }
}
