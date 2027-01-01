import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { executeAction, type BridgeContext, type Action } from "../server/actions.js";
import { configSchema, type Config } from "../server/config.js";
import type { AgentIdentity } from "../server/source.js";
export function seedPrivateIdentity(dir: string, agent: string, workspace: string | null = null) {
  const db = new DatabaseSync(join(dir, "bridge.sqlite"));
  try {
    db.prepare("INSERT INTO private_assistants VALUES(?,?,?,?)").run(
      agent,
      "retired-route",
      "ou_person",
      workspace,
    );
  } finally {
    db.close();
  }
}

export function identity(agentId = "agent-a"): AgentIdentity {
  return {
    serverId: "server-a",
    agentId,
    agentName: `Name ${agentId}`,
    workspaceId: `workspace-${agentId}`,
    workspaceName: `Workspace ${agentId}`,
  };
}
export function config(stateDir: string): Config {
  return configSchema.parse({
    stateDir,
    feishu: {
      appId: "cli_0123456789abcdef",
      appSecretEnv: "FEISHU_APP_SECRET",
      tenantKey: "tenant-a",
    },
    paseo: { url: "ws://127.0.0.1:6767/ws", serverId: "server-a" },
    routes: [
      {
        id: "team",
        chatId: "oc_team",
        chatType: "group",
        userIds: ["ou_person"],
        botIds: ["ou_partner"],
        mentionUserIds: ["ou_owner"],
        agent: { kind: "existing", agentId: "agent-a" },
      },
    ],
  });
}
export interface InboundFixture {
  app_id: string;
  tenant_key: string;
  sender: { sender_id: { open_id: string }; sender_type: string; tenant_key: string };
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
    mentions: { key: string; id: { open_id: string }; name: string }[];
  };
}
export function event(): InboundFixture {
  return {
    app_id: "cli_0123456789abcdef",
    tenant_key: "tenant-a",
    sender: { sender_id: { open_id: "ou_person" }, sender_type: "user", tenant_key: "tenant-a" },
    message: {
      message_id: "om_request",
      chat_id: "oc_team",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 Please inspect" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_self" }, name: "bridge" }],
    },
  };
}

export async function pluginAction(
  ctx: BridgeContext,
  group: string,
  agentId: string,
  action: Action,
) {
  const route = ctx.config.routes.find((r) => r.id === group && r.reviewers);
  assert.ok(route);
  let response: Response | undefined;
  await executeAction(ctx, { route, agentId }, action, (status, body) => {
    response = Response.json(body, { status });
  });
  assert.ok(response);
  return response;
}
