import { test } from "node:test";
import assert from "node:assert/strict";
import { agentPrompt, normalizeEvent, privateMessageParts } from "../server/inbound.js";
import { messageContent } from "../server/feishu.js";
import { config, event, type InboundFixture } from "./helpers.js";
const cfg = config("/unused");
test("private messages without mentions or replies are accepted for the configured default Agent", () => {
  const privateConfig = config("/unused"),
    input = event();
  privateConfig.routes[0]!.chatType = "p2p";
  input.message.chat_type = "p2p";
  input.message.mentions = [];
  input.message.content = JSON.stringify({ text: "你好" });
  const accepted = normalizeEvent(input, privateConfig, "ou_self")!;
  assert.equal(accepted.incoming.text, "你好");
  const prompt = agentPrompt(accepted.incoming, "inquiry");
  assert.match(prompt, /Bridge posts your final response/);
  assert.match(prompt, /Do not send the same answer/);
  assert.match(prompt, /skip the final check for quick read-only answers/);
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)!), {
    routeId: accepted.route.id,
    messageId: input.message.message_id,
    senderType: "user",
    senderId: input.sender.sender_id.open_id,
    text: "你好",
  });
  const task = agentPrompt({ ...accepted.incoming, text: '改成 "只测试"\n不发布' }, "task");
  assert.equal(JSON.parse(task.split("\n").at(-1)!).text, '改成 "只测试"\n不发布');
  assert.doesNotMatch(task, /skip the final check/);
  assert.match(task, /before external actions/);
  assert.match(task, /Wait for the owner in Paseo/);
  assert.equal(accepted.incoming.conversation, input.message.message_id);
  assert.deepEqual(accepted.route.agent, { kind: "existing", agentId: "agent-a" });
});

function privateInput(type: string, content: string) {
  const privateConfig = config("/unused"),
    input = event();
  privateConfig.routes[0]!.chatType = "p2p";
  Object.assign(input.message, { chat_type: "p2p", message_type: type, content, mentions: [] });
  return { privateConfig, input };
}

test("only an unquoted human DM can continue the open private topic", () => {
  const { privateConfig, input } = privateInput("text", JSON.stringify({ text: "先别发" }));
  const read = (fields: object) =>
    normalizeEvent(
      { ...input, message: { ...input.message, ...fields } },
      privateConfig,
      "ou_self",
    );
  assert.equal(read({})?.standalonePrivate, true);
  assert.equal(read({ parent_id: "om_other" })?.standalonePrivate, false);
  assert.equal(read({ parent_id: "om_other" })?.incoming.conversation, "om_other");
  input.sender = { ...input.sender, sender_type: "bot", sender_id: { open_id: "ou_partner" } };
  assert.equal(read({})?.standalonePrivate, false);
});

test("private images and merge-forward sentinels require the listed human and existing-agent DM", () => {
  for (const [type, content, kind] of [
    ["image", JSON.stringify({ image_key: "img_v3_123" }), "images"],
    ["post", JSON.stringify({ content: [[{ tag: "img", image_key: "img_v3_123" }]] }), "images"],
    ["merge_forward", "Merged and Forwarded Message", "merge_forward"],
  ] as const) {
    const { privateConfig, input } = privateInput(type, content);
    const read = () => normalizeEvent(input, privateConfig, "ou_self")?.incoming;
    assert.equal(read()?.mediaKind, kind);
    input.sender.sender_id.open_id = "ou_unknown";
    assert.equal(read(), undefined);
    input.sender.sender_id.open_id = "ou_partner";
    input.sender.sender_type = "bot";
    assert.equal(read(), undefined);
    input.sender = event().sender;
    privateConfig.routes[0]!.agent = {
      kind: "per-thread",
      provider: "provider",
      cwd: "/tmp",
      modeId: "mode",
    };
    assert.equal(read(), undefined);
    const group = event();
    Object.assign(group.message, { message_type: type, content });
    assert.equal(normalizeEvent(group, cfg, "ou_self"), undefined);
  }
});

test("private rich posts keep a single locale, readable text and image positions in source order", () => {
  const post = {
    en_us: { title: "English copy", content: [] },
    zh_cn: {
      title: "图文",
      content: [
        [
          { tag: "text", text: "第一张" },
          { tag: "img", image_key: "img_1" },
          { tag: "a", text: "参考", href: "https://example.com" },
        ],
        [
          { tag: "unknown" },
          { tag: "code_block", text: "第二张" },
          { tag: "img", image_key: "img_2" },
          { tag: "at", user_id: "@_user_1" },
        ],
      ],
    },
  };
  assert.deepEqual(privateMessageParts("post", post), {
    text: "图文\n第一张 [图片] 参考 https://example.com\n第二张 [图片] @_user_1",
    imageKeys: ["img_1", "img_2"],
  });
  const { privateConfig, input } = privateInput("post", JSON.stringify(post));
  input.message.mentions = event().message.mentions;
  const incoming = normalizeEvent(input, privateConfig, "ou_self")?.incoming;
  assert.equal(incoming?.mediaKind, "images");
  assert.equal(incoming?.text, "图文\n第一张 [图片] 参考 https://example.com\n第二张 [图片]");
});

test("plain-text image lookalikes are not fetched and unrecognized nodes do not discard neighboring text", () => {
  const literal = '<img image_key="img_x">[图片]';
  const { privateConfig, input } = privateInput(
    "post",
    JSON.stringify({
      content: [
        [
          { tag: "text", text: literal },
          { tag: "unknown", image_key: "img_x" },
        ],
        [{ tag: "text", text: "末行" }],
      ],
    }),
  );
  const incoming = normalizeEvent(input, privateConfig, "ou_self")?.incoming;
  assert.equal(incoming?.text, `${literal}\n末行`);
  assert.equal(incoming?.mediaKind, undefined);
  assert.equal(privateMessageParts("image", { image_key: "../../invalid" }), undefined);
  assert.deepEqual(privateMessageParts("text", { text: literal }), {
    text: literal,
    imageKeys: [],
  });
  assert.deepEqual(privateMessageParts("post", { content: [[{ tag: "img" }]] }), {
    text: "[图片不可用]",
    imageKeys: [],
    hasUnavailableImage: true,
  });
  assert.deepEqual(
    privateMessageParts("post", { content: [[{ tag: "text", text: "[图片不可用]" }]] }),
    {
      text: "[图片不可用]",
      imageKeys: [],
    },
  );
});

test("only configured app, receiving tenant, chat and human identity are accepted", () => {
  const accepted = normalizeEvent(event(), cfg, "ou_self")!;
  assert.equal(accepted.incoming.text, "Please inspect");
  for (const mutate of [
    (e: InboundFixture) => {
      e.app_id = "wrong";
    },
    (e: InboundFixture) => {
      e.tenant_key = "wrong";
    },
    (e: InboundFixture) => {
      e.sender.tenant_key = "external";
    },
    (e: InboundFixture) => {
      e.sender.sender_id.open_id = "ou_unknown";
    },
    (e: InboundFixture) => {
      e.message.chat_id = "oc_other";
    },
    (e: InboundFixture) => {
      e.message.mentions = [];
    },
    (e: InboundFixture) => {
      e.message.message_type = "file";
    },
    (e: InboundFixture) => {
      e.message.content = "{invalid";
    },
  ]) {
    const input = event();
    mutate(input);
    assert.equal(normalizeEvent(input, cfg, "ou_self"), undefined);
  }
  const noHeader = { ...event(), tenant_key: undefined };
  assert.equal(normalizeEvent(noHeader, cfg, "ou_self"), undefined);
});

test("bot identity is explicitly allowed; self and impersonating display names are rejected", () => {
  const input = event();
  input.sender.sender_type = "bot";
  input.sender.sender_id.open_id = "ou_partner";
  assert.equal(normalizeEvent(input, cfg, "ou_self")?.incoming.senderType, "bot");
  input.sender.sender_id.open_id = "ou_self";
  assert.equal(normalizeEvent(input, cfg, "ou_self"), undefined);
  input.sender.sender_id.open_id = "ou_partner";
  input.message.mentions[0]!.id.open_id = "ou_impostor";
  assert.equal(normalizeEvent(input, cfg, "ou_self"), undefined);
});

test("root and reply share the same conversation without using thread IDs as message IDs", () => {
  const root = normalizeEvent(event(), cfg, "ou_self")!;
  const input = {
    ...event(),
    message: {
      ...event().message,
      message_id: "om_reply",
      root_id: "om_request",
      thread_id: "omt_thread",
    },
  };
  const reply = normalizeEvent(input, cfg, "ou_self")!;
  assert.equal(reply.incoming.conversation, root.incoming.conversation);
  assert.equal(reply.incoming.messageId, "om_reply");
});

test("model-authored mention markup remains plain text; only trusted mention IDs are structured", () => {
  const text = '<at user_id="all">everyone</at>';
  const content = JSON.parse(messageContent(text, ["ou_owner"], { kind: "bridge" }));
  assert.equal(content.body.elements[0].text.content, "Bridge 状态通知");
  assert.deepEqual(content.body.elements[1].text, {
    tag: "lark_md",
    content: "<at id=ou_owner></at>",
  });
  assert.deepEqual(content.body.elements[2].text, { tag: "plain_text", content: text });
  assert.throws(() => messageContent("hello", ["all"], { kind: "bridge" }), /invalid_mention/);
  assert.throws(
    () => messageContent("hello", ['ou_x" injected'], { kind: "bridge" }),
    /invalid_mention/,
  );
});

test("unmentioned replies require one recognized conversation in this group and a human sender", () => {
  const raw = event();
  raw.message.mentions = [];
  const resolve = (route: string, ref: string) =>
    route === "team"
      ? ({ om_a: "om_a", om_b: "om_b", omt_a: "om_a" } as Record<string, string>)[ref]
      : undefined;
  const reply = (fields: object) =>
    normalizeEvent({ ...raw, message: { ...raw.message, ...fields } }, cfg, "ou_self", resolve);
  assert.equal(reply({ root_id: "om_a", thread_id: "omt_a" })?.incoming.conversation, "om_a");
  assert.equal(reply({ parent_id: "om_a" })?.incoming.conversation, "om_a");
  assert.equal(reply({ thread_id: "omt_a" })?.incoming.conversation, "om_a");
  assert.equal(reply({ root_id: "om_a", thread_id: "omt_unknown" })?.incoming.conversation, "om_a");
  assert.equal(reply({ root_id: "om_a", parent_id: "om_b" }), undefined);
  assert.equal(reply({ thread_id: "omt_unknown" }), undefined);
  assert.equal(reply({ parent_id: "om_unknown" }), undefined);
  assert.equal(reply({ chat_id: "oc_another", root_id: "om_a" }), undefined);
  raw.sender.sender_type = "bot";
  raw.sender.sender_id.open_id = "ou_partner";
  assert.equal(reply({ root_id: "om_a" }), undefined);
});

test("bot posts accept one localized Markdown body and code without trusting inline mentions", () => {
  const raw = event();
  raw.sender.sender_type = "app";
  raw.sender.sender_id.open_id = "ou_partner";
  raw.message.message_type = "post";
  const body = {
    content: [
      [
        { tag: "at", user_id: "@_user_1" },
        { tag: "md", text: "**结论**" },
      ],
      [{ tag: "code_block", text: "select 1" }],
    ],
  };
  for (const content of [
    body,
    { en_us: { content: [[{ tag: "text", text: "ignored" }]] }, zh_cn: body },
    { en_us: body },
  ]) {
    raw.message.content = JSON.stringify(content);
    assert.equal(normalizeEvent(raw, cfg, "ou_self")?.incoming.text, "**结论**\nselect 1");
  }
  raw.message.mentions = [];
  raw.message.content = JSON.stringify({
    content: [[{ tag: "md", text: '<at user_id="ou_self"></at> 继续' }]],
  });
  assert.equal(normalizeEvent(raw, cfg, "ou_self"), undefined);
});

test("unsupported group input is diagnosed after authorization without logging the body", () => {
  const raw = event(),
    diagnostics: unknown[] = [];
  raw.message.message_type = "post";
  raw.message.content = JSON.stringify({
    content: [
      [
        { tag: "text", text: "partial" },
        { tag: "img", image_key: "private" },
      ],
    ],
  });
  const read = () =>
    normalizeEvent(raw, cfg, "ou_self", undefined, (info) => diagnostics.push(info));
  assert.equal(read(), undefined);
  raw.sender.sender_id.open_id = "ou_unknown";
  assert.equal(read(), undefined);
  assert.deepEqual(diagnostics, [
    {
      route: "team",
      messageId: "om_request",
      type: "post",
      reason: "unsupported_or_empty_content",
    },
  ]);
});

test("authorized humans can keep replying without @ to known tasks, including screenshots and files", () => {
  const c = config("/unused"),
    route = c.routes[0]!;
  route.reviewers = { peer: "ou_partner" };
  route.tasks = { modeId: "auto", provider: "codex", projects: [] };
  const raw = event();
  raw.message.mentions = [];
  const read = (type: string, body: object) =>
    normalizeEvent(
      {
        ...raw,
        message: {
          ...raw.message,
          parent_id: "om_old",
          message_type: type,
          content: JSON.stringify(body),
        },
      },
      c,
      "ou_self",
      () => "om_task",
    )?.incoming;
  assert.equal(read("text", { text: "还有一个问题" })?.conversation, "om_task");
  assert.equal(read("image", { image_key: "img_x" })?.mediaKind, "images");
  assert.equal(
    read("post", {
      content: [
        [
          { tag: "text", text: "帮我看看" },
          { tag: "img", image_key: "img_k" },
        ],
      ],
    })?.text,
    "帮我看看 [图片]",
  );
  assert.equal(read("file", { file_name: "sample.yaml", file_key: "file_x" })?.mediaKind, "file");
  raw.sender.sender_type = "app";
  raw.sender.sender_id.open_id = "ou_partner";
  assert.equal(read("text", { text: "没有等待的机器人回复" }), undefined);
  assert.equal(read("image", { image_key: "img_x" }), undefined);
});

test("private thread replies require a unique topic and cannot fall back to default", () => {
  const { privateConfig, input } = privateInput("text", JSON.stringify({ text: "continue" }));
  const read = (extra: object) =>
    normalizeEvent(
      { ...input, message: { ...input.message, ...extra } },
      privateConfig,
      "ou_self",
      (_r, id) => ({ omt_a: "om_a", om_result: "om_a", om_other: "om_b" })[id],
    );
  assert.equal(read({ thread_id: "omt_a" })?.incoming.conversation, "om_a");
  assert.equal(read({ thread_id: "omt_unknown" }), undefined);
  assert.equal(
    read({ parent_id: "om_result", thread_id: "omt_a", root_id: "om_other" }),
    undefined,
  );
});
