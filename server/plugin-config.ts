import { existsSync, readFileSync, statSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { loadConfig, loadSecrets, readTokenFile, type Config } from "./config.js";

export function configurationPath() {
  const dir = join(homedir(), ".config");
  const current = join(dir, "paseo-im-bridge", "config.json");
  const legacy = join(dir, "paseo-feishu-bridge", "config.json");
  return resolve(
    process.env.PASEO_IM_BRIDGE_CONFIG ||
      process.env.PASEO_FEISHU_BRIDGE_CONFIG ||
      (existsSync(current) || existsSync(current + ".removed") || !existsSync(legacy)
        ? current
        : legacy),
  );
}

const compatibility = z.object({ tokenFiles: z.record(z.string(), z.string().min(1)) }).strict();

export function pluginOptions(path: string, config: Config, isolated = false) {
  const dir = dirname(path);
  const envFile = join(dir, "bridge.env");
  // Managed additional accounts must never fall back to another bot's environment.
  const env: NodeJS.ProcessEnv = isolated ? {} : { ...process.env };
  if (isolated && (!existsSync(envFile) || !lstatSync(envFile).isFile()))
    throw new Error("missing_credential");
  if (existsSync(envFile)) {
    const info = statSync(envFile);
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("private_env_required");
    const local = parseEnv(readFileSync(envFile, "utf8"));
    if ((isolated || local.FEISHU_APP_ID) && local.FEISHU_APP_ID !== config.feishu.appId)
      throw new Error("app_identity_mismatch");
    Object.assign(env, local);
  }
  // External CLI/MCP is opt-in. Agent tools always use the local dispatcher.
  const file = join(dir, "compatibility.json");
  const compatibilityHttp = existsSync(file);
  if (isolated && compatibilityHttp) throw new Error("check_config");
  const routes = config.routes.map((route) => {
    if (compatibilityHttp) return route;
    const { viewerTokenFile: _, ...rest } = route;
    return { ...rest, senders: [] };
  });
  if (compatibilityHttp) {
    const { tokenFiles } = compatibility.parse(JSON.parse(readFileSync(file, "utf8")));
    for (const { senders } of routes)
      for (const { tokenEnv } of senders) {
        const location = tokenFiles[tokenEnv];
        if (location) env[tokenEnv] = readTokenFile(resolve(dir, location));
      }
  }
  return {
    englishStatus: env.IM_BRIDGE_BOT_LANGUAGE === "en",
    compatibilityHttp,
    secrets: loadSecrets({ ...config, routes }, env),
  };
}

export function pluginConfig(path: string) {
  const config = loadConfig(path);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  if (readFileSync(join(home, "server-id"), "utf8").trim() !== config.paseo.serverId)
    throw new Error("wrong_paseo_host");
  return config;
}
