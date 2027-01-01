import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(256);
const option = z.object({ id, label: z.string() });
const profile = z
  .object({ id, name: id, provider: z.enum(["codex", "omp"]), revision: id })
  .strict();
const sharing = {
  profile: profile.optional(),
  direct: z.boolean().optional(),
  disableGroups: z.boolean().optional(),
  memberIds: z
    .array(z.string().regex(/^ou_[a-zA-Z0-9_-]{1,250}$/))
    .max(256)
    .optional(),
};
const target = z
  .object({
    ...sharing,
    agent: id.nullable(),
    workspace: id.nullable(),
    workspaceLabel: z.string().max(8192).nullable(),
    confirm: z.boolean(),
  })
  .strict();
export const management = z.object({
  ...sharing,
  kind: z.enum(["new", "advanced", "simple", "invalid"]),
  canEdit: z.boolean().optional(),
  app: z.string().optional(),
  agent: z.string().optional(),
  workspace: z.string().optional(),
  revision: z.string().optional(),
});
export type Management = z.infer<typeof management>;
const input = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("start"), appId: id, secret: id })
    .extend({ connection: id.optional() })
    .strict(),
  z
    .object({ action: z.literal("check"), session: id })
    .extend({ connection: id.optional() })
    .strict(),
  z
    .object({ action: z.literal("issue"), session: id })
    .extend({ connection: id.optional() })
    .strict(),
  z
    .object({ action: z.literal("cancel"), session: id })
    .extend({ connection: id.optional() })
    .strict(),
  z
    .object({ action: z.literal("options") })
    .extend({ connection: id.optional() })
    .strict(),
  z
    .object({
      action: z.literal("save"),
      session: id.nullable(),
      revision: id.nullable(),
      language: z.enum(["zh", "en"]).optional(),
      target,
    })
    .extend({ connection: id.optional() })
    .strict(),
]);

const output = z.discriminatedUnion("state", [
  z.object({ state: z.literal("error"), reason: z.string() }),
  z.object({ state: z.literal("connecting"), session: id }),
  z.object({ state: z.literal("code_expired"), session: id }),
  z.object({ state: z.literal("code"), session: id, code: id }),
  z.object({ state: z.literal("verified"), session: id }),
  z.object({
    state: z.literal("options"),
    agents: z.array(option),
    workspaces: z.array(option),
    profiles: z.array(profile).optional(),
  }),
  z.object({ state: z.literal("saved"), connection: id.optional() }),
  z.object({ state: z.literal("cancelled") }),
]);
export type Command = z.infer<typeof input>;
export type Result = z.infer<typeof output>;
export type Target = z.infer<typeof target>;
export type Options = Extract<Result, { state: "options" }>;
// Omitted permissions require daemon.manage. Never include credentials in responses or query keys.
export const connectRpc = defineRpc({ name: "bridge.connect", input, output });

export const lifecycleRpc = defineRpc({
  name: "bridge.connection.manage",
  input: z
    .object({ connection: id, revision: id, action: z.enum(["disable", "enable", "remove"]) })
    .strict(),
  output: z.object({ changed: z.boolean() }),
});
