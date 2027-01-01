import { randomBytes } from "node:crypto";

// IDs are local to the service and bot account. Only adapters identify human DMs.
export type DirectChat = {
  channel: string;
  accountId: string;
  tenantId: string | null;
  chatId: string;
  userId: string;
};

export interface DirectMessageSource {
  channel: string;
  accountId: string;
  listen(
    ready: () => void,
    receive: (chat: DirectChat, text: string) => void,
    fail: () => void,
  ): () => void;
}

export class Verification {
  private close?: () => void;
  private timer?: NodeJS.Timeout;
  private active = true;
  private code: string | undefined;
  ready = false;
  owner?: DirectChat;
  failed = false;

  constructor(private readonly source: DirectMessageSource) {}
  start() {
    const source = this.source;
    this.expire(30_000);
    try {
      this.close = source.listen(
        () => {
          if (!this.active || this.ready) return;
          this.ready = true;
          this.issue();
        },
        (chat, text) => {
          if (
            !this.active ||
            !this.code ||
            text !== this.code ||
            chat.channel !== source.channel ||
            chat.accountId !== source.accountId ||
            !chat.chatId ||
            !chat.userId
          )
            return;
          this.owner = chat;
          this.stop();
        },
        () => this.fail(),
      );
      if (!this.active) this.close();
    } catch {
      this.fail();
    }
  }
  private expire(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(), ms);
    this.timer.unref();
  }
  private fail() {
    if (!this.active) return;
    this.failed = true;
    this.stop();
  }
  issue() {
    if (!this.active || !this.ready) throw new Error("connection_not_ready");
    this.code = "paseo-" + randomBytes(10).toString("hex");
    const code = this.code;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.code = undefined;
      this.expire(30 * 60_000);
    }, 300_000);
    this.timer.unref();
    return code;
  }
  current() {
    return this.code;
  }
  stop() {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    this.code = undefined;
    this.close?.();
  }
}
