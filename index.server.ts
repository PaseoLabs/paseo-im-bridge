import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  preferences,
  statusRpc,
  groupRpc,
  diagnoseRpc,
  restoreRpc,
  activityRpc,
} from "./shared/status.js";
import { connectRpc, type Management } from "./shared/connect.js";
import { Connections, describe } from "./server/connect.js";
import { configurationPath, pluginConfig } from "./server/plugin-config.js";
import { registerFeishuTools } from "./server/feishu-tools.js";
import { FeishuRuntime } from "./server/runtime.js";
import type { Log } from "./server/worker.js";

const log: Log = (event, fields) => console.error(JSON.stringify({ event, ...fields }));

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const path = configurationPath();
  const connections = new Connections(path);
  let stopped = false;
  let runtime: FeishuRuntime | undefined;
  let management: Management = { kind: "invalid" };
  let fault = "";
  let hidden = true;
  function load() {
    try {
      management = describe(path);
      if (management.kind === "new") return;
      const config = pluginConfig(path);
      config.hideProgressDetails = hidden;
      runtime = new FeishuRuntime(config, path, log);
      fault = "";
      return runtime;
    } catch (error) {
      management = { kind: "invalid" };
      fault =
        error instanceof Error && error.message === "wrong_paseo_host"
          ? "wrong_paseo_host"
          : "check_config";
      log("configuration_unavailable", { fault });
    }
  }
  load();
  let switching: Promise<void> | undefined;
  async function apply() {
    const previous = runtime;
    runtime = undefined;
    await previous?.close();
    if (stopped) return;
    load()?.start();
  }
  server.handle(connectRpc, (cmd) =>
    connections.handle(
      cmd,
      management,
      () => !stopped && !switching && (!runtime || runtime.canReconfigure()),
      async () => {
        switching = apply();
        try {
          await switching;
        } finally {
          switching = undefined;
        }
      },
    ),
  );
  server.handle(groupRpc, async ({ id, action }) => ({
    changed: runtime?.changeGroup(id, action) ?? false,
  }));
  server.handle(activityRpc, async ({ route }) => ({
    events: stopped || switching ? null : (runtime?.activity(route) ?? null),
  }));
  server.handle(restoreRpc, async ({ ticket }) => ({
    restored: !stopped && !switching && !!runtime && (await runtime.restoreSession(ticket)),
  }));
  server.handle(diagnoseRpc, async () => {
    if (management.kind === "new") return { state: "unconfigured" as const };
    const current = runtime;
    if (!current || switching || stopped) return { state: "unavailable" as const };
    const result = await current.diagnose();
    return runtime === current && !stopped ? result : { state: "unavailable" as const };
  });
  server.handle(statusRpc, async () => ({
    management,
    channels: [
      runtime?.snapshot() ?? {
        channel: "feishu",
        state: "stopped",
        fault,
        ready: false,
        compatibilityHttp: false,
        routes: [],
      },
    ],
  }));
  const removeTools = registerFeishuTools(server, () => runtime);
  let changed = false;
  const unsubscribe = settings.subscribe((state) => {
    changed = true;
    hidden = state.status !== "ready" || state.values.hideProgressDetails;
    if (runtime) runtime.config.hideProgressDetails = hidden;
  });
  void settings
    .read()
    .then((state) => {
      if (!changed && state.status === "ready") {
        hidden = state.values.hideProgressDetails;
        if (runtime) runtime.config.hideProgressDetails = hidden;
      }
    })
    .catch(() => log("settings_unavailable", {}))
    .finally(() => {
      if (!stopped) runtime?.start();
    });
  return async () => {
    stopped = true;
    connections.close();
    removeTools();
    try {
      await unsubscribe();
    } finally {
      await switching;
      await runtime?.close();
    }
  };
}
