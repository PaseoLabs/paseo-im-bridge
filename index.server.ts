import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences, statusRpc, groupRpc } from "./shared/status.js";
import { configurationPath, pluginConfig } from "./server/plugin-config.js";
import { registerFeishuTools } from "./server/feishu-tools.js";
import { FeishuRuntime, type ChannelRuntime } from "./server/runtime.js";
import type { Log } from "./server/worker.js";

const log: Log = (event, fields) => console.error(JSON.stringify({ event, ...fields }));

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const path = configurationPath();
  let config;
  try {
    config = pluginConfig(path);
  } catch (error) {
    const fault =
      error instanceof Error && error.message === "wrong_paseo_host"
        ? "wrong_paseo_host"
        : "check_config";
    log("configuration_unavailable", { fault });
    server.handle(statusRpc, async () => ({
      channels: [
        {
          channel: "feishu",
          state: "stopped",
          fault,
          ready: false,
          compatibilityHttp: false,
          routes: [],
        },
      ],
    }));
    return () => {};
  }
  const feishu = new FeishuRuntime(config, path, log);
  const channels: ChannelRuntime[] = [feishu];
  server.handle(groupRpc, async ({ id, action }) => ({ changed: feishu.changeGroup(id, action) }));
  server.handle(statusRpc, async () => ({
    channels: channels.map((channel) => channel.snapshot()),
  }));
  const removeTools = registerFeishuTools(server, feishu);
  // Start outside contribution registration: the host may still be opening its socket.
  let stopped = false;
  let changed = false;
  feishu.config.hideProgressDetails = true;
  const unsubscribe = settings.subscribe((state) => {
    changed = true;
    feishu.config.hideProgressDetails =
      state.status !== "ready" || state.values.hideProgressDetails;
  });
  void settings
    .read()
    .then((state) => {
      if (!changed && state.status === "ready")
        feishu.config.hideProgressDetails = state.values.hideProgressDetails;
    })
    .catch(() => log("settings_unavailable", {}))
    .finally(() => {
      if (!stopped) for (const channel of channels) channel.start();
    });
  return async () => {
    stopped = true;
    removeTools();
    try {
      await unsubscribe();
    } finally {
      await Promise.all(channels.map((channel) => channel.close()));
    }
  };
}
