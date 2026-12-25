import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const preferences = defineSettings({
  id: "feedback",
  scope: "host",
  version: 1,
  schema: z.object({ hideProgressDetails: z.boolean().default(false) }),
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
  routes: z.array(route),
});
export type ChannelSnapshot = z.infer<typeof channel>;

export const statusRpc = defineRpc({
  name: "bridge.status",
  input: z.object({}),
  output: z.object({
    channels: z.array(channel),
  }),
});
