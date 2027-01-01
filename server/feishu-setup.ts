import { z } from "zod";
import { binding } from "./profiles.js";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DirectChat, DirectMessageSource } from "./pairing.js";
import { localRequire } from "./sdk.js";
const lark: typeof import("@larksuiteoapi/node-sdk") = localRequire("@larksuiteoapi/node-sdk");
import { configSchema } from "./config.js";
import { eventSchema } from "./inbound.js";
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export function humanDirectMessage(raw: unknown) {
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return;
  const { app_id, tenant_key, sender, message } = parsed.data;
  if (
    !tenant_key ||
    sender.sender_type !== "user" ||
    (sender.tenant_key && sender.tenant_key !== tenant_key) ||
    message.chat_type !== "p2p" ||
    message.message_type !== "text" ||
    !/^oc_[\w-]+$/.test(message.chat_id) ||
    !/^ou_[\w-]+$/.test(sender.sender_id.open_id)
  )
    return;
  try {
    const text: unknown = JSON.parse(message.content)?.text;
    if (typeof text !== "string") return;
    return {
      text,
      chat: {
        channel: "feishu",
        accountId: app_id,
        tenantId: tenant_key,
        chatId: message.chat_id,
        userId: sender.sender_id.open_id,
      },
    };
  } catch {
    return;
  }
}

export const groupShape = z
  .object({
    workspaceId: z.string(),
    cwd: z.string(),
    requireConfirmation: z.boolean(),
    profile: binding.optional(),
    access: z.literal("members").optional(),
    memberIds: z.array(z.string()).optional(),
    direct: z.literal(true).optional(),
    disableGroups: z.literal(true).optional(),
  })
  .strict();
export type SharedTarget = z.infer<typeof groupShape>;

export function savePairing(
  file: string,
  setup: {
    owner: DirectChat;
    language?: "en" | "zh";
    url: string;
    agentId?: string;
    groups?: SharedTarget;
    serverId: string;
    appId: string;
    secret: string;
  },
) {
  const { appId, secret, agentId, serverId, url, owner } = setup;
  if (owner.channel !== "feishu" || owner.accountId !== appId)
    throw new Error("wrong_channel_account");
  const { tenantId: tenantKey, chatId, userId } = owner;
  if (!/^[\w-]+$/.test(secret)) throw new Error("invalid_app_secret");
  const config = {
    stateDir: "./state",
    feishu: { appId, appSecretEnv: "FEISHU_APP_SECRET", tenantKey, domain: "feishu" },
    paseo: { url, serverId },
    ...(setup.groups ? { groupDefaults: { ...setup.groups, ownerId: userId } } : {}),
    routes: agentId
      ? [
          {
            id: "personal",
            chatId,
            chatType: "p2p",
            userIds: [userId],
            agent: { kind: "existing", agentId },
          },
        ]
      : [],
  };
  configSchema.parse(config);
  const dir = dirname(file);
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  // Never merge with another installation, its credentials or its delivery ledger.
  mkdirSync(dir, { mode: 0o700 });
  try {
    const options = { flag: "wx", mode: 0o600 };
    writeFileSync(
      join(dir, "bridge.env"),
      "FEISHU_APP_ID=" +
        appId +
        "\nFEISHU_APP_SECRET=" +
        secret +
        "\nIM_BRIDGE_BOT_LANGUAGE=" +
        (setup.language === "en" ? "en" : "zh") +
        "\n",
      options,
    );
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", options);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function feishuSource(appId: string, appSecret: string): DirectMessageSource {
  return {
    channel: "feishu",
    accountId: appId,
    listen(onReady, receive, fail) {
      const eventDispatcher = new lark.EventDispatcher({ logger }).register({
        "im.message.receive_v1": (raw) => {
          const dm = humanDirectMessage(raw);
          if (dm) receive(dm.chat, dm.text);
        },
      });
      const socket = new lark.WSClient({
        appId,
        appSecret,
        domain: lark.Domain.Feishu,
        logger,
        handshakeTimeoutMs: 15000,
        onError: fail,
        onReady,
      });
      void socket.start({ eventDispatcher }).catch(fail);
      return () => socket.close({ force: true });
    },
  };
}
