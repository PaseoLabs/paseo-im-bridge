import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { bridgeRequest, localUrl, type SendRequest } from "./http.js";
import { readTokenFile } from "./config.js";

export async function startMcp(url: string, tokenFile: string): Promise<McpServer> {
  localUrl(url);
  const token = readTokenFile(tokenFile);
  const server = new McpServer(
    { name: "paseo-im-bridge", version: "0.1.0" },
    { maxToolInputElements: 100 },
  );
  const call = async (path: string, input?: SendRequest) => {
    try {
      const result = await bridgeRequest(url, token, path, input);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: "Bridge request unconfirmed. Check delivery status using the SAME idempotencyKey; do not invent a new key to retry. No tool permissions were approved.",
          },
        ],
      };
    }
  };
  server.registerTool(
    "feishu_send",
    {
      description:
        "Queue a message as the Agent bound to this credential, to its authorized Feishu route. Bridge resolves Agent/workspace identity from Paseo and adds the source header; replies return to that Agent. Only use for authorized external communication. queued is NOT sent. Preserve idempotencyKey on retry. No arbitrary destination, source identity or permission approval.",
      inputSchema: {
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
        text: z.string().min(1).max(8000),
        mentions: z.array(z.string()).max(10).optional(),
        replyTo: z.string().min(1).max(256).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) =>
      call("/v1/messages", {
        idempotencyKey: input.idempotencyKey,
        text: input.text,
        ...(input.mentions ? { mentions: input.mentions } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      }),
  );
  server.registerTool(
    "feishu_delivery_status",
    {
      description:
        "Check one previously queued message. Only sent with a messageId confirms delivery; unknown requires operator inspection, not blind replay.",
      inputSchema: { idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => call(`/v1/messages/${input.idempotencyKey}`),
  );
  server.registerTool(
    "feishu_bridge_status",
    {
      description:
        "Read route-scoped queue and connection status; no message bodies or credentials.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => call("/v1/status"),
  );
  await server.connect(new StdioServerTransport());
  return server;
}
