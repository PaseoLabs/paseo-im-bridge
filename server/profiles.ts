import { createHash } from "node:crypto";
import type { HostClient } from "./host.js";
import { binding, type Binding } from "../shared/group-target.js";
export { binding, type Binding };

export async function profiles(client: HostClient) {
  const { config } = await client.getDaemonConfig();
  const rows = config.agentProfiles ?? [];
  return rows.flatMap((p) => {
    if (rows.filter((other) => other.id === p.id).length !== 1) return [];
    const { id, name, provider, model, thinkingOptionId, systemPrompt } = p;
    // Never forward a saved permission mode or provider option to a shared session.
    const launch = {
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
    };
    const revision = createHash("sha256")
      .update(JSON.stringify([id, name, provider, launch]))
      .digest("hex");
    const parsed = binding.safeParse({ id, name, provider, revision });
    return parsed.success ? [{ ref: parsed.data, launch }] : [];
  });
}
export async function resolveProfile(client: HostClient, ref: Binding) {
  return (await profiles(client)).find(
    (row) =>
      row.ref.id === ref.id &&
      row.ref.provider === ref.provider &&
      row.ref.name === ref.name &&
      row.ref.revision === ref.revision,
  )?.launch;
}
