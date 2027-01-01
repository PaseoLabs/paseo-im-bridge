import { localRequire } from "./sdk.js";
export const { createHostClient }: typeof import("@getpaseo/client/node") =
  localRequire("@getpaseo/client/node");

export type HostClient = ReturnType<typeof createHostClient>;
export type HostAgent = NonNullable<Awaited<ReturnType<HostClient["fetchAgent"]>>>["agent"];
export type HostTimeline = Awaited<ReturnType<HostClient["fetchAgentTimeline"]>>;

// The host reports an absent ID as either null or a targeted RPC error.
// A timeout or an unrelated lookup failure must never authorize creation.
export async function lookupAgent(client: HostClient, agentId: string) {
  try {
    return await client.fetchAgent(agentId);
  } catch (error) {
    if (error instanceof Error && error.message === "Agent not found: " + agentId) return null;
    throw error;
  }
}
