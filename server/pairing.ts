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

export async function verifyOwner(
  source: DirectMessageSource,
  showCode: (code: string) => void,
  signal: AbortSignal,
) {
  const code = "paseo-" + randomBytes(10).toString("hex");
  let close: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<DirectChat>((resolve, reject) => {
      signal.throwIfAborted();
      cancel = () => reject(new Error("pairing_cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => reject(new Error("pairing_timeout")), 300000);
      close = source.listen(
        () => showCode(code),
        (chat, text) => {
          if (
            text === code &&
            chat.channel === source.channel &&
            chat.accountId === source.accountId &&
            chat.chatId &&
            chat.userId
          )
            resolve(chat);
        },
        () => reject(new Error("channel_connection_failed")),
      );
    });
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
    close?.();
  }
}
