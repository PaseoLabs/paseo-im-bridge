export interface AgentIdentity {
  serverId: string;
  agentId: string;
  agentName: string;
  workspaceId: string;
  workspaceName: string;
}
export type MessageSource = { kind: "agent"; agent: AgentIdentity } | { kind: "bridge" };
export type StoredSource = MessageSource | { kind: "legacy" };

export class DestinationUnavailableError extends Error {
  constructor(
    readonly code:
      | "task_archived"
      | "agent_unavailable"
      | "agent_not_authorized"
      | "agent_identity_collision"
      | "workspace_create_failed",
  ) {
    super(code);
  }
}
