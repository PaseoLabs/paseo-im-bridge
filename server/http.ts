import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Route } from "./config.js";
import { dashboardAsset } from "./dashboard.js";
import { executeAction, type Action, type BridgeContext, type SendRequest } from "./actions.js";
export type { BridgeContext as HttpContext, SendRequest } from "./actions.js";
type HttpContext = BridgeContext;

function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}
async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 40000) throw new Error("request_too_large");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function authenticate(
  context: HttpContext,
  supplied: Buffer,
): { route: Route; agentId: string } | undefined {
  for (const route of context.config.routes) {
    for (const sender of route.senders) {
      const expected = Buffer.from(context.secrets.tokens.get(sender.tokenEnv) ?? "");
      if (
        supplied.length > 0 &&
        supplied.length === expected.length &&
        timingSafeEqual(supplied, expected)
      )
        return { route, agentId: sender.agentId };
    }
  }
  return undefined;
}
// Reserve the port before opening SQLite. The persisted state identity also binds this port.
export async function listen(
  port: number,
  context: () => HttpContext | undefined,
): Promise<Server> {
  const server = createServer((request, response) => {
    const address = server.address();
    const boundPort = address && typeof address !== "string" ? address.port : port;
    void handle(request, response, boundPort, context()).catch(() => {
      if (!response.headersSent) reply(response, 400, { error: "request_rejected" });
      else response.destroy();
    });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 30;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  port: number,
  context: HttpContext | undefined,
): Promise<void> {
  const dashboard = request.url === "/" || request.url?.startsWith("/ui/") === true;
  const origin = `http://127.0.0.1:${port}`;
  if (
    request.headers.host !== `127.0.0.1:${port}` ||
    (request.headers.origin !== undefined && (!dashboard || request.headers.origin !== origin)) ||
    (dashboard && request.headers["sec-fetch-site"] === "cross-site")
  ) {
    reply(response, 403, { error: "local_client_required" });
    return;
  }
  if (dashboard && request.method !== "GET") {
    reply(response, 405, { error: "dashboard_is_read_only" });
    return;
  }
  const asset = dashboardAsset(request.url ?? "");
  if (asset) {
    response.writeHead(200, {
      "content-type": asset.type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "x-frame-options": "DENY",
    });
    response.end(asset.body);
    return;
  }
  if (request.url === "/health" && request.method === "GET") {
    reply(response, context?.ready() ? 200 : 503, { ready: context?.ready() ?? false });
    return;
  }
  if (!context) {
    reply(response, 503, { error: "starting" });
    return;
  }
  const supplied = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
  if (
    request.headers["x-paseo-feishu-route"] !== undefined ||
    request.headers["x-paseo-feishu-agent"] !== undefined
  ) {
    reply(response, 401, { error: "unauthorized" });
    return;
  }
  const caller = authenticate(context, supplied);
  // Viewer credentials are read-only and scoped to the route in their config.
  const viewer =
    request.url === "/ui/api/snapshot" || request.url === "/ui/api/feishu"
      ? context.config.routes.find((route) => {
          const token = context.secrets.viewers?.get(route.id);
          if (!token) return false;
          const expected = Buffer.from(token);
          return expected.length === supplied.length && timingSafeEqual(expected, supplied);
        })
      : undefined;
  if (!caller && !viewer) {
    reply(response, 401, { error: "unauthorized" });
    return;
  }
  const route = viewer ?? caller!.route;
  if (request.url === "/ui/api/feishu") {
    if (!viewer || !context.inspectFeishu) {
      reply(response, 403, { error: "viewer_required" });
      return;
    }
    reply(response, 200, await context.inspectFeishu(viewer));
    return;
  }
  if (request.url === "/ui/api/snapshot") {
    const agent = !route.agent
      ? { kind: route.tasks ? "话题任务和评审" : "评审回复", provider: route.tasks?.provider }
      : route.agent.kind === "existing"
        ? { kind: route.agent.kind, agentId: route.agent.agentId }
        : { kind: route.agent.kind, provider: route.agent.provider, modeId: route.agent.modeId };
    reply(response, 200, {
      generatedAt: Date.now(),
      ready: context.ready(),
      connections: context.status(),
      route: { id: route.id, chatId: route.chatId, chatType: route.chatType, agent },
      configuration: {
        appId: `…${context.config.feishu.appId.slice(-6)}`,
        domain: context.config.feishu.domain,
        serverId: context.config.paseo.serverId,
        userCount: route.userIds.length,
        botCount: Object.keys(route.reviewers ?? {}).length + route.botIds.length,
        mentionUserCount:
          route.mentionUserIds.length +
          Object.keys(route.people).length +
          Object.keys(route.reviewers ?? {}).length,
        appSecretConfigured: Boolean(context.secrets.appSecret),
        outboundTokenConfigured: route.senders.length > 0,
        callerAgentId: caller?.agentId,
        projects: route.tasks?.projects.map((p) => p.name) ?? [],
      },
      tasks: context.store.tasks(route.id),
      counts: context.store.counts(route.id),
      bindings: context.store.bindings(route.id),
      attention: context.store.attention(route.id),
      activity: context.store.activity(route.id),
    });
    return;
  }
  if (!caller) {
    reply(response, 401, { error: "unauthorized" });
    return;
  }
  let action: Action;
  if (request.method === "GET" && request.url === "/v1/status") action = { kind: "status" };
  else if (request.method === "GET" && request.url?.startsWith("/v1/messages/"))
    action = { kind: "receipt", key: request.url.slice("/v1/messages/".length) };
  else if (request.url === "/v1/corrections") {
    reply(response, 403, { error: "task_plugin_required" });
    return;
  } else if (request.method === "POST" && request.url === "/v1/messages") {
    if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
      reply(response, 415, { error: "json_required" });
      return;
    }
    action = { kind: "send", input: await body(request) };
  } else {
    reply(response, 404, { error: "not_found" });
    return;
  }
  await executeAction(context, { ...caller, plugin: false }, action, (code, result) =>
    reply(response, code, result),
  );
}

export function localUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !url.port
  )
    throw new Error("Use http://127.0.0.1:<port>");
  return url;
}
export async function bridgeRequest(
  url: string,
  token: string,
  path: string,
  input?: SendRequest,
): Promise<unknown> {
  const base = localUrl(url);
  const response = await fetch(new URL(path, base), {
    method: input ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(input ? { body: JSON.stringify(input) } : {}),
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  const result: unknown = await response.json();
  if (!response.ok) throw new Error(`bridge_http_${response.status}`);
  return result;
}
