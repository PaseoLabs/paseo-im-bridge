import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { management } from "./connect.js";
import { z } from "zod";

export const preferences = defineSettings({
  id: "feedback",
  scope: "host",
  version: 1,
  schema: z.object({ hideProgressDetails: z.boolean().default(true) }),
});

const issue = z.object({
  state: z.string(),
  direction: z.string(),
  code: z.string(),
  agent: z.string().nullable(),
});
const route = z.object({
  id: z.string(),
  type: z.enum(["p2p", "group"]),
  projects: z.number(),
  users: z.number().optional(),
  taskMode: z.string().optional(),
  workspaceRouting: z.boolean().optional(),
  active: z.number(),
  queued: z.number(),
  attention: z.number(),
  issues: z.array(issue),
});
const channel = z.object({
  channel: z.string(),
  domain: z.string().optional(),
  state: z.string(),
  fault: z.string(),
  ready: z.boolean(),
  compatibilityHttp: z.boolean(),
  groupDefaults: z
    .object({
      workspace: z.string(),
      access: z.enum(["owner", "members", "all"]),
      requireConfirmation: z.boolean(),
      groups: z.array(
        z.object({
          id: z.string(),
          chatId: z.string(),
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
export const groupRpc = defineRpc({
  name: "bridge.group",
  input: z.object({ id: z.string(), action: z.enum(["approve", "block", "restore"]) }).strict(),
  output: z.object({ changed: z.boolean() }),
});

// Keep host identifiers, credentials and upstream errors out of diagnostic responses.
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
    workspace: probe.optional(),
    groups: z.boolean(),
  }),
]);
export type Diagnosis = z.infer<typeof diagnosis>;

// Like settings changes, manual checks require daemon.manage.
export const diagnoseRpc = defineRpc({
  name: "bridge.diagnose",
  input: z.object({}).strict(),
  output: diagnosis,
});
