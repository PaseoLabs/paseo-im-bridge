import { z } from "zod";
// Store a reference, not a copy of a potentially sensitive system prompt.
export const binding = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
    provider: z.enum(["codex", "omp"]),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type Binding = z.infer<typeof binding>;

export const groupTarget = z
  .object({
    workspaceId: z.string().min(1).max(256),
    cwd: z.string().min(1).max(8192),
    profile: binding.optional(),
    access: z.enum(["owner", "members", "all"]),
    memberIds: z.array(z.string().regex(/^ou_[a-zA-Z0-9_-]{1,250}$/)).max(256),
  })
  .strict()
  .refine((t) => (t.access === "members") === t.memberIds.length > 0);
export type GroupTarget = z.infer<typeof groupTarget>;
export const groupEdit = z
  .object({
    connection: z.string().min(1).max(64).optional(),
    id: z.string().min(1),
    revision: z.string().min(1),
    action: z.enum(["approve", "edit", "restore", "block"]),
    target: groupTarget.optional(),
  })
  .strict()
  .refine((cmd) => (cmd.action === "block") === !cmd.target);
export type GroupEdit = z.infer<typeof groupEdit>;
