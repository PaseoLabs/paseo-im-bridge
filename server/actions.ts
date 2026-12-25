import { z } from "zod";
import {
  allowsProactiveSend,
  allowedMention,
  type Config,
  type Route,
  type Secrets,
} from "./config.js";
import { Store, type Delivery } from "./store.js";
import { DestinationUnavailableError, type AgentIdentity, type MessageSource } from "./source.js";
import { DeliveryError, type Worker } from "./worker.js";
import { readWordDocument, readTaskFile } from "./document.js";

const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
const replyTo = z.string().min(1).max(256);
const textRequest = z
  .object({
    idempotencyKey,
    text: z
      .string()
      .min(1)
      .refine((text) => Buffer.byteLength(text) <= 8000, "Maximum 8000 UTF-8 bytes"),
    mentions: z.array(z.string()).max(10).default([]),
    replyTo: replyTo.optional(),
    reviewer: z.string().min(1).max(64).optional(),
    recipient: z.string().min(1).max(64).optional(),
  })
  .strict();
const documentRequest = z
  .object({ idempotencyKey, replyTo, documentPath: z.string().min(1).max(1024) })
  .strict();
const fileRequest = documentRequest.extend({ taskFile: z.literal(true) });
const requestSchema = z.union([textRequest, documentRequest, fileRequest]);
export type SendRequest = z.input<typeof textRequest>;
export function deliveryStatus(delivery: Delivery): object {
  return {
    id: delivery.id,
    state: delivery.state,
    messageId: delivery.messageId,
    attempts: delivery.attempts,
    source: delivery.source,
    ...(delivery.error ? { error: delivery.error } : {}),
  };
}
export interface BridgeContext {
  config: Config;
  secrets: Secrets;
  store: Store;
  ready(): boolean;
  status(): object;
  validateReply(route: Route, messageId: string, conversation: string): Promise<void>;
  describeAgent(agentId: string): Promise<AgentIdentity>;
  describeTaskWorkspace?(
    agentId: string,
    workspaceId: string,
    projectId: string,
  ): Promise<{ identity: AgentIdentity; directory: string }>;
  inspectFeishu?(route: Route): Promise<object>;
  readUpdates?: Worker["readUpdates"];
}

export type Action =
  | { kind: "updates" | "send"; input: unknown }
  | { kind: "receipt"; key: string }
  | { kind: "status" };
export interface Caller {
  route: Route;
  agentId: string;
  plugin: boolean;
}
type Respond = (status: number, body: object) => void;

function boundReply(
  context: BridgeContext,
  response: Respond,
  route: Route,
  agentId: string,
  messageId: string,
) {
  const conversation = context.store.conversationForMessage(route.id, messageId);
  if (!conversation) {
    response(403, { error: "reply_not_bound_to_route" });
    return;
  }
  if (context.store.session(route.id, conversation) !== agentId) {
    response(403, { error: "reply_belongs_to_another_agent" });
    return;
  }
  return conversation;
}
async function validReply(
  context: BridgeContext,
  response: Respond,
  route: Route,
  replyTo: string,
  conversation: string,
) {
  try {
    await context.validateReply(route, replyTo, conversation);
    return true;
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error;
    response(error.category === "permanent" ? 409 : 503, { error: error.safeCode });
    return false;
  }
}
function currentOutput(
  context: BridgeContext,
  response: Respond,
  route: Route,
  agentId: string,
  conversation: string | null,
  replyTo: string | null,
  epoch = 0,
): boolean {
  const reason = context.store.outputFence(route.id, conversation, replyTo, agentId, epoch);
  if (!reason) return true;
  response(409, { error: reason });
  return false;
}

async function queueDocument(
  context: BridgeContext,
  response: Respond,
  route: Route,
  agentId: string,
  id: string,
  conversation: string,
  input: z.output<typeof documentRequest | typeof fileRequest>,
): Promise<void> {
  const task = context.store.task(route.id, conversation);
  if (
    !task?.workspaceId ||
    !task.projectId ||
    !route.tasks?.projects.some((project) => project.projectId === task.projectId) ||
    !context.describeTaskWorkspace
  ) {
    response(403, { error: "task_workspace_required" });
    return;
  }
  let workspace: { identity: AgentIdentity; directory: string };
  try {
    workspace = await context.describeTaskWorkspace(agentId, task.workspaceId, task.projectId);
  } catch (error) {
    response(error instanceof DestinationUnavailableError ? 403 : 503, {
      error: "task_workspace_unavailable",
    });
    return;
  }
  if (
    workspace.identity.agentId !== agentId ||
    workspace.identity.workspaceId !== task.workspaceId ||
    workspace.identity.serverId !== context.config.paseo.serverId
  ) {
    response(403, { error: "task_workspace_mismatch" });
    return;
  }
  // A replay uses the original snapshot, never today's contents of the same path.
  const alreadyQueuedOrFull = () => {
    const previous = context.store.delivery(id);
    if (previous) {
      if (
        previous.documentPath !== input.documentPath ||
        previous.replyTo !== input.replyTo ||
        previous.conversation !== conversation ||
        previous.source.kind !== "agent" ||
        previous.source.agent.workspaceId !== task.workspaceId ||
        previous.source.agent.agentId !== agentId
      )
        response(409, { error: "idempotency_conflict" });
      else response(200, deliveryStatus(previous));
      return true;
    }
    if (!currentOutput(context, response, route, agentId, conversation, input.replyTo)) return true;
    if (context.store.pendingDeliveries(route.id) < 100) return false;
    response(429, { error: "outbox_full" });
    return true;
  };
  if (
    alreadyQueuedOrFull() ||
    !(await validReply(context, response, route, input.replyTo, conversation))
  )
    return;
  if (alreadyQueuedOrFull()) return;
  let data: Buffer;
  try {
    data = await ("taskFile" in input ? readTaskFile : readWordDocument)(
      workspace.directory,
      input.documentPath,
    );
  } catch {
    if (!alreadyQueuedOrFull()) response(400, { error: "document_rejected" });
    return;
  }
  if (alreadyQueuedOrFull()) return;
  const delivery = context.store.requestDelivery({
    id,
    routeId: route.id,
    conversation,
    replyTo: input.replyTo,
    text: "",
    mentions: [],
    source: { kind: "agent", agent: workspace.identity },
    document: { path: input.documentPath, data },
  });
  response(202, deliveryStatus(delivery));
}

export async function executeAction(
  context: BridgeContext,
  caller: Caller,
  action: Action,
  response: Respond,
): Promise<void> {
  const { route, plugin } = caller;
  if (action.kind === "updates") {
    if (!plugin) {
      response(403, { error: "task_plugin_required" });
      return;
    }
    const input = z.object({ afterMessageId: replyTo }).strict().safeParse(action.input);
    if (!input.success) {
      response(400, { error: "invalid_cursor" });
      return;
    }
    if (!context.readUpdates) {
      response(503, { error: "correction_check_unavailable" });
      return;
    }
    try {
      response(200, await context.readUpdates(route, caller.agentId, input.data.afterMessageId));
    } catch (error) {
      if (error instanceof DestinationUnavailableError)
        response(403, { error: "update_source_unbound" });
      else if (error instanceof Error && error.message === "correction_requires_next_turn")
        response(409, {
          error: "correction_requires_next_turn",
          action:
            "End this turn without publishing; the Bridge will deliver the pending input next.",
        });
      else response(503, { error: "correction_check_unavailable" });
    }
    return;
  }
  const prefix = `${plugin ? "plugin" : "outbound"}:${route.id}:${caller.agentId}:`;
  if (action.kind === "status") {
    response(200, {
      route: route.id,
      callerAgentId: caller.agentId,
      ...context.status(),
      counts: context.store.counts(route.id),
    });
    return;
  }
  if (action.kind === "receipt") {
    const key = action.key;
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
      response(400, { error: "invalid_key" });
      return;
    }
    const delivery = context.store.delivery(prefix + key);
    response(delivery ? 200 : 404, delivery ? deliveryStatus(delivery) : { error: "not_found" });
    return;
  }
  const parsed = requestSchema.safeParse(action.input);
  if (!parsed.success) {
    response(400, { error: "invalid_message" });
    return;
  }
  const input = parsed.data;
  const id = prefix + input.idempotencyKey;
  // Only the trusted plugin may submit files; named recipients and caller-supplied scope are never accepted.
  if ("documentPath" in input) {
    if (!plugin || route.chatType !== "group" || !route.tasks) {
      response(403, { error: "task_plugin_required" });
      return;
    }
    const conversation = boundReply(context, response, route, caller.agentId, input.replyTo);
    if (!conversation) return;
    await queueDocument(context, response, route, caller.agentId, id, conversation, input);
    return;
  }
  let mentions = input.mentions;
  const name = input.recipient ?? input.reviewer;
  if (route.reviewers) {
    const recipients = input.reviewer ? route.reviewers : { ...route.reviewers, ...route.people };
    const target = name && Object.hasOwn(recipients, name) ? recipients[name] : undefined;
    if (mentions.length || (input.recipient && input.reviewer) || (name && !target)) {
      response(403, { error: "recipient_not_allowed" });
      return;
    }
    if (!input.replyTo && !target && Object.keys(route.reviewers).length) {
      response(400, { error: "recipient_required" });
      return;
    }
    mentions = target ? [target] : [];
  } else if (name || mentions.some((id) => !allowedMention(route, id))) {
    response(403, { error: "mention_not_allowed" });
    return;
  }
  const previous = context.store.delivery(id);
  const conversation = input.replyTo
    ? boundReply(context, response, route, caller.agentId, input.replyTo)
    : null;
  if (conversation === undefined) return;
  const epoch =
    !previous && conversation === null ? context.store.proactiveEpoch(route.id, caller.agentId) : 0;
  if (
    !previous &&
    conversation === null &&
    !currentOutput(context, response, route, caller.agentId, null, null, epoch)
  )
    return;
  if (input.replyTo && conversation) {
    if (plugin) {
      const request = context.store.reviewRequest(route.id, conversation);
      if (
        (!request && !(route.tasks && context.store.task(route.id, conversation))) ||
        (name && request?.mentions[0] !== mentions[0])
      ) {
        response(403, { error: "reply_belongs_to_another_recipient" });
        return;
      }
      mentions = request?.mentions ?? [];
      if (mentions.some((id) => !allowedMention(route, id))) {
        response(403, { error: "recipient_not_allowed" });
        return;
      }
      // Quoting a peer bot must not wake it up again on a closing acknowledgement.
      if (!name && mentions.some((id) => Object.values(route.reviewers ?? {}).includes(id)))
        mentions = [];
    }
    if (
      !previous &&
      !currentOutput(context, response, route, caller.agentId, conversation, input.replyTo)
    )
      return;
    if (!previous && !(await validReply(context, response, route, input.replyTo, conversation)))
      return;
  }
  let source: MessageSource;
  if (previous?.source.kind === "agent" && previous.source.agent.agentId === caller.agentId)
    source = previous.source;
  else {
    try {
      source = { kind: "agent", agent: await context.describeAgent(caller.agentId) };
    } catch (error) {
      response(error instanceof DestinationUnavailableError ? 410 : 503, {
        error:
          error instanceof DestinationUnavailableError ? error.code : "source_identity_unavailable",
      });
      return;
    }
  }
  if (
    plugin &&
    !previous &&
    (source.agent.agentId !== caller.agentId ||
      source.agent.serverId !== context.config.paseo.serverId ||
      (conversation === null && !allowsProactiveSend(route, source.agent.workspaceId)))
  ) {
    response(403, { error: "workspace_not_authorized" });
    return;
  }
  const registered = context.store.delivery(id);
  if (
    !registered &&
    !currentOutput(
      context,
      response,
      route,
      caller.agentId,
      conversation,
      input.replyTo ?? null,
      epoch,
    )
  )
    return;
  if (!registered && context.store.pendingDeliveries(route.id) >= 100) {
    response(429, { error: "outbox_full" });
    return;
  }
  if (registered?.source.kind === "agent" && registered.source.agent.agentId === caller.agentId)
    source = registered.source;
  try {
    const delivery = context.store.requestDelivery({
      id,
      routeId: route.id,
      conversation,
      replyTo: input.replyTo ?? null,
      text: input.text,
      mentions,
      source,
    });
    response(registered ? 200 : 202, deliveryStatus(delivery));
  } catch {
    response(409, { error: "idempotency_conflict" });
  }
}
