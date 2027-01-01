import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { binding, groupTarget, groupEdit } from "../server/group-target.js";
import { management } from "./connect.js";
import { z } from "zod";

export const preferences = defineSettings({
  id: "feedback",
  scope: "host",
  version: 2,
  schema: z.object({
    hidePrivateProgressDetails: z.boolean().default(false),
    hideProgressDetails: z.boolean().default(true),
  }),
});

const issue = z.object({
  request: z.string().optional(),
  state: z.string(),
  direction: z.string(),
  code: z.string(),
  agent: z.string().nullable(),
});
const route = z.object({
  id: z.string(),
  type: z.enum(["p2p", "group"]),
  session: z.string().optional(),
  sessionTitle: z.string().optional(),
  projects: z.number(),
  users: z.number().optional(),
  taskMode: z.string().optional(),
  active: z.number(),
  queued: z.number(),
  attention: z.number(),
  hasActivity: z.boolean().optional(),
  canManageTasks: z.boolean().optional(),
  issues: z.array(issue),
});
const connection = z.string().min(1).max(64).optional();
export type { GroupTarget, GroupEdit } from "../server/group-target.js";
const channel = z.object({
  connection,
  management: management.optional(),
  disabled: z.boolean().optional(),
  channel: z.string(),
  domain: z.string().optional(),
  botName: z.string().optional(),
  state: z.string(),
  fault: z.string(),
  ready: z.boolean(),
  groupDefaults: z
    .object({
      workspace: z.string(),
      access: z.enum(["owner", "members", "all"]),
      requireConfirmation: z.boolean(),
      groups: z.array(
        z.object({
          id: z.string(),
          chatId: z.string(),
          revision: z.string(),
          target: groupTarget,
          name: z.string().optional(),
          state: z.enum(["active", "blocked", "pending"]),
        }),
      ),
    })
    .optional(),
  routes: z.array(route),
});
export type ChannelSnapshot = z.infer<typeof channel>;

export const statusRpc = defineRpc({
  name: "bridge.status",
  input: z.object({}),
  output: z.object({
    channels: z.array(channel),
    management: management.optional(),
  }),
});

// Owner-only RPC. The host defaults an omitted permission set to daemon.manage.
export const groupOptionsRpc = defineRpc({
  name: "bridge.group.options",
  input: z.object({ connection }).strict(),
  output: z
    .object({
      workspaces: z.array(z.object({ id: z.string(), label: z.string(), cwd: z.string() })),
      profiles: z.array(binding),
    })
    .nullable(),
});
export const groupRpc = defineRpc({
  name: "bridge.group",
  input: groupEdit,
  output: z.object({ changed: z.boolean() }),
});

// The settings UI receives a display label and a one-time confirmation, never raw host errors or credentials.
const probe = z.enum(["ok", "failed", "unknown"]);
export const diagnosis = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
  z.object({
    state: z.literal("checked"),
    host: probe,
    socket: probe,
    bot: probe,
    permissions: probe,
    missing: z.array(z.string()),
    sessions: probe.optional(),
    archived: z
      .array(z.object({ label: z.string(), ticket: z.string().uuid().optional() }))
      .optional(),
    otherSessions: probe.optional(),
    workspace: probe.optional(),
    groups: z.boolean(),
  }),
]);
export type Diagnosis = z.infer<typeof diagnosis>;

// Like settings changes, manual checks require daemon.manage.
export const diagnoseRpc = defineRpc({
  name: "bridge.diagnose",
  input: z.object({ connection }).strict(),
  output: diagnosis,
});

// Only the host settings surface can redeem a short-lived confirmation.
export const restoreRpc = defineRpc({
  name: "bridge.restore",
  input: z.object({ connection, ticket: z.string().uuid() }).strict(),
  output: z.object({ restored: z.boolean() }),
});
export const taskArchiveRpc = defineRpc({
  name: "bridge.tasks.archive",
  input: z
    .object({
      connection,
      route: z.string().min(1).max(256),
      tickets: z.array(z.string().uuid()).min(1).max(10).optional(),
    })
    .strict(),
  output: z
    .object({
      items: z
        .array(
          z.object({
            ticket: z.string().uuid(),
            agent: z.string(),
            task: z.string(),
            at: z.number(),
          }),
        )
        .max(10),
      archived: z.number(),
      skipped: z.number(),
    })
    .nullable(),
});
export const activityRpc = defineRpc({
  name: "bridge.activity",
  input: z.object({ connection, route: z.string().min(1).max(256) }).strict(),
  output: z.object({
    events: z
      .array(
        z.object({
          direction: z.enum(["inbox", "outbox"]),
          request: z.string().optional(),
          state: z.string(),
          at: z.number(),
          agent: z.string().nullable(),
        }),
      )
      .max(10)
      .nullable(),
  }),
});
