import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  lstatSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Command, Management, Result } from "../shared/connect.js";
import { profiles } from "./profiles.js";
import { configSchema, routeSchema } from "./config.js";
import { groupWorkspaces, privateAgents } from "./destinations.js";
import { feishuSource, savePairing, groupShape, type SharedTarget } from "./feishu-setup.js";
import { Verification } from "./pairing.js";
import { createHostClient } from "./host.js";
import { configurationPath } from "./plugin-config.js";

import { localHost } from "./local-host.js";
export const standard = () => join(homedir(), ".config", "paseo-im-bridge", "config.json");
// Edit only a single-owner DM and shared defaults.
// Never serialize the normalized runtime schema (it adds defaults and resolved paths).
const editable = z
  .object({
    stateDir: z.literal("./state"),
    paseo: z
      .object({ url: z.string().regex(/^ws:\/\/127\.0\.0\.1:\d{1,5}\/ws$/), serverId: z.string() })
      .strict(),
    feishu: z
      .object({
        appId: z.string(),
        tenantKey: z.string(),
        appSecretEnv: z.literal("FEISHU_APP_SECRET"),
        domain: z.literal("feishu"),
      })
      .strict(),
    routes: z
      .array(
        z
          .object({
            id: routeSchema.shape.id,
            chatType: z.literal("p2p"),
            chatId: z.string(),
            userIds: z.tuple([z.string()]),
            agent: z.object({ kind: z.literal("existing"), agentId: z.string() }).strict(),
          })
          .strict(),
      )
      .max(1),
    groupDefaults: groupShape.extend({ ownerId: z.string() }).strict().optional(),
  })
  .strict()
  .refine(
    (c) => !c.groupDefaults || !c.routes[0] || c.groupDefaults.ownerId === c.routes[0].userIds[0],
  );

const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
export function describe(file: string, standardPath = standard()): Management {
  const expected = file === standardPath;
  if (!existsSync(file))
    return { kind: expected && !existsSync(dirname(file)) ? "new" : "invalid" };
  const raw = readFileSync(file, "utf8");
  const data: unknown = JSON.parse(raw);
  const config = configSchema.parse(data);
  const dm = config.routes.find((r) => r.chatType === "p2p")?.agent;
  const info = {
    app: config.feishu.appId.slice(-6),
    ...(dm?.kind === "existing" ? { agent: dm.agentId } : {}),
    ...(config.groupDefaults
      ? {
          workspace: config.groupDefaults.workspaceId,
          profile: config.groupDefaults.profile,
          direct: config.groupDefaults.direct,
          disableGroups: config.groupDefaults.disableGroups,
          memberIds: config.groupDefaults.memberIds,
        }
      : {}),
  };
  const parsed = editable.safeParse(data);
  if (!expected || !lstatSync(file).isFile() || !parsed.success)
    return { kind: "advanced", ...info, revision: digest(raw) };
  // Editing a host-managed file never makes it eligible for credential removal.
  const route = parsed.data.routes[0];
  if (route && !/^personal(?:-[0-9a-f-]+)?$/.test(route.id))
    return { kind: "advanced", canEdit: true, ...info, revision: digest(raw) };
  return { kind: "simple", ...info, revision: digest(raw) };
}

export function revise(
  file: string,
  revision: string,
  agent: string | null,
  group: SharedTarget | undefined,
) {
  const raw = readFileSync(file, "utf8");
  if (digest(raw) !== revision) throw new Error("conflict");
  const data = editable.parse(JSON.parse(raw));
  const dm = data.routes[0];
  const ownerId = dm?.userIds[0] ?? data.groupDefaults?.ownerId;
  if (!ownerId || !!agent !== !!dm || (!dm && !group)) throw new Error("invalid_target");
  if (dm && agent && dm.agent.agentId !== agent) {
    // Store.bindRoute permanently binds a route to its agent. A new target
    // must not inherit the previous conversation or its pending receipts.
    dm.id = (/^personal(?:-[0-9a-f-]+)?$/.test(dm.id) ? "personal-" : "private-") + randomUUID();
    dm.agent.agentId = agent;
  }
  if (group) data.groupDefaults = { ...group, ownerId };
  else delete data.groupDefaults;
  configSchema.parse(data);
  const tmp = file + "." + randomUUID() + ".tmp";
  const options = { mode: 0o600, flag: "wx" };
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", options);
  try {
    const backup = file + ".before-edit";
    if (!existsSync(backup)) writeFileSync(backup, raw, options);
    if (!lstatSync(file).isFile() || raw !== readFileSync(file, "utf8"))
      throw new Error("conflict");
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

async function catalog() {
  const { serverId: host, url } = localHost();
  const silent = () => {};
  const client = createHostClient(url, {
    clientId: "im-bridge-settings-" + randomUUID(),
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: 5000,
    logger: { debug: silent, info: silent, warn: silent, error: silent },
  });
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== host) throw new Error("wrong_host");
    const [agents, workspaces, roles] = await Promise.all([
      privateAgents(client),
      groupWorkspaces(client),
      profiles(client).catch(() => []),
    ]);
    return { host, url, agents, workspaces, roles: roles.map((row) => row.ref) };
  } finally {
    await client.close();
  }
}

type Pending = {
  claimed: boolean;
  session: string;
  appId: string;
  secret: string;
  verification: Verification;
  expiry: NodeJS.Timeout;
};
const failure = (reason: string): Result => ({ state: "error", reason });
export class Connections {
  private pending: Pending | undefined;
  private busy = false;
  private stopped = false;
  constructor(
    private file: string,
    private source = feishuSource,
    private choices = catalog,
    private standardPath = standard(),
    private current = configurationPath,
  ) {}
  get pendingApp() {
    return this.pending?.appId;
  }
  cancel() {
    const old = this.pending;
    this.pending = undefined;
    if (old) {
      clearTimeout(old.expiry);
      old.verification.stop();
    }
  }
  close() {
    this.stopped = true;
    this.cancel();
  }
  async handle(
    cmd: Command,
    management: Management,
    canChange: () => boolean,
    apply: () => Promise<void>,
    available: (id: string) => boolean = () => true,
  ): Promise<Result> {
    if (this.stopped) return failure("busy");
    if (cmd.action === "cancel") {
      if (cmd.session === this.pending?.session) this.cancel();
      return { state: "cancelled" };
    }
    if (this.busy) return failure("busy");
    if (management.kind !== "new" && management.kind !== "simple" && !management.canEdit)
      return failure("manual");
    this.busy = true;
    try {
      if (cmd.action === "options") {
        const { agents, workspaces, roles } = await this.choices();
        return {
          state: "options",
          profiles: roles,
          agents: agents.filter((a) => available(a.id)),
          workspaces: workspaces.map(({ id, label }) => ({ id, label })),
        };
      }
      const fresh = () =>
        this.current() === this.file &&
        this.file === this.standardPath &&
        !existsSync(dirname(this.file));
      if (cmd.action === "start") {
        if (management.kind !== "new" || !fresh()) return failure("conflict");
        if (!/^cli_[a-fA-F0-9]{16}$/.test(cmd.appId) || !/^[-\w]+$/.test(cmd.secret))
          return failure("credentials");
        const previous = this.pending;
        if (previous && !previous.verification.failed) {
          // A lost start response leaves no client able to poll or cancel. Only
          // retry that same setup before the first authenticated poll.
          if (previous.claimed || previous.appId !== cmd.appId || previous.secret !== cmd.secret)
            return failure("in_use");
          previous.session = randomUUID();
          return { state: "connecting", session: previous.session };
        }
        this.cancel();
        const verification = new Verification(this.source(cmd.appId, cmd.secret));
        const session = randomUUID();
        const expiry = setTimeout(() => this.cancel(), 45 * 60_000);
        expiry.unref();
        this.pending = {
          claimed: false,
          appId: cmd.appId,
          secret: cmd.secret,
          session,
          verification,
          expiry,
        };
        verification.start();
        return { state: "connecting", session };
      }
      const pending = this.pending;
      if (cmd.action !== "save") {
        if (!pending || cmd.session !== pending.session) return failure("expired");
        pending.claimed = true;
        const { session, verification: v } = pending;
        if (v.failed) {
          this.cancel();
          return failure("connection");
        }
        if (v.owner) return { state: "verified", session };
        if (!v.ready) return { state: "connecting", session };
        const code = cmd.action === "issue" ? v.issue() : v.current();
        return code ? { state: "code", session, code } : { state: "code_expired", session };
      }
      if (management.kind === "new") {
        if (!pending || pending.session !== cmd.session || !pending.verification.owner || !fresh())
          return failure("expired");
      } else if (!cmd.revision || cmd.revision !== management.revision || cmd.session)
        return failure("conflict");
      const { agents, workspaces, host, url, roles } = await this.choices();
      const { agent, workspace, confirm } = cmd.target;
      const selected = workspaces.find((w) => w.id === workspace);
      if (
        (!agent && !workspace) ||
        (agent && !agents.some((a) => a.id === agent)) ||
        (workspace && (!selected || selected.label !== cmd.target.workspaceLabel))
      )
        return failure("target");
      const { profile, direct, disableGroups, memberIds } = cmd.target;
      if (
        (direct && agent) ||
        (disableGroups && !direct) ||
        (!selected && (direct || profile || memberIds?.length)) ||
        (profile &&
          !roles.some(
            (p) =>
              p.id === profile.id &&
              p.revision === profile.revision &&
              p.name === profile.name &&
              p.provider === profile.provider,
          ))
      )
        return failure("target");
      const group: SharedTarget | undefined = selected
        ? {
            workspaceId: selected.id,
            cwd: selected.cwd,
            requireConfirmation: confirm,
            ...(profile ? { profile } : {}),
            ...(direct ? { direct: true } : {}),
            ...(disableGroups ? { disableGroups: true } : {}),
            ...(memberIds?.length ? { access: "members", memberIds: [...new Set(memberIds)] } : {}),
          }
        : undefined;
      if (agent && !available(agent)) return failure("target");
      if (this.stopped || !canChange()) return failure("busy");
      if (management.kind === "new") {
        if (!pending || this.pending !== pending || !pending.verification.owner || !fresh())
          return failure("expired");
        savePairing(this.file, {
          owner: pending.verification.owner,
          language: cmd.language ?? "zh",
          serverId: host,
          url,
          appId: pending.appId,
          secret: pending.secret,
          ...(agent ? { agentId: agent } : {}),
          ...(group ? { groups: group } : {}),
        });
        this.cancel();
      } else {
        if (
          !cmd.revision ||
          this.current() !== this.file ||
          describe(this.file, this.standardPath).revision !== cmd.revision
        )
          return failure("conflict");
        revise(this.file, cmd.revision, agent, group);
      }
      await apply();
      return { state: "saved" };
    } catch {
      // RPC errors must never contain SDK diagnostics, input, or config values.
      return failure(
        cmd.action === "options" ? "host" : cmd.action === "save" ? "save" : "connection",
      );
    } finally {
      this.busy = false;
    }
  }
}
