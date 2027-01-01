import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Command, Management, Result } from "../shared/connect.js";
import type { ChannelSnapshot } from "../shared/status.js";
import { Connections, describe, standard } from "./connect.js";
import { pluginConfig } from "./plugin-config.js";
import { FeishuRuntime } from "./runtime.js";
import type { Log } from "./worker.js";

type Entry = {
  id: string;
  path: string;
  wizard: Connections;
  info: Management;
  disabled: boolean;
  runtime?: FeishuRuntime;
  fault: string;
  switching?: Promise<void>;
};
const marker = (path: string) => path + ".disabled";
const retired = (path: string) => path + ".removed";

// Keep the original file, route IDs and delivery ledger in place. New accounts
// always get a fresh directory, including when an old app is paired again.
export class Registry {
  private entries = new Map<string, Entry>();
  private draft: Entry | undefined;
  private started = false;
  private stopped = false;
  private visibility = { hideProgressDetails: true, hidePrivateProgressDetails: true };
  constructor(
    private file: string,
    private log: Log,
  ) {
    if (!existsSync(retired(file))) this.add("primary", file);
    const dir = file + ".connections";
    if (existsSync(dir)) {
      try {
        if (!lstatSync(dir).isDirectory()) throw Error();
        for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (!item.isDirectory() || !/^[a-f0-9-]{36}$/.test(item.name)) continue;
          const path = join(dir, item.name, "config.json");
          if (!existsSync(retired(path))) this.add(item.name, path);
        }
      } catch {
        this.log("connection_directory_unavailable", {});
      }
    }
  }
  private create(id: string, path: string): Entry {
    const wizard =
      id === "primary"
        ? new Connections(path)
        : new Connections(path, undefined, undefined, path, () => path);
    return { id, path, wizard, info: { kind: "new" }, fault: "", disabled: false };
  }
  private add(id: string, path: string) {
    const entry = this.create(id, path);
    this.entries.set(id, entry);
    this.load(entry);
  }
  private inspect(entry: Entry) {
    return describe(entry.path, entry.id === "primary" ? standard() : entry.path);
  }
  private load(entry: Entry) {
    entry.fault = "";
    entry.disabled = existsSync(marker(entry.path));
    try {
      entry.info = this.inspect(entry);
      if (entry.info.kind === "new") return;
      if (entry.id !== "primary" && entry.info.kind !== "simple") throw Error();
      const cfg = pluginConfig(entry.path);
      if (
        this.others(entry).some(
          (other) =>
            other.runtime?.config.feishu.appId === cfg.feishu.appId ||
            other.runtime?.config.stateDir === cfg.stateDir ||
            cfg.routes.some(
              (r) => r.agent?.kind === "existing" && other.runtime?.owns(r.agent.agentId),
            ),
        )
      )
        throw Error();
      Object.assign(cfg, this.visibility);
      entry.runtime = new FeishuRuntime(cfg, entry.path, this.log, entry.id !== "primary");
      if (this.started && !this.stopped && !entry.disabled) entry.runtime.start();
    } catch (error) {
      entry.info = { kind: "invalid" };
      entry.fault =
        error instanceof Error && error.message === "wrong_paseo_host"
          ? "wrong_paseo_host"
          : "check_config";
      this.log("configuration_unavailable", { connection: entry.id, fault: entry.fault });
    }
  }
  private others(entry: Entry) {
    return [...this.entries.values()].filter((e) => e !== entry);
  }
  start() {
    if (this.stopped || this.started) return;
    this.started = true;
    for (const e of this.entries.values()) if (!e.disabled) e.runtime?.start();
  }
  privacy(settings?: { hideProgressDetails: boolean; hidePrivateProgressDetails: boolean }) {
    this.visibility = settings ?? { hideProgressDetails: true, hidePrivateProgressDetails: true };
    for (const e of this.entries.values())
      if (e.runtime) Object.assign(e.runtime.config, this.visibility);
  }
  active(id = "primary") {
    const e = this.entries.get(id);
    if (!this.stopped && e && !e.disabled && !e.switching) return e.runtime;
  }
  hasSharedConnections() {
    return [...this.entries.values()].some((e) => {
      const config = this.active(e.id)?.config;
      return !!config?.groupDefaults || config?.routes.some((r) => r.chatType === "p2p");
    });
  }
  forAgent(agent: string) {
    const owners = [...this.entries.values()].filter((e) => e.runtime?.owns(agent));
    if (owners.length) return owners.length === 1 ? this.active(owners[0]!.id) : undefined;
    // Only the original advanced config supports unsolicited sends.
    return this.active();
  }
  status() {
    const channels: ChannelSnapshot[] = [];
    for (const e of this.entries.values()) {
      const snapshot = (!e.switching ? e.runtime?.snapshot() : undefined) ?? {
        channel: "feishu",
        state: "stopped",
        fault: e.fault,
        ready: false,
        compatibilityHttp: false,
        routes: [],
      };
      channels.push({
        ...snapshot,
        connection: e.id,
        management: e.info,
        disabled: e.disabled,
        ...(e.disabled ? { state: "stopped", ready: false } : {}),
      });
    }
    return { channels, management: this.entries.get("primary")?.info };
  }
  private async switch(entry: Entry, remove = false) {
    const previous = entry.runtime;
    entry.switching = (async () => {
      await previous?.close();
      delete entry.runtime;
      if (remove) {
        this.entries.delete(entry.id);
        entry.wizard.close();
      } else if (!this.stopped) this.load(entry);
    })();
    try {
      await entry.switching;
    } finally {
      delete entry.switching;
    }
  }
  async connect(cmd: Command): Promise<Result> {
    const conflict = { state: "error", reason: "conflict" } as const;
    if (this.stopped) return conflict;
    const adding = cmd.connection === "new";
    if (adding && !this.draft) {
      if (
        existsSync(this.file + ".connections") &&
        !lstatSync(this.file + ".connections").isDirectory()
      )
        return conflict;
      if (!existsSync(dirname(this.file)) || this.entries.get("primary")?.info.kind === "new")
        return conflict;
      const id = randomUUID();
      this.draft = this.create(id, join(this.file + ".connections", id, "config.json"));
    }
    const e = adding ? this.draft : this.entries.get(cmd.connection ?? "primary");
    if (!e || e.switching || e.disabled) return conflict;
    if (
      cmd.action === "start" &&
      this.others(e).some(
        (o) => o.runtime?.config.feishu.appId === cmd.appId || o.wizard.pendingApp === cmd.appId,
      )
    )
      return { state: "error", reason: "duplicate" };
    const result = await e.wizard.handle(
      cmd,
      e.info,
      () =>
        !this.stopped && !e.switching && !e.disabled && (!e.runtime || e.runtime.canReconfigure()),
      async () => {
        if (adding) {
          this.entries.set(e.id, e);
          this.draft = undefined;
        }
        await this.switch(e);
      },
      (agent) =>
        !this.others(e).some(
          (o) =>
            o.runtime?.owns(agent) ||
            o.runtime?.config.routes.some((r) => r.senders.some((s) => s.agentId === agent)),
        ),
    );
    return result.state === "saved" ? { ...result, connection: e.id } : result;
  }
  async manage(id: string, revision: string, action: "enable" | "disable" | "remove") {
    const e = this.entries.get(id);
    if (
      !e ||
      this.stopped ||
      e.switching ||
      !e.runtime ||
      (action === "remove" && e.info.kind !== "simple") ||
      e.info.revision !== revision ||
      e.disabled !== (action !== "disable")
    )
      return false;
    try {
      const current = this.inspect(e);
      if (
        current.kind !== e.info.kind ||
        current.revision !== revision ||
        e.disabled !== existsSync(marker(e.path))
      )
        return false;
      if (action === "disable") {
        if (e.runtime.state !== "retrying" && !e.runtime.canReconfigure()) return false;
        writeFileSync(marker(e.path), "", { mode: 0o600, flag: "wx" });
      } else if (action === "enable") unlinkSync(marker(e.path));
      else {
        // Remove only wizard-owned files. Leave the local history and Paseo agents intact.
        const env = join(dirname(e.path), "bridge.env");
        if (
          !lstatSync(env).isFile() ||
          !new RegExp(
            "^FEISHU_APP_ID=" +
              e.runtime.config.feishu.appId +
              "\\nFEISHU_APP_SECRET=[\\w-]+\\n(?:IM_BRIDGE_BOT_LANGUAGE=(?:en|zh)\\n)?$",
          ).test(readFileSync(env, "utf8"))
        )
          return false;
        writeFileSync(retired(e.path), "", { mode: 0o600, flag: "wx" });
        unlinkSync(env);
        unlinkSync(e.path);
      }
      await this.switch(e, action === "remove");
      return true;
    } catch {
      return false;
    }
  }
  async close() {
    this.stopped = true;
    this.draft?.wizard.close();
    await Promise.all(
      [...this.entries.values()].map(async (e) => {
        e.wizard.close();
        await e.switching;
        await e.runtime?.close();
      }),
    );
  }
}
