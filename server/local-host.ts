import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Take the loopback port from this daemon's own configuration, never from RPC input.
export function localHost() {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const file = join(home, "config.json");
  const listen = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8")).daemon?.listen
    : undefined;
  const port =
    typeof listen === "string" ? /^127\.0\.0\.1:(\d{1,5})$/.exec(listen)?.[1] : undefined;
  return {
    serverId: readFileSync(join(home, "server-id"), "utf8").trim(),
    url: "ws://127.0.0.1:" + (port ?? "6767") + "/ws",
  };
}
