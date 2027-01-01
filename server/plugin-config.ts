import { existsSync, readFileSync, statSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { loadConfig, loadSecrets, type Config } from "./config.js";

export function configurationPath() {
  return resolve(
    process.env.PASEO_IM_BRIDGE_CONFIG ||
      join(homedir(), ".config", "paseo-im-bridge", "config.json"),
  );
}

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
  return {
    englishStatus: env.IM_BRIDGE_BOT_LANGUAGE === "en",
    secrets: loadSecrets(config, env),
  };
}

export function pluginConfig(path: string) {
  const config = loadConfig(path);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  if (readFileSync(join(home, "server-id"), "utf8").trim() !== config.paseo.serverId)
    throw new Error("wrong_paseo_host");
  return config;
}
