import { privateFormat } from "./chat-commands.js";
import { elapsedLabel } from "./progress.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";
import { basename } from "node:path";

import type * as Lark from "@larksuiteoapi/node-sdk";
import { approvalContent, type ApprovalCard } from "./approval-card.js";
import { choiceCard } from "./choice-card.js";
import { localRequire } from "./sdk.js";
import {
  GROUP_CHAT,
  allowedTaskSender,
  showProgressDetails,
  type Config,
  type Route,
} from "./config.js";
import type { Delivery, Job, Store } from "./store.js";
import { DeliveryError, type MessagePort, type Log } from "./worker.js";
import type { MessageSource } from "./source.js";
import { groupImageParts, privateMessageParts } from "./inbound.js";
import type { PrivateMedia } from "./worker.js";

const axios: typeof import("axios").default = localRequire("axios").default;
const lark: typeof Lark = localRequire("@larksuiteoapi/node-sdk");

function historyPanel(
  { elapsedMs, details }: NonNullable<Delivery["progressSummary"]>,
  english = false,
) {
  const seconds = Math.floor(elapsedMs / 1000);
  const time = elapsedLabel(seconds, english);
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "plain_text", content: (english ? "Progress · " : "执行过程 · ") + time },
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      icon_position: "right",
      icon_expanded_angle: 180,
    },
    elements: [{ tag: "div", text: { tag: "plain_text", content: details } }],
  };
}

// A Markdown component interprets Feishu mention tags. Keep examples containing them literal.
export function messageContent(
  text: string,
  mentions: string[],
  source: MessageSource,
  reply = false,
  summary?: Delivery["progressSummary"],
  english = false,
): string {
  if (mentions.some((id) => !/^ou_[A-Za-z0-9_-]+$/.test(id))) throw new Error("invalid_mention_id");
  const title =
    source.kind === "bridge"
      ? english
        ? "Bridge notification"
        : "Bridge 状态通知"
      : reply
        ? undefined
        : `${source.agent.agentName} · ${source.agent.workspaceName}`;
  const body =
    source.kind === "agent" && !/<\s*at\b/i.test(text)
      ? { tag: "markdown", content: text }
      : { tag: "div", text: { tag: "plain_text", content: text } };
  return JSON.stringify({
    schema: "2.0",
    body: {
      elements: [
        ...(title
          ? [
              {
                tag: "div",
                text: {
                  tag: "plain_text",
                  content: title,
                  text_size: "notation",
                  text_color: "grey",
                },
              },
            ]
          : []),
        ...(mentions.length
          ? [
              {
                tag: "div",
                text: {
                  tag: "lark_md",
                  content: mentions.map((id) => `<at id=${id}></at>`).join(" "),
                },
              },
            ]
          : []),
        body,
        ...(summary ? [historyPanel(summary, english)] : []),
      ],
    },
  });
}

function resultMessage(
  delivery: Delivery,
  source: Extract<MessageSource, { kind: "agent" }>,
  route: Route,
) {
  const format =
    delivery.resultFormat ??
    (delivery.progressCardId || delivery.choiceLabels
      ? "interactive"
      : route.chatType === "group"
        ? "post"
        : delivery.attempts
          ? "interactive"
          : privateFormat(delivery.text));
  if (format === "text") return { msg_type: format, content: reviewContent(delivery.text, []) };
  if (format === "interactive")
    return {
      msg_type: format,
      content:
        delivery.choiceLabels && delivery.replyTo
          ? choiceCard(delivery.replyTo, delivery.choiceLabels)
          : messageContent(delivery.text, [], source, true),
    };
  // Feishu requires md in its own paragraph. A literal at-tag must never notify a member.
  const tag = /<\s*at\b/i.test(delivery.text) ? "text" : "md";
  return {
    msg_type: format,
    content: JSON.stringify({ zh_cn: { content: [[{ tag, text: delivery.text }]] } }),
  };
}

function progressCard(
  text: string,
  summary?: Delivery["progressSummary"],
  english = false,
): string {
  // Only the bridge's heading uses Markdown. Public updates and titles are literal, even on first send.
  const [heading = "", ...lines] = text.split("\n");
  const plain = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
  return JSON.stringify({
    schema: "2.0",
    config: { update_multi: true },
    body: {
      elements: [
        heading.includes("<") ? plain(heading) : { tag: "markdown", content: heading },
        ...(lines.length ? [plain(lines.join("\n"))] : []),
        ...(summary && Buffer.byteLength(summary.details) < 16000
          ? [historyPanel(summary, english)]
          : []),
      ],
    },
  });
}

function apiFailure(code: unknown): DeliveryError {
  if (typeof code !== "number")
    return new DeliveryError("ambiguous", "feishu_response_code_missing");
  return new DeliveryError(
    code === 230020 || code === 230049 || code === 99991400 ? "retry" : "permanent",
    `feishu_code_${code}`,
  );
}
// Feishu explicitly rejected an edit of this card. These codes on a lookup
// or a new reply say nothing about whether the original request is still valid.
function closedCard(code: unknown): boolean {
  return code === 230011 || code === 230031 || code === 230110;
}
// Only a rejected final reply can change format. A failed lookup or a lost
// receipt must not trigger a second delivery with different content.
function sendFailure(
  code: unknown,
  msg: unknown,
  format: string | undefined,
  editing = false,
): DeliveryError {
  if (editing && format === "interactive" && closedCard(code))
    return new DeliveryError("permanent", "progress_card_closed", "post");
  if (
    (format === "interactive" || format === "post") &&
    (code === 230099 || code === 230025 || code === 230001)
  ) {
    const detail = typeof msg === "string" && /\bErrCode:\s*(\d{1,10})\b/.exec(msg);
    const safeCode = "feishu_code_" + code + (detail ? "_sub_" + detail[1] : "");
    return new DeliveryError("permanent", safeCode, format === "interactive" ? "post" : "text");
  }
  return apiFailure(code);
}

function reviewContent(text: string, mentions: string[]): string {
  const mention = mentions.map((id) => `<at user_id="${id}"></at>`).join(" ");
  const body = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return JSON.stringify({ text: [mention, body].filter(Boolean).join("\n") });
}

interface MessageContent {
  msg_type?: string | undefined;
  body?: { content: string } | undefined;
  upper_message_id?: string | undefined;
  deleted?: boolean | undefined;
}
const maxImages = 4,
  maxImageBytes = 4 * 1024 * 1024,
  maxText = 20_000;
const mergedImageNotice = "飞书不提供合并转发中的图片；如需看图，请逐条转发图片。";

function messageParts(message: MessageContent) {
  try {
    return privateMessageParts(message.msg_type ?? "", JSON.parse(message.body?.content ?? ""));
  } catch {
    return undefined;
  }
}

function rasterMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes.readUInt32BE() === 0x89504e47 &&
    bytes.readUInt32BE(4) === 0x0d0a1a0a
  )
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const header = bytes.toString("latin1", 0, 6);
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16))
  )
    return "image/webp";
}

async function boundedBytes(stream: Readable, limit: number): Promise<Buffer> {
  let buffer: Buffer | undefined;
  let size = 0;
  try {
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) throw new DeliveryError("permanent", "media_content_invalid");
      const needed = size + chunk.length;
      if (needed > limit) throw new DeliveryError("permanent", "media_limit_exceeded");
      if (!buffer) buffer = chunk;
      else {
        // Bound memory independent of transport chunk count, including one-byte chunks.
        if (needed > buffer.length) {
          const next = Buffer.allocUnsafe(
            Math.min(limit, Math.max(needed, 16 * 1024, buffer.length * 2)),
          );
          buffer.copy(next, 0, 0, size);
          buffer = next;
        }
        chunk.copy(buffer, size);
      }
      size = needed;
    }
    return buffer?.subarray(0, size) ?? Buffer.alloc(0);
  } finally {
    stream.destroy();
  }
}

function mediaApiFailure(code: unknown): DeliveryError {
  return apiFailure(code).category === "permanent"
    ? new DeliveryError("permanent", "media_unavailable")
    : new DeliveryError("retry", "media_fetch_retry");
}

async function mediaFailure(error: unknown): Promise<DeliveryError> {
  if (error instanceof DeliveryError) return error;
  if (axios.isAxiosError(error) && error.response) {
    const { status, data } = error.response;
    let code: unknown = data?.code;
    if (data instanceof Readable) {
      // Binary endpoints deliver even HTTP error bodies as streams. Never expose their contents.
      try {
        code = JSON.parse((await boundedBytes(data, 16 * 1024)).toString()).code;
      } catch {
        /* use status */
      }
    }
    if (status === 429 || status >= 500) return new DeliveryError("retry", "media_fetch_retry");
    if (typeof code === "number" && code !== 0) return mediaApiFailure(code);
    return new DeliveryError("permanent", "media_unavailable");
  }
  return new DeliveryError("retry", "media_fetch_retry");
}

export class Feishu implements MessagePort {
  readonly client: Lark.Client;
  private socket: Lark.WSClient | undefined;
  private stopped = false;
  private readonly http = axios.create({ timeout: 15000, maxRedirects: 0 });
  private readonly output = new AsyncLocalStorage<Delivery>();
  private readonly progressEdits = new Map<string, Promise<void>>();
  botOpenId = "";
  constructor(
    private readonly config: Config,
    private readonly secret: string,
    private readonly log: Log,
    private readonly store: Pick<
      Store,
      | "conversationForMessage"
      | "replyOrigin"
      | "privateThread"
      | "outputFence"
      | "documentData"
      | "documentFileKey"
      | "setDocumentFileKey"
    >,
  ) {
    // SDK payload preparation may refresh its token after reply/create was called. Check again
    // at the HTTP adapter, just before handing a message or file to the network transport.
    const adapter = axios.getAdapter(this.http.defaults.adapter);
    this.http.defaults.adapter = (request) => {
      const delivery = this.output.getStore();
      if (
        delivery &&
        (request.method === "post" || request.method === "patch") &&
        request.url?.includes("/open-apis/im/v1/")
      )
        this.checkOutput(delivery);
      return adapter(request);
    };
    // Match the SDK's two response contracts: JSON calls return the body, while resource.get
    // requests $return_headers and wraps {data: Readable, headers} in getReadableStream().
    this.http.interceptors.response.use((response) =>
      "$return_headers" in response.config && response.config.$return_headers
        ? { data: response.data, headers: response.headers }
        : response.data,
    );
    const logger: Lark.Logger = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => this.log("feishu_sdk_warning", {}),
      error: () => this.log("feishu_sdk_error", {}),
    };
    this.client = new lark.Client({
      appId: config.feishu.appId,
      appSecret: secret,
      appType: lark.AppType.SelfBuild,
      domain: config.feishu.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      // Axios's static response type does not reflect the envelope-unwrapping interceptor above.
      logger,
      loggerLevel: lark.LoggerLevel.error,
      httpInstance: this.http as unknown as Lark.HttpInstance,
    });
  }
  async start(
    accept: (event: unknown) => void,
    signal?: AbortSignal,
    onChoice?: (event: unknown) => unknown,
  ): Promise<void> {
    const identity = await this.client.request<{ code?: number; bot?: { open_id?: string } }>({
      method: "GET",
      url: "/open-apis/bot/v3/info",
      timeout: 15000,
    });
    if (identity.code !== 0 || !identity.bot?.open_id)
      throw new Error("feishu_bot_identity_failed");
    signal?.throwIfAborted();
    this.botOpenId = identity.bot.open_id;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(new Error("feishu_startup_timeout"));
      }, 45000);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          this.close();
          reject(new Error("bridge_stopping"));
        },
        { once: true },
      );
      const logger: Lark.Logger = {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => this.log("feishu_ws_warning", {}),
        error: () => this.log("feishu_ws_error", {}),
      };
      this.socket = new lark.WSClient({
        appId: this.config.feishu.appId,
        appSecret: this.secret,
        domain: this.config.feishu.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
        logger,
        handshakeTimeoutMs: 15000,
        wsConfig: { pingTimeout: 90 },
        onReady: () => {
          clearTimeout(timer);
          resolve();
        },
        onError: () => {
          clearTimeout(timer);
          reject(new Error("feishu_connection_failed"));
        },
        onReconnecting: () => this.log("feishu_reconnecting", {}),
        onReconnected: () => this.log("feishu_connected", {}),
      });
      const eventDispatcher = new lark.EventDispatcher({ logger }).register({
        "card.action.trigger": (event: unknown) => {
          if (this.stopped || !onChoice) return;
          try {
            return onChoice(event);
          } catch {
            this.log("feishu_choice_failed", {});
            return {
              toast: {
                type: "error",
                content: this.config.englishStatus
                  ? "Unable to process this action. Try again later."
                  : "暂时无法处理，请稍后重试。",
              },
            };
          }
        },
        "im.message.receive_v1": (event) => {
          if (this.stopped) throw new Error("bridge_stopping");
          // Exceptions must reach the SDK: an intake failure must not receive a successful ACK.
          try {
            accept(event);
          } catch {
            this.log("feishu_intake_failed", {});
            throw new Error("intake_failed");
          }
        },
      });
      void this.socket.start({ eventDispatcher }).catch(() => {
        clearTimeout(timer);
        reject(new Error("feishu_startup_failed"));
      });
    });
  }
  async groupName(chatId: string): Promise<string | undefined> {
    // Names are display-only. The app can operate without chat info access.
    const result = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
    if (result.code === 0) return result.data?.name?.trim().slice(0, 128);
  }
  status(): string {
    return this.socket?.getConnectionStatus().state ?? "idle";
  }
  close(): void {
    this.stopped = true;
    this.socket?.close({ force: true });
  }
  async react(messageId: string, emoji: "OnIt" | "DONE" | "ERROR"): Promise<string> {
    if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) throw new Error("invalid_message_id");
    const response = await this.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emoji } },
    });
    if (response.code !== 0 || !response.data?.reaction_id) throw new Error("reaction_failed");
    return response.data.reaction_id;
  }
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!/^om_[A-Za-z0-9_-]+$/.test(messageId) || !/^[A-Za-z0-9_+=-]+$/.test(reactionId))
      throw new Error("invalid_reaction");
    const response = await this.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: encodeURIComponent(reactionId) },
    });
    if (response.code !== 0) throw new Error("remove_reaction_failed");
  }
  async updateQuery(card: string, content: string) {
    if (!/^om_[a-zA-Z0-9_-]+$/.test(card)) throw new Error("invalid_message_id");
    const response = await this.client.im.v1.message.patch({
      path: { message_id: card },
      data: { content },
    });
    if (response.code !== 0) throw new Error("command_update_failed");
  }
  async updateProgress(
    messageId: string,
    text: string,
    approval?: ApprovalCard,
    request?: string,
    summary?: Delivery["progressSummary"],
  ): Promise<void> {
    if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) throw new Error("invalid_message_id");
    const edit = this.client.im.v1.message
      .patch({
        path: { message_id: messageId },
        data: {
          content:
            approval && request
              ? approvalContent(request, approval)
              : progressCard(text, summary, this.config.englishStatus),
        },
      })
      .then((response) => {
        if (closedCard(response.code)) throw new DeliveryError("permanent", "progress_card_closed");
        if (response.code !== 0) throw new Error("progress_patch_failed");
      })
      .catch((error) => {
        if (
          axios.isAxiosError(error) &&
          error.response?.status === 400 &&
          closedCard(error.response.data?.code)
        )
          throw new DeliveryError("permanent", "progress_card_closed");
        throw error;
      });
    this.progressEdits.set(messageId, edit);
    try {
      await edit;
    } finally {
      this.progressEdits.delete(messageId);
    }
  }
  private authorizedPrivateUser(route: Route, job: Job): boolean {
    return (
      route.chatType === "p2p" &&
      job.routeId === route.id &&
      job.senderType === "user" &&
      route.userIds.includes(job.senderId)
    );
  }
  private async getOwnMessage(route: Route, job: Job, id: string) {
    // fillApiPath in the SDK interpolates path segments without escaping.
    if (!/^om_[A-Za-z0-9_-]+$/.test(id))
      throw new DeliveryError("permanent", "media_not_authorized");
    try {
      const response = await this.client.im.v1.message.get({
        path: { message_id: id },
        params: { user_id_type: "open_id" },
      });
      if (response.code !== 0) throw mediaApiFailure(response.code);
      const items = response.data?.items ?? [];
      const own = items.find(
        (message) =>
          message.message_id === id &&
          !message.upper_message_id &&
          message.chat_id === route.chatId &&
          message.deleted === false &&
          message.sender?.id_type === "open_id" &&
          message.sender.sender_type === "user" &&
          message.sender.id === job.senderId &&
          (!message.sender.tenant_key ||
            message.sender.tenant_key === this.config.feishu.tenantKey),
      );
      if (!own) throw new DeliveryError("permanent", "media_not_authorized");
      return { own, items };
    } catch (error) {
      throw await mediaFailure(error);
    }
  }
  private async extractMessage(
    message: MessageContent,
    items: MessageContent[],
    messageId: string,
  ): Promise<PrivateMedia> {
    if (message.msg_type === "merge_forward") {
      const texts: string[] = [];
      let size = 0,
        omitted = false,
        missingImages = false;
      // The owner forwarded this envelope. Only its immediate embedded children are in scope;
      // never follow an ID or try to download their resources (Feishu error 234043).
      for (const child of items) {
        if (child.upper_message_id !== messageId || child.deleted !== false) continue;
        const parts = messageParts(child);
        if (child.msg_type === "image" || parts?.imageKeys.length || parts?.hasUnavailableImage)
          missingImages = true;
        const text = parts?.text.trim();
        if (!text) {
          if (child.msg_type !== "image") omitted = true;
          continue;
        }
        const remaining = maxText - size;
        if (remaining < text.length) omitted = true;
        if (remaining > 0) {
          const part = text.slice(0, remaining);
          texts.push(part);
          size += part.length + 2;
        }
      }
      if ((!texts.length && !missingImages) || omitted)
        texts.push("[部分转发内容未提供：不支持的消息类型或超出长度限制]");
      if (missingImages) texts.push(`[${mergedImageNotice}]`);
      return {
        text: texts.join("\n\n"),
        images: [],
        ...(missingImages ? { notice: mergedImageNotice } : {}),
      };
    }
    const parts = messageParts(message);
    if (!parts || parts.hasUnavailableImage)
      throw new DeliveryError("permanent", "media_content_invalid");
    if (parts.text.length > maxText || parts.imageKeys.length > maxImages)
      throw new DeliveryError("permanent", "media_limit_exceeded");
    const images: PrivateMedia["images"] = [];
    let remaining = maxImageBytes;
    for (const key of parts.imageKeys) {
      try {
        const resource = await this.client.im.v1.messageResource.get({
          path: { message_id: messageId, file_key: key },
          params: { type: "image" },
        });
        const stream = resource.getReadableStream();
        if (Number(resource.headers?.["content-length"]) > remaining) {
          stream.destroy();
          throw new DeliveryError("permanent", "media_limit_exceeded");
        }
        const bytes = await boundedBytes(stream, remaining);
        const mimeType = rasterMime(bytes);
        if (!mimeType) {
          if (
            bytes.length <= 16 * 1024 &&
            String(resource.headers?.["content-type"]).startsWith("application/json")
          ) {
            let code: unknown;
            try {
              code = JSON.parse(bytes.toString()).code;
            } catch {
              /* not a Feishu error envelope */
            }
            if (typeof code === "number" && code !== 0) throw mediaApiFailure(code);
          }
          throw new DeliveryError("permanent", "media_type_unsupported");
        }
        images.push({ data: bytes.toString("base64"), mimeType });
        remaining -= bytes.length;
      } catch (error) {
        throw await mediaFailure(error);
      }
    }
    return { text: parts.text.trim(), images };
  }
  async readTaskMedia(route: Route, job: Job): Promise<PrivateMedia> {
    if (
      route.chatType !== "group" ||
      route.id !== job.routeId ||
      !allowedTaskSender(route, job, true)
    )
      throw new DeliveryError("permanent", "media_not_authorized");
    const { own, items } = await this.getOwnMessage(route, job, job.messageId);
    for (const ref of [own.root_id, own.parent_id]) {
      const mapped = ref && this.store.conversationForMessage(route.id, ref);
      if (mapped && mapped !== job.conversation)
        throw new DeliveryError("permanent", "media_not_authorized");
    }
    let content;
    try {
      content = JSON.parse(own.body?.content ?? "");
    } catch {
      throw new DeliveryError("permanent", "media_content_invalid");
    }
    if (job.mediaKind === "images") {
      const parsed = groupImageParts(own.msg_type ?? "", content);
      if (!parsed?.imageKeys.length) throw new DeliveryError("permanent", "media_content_invalid");
      return this.extractMessage(own, items, job.messageId);
    }
    const name = content?.file_name,
      key = content?.file_key;
    if (
      job.mediaKind !== "file" ||
      own.msg_type !== "file" ||
      typeof name !== "string" ||
      !/^[^./\\\p{Cc}\p{Bidi_Control}][^/\\\p{Cc}\p{Bidi_Control}]{0,190}\.[a-z0-9]+$/iu.test(
        name,
      ) ||
      typeof key !== "string" ||
      !/^[a-zA-Z0-9_-]{1,256}$/.test(key)
    )
      throw new DeliveryError("permanent", "file_rejected");
    const ext = name.split(".").at(-1)!.toLowerCase();
    const mime = new Map([
      ["pdf", "application/pdf"],
      ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["md", "text/markdown"],
      ["txt", "text/plain"],
      ["log", "text/plain"],
      ["csv", "text/csv"],
      ["json", "application/json"],
      ["yaml", "application/yaml"],
      ["yml", "application/yaml"],
    ]).get(ext);
    if (!mime) throw new DeliveryError("permanent", "file_rejected");
    try {
      const resource = await this.client.im.v1.messageResource.get({
        path: { message_id: job.messageId, file_key: key },
        params: { type: "file" },
      });
      const stream = resource.getReadableStream(),
        limit = 10 * 1024 * 1024;
      if (Number(resource.headers?.["content-length"]) > limit) {
        stream.destroy();
        throw new DeliveryError("permanent", "media_limit_exceeded");
      }
      const bytes = await boundedBytes(stream, limit);
      if (
        !bytes.length ||
        (ext === "pdf"
          ? bytes.subarray(0, 5).toString() !== "%PDF-"
          : ext === "docx" || ext === "xlsx"
            ? bytes.length < 4 || bytes.readUInt32LE() !== 0x04034b50
            : bytes.includes(0))
      )
        throw new DeliveryError("permanent", "file_rejected");
      return { text: "[文件]", images: [], file: { fileName: name, mimeType: mime, bytes } };
    } catch (error) {
      throw await mediaFailure(error);
    }
  }
  async readPrivateMedia(route: Route, job: Job): Promise<PrivateMedia> {
    if (!job.mediaKind || !this.authorizedPrivateUser(route, job))
      throw new DeliveryError("permanent", "media_not_authorized");
    const { own, items } = await this.getOwnMessage(route, job, job.messageId);
    if (
      job.mediaKind === "merge_forward"
        ? own.msg_type !== "merge_forward"
        : own.msg_type !== "image" && own.msg_type !== "post"
    )
      throw new DeliveryError("permanent", "media_content_invalid");
    const media = await this.extractMessage(own, items, job.messageId);
    if (job.mediaKind === "images" && !media.images.length)
      throw new DeliveryError("permanent", "media_content_invalid");
    return media;
  }
  async readOwnPrivateQuote(route: Route, job: Job): Promise<PrivateMedia | undefined> {
    if (!this.authorizedPrivateUser(route, job)) return;
    let source;
    const context: string[] = [];
    try {
      // Feishu can point both root and parent at an intermediate reply. Only
      // traverse replies previously mapped in this DM, validating each live sender.
      let { own: reply } = await this.getOwnMessage(route, job, job.messageId);
      const seen = new Set([job.messageId]);
      let size = 0;
      while (true) {
        const parent = reply.parent_id;
        if (
          !parent ||
          seen.has(parent) ||
          (reply.root_id && reply.root_id !== parent && reply.root_id !== job.conversation)
        )
          return;
        if (parent === job.conversation) break;
        if (
          seen.size >= 8 ||
          this.store.conversationForMessage(route.id, parent) !== job.conversation
        )
          return;
        seen.add(parent);
        reply = (await this.getOwnMessage(route, job, parent)).own;
        const part = messageParts(reply);
        if (!part || part.hasUnavailableImage || part.imageKeys.length) return;
        size += part.text.length + 2;
        if (size > maxText) return;
        context.unshift(part.text);
      }
      source = await this.getOwnMessage(route, job, job.conversation);
      if (source.own.parent_id || source.own.root_id) return;
    } catch (error) {
      if (error instanceof DeliveryError && error.category === "permanent") return;
      throw error;
    }
    // Once ownership is established, report image/content errors, not a misleading unbound-source failure.
    const quote = await this.extractMessage(source.own, source.items, job.conversation);
    if (!context.length) return quote;
    const text = [quote.text, ...context].join("\n\n");
    if (text.length > maxText) throw new DeliveryError("permanent", "media_limit_exceeded");
    return { ...quote, text };
  }
  async validateReply(
    route: Route,
    messageId: string,
    conversation: string | null,
  ): Promise<boolean> {
    const response = await this.client.im.v1.message.get({ path: { message_id: messageId } });
    if (response.code !== 0) throw apiFailure(response.code);
    const message = response.data?.items?.find((item) => item.message_id === messageId);
    // Nested replies can report an earlier reply as root_id; use the same binding as intake.
    const root =
      message?.root_id ||
      (route.chatType === "p2p" ? message?.parent_id : undefined) ||
      message?.message_id;
    const mappedRoot = root ? this.store.conversationForMessage(route.id, root) : undefined;
    const knownReply =
      route.reviewers && message
        ? this.store.conversationForMessage(route.id, messageId)
        : undefined;
    const actualConversation = mappedRoot ?? knownReply ?? root;
    // A private command or question can have its own reply target, but Feishu
    // still reports the original thread. Verify the origin recorded at intake.
    const expected =
      route.chatType === "p2p" && conversation === messageId
        ? (this.store.replyOrigin(route.id, messageId) ?? conversation)
        : conversation;
    if (
      !message ||
      message.deleted ||
      message.chat_id !== route.chatId ||
      (expected !== null && actualConversation !== expected)
    ) {
      throw new DeliveryError("permanent", "reply_target_not_authorized");
    }
    return Boolean(message.thread_id);
  }
  private async documentContent(delivery: Delivery, path: string): Promise<string> {
    if (!delivery.replyTo || !delivery.conversation || delivery.source.kind !== "agent")
      throw new DeliveryError("permanent", "document_topic_required");
    let key = this.store.documentFileKey(delivery.id);
    if (!key) {
      const filename = basename(path);
      // Supply a filename on the multipart file part without reopening a mutable workspace path.
      const file = Object.assign(Readable.from([this.store.documentData(delivery.id)]), {
        path: filename,
      });
      const result = await this.client.request<{ code?: number; data?: { file_key?: string } }>({
        method: "POST",
        url: "/open-apis/im/v1/files",
        headers: { "Content-Type": "multipart/form-data" },
        data: {
          file_type: filename.toLowerCase().endsWith(".docx")
            ? "doc"
            : filename.toLowerCase().endsWith(".xlsx")
              ? "xls"
              : filename.toLowerCase().endsWith(".pdf")
                ? "pdf"
                : "stream",
          file_name: filename,
          file,
        },
        timeout: 90_000,
      });
      if (result.code !== 0) throw apiFailure(result.code);
      key = result.data?.file_key;
      if (!key) throw new DeliveryError("retry", "feishu_upload_key_missing");
      this.store.setDocumentFileKey(delivery.id, key);
    }
    return JSON.stringify({ file_key: key });
  }
  private checkOutput(delivery: Delivery): void {
    if (
      delivery.routeId.startsWith("automatic-") &&
      !this.config.routes.some((r) => r.id === delivery.routeId)
    )
      throw new DeliveryError("superseded", "group_disabled");
    if (delivery.source.kind !== "agent") return;
    const reason = this.store.outputFence(
      delivery.routeId,
      delivery.conversation,
      delivery.replyTo,
      delivery.source.agent.agentId,
      delivery.proactiveEpoch ?? 0,
    );
    if (reason) throw new DeliveryError("superseded", reason);
  }
  send(route: Route, delivery: Delivery, uuid: string) {
    return this.output.run(delivery, () => this.sendCurrent(route, delivery, uuid));
  }
  private async replaceProgress(delivery: Delivery, card: string, content: string) {
    this.checkOutput(delivery);
    try {
      const patch = await this.client.im.v1.message.patch({
        path: { message_id: card },
        data: { content },
      });
      if (patch.code !== 0) throw sendFailure(patch.code, patch.msg, "interactive", true);
    } catch (error) {
      if (
        axios.isAxiosError(error) &&
        error.response?.status === 400 &&
        !error.response.data?.data?.message_id
      ) {
        const { code, msg } = error.response.data ?? {};
        if (typeof code === "number" && code !== 0)
          throw sendFailure(code, msg, "interactive", true);
      }
      throw error;
    }
  }
  private async sendCurrent(route: Route, delivery: Delivery, uuid: string) {
    let resultFormat: string | undefined;
    let validating = false;
    try {
      if (delivery.source.kind === "legacy")
        throw new DeliveryError("permanent", "legacy_source_unverified");
      this.checkOutput(delivery);
      let inThread = false;
      if (delivery.replyTo) {
        validating = true;
        inThread = await this.validateReply(route, delivery.replyTo, delivery.conversation);
        validating = false;
        this.checkOutput(delivery);
      }
      const result =
        delivery.id.startsWith("result:") &&
        delivery.replyTo &&
        delivery.source.kind === "agent" &&
        !delivery.documentPath &&
        !delivery.mentions.length
          ? resultMessage(delivery, delivery.source, route)
          : undefined;
      const data = delivery.commandCard
        ? { msg_type: "interactive", content: delivery.commandCard, uuid }
        : delivery.id.startsWith("command:") &&
            delivery.resultFormat === "post" &&
            !/<\s*at\b/i.test(delivery.text)
          ? {
              msg_type: "post",
              content: JSON.stringify({
                zh_cn: { content: [[{ tag: "md", text: delivery.text }]] },
              }),
              uuid,
            }
          : delivery.id.startsWith("directory:") && delivery.choiceLabels && delivery.replyTo
            ? {
                msg_type: "interactive",
                content: choiceCard(delivery.replyTo, delivery.choiceLabels, delivery.text),
                uuid,
              }
            : result
              ? { ...result, uuid }
              : delivery.documentPath !== undefined
                ? {
                    msg_type: "file",
                    content: await this.documentContent(delivery, delivery.documentPath),
                    uuid,
                  }
                : delivery.id.startsWith("progress:")
                  ? {
                      msg_type: "interactive",
                      content:
                        delivery.approval && delivery.replyTo
                          ? approvalContent(delivery.replyTo, delivery.approval)
                          : progressCard(delivery.text),
                      uuid,
                    }
                  : delivery.id.startsWith("command:") ||
                      delivery.id.startsWith("group-info:") ||
                      delivery.id.startsWith("directory:") ||
                      (route.reviewers && !delivery.id.startsWith("result:"))
                    ? {
                        msg_type: "text",
                        content: reviewContent(delivery.text, delivery.mentions),
                        uuid,
                      }
                    : {
                        msg_type: "interactive",
                        content: messageContent(
                          delivery.text,
                          delivery.mentions,
                          delivery.source,
                          Boolean(delivery.replyTo),
                          undefined,
                          this.config.englishStatus,
                        ),
                        uuid,
                      };
      if (delivery.documentPath !== undefined) this.checkOutput(delivery);
      resultFormat =
        result?.msg_type ?? (delivery.id.startsWith("command:") ? data.msg_type : undefined);
      if (delivery.resultFormat === "interactive" && !delivery.progressCardId)
        throw new DeliveryError("permanent", "progress_card_missing");
      if (delivery.progressCardId && resultFormat === "interactive") {
        // No new progress edit starts once the result is queued. Drain the last
        // frame before replacing this specific request's receipt with the answer.
        const card = delivery.progressCardId;
        if (!/^om_[A-Za-z0-9_-]+$/.test(card))
          throw new DeliveryError("permanent", "invalid_progress_card");
        await this.progressEdits.get(card)?.catch(() => {});
        const summary = showProgressDetails(this.config, route) && delivery.progressSummary;
        if (summary && !delivery.choiceLabels) {
          const folded = messageContent(
            delivery.text,
            [],
            delivery.source,
            true,
            summary,
            this.config.englishStatus,
          );
          if (Buffer.byteLength(folded) < 28_000) {
            try {
              await this.replaceProgress(delivery, card, folded);
              return card;
            } catch (error) {
              // Only a definite format rejection permits retrying without the optional panel.
              if (
                !(error instanceof DeliveryError) ||
                error.fallback !== "post" ||
                error.safeCode === "progress_card_closed" ||
                delivery.writeUnconfirmed
              )
                throw error;
            }
          }
        }
        await this.replaceProgress(delivery, card, data.content);
        return card;
      }
      const response = delivery.replyTo
        ? await this.client.im.v1.message.reply({
            path: { message_id: delivery.replyTo },
            data: {
              ...data,
              reply_in_thread:
                route.chatType === "group"
                  ? delivery.conversation !== GROUP_CHAT
                  : this.store.privateThread(route.id, delivery.conversation, inThread),
            },
          })
        : await this.client.im.v1.message.create({
            params: { receive_id_type: "chat_id" },
            data: { ...data, receive_id: route.chatId },
          });
      if (response.code !== 0)
        throw sendFailure(
          response.code,
          response.msg,
          response.data?.message_id ? undefined : resultFormat,
        );
      if (!response.data?.message_id || response.data.chat_id !== route.chatId) {
        throw new DeliveryError("ambiguous", "feishu_response_identity_missing");
      }
      return response.data.thread_id
        ? { messageId: response.data.message_id, threadId: response.data.thread_id }
        : response.data.message_id;
    } catch (error) {
      if (error instanceof DeliveryError) {
        if (validating && error.category === "ambiguous")
          throw new DeliveryError("retry", error.safeCode);
        throw error;
      }
      if (axios.isAxiosError(error)) {
        const code: unknown = error.response?.data?.code;
        if (typeof code === "number" && code !== 0) {
          const rejected = error.response?.status === 400 && !error.response.data?.data?.message_id;
          throw sendFailure(
            code,
            error.response?.data?.msg,
            rejected ? resultFormat : undefined,
            Boolean(delivery.progressCardId),
          );
        }
        if (error.response?.status === 429) throw new DeliveryError("retry", "feishu_rate_limited");
        if (error.response && error.response.status >= 400 && error.response.status < 500)
          throw new DeliveryError("permanent", `feishu_http_${error.response.status}`);
      }
      // HTTP/network errors can follow successful delivery. Same UUID only, within the documented hour.
      throw new DeliveryError(validating ? "retry" : "ambiguous", "feishu_transport_unconfirmed");
    }
  }
}
