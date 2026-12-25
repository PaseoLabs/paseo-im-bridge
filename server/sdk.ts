import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

// Paseo evaluates the plugin as a bundle. Native Node resolution keeps the Feishu
// SDK's package-relative metadata and CommonJS dependencies intact.
function packageLocation() {
  if (import.meta.url?.startsWith("file:") && /\/(server|dist)\/sdk\.[jt]s$/.test(import.meta.url))
    return import.meta.url;
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  const path: unknown = config.plugins?.["im-bridge"]?.path;
  if (typeof path !== "string" || !isAbsolute(path))
    throw new Error("plugin_directory_unavailable");
  return join(path, "package.json");
}
export const localRequire = createRequire(packageLocation());
