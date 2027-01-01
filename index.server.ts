import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  preferences,
  statusRpc,
  groupRpc,
  groupOptionsRpc,
  diagnoseRpc,
  restoreRpc,
  activityRpc,
  taskArchiveRpc,
} from "./shared/status.js";
import { connectRpc, lifecycleRpc } from "./shared/connect.js";
import { Registry } from "./server/registry.js";
import { configurationPath } from "./server/plugin-config.js";
import { registerFeishuTools } from "./server/feishu-tools.js";
import type { Log } from "./server/worker.js";

const log: Log = (event, fields) => console.error(JSON.stringify({ event, ...fields }));

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const registry = new Registry(configurationPath(), log);
  server.handle(connectRpc, (cmd) => registry.connect(cmd));
  server.handle(lifecycleRpc, async ({ connection, revision, action }) => ({
    changed: await registry.manage(connection, revision, action),
  }));
  server.handle(
    groupOptionsRpc,
    async ({ connection }) => (await registry.active(connection)?.groupOptions()) ?? null,
  );
  server.handle(groupRpc, async (cmd) => ({
    changed: (await registry.active(cmd.connection)?.changeGroup(cmd)) ?? false,
  }));
  server.handle(
    taskArchiveRpc,
    async ({ connection, route, tickets }) =>
      (await registry.active(connection)?.taskArchive(route, tickets)) ?? null,
  );
  server.handle(activityRpc, async ({ connection, route }) => ({
    events: registry.active(connection)?.activity(route) ?? null,
  }));
  server.handle(restoreRpc, async ({ connection, ticket }) => ({
    restored: (await registry.active(connection)?.restoreSession(ticket)) ?? false,
  }));
  server.handle(diagnoseRpc, async ({ connection }) => {
    const current = registry.active(connection);
    if (!current)
      return {
        state: registry
          .status()
          .channels.some(
            (c) => c.connection === (connection ?? "primary") && c.management?.kind === "new",
          )
          ? ("unconfigured" as const)
          : ("unavailable" as const),
      };
    const result = await current.diagnose();
    return registry.active(connection) === current ? result : { state: "unavailable" as const };
  });
  server.handle(statusRpc, async () => registry.status());
  const removeTools = registerFeishuTools(
    server,
    () => registry.active(),
    (agent) => registry.forAgent(agent),
    () => registry.hasSharedConnections(),
  );
  let changed = false;
  const unsubscribe = settings.subscribe((state) => {
    changed = true;
    registry.privacy(state.status === "ready" ? state.values : undefined);
  });
  void settings
    .read()
    .then((state) => {
      if (!changed && state.status === "ready") registry.privacy(state.values);
    })
    .catch(() => log("settings_unavailable", {}))
    .finally(() => registry.start());
  return async () => {
    removeTools();
    await Promise.all([registry.close(), unsubscribe()]);
  };
}
