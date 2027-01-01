import { binding } from "./profiles.js";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve, dirname, isAbsolute } from "node:path";
import { z } from "zod";

const id = z.string().min(1).max(256);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const recipients = z.record(
  z.string().trim().min(1).max(64),
  z.string().regex(/^ou_[A-Za-z0-9_-]+$/),
);
const existing = z.object({ kind: z.literal("existing"), agentId: id }).strict();
const perThread = z
  .object({
    kind: z.literal("per-thread"),
    provider: id,
    cwd: z.string().min(1),
    modeId: id,
  })
  .strict();
const routeSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    chatId: id,
    chatType: z.enum(["group", "p2p"]),
    userIds: z.array(id).default([]),
    botIds: z.array(id).default([]),
    mentionUserIds: z.array(id).default([]),
    senders: z.array(z.object({ agentId: id, tokenEnv: envName }).strict()).default([]),
    agent: z.discriminatedUnion("kind", [existing, perThread]).optional(),
    reviewers: recipients.optional(),
    proactiveWorkspaceIds: z.array(id.trim().min(1)).max(256).optional(),
    viewerTokenFile: id.optional(),
    assistant: z.enum(["managed", "existing"]).optional(),
    workspaceRouting: z
      .union([
        z.literal(true),
        z
          .object({
            autoRoute: z.boolean().optional(),
            reviewLogin: z
              .string()
              .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/)
              .optional(),
            approvalCards: z.boolean().optional(),
            autoApproveTools: z
              .array(
                z.enum([
                  "feishu_check_updates",
                  "progress_start",
                  "progress_ticker",
                  "progress_finish",
                ]),
              )
              .max(4)
              .optional(),
            historyRoutes: z.array(id).max(16).optional(),
            projectIds: z.union([z.literal("all"), z.array(id).min(1)]),
            projectAliases: z
              .record(
                id,
                z
                  .array(
                    z
                      .string()
                      .trim()
                      .regex(/^[\p{L}\p{N}_.-]{1,32}$/u),
                  )
                  .min(1)
                  .max(8),
              )
              .optional(),
            provider: id,
            modeId: id,
          })
          .strict(),
      ])
      .optional(),
    tasks: z
      .object({
        provider: id,
        modeId: id,
        reactions: z.boolean().optional(),
        progress: z.boolean().optional(),
        projects: z
          .array(
            z
              .object({
                name: z.string().regex(/^[\p{L}\p{N}_.-]{1,64}$/u),
                aliases: z.array(z.string().trim().min(1).max(64)).optional(),
                coordinationProject: id.optional(),
                projectId: id,
                repository: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i),
              })
              .strict(),
          )
          .min(1)
          .max(50),
        defaultProject: id.optional(),
      })
      .strict()
      .optional(),
    people: recipients.default({}),
    allowGroupUserReplies: z.boolean().default(false),
  })
  .strict();
export function stableAgentId(namespace: string): string {
  const hex = createHash("sha256").update(namespace).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export function assistantKey(
  config: {
    feishu: { appId: string; tenantKey: string; domain: string };
    paseo: { serverId: string };
  },
  route: z.infer<typeof routeSchema>,
) {
  return JSON.stringify([
    "private-assistant",
    config.paseo.serverId,
    config.feishu.domain,
    config.feishu.appId,
    config.feishu.tenantKey,
    route.id,
    route.chatId,
    route.userIds[0],
  ]);
}
export const configSchema = z
  .object({
    stateDir: z.string().min(1),
    port: z.number().int().min(1024).max(65535).default(18767),
    feishu: z
      .object({
        appId: z.string().regex(/^cli_[0-9a-fA-F]{16}$/),
        appSecretEnv: envName,
        tenantKey: id,
        domain: z.enum(["feishu", "lark"]).default("feishu"),
      })
      .strict(),
    paseo: z
      .object({
        url: z.url(),
        serverId: id,
        passwordEnv: envName.optional(),
        pluginTokenFile: id.optional(),
      })
      .strict(),
    groupDefaults: z
      .object({
        ownerId: z.string().regex(/^ou_[a-zA-Z0-9_-]+$/),
        workspaceId: id,
        cwd: z.string().refine(isAbsolute),
        access: z.enum(["owner", "members", "all"]).default("owner"),
        memberIds: z
          .array(z.string().regex(/^ou_[a-zA-Z0-9_-]+$/))
          .max(256)
          .default([]),
        requireConfirmation: z.boolean(),
        profile: binding.optional(),
        direct: z.literal(true).optional(),
        disableGroups: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    routes: z.array(routeSchema),
  })
  .strict()
  .transform((config, ctx) => {
    for (const route of config.routes) {
      if (route.assistant !== "managed") continue;
      const agentId = stableAgentId(assistantKey(config, route));
      if (route.agent && (route.agent.kind !== "existing" || route.agent.agentId !== agentId)) {
        ctx.addIssue({
          code: "custom",
          message: "Managed assistants assign their own agent ID",
          path: ["routes", route.id, "agent"],
        });
      }
      route.agent = { kind: "existing", agentId };
    }
    return config;
  })
  .superRefine((config, ctx) => {
    if (
      (config.groupDefaults?.disableGroups && !config.groupDefaults.direct) ||
      (config.groupDefaults?.direct &&
        (config.groupDefaults.access === "all" || config.routes.some((r) => r.chatType === "p2p")))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Shared direct messages require named users and no existing private route",
        path: ["groupDefaults"],
      });
    }
    if (!config.routes.length && !config.groupDefaults)
      ctx.addIssue({
        code: "custom",
        path: ["routes"],
        message: "Configure a chat or group defaults",
      });
    if (
      config.groupDefaults &&
      (config.groupDefaults.access === "members") !== Boolean(config.groupDefaults.memberIds.length)
    )
      ctx.addIssue({
        code: "custom",
        path: ["groupDefaults", "memberIds"],
        message: "List additional users only for members access",
      });
    for (const field of ["id", "chatId"] as const) {
      if (new Set(config.routes.map((r) => r[field])).size !== config.routes.length)
        ctx.addIssue({
          code: "custom",
          message: `routes require unique ${field}`,
          path: ["routes"],
        });
    }
    const senderKeys = config.routes.flatMap((route) =>
      route.senders.map((sender) => sender.tokenEnv),
    );
    if (new Set(senderKeys).size !== senderKeys.length)
      ctx.addIssue({
        code: "custom",
        message: "Each agent/route credential requires a unique tokenEnv",
        path: ["routes"],
      });
    for (const route of config.routes) {
      if (
        route.proactiveWorkspaceIds &&
        (!route.reviewers || route.proactiveWorkspaceIds.includes("*"))
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Proactive sends require explicit workspace IDs on a group review route",
          path: ["routes", route.id, "proactiveWorkspaceIds"],
        });
      }
      const agentId = route.agent?.kind === "existing" ? route.agent.agentId : undefined;
      // A private transcript must never become the context of another chat.
      if (
        route.chatType === "p2p" &&
        agentId &&
        config.routes.some(
          (other) =>
            other !== route &&
            ((other.agent?.kind === "existing" && other.agent.agentId === agentId) ||
              other.senders.some((sender) => sender.agentId === agentId)),
        )
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Private routes require a dedicated agent that is not used by another chat",
          path: ["routes", route.id, "agent"],
        });
      }
      if (route.assistant) {
        if (
          !agentId ||
          !route.workspaceRouting ||
          route.workspaceRouting === true ||
          route.senders.length ||
          (route.assistant === "managed" &&
            !["127.0.0.1", "[::1]", "localhost"].includes(new URL(config.paseo.url).hostname))
        )
          ctx.addIssue({
            code: "custom",
            message:
              "An assistant needs a dedicated private agent and workspace scope. Managed assistants require a local host.",
            path: ["routes", route.id, "assistant"],
          });
      }
      if (route.workspaceRouting) {
        const policy = route.workspaceRouting;
        if (
          policy !== true &&
          policy.historyRoutes?.length &&
          (!policy.autoRoute ||
            policy.historyRoutes.some(
              (sourceId) =>
                !config.routes.some(
                  (source) =>
                    source.id === sourceId &&
                    source.chatType === "group" &&
                    source.tasks &&
                    source.userIds.includes(route.userIds[0]!),
                ),
            ))
        )
          ctx.addIssue({
            code: "custom",
            message:
              "Answer history needs automatic private routing and task groups that authorize the same owner",
            path: ["routes", route.id, "workspaceRouting", "historyRoutes"],
          });
        const valid =
          route.workspaceRouting === true
            ? route.chatType === "group" && !!route.tasks
            : (!(
                route.workspaceRouting.autoRoute ||
                route.workspaceRouting.reviewLogin ||
                route.workspaceRouting.approvalCards ||
                route.workspaceRouting.autoApproveTools?.length
              ) ||
                !!route.assistant) &&
              route.chatType === "p2p" &&
              route.userIds.length === 1 &&
              !route.botIds.length &&
              route.agent?.kind === "existing";
        if (!valid)
          ctx.addIssue({
            code: "custom",
            message:
              "Workspace routing requires a task group (true) or a single-owner private agent with an explicit project scope",
            path: ["routes", route.id, "workspaceRouting"],
          });
      }
      if (route.tasks) {
        const { projects, defaultProject } = route.tasks;
        if (
          !route.reviewers ||
          !route.userIds.length ||
          (["name", "projectId", "repository"] as const).some(
            (key) => new Set(projects.map((p) => p[key].toLowerCase())).size !== projects.length,
          ) ||
          projects.some(
            (p) =>
              p.coordinationProject &&
              !projects.some(
                (root) =>
                  root !== p && root.name === p.coordinationProject && !root.coordinationProject,
              ),
          ) ||
          (defaultProject && !projects.some((p) => p.name === defaultProject))
        )
          ctx.addIssue({
            code: "custom",
            message:
              "Tasks require a group review route, authorized initiators and distinct registered projects",
            path: ["routes"],
          });
      }
      const people = Object.keys(route.people);
      const reviewers = route.reviewers;
      if (reviewers !== undefined) {
        if (
          route.chatType !== "group" ||
          route.agent ||
          route.senders.length ||
          route.botIds.length ||
          route.mentionUserIds.length
        )
          ctx.addIssue({
            code: "custom",
            message: "Review routes require a group with no legacy sender or default agent",
            path: ["routes"],
          });
        if (people.some((name) => Object.hasOwn(reviewers, name)))
          ctx.addIssue({
            code: "custom",
            message: "People and reviewers in a group must have distinct aliases",
            path: ["routes"],
          });
      } else if (
        !route.agent ||
        !route.userIds.length ||
        route.allowGroupUserReplies ||
        people.length
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Standard routes require an agent and an authorized user",
          path: ["routes"],
        });
      }
      if (new Set(route.senders.map((sender) => sender.agentId)).size !== route.senders.length)
        ctx.addIssue({
          code: "custom",
          message: "A route cannot repeat a sender agentId",
          path: ["routes"],
        });
    }
    const url = new URL(config.paseo.url);
    if (url.username || url.password || !["ws:", "wss:"].includes(url.protocol))
      ctx.addIssue({
        code: "custom",
        message: "Paseo requires a credential-free ws/wss URL",
        path: ["paseo", "url"],
      });
    if (url.protocol === "ws:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      ctx.addIssue({
        code: "custom",
        message: "Remote Paseo connections require wss",
        path: ["paseo", "url"],
      });
  });
type StaticConfig = z.infer<typeof configSchema>;
// Feishu message IDs start with om_. This session key is scoped to a single route.
export const GROUP_CHAT = "group-chat";
export type Route = StaticConfig["routes"][number] & { automaticWorkspaceId?: string };
export type Config = Omit<StaticConfig, "routes"> & {
  routes: Route[];
  hideProgressDetails?: boolean;
  hidePrivateProgressDetails?: boolean;
  englishStatus?: boolean;
};
export function showProgressDetails(config: Config, route: Route): boolean {
  if (route.tasks?.progress === false) return false;
  return !(route.chatType === "p2p"
    ? (config.hidePrivateProgressDetails ?? config.hideProgressDetails)
    : config.hideProgressDetails);
}
export interface Secrets {
  appSecret: string;
  paseoPassword?: string;
  tokens: Map<string, string>;
  viewers?: Map<string, string>;
}

export function loadConfig(path: string): Config {
  const config = configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const configDir = dirname(resolve(path));
  config.stateDir = resolve(configDir, config.stateDir);
  for (const route of config.routes) {
    if (route.viewerTokenFile) route.viewerTokenFile = resolve(configDir, route.viewerTokenFile);
    if (route.agent?.kind === "per-thread") route.agent.cwd = resolve(configDir, route.agent.cwd);
  }
  return config;
}
export function loadSecrets(config: Config, env: NodeJS.ProcessEnv = process.env): Secrets {
  const required = (name: string): string => {
    const value = env[name];
    if (!value || value.trim() !== value) throw new Error("missing_credential");
    return value;
  };
  const tokens = new Map(
    config.routes.flatMap((route) =>
      route.senders.map((sender) => [sender.tokenEnv, required(sender.tokenEnv)] as const),
    ),
  );
  if (
    [...tokens.values()].some((token) => token.length < 32) ||
    new Set(tokens.values()).size !== tokens.size
  )
    throw new Error("Outbound tokens must be distinct and at least 32 characters");
  const result: Secrets = { appSecret: required(config.feishu.appSecretEnv), tokens };
  result.viewers = new Map();
  const used = new Set(tokens.values());
  for (const route of config.routes) {
    if (!route.viewerTokenFile) continue;
    const value = readTokenFile(route.viewerTokenFile);
    if (used.has(value)) throw new Error("Viewer credentials must be distinct");
    used.add(value);
    result.viewers.set(route.id, value);
  }
  if (config.paseo.passwordEnv) result.paseoPassword = required(config.paseo.passwordEnv);
  return result;
}
export function allowedSender(route: Route, id: string, kind: "user" | "bot"): boolean {
  if (kind === "user")
    return (
      route.allowGroupUserReplies ||
      route.userIds.includes(id) ||
      Object.values(route.people).includes(id)
    );
  return route.reviewers ? Object.values(route.reviewers).includes(id) : route.botIds.includes(id);
}
export function allowedTaskSender(
  route: Route,
  sender: { senderType: string; senderId: string },
  assigned: boolean,
): boolean {
  return Boolean(
    route.tasks &&
    sender.senderType === "user" &&
    (route.userIds.includes(sender.senderId) ||
      (assigned && Object.values(route.people).includes(sender.senderId))),
  );
}
export function allowsProactiveSend(route: Route, workspaceId: string) {
  return (
    route.chatType === "group" &&
    !!route.reviewers &&
    route.proactiveWorkspaceIds?.includes(workspaceId) === true
  );
}
export function allowedMention(route: Route, id: string): boolean {
  if (!route.reviewers) return route.mentionUserIds.includes(id);
  return Object.values(route.reviewers).includes(id) || Object.values(route.people).includes(id);
}
export function readTokenFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0)
    throw new Error("Token file must be private (chmod 600)");
  const token = readFileSync(path, "utf8").trim();
  if (token.length < 32) throw new Error("Token must contain at least 32 characters");
  return token;
}
