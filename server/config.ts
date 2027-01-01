import { binding } from "./profiles.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
    agent: z.discriminatedUnion("kind", [existing, perThread]).optional(),
    reviewers: recipients.optional(),
    proactiveWorkspaceIds: z.array(id.trim().min(1)).max(256).optional(),
    workspaceRouting: z
      .object({
        projectIds: z.union([z.literal("all"), z.array(id).min(1)]),
        provider: id,
        modeId: id,
      })
      .strict()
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
export const configSchema = z
  .object({
    stateDir: z.string().min(1),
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
            other !== route && other.agent?.kind === "existing" && other.agent.agentId === agentId,
        )
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Private routes require a dedicated agent that is not used by another chat",
          path: ["routes", route.id, "agent"],
        });
      }
      if (
        route.workspaceRouting &&
        (!agentId || route.chatType !== "p2p" || route.userIds.length !== 1 || route.botIds.length)
      )
        ctx.addIssue({
          code: "custom",
          message: "Separate tasks require a dedicated private agent and one owner",
          path: ["routes", route.id, "workspaceRouting"],
        });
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
          route.botIds.length ||
          route.mentionUserIds.length
        )
          ctx.addIssue({
            code: "custom",
            message: "Review routes require a group without a default agent or separate bot list",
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
export const DIRECT_CHAT = "direct-chat";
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
    ? config.hidePrivateProgressDetails
    : config.hideProgressDetails);
}
export interface Secrets {
  appSecret: string;
  paseoPassword?: string;
}

export function loadConfig(path: string): Config {
  const config = configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const configDir = dirname(resolve(path));
  config.stateDir = resolve(configDir, config.stateDir);
  for (const route of config.routes) {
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
  const result: Secrets = { appSecret: required(config.feishu.appSecretEnv) };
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
