import { commandKey, newTaskInput, groupNotice, groupQuery } from "./chat-commands.js";
import { isQuestion } from "./recall.js";
import type { Incoming } from "./store.js";
import type { Config, Secrets, Route } from "./config.js";
import { CommandCards } from "./command-card.js";
import { handleChoice } from "./choice-card.js";
import { reviewLogin } from "./private-queries.js";
import { memoryIntent } from "./assistant.js";
import { workspaceIntent } from "./workspaces.js";
import { allowedTaskSender } from "./config.js";
import { inspectFeishu, diagnoseConnection } from "./diagnostics.js";
import { taskProgress } from "./progress.js";
import { TaskFeedback } from "./feedback.js";
import { Store, acquireLease } from "./store.js";
import { Feishu } from "./feishu.js";
import { Paseo } from "./paseo.js";
import { AutoGroups } from "./auto-groups.js";
import { Worker, type Log } from "./worker.js";
import { listen } from "./http.js";
import type { BridgeContext } from "./actions.js";

// Split only informational questions to a dedicated DM. Corrections, stops,
// media, workspace commands and ambiguous instructions keep the original path.
export function privateFollowUp(
  store: Store,
  route: Route,
  input: Incoming,
  standalone: boolean,
): Incoming {
  if (
    route.chatType !== "p2p" ||
    route.agent?.kind !== "existing" ||
    route.assistant ||
    route.userIds.length !== 1 ||
    route.userIds[0] !== input.senderId ||
    !input.privateReceipt ||
    input.senderType !== "user" ||
    input.mediaKind ||
    input.detached ||
    input.threadId ||
    input.messageId === input.conversation ||
    store.workspacePin(route.id, input.conversation) ||
    store.session(route.id, input.conversation) !== route.agent.agentId
  )
    return input;
  const text = input.text.trim();
  const explicit = /^(?:追问[：:]\s*|\/ask\s+)\S/iu.test(text);
  if (
    !explicit &&
    ((!isQuestion(text) && !/是不是|有没有|能不能|可不可以|么[。！]?$/.test(text)) ||
      /补充|修改|改为|调整|取消|中止|终止|暂停|停止|别发|禁止|先停|先别|撤回|别动|删除|回滚|改一下|先做|先把|请把|能否先|别再|不要|不用|请先|先不|等等|先等|换成|改成|帮我|你来|能不能先|\b(?:stop|hold|cancel|wait|instead|pause|don't|do not|change|please)\b/iu.test(
        text,
      ))
  )
    return input;
  const owner = store.owner(route.id, input.conversation, route.agent.agentId);
  if (
    !owner?.anchor ||
    owner.state !== "running" ||
    owner.senderId !== input.senderId ||
    owner.questionFor ||
    store.hasPendingSuccessor(owner)
  )
    return input;
  return {
    ...input,
    conversation: input.messageId,
    detached: true,
    questionFor: owner.messageId,
    ...(!standalone ? { replyOrigin: input.conversation } : {}),
  };
}

export function stateIdentity(config: Config): string {
  return JSON.stringify([
    1,
    config.feishu.appId,
    config.feishu.tenantKey,
    config.feishu.domain,
    config.paseo.serverId,
    config.port,
  ]);
}
export interface BridgeService {
  context: BridgeContext;
  diagnose(): ReturnType<typeof diagnoseConnection>;
  restoreSession(ticket: string): Promise<boolean>;
  canArchiveTasks(): boolean;
  taskArchive(
    route: string,
    tickets?: string[],
  ): Promise<import("./task-archive.js").ArchiveResult>;
  groups: AutoGroups;
  groupName(chatId: string): Promise<string | undefined>;
  close(pending?: Iterable<Promise<void>>): Promise<void>;
}
interface ServiceOptions {
  englishStatus?: boolean;
  secrets: Secrets;
  compatibilityHttp: boolean;
  signal: AbortSignal;
}
export async function startService(
  config: Config,
  log: Log,
  options: ServiceOptions,
): Promise<BridgeService> {
  const { secrets, signal } = options;
  // Discovered routes live only for this service instance. Host preferences stay live.
  const initial = config;
  config = {
    ...initial,
    englishStatus: options.englishStatus ?? initial.englishStatus ?? false,
    routes: [...initial.routes],
    get hidePrivateProgressDetails() {
      return initial.hidePrivateProgressDetails ?? initial.hideProgressDetails ?? true;
    },
    get hideProgressDetails() {
      return initial.hideProgressDetails ?? true;
    },
  };
  let context: BridgeContext | undefined;
  const release = acquireLease(config.stateDir);
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  let store: Store | undefined;
  let paseo: Paseo | undefined;
  let feishu: Feishu | undefined;
  let timer: NodeJS.Timeout | undefined;
  const dispatches = new Set<Promise<void>>();
  const deliveries = new Set<Promise<void>>();
  let reconnect: Promise<void> | undefined;
  let scanScheduled = false;
  let stopping = false;
  let closing: Promise<void> | undefined;
  const close = (pending: Iterable<Promise<void>> = []): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      stopping = true;
      context = undefined;
      clearInterval(timer);
      feishu?.close();
      // Stop accepting HTTP, then drain accepted requests before closing their SQLite connection.
      try {
        const http = server;
        if (http) await new Promise<void>((resolve) => http.close(() => resolve()));
        await Promise.allSettled([...dispatches, ...deliveries, ...pending]);
        await paseo?.close();
      } finally {
        try {
          store?.close();
        } finally {
          release();
        }
      }
    })();
    return closing;
  };
  try {
    if (options.compatibilityHttp) server = await listen(config.port, () => context);
    else if (config.paseo.pluginTokenFile) {
      // Old standalone builds only lock the HTTP port. Check before recovering their queue.
      const reservation = await listen(config.port, () => undefined);
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
    }
    signal.throwIfAborted();
    store = new Store(config.stateDir, stateIdentity(config), config.englishStatus);
    for (const route of config.routes) {
      const agent = route.agent;
      const identity = !agent
        ? { kind: "review" }
        : agent.kind === "existing"
          ? { kind: agent.kind, agentId: agent.agentId }
          : { kind: agent.kind, provider: agent.provider, cwd: agent.cwd };
      if (route.assistant && agent?.kind === "existing") {
        store.reserveAssistant(route.id, route.userIds[0]!, agent.agentId);
      } else if (
        (agent?.kind === "existing" && store.assistant(agent.agentId)) ||
        route.senders.some((s) => store!.assistant(s.agentId))
      ) {
        throw new Error("private_assistant_reserved");
      }
      store.bindRoute(route.id, JSON.stringify([route.chatId, route.chatType, identity]));
    }
    const groups = new AutoGroups(config, store);
    paseo = new Paseo(config, store, log, secrets.paseoPassword);
    await paseo.connect();
    signal.throwIfAborted();
    const durable = store,
      agent = paseo;
    const resolveConversation = (route: string, id: string) =>
      durable.conversationForMessage(route, id);
    feishu = new Feishu(config, secrets.appSecret, log, durable);
    const messages = feishu;
    const worker = new Worker(config, durable, agent, messages, log);
    const feedback = new TaskFeedback(
      config,
      durable,
      messages,
      log,
      () => agent.capabilities().connected,
      async (id, workspace, project, since) => {
        const verified =
          project === null
            ? await agent.localWorkspace(id, workspace)
            : await agent.describeTaskWorkspace(id, workspace, project);
        return taskProgress(verified.directory, workspace, id, since, config.englishStatus);
      },
      agent.approvals,
    );
    let updating: Promise<void> | undefined;
    const connect = () =>
      (reconnect ??= agent.connect().finally(() => {
        reconnect = undefined;
      }));
    const onError = () => log("worker_connection_or_storage_unavailable", {});
    const dispatchInput = () => {
      if (stopping || scanScheduled) return;
      scanScheduled = true;
      const scan = connect()
        .then(
          () => {
            scanScheduled = false;
            if (!stopping) return worker.dispatchTick();
          },
          (error) => {
            scanScheduled = false;
            throw error;
          },
        )
        .catch(onError)
        .finally(() => dispatches.delete(scan));
      dispatches.add(scan);
    };
    const updateFeedback = () => {
      if (!updating) {
        const update = feedback
          .tick()
          .catch(onError)
          .finally(() => {
            deliveries.delete(update);
            updating = undefined;
          });
        updating = update;
        deliveries.add(update);
      }
    };
    const tick = () => {
      dispatchInput();
      if (stopping) return;
      // Uploads and Feishu rate limits must not stall replies to a running agent.
      const delivery = worker
        .deliverTick(agent.capabilities().connected)
        .catch(onError)
        .finally(() => deliveries.delete(delivery));
      deliveries.add(delivery);
      updateFeedback();
    };
    const cards = new CommandCards(
      config,
      durable,
      (route, job, name, page) =>
        worker.command(route, job, agent.capabilities().connected, name, page),
      (card, content) => messages.updateQuery(card, content),
      (route, job, target) => {
        if (!agent.capabilities().connected || !worker.requestCardStop(route, job, target))
          return false;
        dispatchInput();
        return true;
      },
      (work) => {
        const update = work
          .catch(() => log("command_update_failed", {}))
          .finally(() => deliveries.delete(update));
        deliveries.add(update);
      },
    );
    const onChoice = (event: unknown) => {
      const query = cards.click(event);
      if (query) return query;
      const approval = agent.approvals.click(event);
      if (approval) {
        if (approval.toast.type === "success") dispatchInput();
        return approval;
      }
      const result = handleChoice(config, durable, event);
      if (result.toast.type === "success") {
        log("workspace_choice_accepted", {});
        dispatchInput();
      }
      return result;
    };
    const onMessage = (event: unknown) => {
      const normalized = groups.normalize(
        event,
        messages.botOpenId,
        (routeId, id, isThreadId) =>
          config.routes.some((route) => route.id === routeId && route.chatType === "p2p") &&
          !isThreadId
            ? resolveConversation(routeId, id)
            : durable.activeConversation(routeId, id, isThreadId),
        (info) => log("message_ignored", info),
        (route, root, sender, parent) => durable.waitingForReviewer(route, root, sender, parent),
      );
      if (!normalized) return;
      const { incoming, route } = normalized;
      const separate = newTaskInput(route, incoming);
      if (separate) {
        if (durable.accept(separate) === "accepted") {
          dispatchInput();
          updateFeedback();
        }
        return;
      }
      if (route.automaticWorkspaceId && route.chatType === "group") {
        const notice = groupNotice(durable, incoming, config.englishStatus);
        if (notice) {
          durable.groupNotice(incoming, notice, groupQuery(incoming));
          return;
        }
      }
      const key = commandKey(route, incoming);
      if (key) {
        durable.acceptCommand(incoming, key);
        return;
      }
      const askAssistant =
        route.assistant &&
        normalized.standalonePrivate &&
        /^(?:助手[，,：:\s]|\/assistant\b)/i.test(incoming.text);
      const memory =
        route.assistant &&
        incoming.senderType === "user" &&
        !incoming.mediaKind &&
        memoryIntent(incoming.text);
      const command =
        route.workspaceRouting &&
        incoming.senderType === "user" &&
        !incoming.mediaKind &&
        workspaceIntent(incoming.text, route);
      // Keep independent commands out of correction routing even before a worker binds them.
      const independent =
        memory ||
        (command && (command.kind === "background" || command.kind === "tasks")) ||
        (normalized.standalonePrivate && reviewLogin(route, incoming));
      if (independent) incoming.detached = true;
      if (
        independent ||
        (route.assistant && command && command.kind === "pick" && command.confirmation)
      ) {
        if (incoming.conversation !== incoming.messageId)
          incoming.replyOrigin = incoming.conversation;
        incoming.conversation = incoming.messageId;
      }
      if (
        !askAssistant &&
        !independent &&
        (!command || (command.kind === "resume" && !command.query)) &&
        normalized.standalonePrivate &&
        route.agent?.kind === "existing"
      ) {
        incoming.conversation =
          durable.openPrivateTopic(
            route.id,
            incoming.senderId,
            route.agent.agentId,
            !!route.workspaceRouting,
          ) ?? incoming.conversation;
      }
      const pin = durable.workspacePin(route.id, incoming.conversation);
      if (pin && (pin.owner !== incoming.senderId || incoming.senderType !== "user")) return;
      const task = durable.task(route.id, incoming.conversation);
      if (
        incoming.mediaKind &&
        route.chatType === "group" &&
        !task &&
        incoming.conversation !== incoming.messageId
      )
        return;
      if (task && !allowedTaskSender(route, incoming, Boolean(task.projectId))) return;
      if (route.reviewers && !task && durable.session(route.id, incoming.conversation)) {
        const request = durable.reviewRequest(route.id, incoming.conversation);
        if (
          !request ||
          (incoming.senderType === "bot" && request.mentions[0] !== incoming.senderId)
        )
          return;
      }
      const request =
        command || independent || askAssistant
          ? incoming
          : privateFollowUp(durable, route, incoming, !!normalized.standalonePrivate);
      const result = durable.accept(
        request,
        normalized.route.reviewers !== undefined,
        Boolean(route.tasks && incoming.conversation === incoming.messageId),
        command || independent || askAssistant || request.questionFor
          ? 0
          : normalized.standalonePrivate ||
              task ||
              (route.tasks && incoming.messageId === incoming.conversation) ||
              (incoming.privateReceipt && durable.session(route.id, incoming.conversation))
            ? 1000
            : 0,
      );
      log("message_intake", {
        messageId: normalized.incoming.messageId,
        route: normalized.route.id,
        result,
      });
      if (result === "accepted") {
        dispatchInput();
        if (!stopping && (incoming.privateReceipt || task || route.tasks)) updateFeedback();
      }
    };
    await messages.start(onMessage, signal, onChoice);
    signal.throwIfAborted();
    context = {
      config,
      secrets,
      store: durable,
      inspectFeishu: (route) => inspectFeishu(messages.client, route, messages.botOpenId),
      readUpdates: (route, id, after) => worker.readUpdates(route, id, after),
      ready: () => !stopping && messages.status() === "connected" && agent.capabilities().connected,
      status: () => ({ feishu: messages.status(), paseo: agent.capabilities() }),
      describeAgent: (agentId) => agent.describe(agentId),
      describeTaskWorkspace: (agentId, workspaceId, projectId) =>
        agent.describeTaskWorkspace(agentId, workspaceId, projectId),
      validateReply: async (route, id, conversation) => {
        await messages.validateReply(route, id, conversation);
      },
    };
    timer = setInterval(tick, 1000);
    tick();
    log("bridge_ready", { port: server ? config.port : 0, routes: config.routes.length });
    return {
      context,
      close,
      groups,
      diagnose: () => diagnoseConnection(config, messages, agent),
      restoreSession: (ticket) => agent.restoreSession(ticket, signal),
      canArchiveTasks: () => agent.taskArchive.supported(),
      taskArchive: (route, tickets) => agent.taskArchive.run(route, tickets, signal),
      groupName: (chatId) => messages.groupName(chatId),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
