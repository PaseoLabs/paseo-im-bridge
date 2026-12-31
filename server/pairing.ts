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

  constructor(
    private source: DirectMessageSource,
    private notify: (v: Verification) => void = () => {},
  ) {}
  start() {
    const source = this.source;
    const notify = () => this.notify(this);
    this.expire(30_000, notify);
    try {
      this.close = source.listen(
        () => {
          if (!this.active || this.ready) return;
          this.ready = true;
          // Publishers may need an administrator to approve the app first.
          this.expire(30 * 60_000, notify);
          notify();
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
          notify();
        },
        () => this.fail(notify),
      );
      if (!this.active) this.close();
    } catch {
      this.fail(notify);
    }
  }
  private expire(ms: number, notify: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(notify), ms);
    this.timer.unref();
  }
  private fail(notify: () => void) {
    if (!this.active) return;
    this.failed = true;
    this.stop();
    notify();
  }
  issue() {
    if (!this.active || !this.ready) throw new Error("connection_not_ready");
    this.code = "paseo-" + randomBytes(10).toString("hex");
    const code = this.code;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.code = undefined;
      this.expire(30 * 60_000, () => this.notify(this));
      this.notify(this);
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

export async function verifyOwner(
  source: DirectMessageSource,
  showCode: (code: string) => void,
  signal: AbortSignal,
  waitForPublication?: () => Promise<void>,
) {
  let verification: Verification | undefined;
  let cancel: (() => void) | undefined;
  let issued = false;
  try {
    return await new Promise<DirectChat>((resolve, reject) => {
      signal.throwIfAborted();
      cancel = () => reject(new Error("pairing_cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
      verification = new Verification(source, (v) => {
        if (v.owner) return resolve(v.owner);
        if (v.failed) return reject(new Error("channel_connection_failed"));
        if (issued) return reject(new Error("pairing_timeout"));
        issued = true;
        const issue = () => showCode(v.issue());
        if (waitForPublication) void waitForPublication().then(issue).catch(reject);
        else issue();
      });
      verification.start();
    });
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    verification?.stop();
  }
}
