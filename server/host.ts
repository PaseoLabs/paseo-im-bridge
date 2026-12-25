import { localRequire } from "./sdk.js";
export const { createHostClient }: typeof import("@getpaseo/client/node") =
  localRequire("@getpaseo/client/node");

export type HostClient = ReturnType<typeof createHostClient>;
export type HostAgent = NonNullable<Awaited<ReturnType<HostClient["fetchAgent"]>>>["agent"];
export type HostTimeline = Awaited<ReturnType<HostClient["fetchAgentTimeline"]>>;
