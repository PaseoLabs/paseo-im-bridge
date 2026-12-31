import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(256);
const option = z.object({ id, label: z.string() });
const target = z
  .object({
    agent: id.nullable(),
    workspace: id.nullable(),
    workspaceLabel: z.string().max(8192).nullable(),
    confirm: z.boolean(),
  })
  .strict();
export const management = z.object({
  kind: z.enum(["new", "advanced", "simple", "invalid"]),
  app: z.string().optional(),
  agent: z.string().optional(),
  workspace: z.string().optional(),
  revision: z.string().optional(),
});
export type Management = z.infer<typeof management>;
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), appId: id, secret: id }).strict(),
  z.object({ action: z.literal("check"), session: id }).strict(),
  z.object({ action: z.literal("issue"), session: id }).strict(),
  z.object({ action: z.literal("cancel"), session: id }).strict(),
  z.object({ action: z.literal("options") }).strict(),
  z
    .object({
      action: z.literal("save"),
      session: id.nullable(),
      revision: id.nullable(),
      language: z.enum(["zh", "en"]).optional(),
      target,
    })
    .strict(),
]);
const output = z.discriminatedUnion("state", [
  z.object({ state: z.literal("error"), reason: z.string() }),
  z.object({ state: z.literal("connecting"), session: id }),
  z.object({ state: z.literal("publish"), session: id }),
  z.object({ state: z.literal("code"), session: id, code: id }),
  z.object({ state: z.literal("verified"), session: id }),
  z.object({ state: z.literal("options"), agents: z.array(option), workspaces: z.array(option) }),
  z.object({ state: z.literal("saved") }),
  z.object({ state: z.literal("cancelled") }),
]);
export type Command = z.infer<typeof input>;
export type Result = z.infer<typeof output>;
export type Target = z.infer<typeof target>;
export type Options = Extract<Result, { state: "options" }>;
// Omitted permissions require daemon.manage. Never include credentials in responses or query keys.
export const connectRpc = defineRpc({ name: "bridge.connect", input, output });
