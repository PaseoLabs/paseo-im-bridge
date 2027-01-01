import { Readable } from "node:stream";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Feishu } from "../server/feishu.js";
import { DeliveryError } from "../server/worker.js";
import type { Delivery, Job } from "../server/store.js";
import { config, identity } from "./helpers.js";
const delivery: Delivery = {
  id: "delivery",
  routeId: "team",
  conversation: "om_root",
  replyTo: "om_reply",
  text: "hello",
  mentions: [],
  state: "queued",
  attempts: 0,
  createdAt: 0,
  nextAt: 0,
  messageId: null,
  source: { kind: "agent", agent: identity() },
};
const emptyStore: ConstructorParameters<typeof Feishu>[3] = {
  conversationForMessage: () => undefined,
  replyOrigin: () => undefined,
  privateThread: () => false,
  outputFence: () => undefined,
  documentFileKey: () => undefined,
  documentData: () => {
    throw Error("no_document");
  },
  setDocumentFileKey: () => {
    throw Error("no_document");
  },
};

test("Word upload carries exact bytes and filename; a retry reuses the upload and reply UUID", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!,
    bytes = Buffer.from([0x50, 0x4b, 0, 0xff, 0x82]);
  const filename = "设计方案.docx";
  let fileKey: string | undefined,
    failures = 1,
    uploads = 0;
  let stale = false;
  const attempts: unknown[] = [];
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    outputFence: () => (stale ? "newer_topic_input" : undefined),
    documentData: () => bytes,
    documentFileKey: () => fileKey,
    setDocumentFileKey: (_id, value) => {
      fileKey = value;
    },
  });
  // Exercise the installed SDK, Axios serialization, and a real multipart parser without Feishu credentials.
  const server = createServer(async (req, res) => {
    try {
      let data: unknown;
      if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ code: 0, tenant_access_token: "test", expire: 7200 }));
        return;
      } else if (
        req.method === "GET" &&
        req.url?.startsWith("/open-apis/im/v1/messages/om_reply")
      ) {
        data = {
          items: [
            { message_id: "om_reply", root_id: "om_root", chat_id: route.chatId, deleted: false },
          ],
        };
      } else if (req.url === "/open-apis/im/v1/files") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const parts = await new Response(Buffer.concat(chunks), {
          headers: { "content-type": req.headers["content-type"]! },
        }).formData();
        const file = parts.get("file") as File;
        assert.equal(parts.get("file_type"), "doc");
        assert.equal(parts.get("file_name"), filename);
        assert.equal(file.name, filename);
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
        uploads++;
        data = { file_key: "file_word" };
      } else if (req.url === "/open-apis/im/v1/messages/om_reply/reply") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        attempts.push(JSON.parse(Buffer.concat(chunks).toString()));
        if (failures-- > 0) {
          res.writeHead(429);
          res.end();
          return;
        }
        data = { message_id: "om_file", chat_id: route.chatId };
      } else throw Error("unexpected request");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ code: 0, data }));
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const local = `http://127.0.0.1:${addr.port}`;
  transport["http"].interceptors.request.use((request) => {
    const url = new URL(request.url!);
    request.url = local + url.pathname + url.search;
    request.proxy = false;
    return request;
  });
  const fileDelivery = { ...delivery, documentPath: "docs/" + filename };
  await assert.rejects(
    transport.send(route, fileDelivery, "word-uuid"),
    (err) => err instanceof DeliveryError && err.category === "retry",
  );
  assert.equal(await transport.send(route, fileDelivery, "word-uuid"), "om_file");
  assert.equal(uploads, 1);
  assert.deepEqual(
    attempts,
    Array(2).fill({
      msg_type: "file",
      content: '{"file_key":"file_word"}',
      uuid: "word-uuid",
      reply_in_thread: true,
    }),
  );
  // The SDK has already been called, but the final HTTP request has not left the process.
  transport["http"].interceptors.request.use((request) => {
    if (
      request.method === "post" &&
      (request.url?.endsWith("/reply") || request.url?.endsWith("/im/v1/messages"))
    )
      stale = true;
    return request;
  });
  await assert.rejects(
    transport.send(route, fileDelivery, "stale-uuid"),
    (err) => err instanceof DeliveryError && err.category === "superseded",
  );
  assert.equal(attempts.length, 2);
  stale = false;
  await assert.rejects(
    transport.send(route, { ...delivery, conversation: null, replyTo: null }, "proactive-uuid"),
    (err) => err instanceof DeliveryError && err.category === "superseded",
  );
});

test("correction during reply lookup or Word upload prevents message submission", async (t) => {
  for (const phase of ["lookup", "upload"]) {
    let stale = false;
    const cfg = config("/unused"),
      transport = new Feishu(cfg, "unused", () => {}, {
        ...emptyStore,
        outputFence: () => (stale ? "newer_topic_input" : undefined),
        documentData: () => Buffer.from("fixture"),
        setDocumentFileKey: () => {},
      });
    t.mock.method(transport, "validateReply", async () => {
      if (phase === "lookup") stale = true;
    });
    const upload = t.mock.method(transport.client, "request", async () => {
      stale = true;
      return { code: 0, data: { file_key: "file_1" } };
    });
    const reply = t.mock.method(transport.client.im.v1.message, "reply", async () => {
      throw Error("stale_reply");
    });
    const create = t.mock.method(transport.client.im.v1.message, "create", async () => {
      throw Error("stale_create");
    });
    await assert.rejects(
      transport.send(cfg.routes[0]!, { ...delivery, documentPath: "report.docx" }, "uuid"),
      (err) => err instanceof DeliveryError && err.category === "superseded",
    );
    assert.equal(upload.mock.callCount(), phase === "lookup" ? 0 : 1);
    assert.equal(reply.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  }
});

test("reply lookup rate limit is retryable and never falls back to another target", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  let sends = 0;
  t.mock.method(transport.client.im.v1.message, "get", async () => ({ code: 230020 }));
  t.mock.method(transport.client.im.v1.message, "reply", async () => {
    sends++;
    throw new Error("unexpected_send");
  });
  await assert.rejects(
    transport.send(cfg.routes[0]!, delivery, "uuid"),
    (error) => error instanceof DeliveryError && error.category === "retry",
  );
  assert.equal(sends, 0);
});

test("cross-chat and cross-thread reply targets are permanently rejected", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const response = {
    code: 0,
    data: {
      items: [{ message_id: "om_reply", chat_id: "oc_other", root_id: "om_root", deleted: false }],
    },
  };
  t.mock.method(transport.client.im.v1.message, "get", async () => response);
  await assert.rejects(
    transport.send(cfg.routes[0]!, delivery, "uuid"),
    (error) => error instanceof DeliveryError && error.safeCode === "reply_target_not_authorized",
  );
  response.data.items[0]!.chat_id = "oc_team";
  response.data.items[0]!.root_id = "om_another_root";
  await assert.rejects(
    transport.send(cfg.routes[0]!, delivery, "uuid"),
    (error) => error instanceof DeliveryError && error.safeCode === "reply_target_not_authorized",
  );
});

test("successful HTTP envelope without a message identity remains ambiguous", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  t.mock.method(transport.client.im.v1.message, "create", async () => ({
    code: 0,
    data: { chat_id: "oc_team" },
  }));
  await assert.rejects(
    transport.send(cfg.routes[0]!, { ...delivery, conversation: null, replyTo: null }, "uuid"),
    (error) => error instanceof DeliveryError && error.category === "ambiguous",
  );
});

test("nested replies resolve a known root alias within the route before sending", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, {
      ...emptyStore,
      conversationForMessage: (route, id) =>
        route === "team" && id === "om_previous_reply" ? "om_root" : undefined,
    });
  const message = {
    message_id: "om_reply",
    chat_id: "oc_team",
    root_id: "om_previous_reply",
    deleted: false,
  };
  let sends = 0;
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [message] },
  }));
  t.mock.method(transport.client.im.v1.message, "reply", async (request) => {
    assert.equal(request.path.message_id, "om_reply");
    assert.equal(request.data.msg_type, "interactive");
    assert.equal(JSON.parse(request.data.content).schema, "2.0");
    assert.deepEqual(JSON.parse(request.data.content).body.elements, [
      { tag: "markdown", content: delivery.text },
    ]);
    sends++;
    return { code: 0, data: { message_id: "om_sent", chat_id: "oc_team" } };
  });
  assert.equal(await transport.send(cfg.routes[0]!, delivery, "uuid"), "om_sent");
  for (const root of ["om_unknown", "om_another_root"]) {
    message.root_id = root;
    await assert.rejects(
      transport.send(cfg.routes[0]!, delivery, "uuid"),
      (error) => error instanceof DeliveryError && error.safeCode === "reply_target_not_authorized",
    );
  }
  message.root_id = "om_previous_reply";
  message.deleted = true;
  await assert.rejects(transport.send(cfg.routes[0]!, delivery, "uuid"), DeliveryError);
  message.deleted = false;
  message.chat_id = "oc_other";
  await assert.rejects(transport.send(cfg.routes[0]!, delivery, "uuid"), DeliveryError);
  assert.equal(sends, 1);
});

test("cards keep mention examples literal and show subdued attribution once", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  let posted:
    | { schema: string; body: { elements: Array<{ tag: string; text: Record<string, string> }> } }
    | undefined;
  t.mock.method(
    transport.client.im.v1.message,
    "create",
    async (request: { data: { content: string; msg_type: string } }) => {
      assert.equal(request.data.msg_type, "interactive");
      posted = JSON.parse(request.data.content);
      return { code: 0, data: { message_id: "om_sent", chat_id: "oc_team" } };
    },
  );
  const text = '<at user_id="all">fake sender</at>';
  const agent = {
    ...identity(),
    agentName: "<at id=all></at> Agent",
    workspaceName: "**Workspace**",
  };
  await transport.send(
    cfg.routes[0]!,
    { ...delivery, replyTo: null, conversation: null, text, source: { kind: "agent", agent } },
    "uuid",
  );
  assert.ok(posted);
  assert.equal(posted.schema, "2.0");
  assert.deepEqual(posted.body.elements, [
    {
      tag: "div",
      text: {
        tag: "plain_text",
        content: `${agent.agentName} · ${agent.workspaceName}`,
        text_size: "notation",
        text_color: "grey",
      },
    },
    { tag: "div", text: { tag: "plain_text", content: text } },
  ]);
  for (const value of [agent.agentId, agent.workspaceId, agent.serverId])
    assert.equal(JSON.stringify(posted).includes(value), false);
});

test("private and group answers preserve Markdown in native posts", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const text = [
    "---",
    "",
    "**1. 创建**",
    "",
    "- 选择 Workspace",
    "",
    "```text",
    "创建 Agent",
    "  ↓",
    "等待输入",
    "```",
  ].join("\n");
  const route = cfg.routes[0]!;
  const incoming = { message_id: "om_reply", chat_id: route.chatId, root_id: "om_root" };
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [incoming] },
  }));
  const reply = t.mock.method(transport.client.im.v1.message, "reply", async (request) => {
    const content = JSON.parse(request.data.content);
    if (request.data.msg_type === "post") {
      assert.deepEqual(content.zh_cn.content, [[{ tag: "md", text }]]);
    } else {
      const elements = content.body.elements;
      assert.deepEqual(elements, [{ tag: "markdown", content: text }]);
    }
    return { code: 0, data: { message_id: "om_sent", chat_id: route.chatId } };
  });
  for (const destination of [
    { ...route, chatType: "p2p" as const },
    { ...route, reviewers: {} },
  ])
    await transport.send(destination, { ...delivery, id: "result:om_reply:0", text }, "uuid");
  assert.deepEqual(
    reply.mock.calls.map((c) => c.arguments[0].data.msg_type),
    ["post", "post"],
  );
});

test("review requests use a text event and format only the configured reviewer as a mention", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const route = { ...cfg.routes[0]!, reviewers: { reviewer: "ou_reviewed" } };
  t.mock.method(
    transport.client.im.v1.message,
    "create",
    async (request: { data: { content: string; msg_type: string } }) => {
      assert.equal(request.data.msg_type, "text");
      const content = JSON.parse(request.data.content).text as string;
      assert.equal(
        content,
        '<at user_id="ou_reviewed"></at>\n&lt;at user_id="all"&gt;test&lt;/at&gt;',
      );
      return { code: 0, data: { message_id: "om_sent", chat_id: "oc_team" } };
    },
  );
  assert.equal(
    await transport.send(
      route,
      {
        ...delivery,
        id: "plugin:team:agent:test-key",
        text: '<at user_id="all">test</at>',
        mentions: ["ou_reviewed"],
        replyTo: null,
        conversation: null,
      },
      "uuid",
    ),
    "om_sent",
  );
});

test("a review reply can quote an accepted message whose API root is not locally known", async (t) => {
  const cfg = config("/unused"),
    route = { ...cfg.routes[0]!, reviewers: {} };
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    conversationForMessage: (_route, id) => (id === "om_reply" ? "om_root" : undefined),
  });
  const item = {
    message_id: "om_reply",
    chat_id: route.chatId,
    root_id: "om_unmapped_root",
    deleted: false,
  };
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [item] },
  }));
  await transport.validateReply(route, "om_reply", "om_root");
  item.chat_id = "oc_other";
  await assert.rejects(transport.validateReply(route, "om_reply", "om_root"), DeliveryError);
});

function privateFixture() {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const job: Job = {
    messageId: "om_media",
    conversation: "om_media",
    routeId: route.id,
    senderId: "ou_person",
    senderType: "user",
    mediaKind: "images",
    text: "[图片]",
    state: "queued",
    agentId: null,
    anchor: null,
    error: null,
  };
  const own = {
    message_id: job.messageId,
    chat_id: route.chatId,
    deleted: false,
    msg_type: "image",
    sender: {
      id: job.senderId,
      id_type: "open_id",
      sender_type: "user",
      tenant_key: cfg.feishu.tenantKey,
    },
    body: { content: JSON.stringify({ image_key: "img_1" }) },
  };
  return { route, transport, job, own };
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHTsAAAAASUVORK5CYII=",
  "base64",
);
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

test("authorized private post goes through the real SDK JSON and stream response contracts, without network", async () => {
  const { route, transport, job, own } = privateFixture();
  own.msg_type = "post";
  own.body.content = JSON.stringify({
    title: "Check these",
    content: [
      [
        { tag: "img", image_key: "img_1" },
        { tag: "text", text: "then" },
        { tag: "img", image_key: "img_2" },
      ],
    ],
  });
  const requests: string[] = [];
  transport["http"].defaults.adapter = async (config) => {
    const path = new URL(config.url!).pathname;
    const response = { config, headers: {}, status: 200, statusText: "OK" };
    if (path === "/open-apis/auth/v3/tenant_access_token/internal")
      return { ...response, data: { code: 0, tenant_access_token: "test-only", expire: 7200 } };
    requests.push(path);
    if (path === "/open-apis/im/v1/messages/om_media") {
      assert.equal(config.params.user_id_type, "open_id");
      return { ...response, data: { code: 0, data: { items: [own] } } };
    }
    assert.equal(config.params.type, "image");
    assert.equal(config.responseType, "stream");
    const bytes = path.endsWith("/img_1") ? png : gif;
    return {
      ...response,
      headers: { "content-type": "application/octet-stream" },
      data: Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]),
    };
  };
  const media = await transport.readPrivateMedia(route, job);
  assert.deepEqual(requests, [
    "/open-apis/im/v1/messages/om_media",
    "/open-apis/im/v1/messages/om_media/resources/img_1",
    "/open-apis/im/v1/messages/om_media/resources/img_2",
  ]);
  assert.deepEqual(media, {
    text: "Check these\n[图片] then [图片]",
    images: [
      { data: png.toString("base64"), mimeType: "image/png" },
      { data: gif.toString("base64"), mimeType: "image/gif" },
    ],
  });
});

test("resource reads require a private allowlisted human and proof of an undeleted, matching top-level message", async (t) => {
  const { route, transport, job, own } = privateFixture();
  const get = t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [own] },
  }));
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async () => {
    throw Error("unexpected");
  });
  const denied = (error: unknown) =>
    error instanceof DeliveryError &&
    error.category === "permanent" &&
    error.safeCode === "media_not_authorized";
  await assert.rejects(transport.readPrivateMedia({ ...route, chatType: "group" }, job), denied);
  await assert.rejects(transport.readPrivateMedia(route, { ...job, senderType: "bot" }), denied);
  await assert.rejects(
    transport.readPrivateMedia(route, { ...job, senderId: "ou_stranger" }),
    denied,
  );
  await assert.rejects(transport.readPrivateMedia(route, { ...job, routeId: "other" }), denied);
  await assert.rejects(
    transport.readPrivateMedia(route, { ...job, messageId: "om_a/../../other" }),
    denied,
  );
  assert.equal(get.mock.callCount(), 0);
  for (const change of [
    { message_id: "om_other" },
    { chat_id: "oc_other" },
    { deleted: true },
    { upper_message_id: "om_merge" },
    { sender: { ...own.sender, id: "ou_other" } },
    { sender: { ...own.sender, sender_type: "app" } },
    { sender: { ...own.sender, tenant_key: "other" } },
  ]) {
    get.mock.mockImplementation(async () => ({
      code: 0,
      data: { items: [{ ...own, ...change }] },
    }));
    await assert.rejects(transport.readPrivateMedia(route, job), denied);
  }
  assert.equal(resource.mock.callCount(), 0);
});

test("merged forwards preserve direct child text only; stand-alone and inline child images yield one actionable notice, no resource requests", async (t) => {
  const { route, transport, job, own } = privateFixture();
  const wrap = { ...own, msg_type: "merge_forward" };
  const child = {
    upper_message_id: own.message_id,
    deleted: false,
    msg_type: "text",
    body: { content: '{"text":"first"}' },
  };
  const get = t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: {
      items: [
        wrap,
        child,
        { ...child, msg_type: "image", body: { content: '{"image_key":"img_secret"}' } },
        {
          ...child,
          msg_type: "post",
          body: {
            content: JSON.stringify({
              content: [
                [
                  { tag: "text", text: "second" },
                  { tag: "img", image_key: "img_secret2" },
                ],
              ],
            }),
          },
        },
        { ...child, msg_type: "file", body: { content: '{"file_key":"file_secret"}' } },
        { ...child, deleted: true, body: { content: '{"text":"recalled"}' } },
        {
          ...child,
          upper_message_id: "om_child",
          body: { content: '{"text":"nested or unrelated"}' },
        },
      ],
    },
  }));
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async () => {
    throw Error("unexpected");
  });
  const result = await transport.readPrivateMedia(route, { ...job, mediaKind: "merge_forward" });
  assert.deepEqual(result.images, []);
  assert.match(result.text, /first[\s\S]*second/);
  assert.doesNotMatch(result.text, /recalled|nested|secret/);
  assert.match(result.notice!, /逐条转发/);
  assert.equal(result.text.split("逐条转发").length, 2);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(resource.mock.callCount(), 0);
});

test("historical private image is resolved on its own message ID; an authorized resource failure stays explicit", async (t) => {
  const { route, transport, job, own } = privateFixture();
  const quoteJob = { ...job, conversation: "om_quoted" };
  const quoted = { ...own, message_id: quoteJob.conversation };
  const reply = { ...own, parent_id: quoted.message_id };
  const get = t.mock.method(transport.client.im.v1.message, "get", async (req) => ({
    code: 0,
    data: {
      items: [req.path.message_id === job.messageId ? reply : quoted],
    },
  }));
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async (req) => {
    assert.deepEqual(req, {
      path: { message_id: "om_quoted", file_key: "img_1" },
      params: { type: "image" },
    });
    return { getReadableStream: () => Readable.from([png]) };
  });
  assert.deepEqual(await transport.readOwnPrivateQuote(route, quoteJob), {
    text: "[图片]",
    images: [{ data: png.toString("base64"), mimeType: "image/png" }],
  });
  resource.mock.mockImplementation(async () => {
    throw {
      isAxiosError: true,
      response: { status: 403, data: Readable.from([Buffer.from("private response")]) },
    };
  });
  await assert.rejects(
    transport.readOwnPrivateQuote(route, quoteJob),
    (error) =>
      error instanceof DeliveryError &&
      error.category === "permanent" &&
      error.safeCode === "media_unavailable",
  );
  get.mock.mockImplementation(async () => ({ code: 0, data: { items: [] } }));
  assert.equal(await transport.readOwnPrivateQuote(route, quoteJob), undefined);
  assert.equal(resource.mock.callCount(), 2);
});

test("limits apply before fetching too many images and while streaming; claimed MIME never overrides bytes", async (t) => {
  const { route, transport, job, own } = privateFixture();
  own.msg_type = "post";
  const content = (count: number) =>
    JSON.stringify({
      content: [Array.from({ length: count }, (_, i) => ({ tag: "img", image_key: `img_${i}` }))],
    });
  own.body.content = content(5);
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [own] },
  }));
  let stream = Readable.from([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]);
  let announced = "0";
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async () => ({
    getReadableStream: () => stream,
    headers: { "content-type": "image/png", "content-length": announced },
  }));
  const reject = (code: string) =>
    assert.rejects(
      transport.readPrivateMedia(route, job),
      (error) =>
        error instanceof DeliveryError && error.category === "permanent" && error.safeCode === code,
    );
  await reject("media_limit_exceeded");
  assert.equal(resource.mock.callCount(), 0);
  own.body.content = content(1);
  await reject("media_type_unsupported");
  stream = Readable.from([png]);
  announced = "9000000";
  await reject("media_limit_exceeded");
  assert.equal(stream.destroyed, true);
  announced = "1";
  stream = Readable.from([png, Buffer.alloc(4 * 1024 * 1024)]);
  await reject("media_limit_exceeded");
  assert.equal(stream.destroyed, true);
  own.body.content = content(2);
  resource.mock.mockImplementation(async () => ({
    headers: {},
    getReadableStream: () => Readable.from([png, Buffer.alloc(2 * 1024 * 1024)]),
  }));
  await reject("media_limit_exceeded");
});

test("a merged post with no exposed image key still explains the missing image and preserves its caption", async (t) => {
  const { route, transport, job, own } = privateFixture();
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: {
      items: [
        { ...own, msg_type: "merge_forward" },
        {
          upper_message_id: own.message_id,
          deleted: false,
          msg_type: "post",
          body: {
            content: JSON.stringify({
              content: [[{ tag: "text", text: "caption" }, { tag: "img" }]],
            }),
          },
        },
      ],
    },
  }));
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async () => {
    throw Error("unexpected");
  });
  const result = await transport.readPrivateMedia(route, { ...job, mediaKind: "merge_forward" });
  assert.match(result.text, /caption/);
  assert.match(result.notice!, /逐条转发/);
  assert.equal(resource.mock.callCount(), 0);
});

test("streamed Feishu API errors expose safe retry/permanent codes, not the response or download URL", async (t) => {
  const { route, transport, job, own } = privateFixture();
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [own] },
  }));
  const body = (code: number) =>
    Readable.from([Buffer.from(JSON.stringify({ code, msg: "private signed URL" }))]);
  const resource = t.mock.method(transport.client.im.v1.messageResource, "get", async () => ({
    headers: { "content-type": "application/json" },
    getReadableStream: () => body(230020),
  }));
  await assert.rejects(
    transport.readPrivateMedia(route, job),
    (error) =>
      error instanceof DeliveryError &&
      error.category === "retry" &&
      error.safeCode === "media_fetch_retry" &&
      !error.message.includes("private"),
  );
  const errorStream = body(234043);
  resource.mock.mockImplementation(async () => {
    throw { isAxiosError: true, response: { status: 400, data: errorStream } };
  });
  await assert.rejects(
    transport.readPrivateMedia(route, job),
    (error) =>
      error instanceof DeliveryError &&
      error.category === "permanent" &&
      error.safeCode === "media_unavailable" &&
      !error.message.includes("private"),
  );
  assert.equal(errorStream.destroyed, true);
});

test("SDK sends a temporary progress card and edits only the receipt; reactions use the input ID", async () => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  route.reviewers = {};
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const calls: { method: string; path: string; data: any }[] = [];
  // Replace only network transport; exercise the installed SDK's payload and path serialization.
  transport["http"].defaults.adapter = async (request) => {
    const path = new URL(request.url!).pathname;
    const data = path.includes("tenant_access_token")
      ? { code: 0, tenant_access_token: "test", expire: 7200 }
      : {
          code: 0,
          data: {
            items: [
              { message_id: "om_reply", root_id: "om_root", chat_id: route.chatId, deleted: false },
            ],
            message_id: "om_card",
            chat_id: route.chatId,
            reaction_id: "rid_1",
          },
        };
    if (path.includes("/im/v1/"))
      calls.push({ method: request.method!, path, data: request.data && JSON.parse(request.data) });
    return { data, status: 200, statusText: "OK", headers: {}, config: request };
  };
  const card = {
    ...delivery,
    text: "**正在思考…**",
    id: "progress:live:om_reply",
    source: { kind: "bridge" as const },
  };
  assert.equal(await transport.send(route, card, "progress-uuid"), "om_card");
  const rid = await transport.react("om_reply", "OnIt");
  await transport.updateProgress("om_card", "waiting <at id=all></at>");
  await transport.removeReaction("om_reply", rid);
  assert.deepEqual(
    calls.map((c) => c.method + " " + c.path.split("/messages/")[1]),
    [
      "get om_reply",
      "post om_reply/reply",
      "post om_reply/reactions",
      "patch om_card",
      "delete om_reply/reactions/rid_1",
    ],
  );
  assert.equal(calls[1]!.data.msg_type, "interactive");
  const initial = JSON.parse(calls[1]!.data.content);
  assert.equal(initial.config.update_multi, true);
  assert.equal(initial.header, undefined);
  assert.deepEqual(initial.body.elements, [{ tag: "markdown", content: "**正在思考…**" }]);
  const activity = "**正在处理** · 15 秒";
  const steps = "进行中 · 查看 <at id=all></at>";
  await transport.updateProgress("om_card", activity + "\n" + steps);
  assert.deepEqual(JSON.parse(calls.at(-1)!.data.content).body.elements, [
    { tag: "markdown", content: activity },
    { tag: "div", text: { tag: "plain_text", content: steps } },
  ]);
  assert.equal(calls[2]!.data.reaction_type.emoji_type, "OnIt");
  assert.equal(JSON.parse(calls[3]!.data.content).body.elements[0].text.tag, "plain_text");
  await assert.rejects(transport.removeReaction("om_reply", "../unsafe"), /invalid_reaction/);
});

test("authorized task attachments use the verified message and bounded binary resource", async (t) => {
  const { route, transport, job, own } = privateFixture();
  route.chatType = "group";
  route.tasks = { provider: "codex", modeId: "auto", projects: [] };
  let bytes = png;
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [own] },
  }));
  const get = t.mock.method(transport.client.im.v1.messageResource, "get", async () => ({
    getReadableStream: () => Readable.from([bytes]),
  }));
  assert.equal((await transport.readTaskMedia(route, job)).images[0]?.data, png.toString("base64"));
  bytes = Buffer.from("cluster: example");
  own.msg_type = "file";
  own.body.content = JSON.stringify({ file_key: "file_x", file_name: "cluster.yaml" });
  const input = { ...job, mediaKind: "file" as const };
  assert.deepEqual((await transport.readTaskMedia(route, input)).file, {
    fileName: "cluster.yaml",
    mimeType: "application/yaml",
    bytes,
  });
  assert.equal(get.mock.calls[1]?.arguments[0]?.params.type, "file");
  await assert.rejects(
    transport.readTaskMedia(route, { ...input, senderType: "bot" }),
    /media_not_authorized/,
  );
  own.body.content = JSON.stringify({ file_key: "file_x", file_name: "../cluster.yaml" });
  await assert.rejects(transport.readTaskMedia(route, input), /file_rejected/);
  own.sender.id = "ou_other";
  await assert.rejects(transport.readTaskMedia(route, input), /media_not_authorized/);
  assert.equal(get.mock.callCount(), 2);
});

test("only a definitive rich reply rejection permits changing format", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const result = { ...delivery, id: "result:om_reply:0", text: '<at user_id="all">everyone</at>' };
  let lookup = 0,
    code = 230099,
    sends = 0;
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: lookup,
    data: {
      items: [{ message_id: result.replyTo, root_id: result.conversation, chat_id: route.chatId }],
    },
  }));
  t.mock.method(transport.client.im.v1.message, "reply", async ({ data }) => {
    sends++;
    if (data.msg_type === "post")
      assert.deepEqual(JSON.parse(data.content).zh_cn.content, [
        [{ tag: "text", text: result.text }],
      ]);
    if (data.msg_type === "text")
      assert.equal(JSON.parse(data.content).text, '&lt;at user_id="all"&gt;everyone&lt;/at&gt;');
    if (code === -1) throw new Error("timeout");
    return { code };
  });
  const noSwitch = (e: unknown) => e instanceof DeliveryError && !e.fallback;
  lookup = 230099;
  await assert.rejects(transport.send(route, result, "one"), noSwitch);
  assert.equal(sends, 0);
  lookup = 0;
  for (code of [0, -1, 230020, 230022, 230027, 230028])
    await assert.rejects(transport.send(route, result, "one"), noSwitch);
  code = 230025;
  await assert.rejects(
    transport.send(route, result, "one"),
    (e) => e instanceof DeliveryError && e.fallback === "text",
  );
  await assert.rejects(transport.send(route, { ...result, resultFormat: "text" }, "one"), noSwitch);
  code = 230099;
  await assert.rejects(
    transport.send(
      route,
      { ...delivery, id: "progress:om_reply", source: { kind: "bridge" } },
      "card",
    ),
    noSwitch,
  );
});

test("an unbound private quote may traverse only verified same-owner replies in its mapped conversation", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  const job: Job = {
    messageId: "om_latest",
    routeId: route.id,
    conversation: "om_origin",
    senderType: "user",
    senderId: "ou_person",
    text: "follow-up",
    state: "queued",
    agentId: null,
    anchor: null,
    error: null,
  };
  const sender = {
    id: "ou_person",
    id_type: "open_id",
    sender_type: "user",
    tenant_key: cfg.feishu.tenantKey,
  };
  const common = { deleted: false, chat_id: route.chatId, sender, msg_type: "text" };
  const latest = {
    ...common,
    message_id: "om_latest",
    parent_id: "om_middle",
    root_id: "om_middle",
  };
  const middle = {
    ...common,
    message_id: "om_middle",
    root_id: "om_origin",
    parent_id: "om_origin",
    body: { content: '{"text":"previous"}' },
  };
  const origin = { ...common, message_id: "om_origin", msg_type: "merge_forward" };
  const child = {
    ...common,
    message_id: "om_child",
    upper_message_id: origin.message_id,
    body: { content: '{"text":"original"}' },
  };
  let mapped = "om_origin";
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    conversationForMessage: (_r, id) => (id === "om_middle" ? mapped : undefined),
  });
  let current = middle;
  t.mock.method(transport.client.im.v1.message, "get", async ({ path }) => ({
    code: 0,
    data: {
      items:
        path.message_id === "om_origin"
          ? [origin, child]
          : path.message_id === "om_middle"
            ? [current]
            : [latest],
    },
  }));
  const quoted = await transport.readOwnPrivateQuote(route, job);
  assert.match(quoted!.text, /original[\s\S]+previous/);
  for (const patch of [
    { deleted: true },
    { sender: { ...sender, id: "ou_other" } },
    { sender: { ...sender, sender_type: "app" } },
    { chat_id: "oc_other" },
    { root_id: "om_other" },
    { parent_id: "om_latest" },
  ]) {
    current = { ...middle, ...patch };
    assert.equal(await transport.readOwnPrivateQuote(route, job), undefined);
  }
  current = middle;
  mapped = "om_other";
  assert.equal(await transport.readOwnPrivateQuote(route, job), undefined);
});

test("only an explicit format refusal retries the same card without the panel", async (t) => {
  for (const mode of ["rejected", "lost", "oversize"]) {
    const cfg = config("/unused"),
      transport = new Feishu(cfg, "unused", () => {}, emptyStore),
      api = transport.client.im.v1.message;
    t.mock.method(api, "get", async () => ({
      code: 0,
      data: { items: [{ message_id: "om_reply", root_id: "om_root", chat_id: "oc_team" }] },
    }));
    const edits: number[] = [];
    t.mock.method(api, "patch", async ({ path, data }) => {
      assert.equal(path.message_id, "om_card");
      const elements = JSON.parse(data.content).body.elements;
      assert.equal(elements[0].content, "hello");
      edits.push(elements.length);
      if (mode === "lost") throw Error("timeout");
      if (elements.length > 1)
        throw { isAxiosError: true, response: { status: 400, data: { code: 230099 } } };
      return { code: 0 };
    });
    const reply = t.mock.method(api, "reply", async () => ({ code: 0 }));
    const result = {
      ...delivery,
      id: "result:om_reply:0",
      progressCardId: "om_card",
      progressSummary: {
        elapsedMs: 11000,
        details: mode === "oversize" ? "x".repeat(30000) : "搜索",
      },
    };
    const send = transport.send(cfg.routes[0]!, result, "uuid");
    if (mode === "lost")
      await assert.rejects(
        send,
        (e: unknown) => e instanceof DeliveryError && e.category === "ambiguous",
      );
    else assert.equal(await send, "om_card");
    assert.deepEqual(edits, mode === "lost" ? [2] : mode === "rejected" ? [2, 1] : [1]);
    assert.equal(reply.mock.callCount(), 0);
  }
});

test("the final card folds public details below the answer without parsing mentions or posting a new message", async (t) => {
  const cfg = config("/unused"),
    transport = new Feishu(cfg, "unused", () => {}, emptyStore),
    api = transport.client.im.v1.message;
  const route = cfg.routes[0]!,
    edits: Array<
      Array<{
        tag: string;
        expanded: boolean;
        header: { title: { content: string } };
        elements: unknown[];
      }>
    > = [];
  t.mock.method(api, "get", async () => ({
    code: 0,
    data: { items: [{ message_id: "om_reply", root_id: "om_root", chat_id: route.chatId }] },
  }));
  t.mock.method(api, "patch", async ({ path, data }) => {
    assert.equal(path.message_id, "om_card");
    edits.push(JSON.parse(data.content).body.elements);
    return { code: 0 };
  });
  const remove = t.mock.method(api, "delete", async () => ({ code: 0 }));
  const result = {
    ...delivery,
    id: "result:om_reply:0",
    progressCardId: "om_card",
    progressSummary: {
      elapsedMs: 85000,
      details: "检查 <at id=all></at> 示例",
    },
  };
  for (const visibility of ["visible", "host-hidden", "route-hidden"]) {
    cfg.hideProgressDetails = visibility === "host-hidden";
    route.tasks = {
      provider: "codex",
      modeId: "auto",
      projects: [],
      progress: visibility !== "route-hidden",
    };
    assert.equal(await transport.send(route, result, "uuid"), "om_card");
  }
  const [body, panel] = edits[0];
  assert.deepEqual(body, { tag: "markdown", content: "hello" });
  assert.equal(panel.tag, "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, "执行过程 · 1 分 25 秒");
  assert.deepEqual(panel.elements, [
    { tag: "div", text: { tag: "plain_text", content: result.progressSummary.details } },
  ]);
  assert.deepEqual(edits.slice(1), [[body], [body]]);
  cfg.englishStatus = true;
  route.tasks!.progress = true;
  await transport.send(route, result, "uuid-en");
  assert.equal(edits.at(-1)[1].header.title.content, "Progress · 1m 25s");
  assert.deepEqual(edits.at(-1)[1].elements, panel.elements);
  assert.equal(remove.mock.callCount(), 0);
});

test("a private confirmation can start a separate task inside its original Feishu thread", async (t) => {
  const cfg = config("/unused");
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  route.assistant = "existing";
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    replyOrigin: (_route, id) => (id === "confirm" ? "topic" : undefined),
  });
  const item = { message_id: "confirm", chat_id: route.chatId, root_id: "topic", deleted: false };
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: { items: [item] },
  }));
  await transport.validateReply(route, "confirm", "confirm");
  await assert.rejects(transport.validateReply(route, "confirm", "other"), DeliveryError);
  item.root_id = "another-topic";
  await assert.rejects(transport.validateReply(route, "confirm", "confirm"), DeliveryError);
  item.root_id = "topic";
  item.chat_id = "other";
  await assert.rejects(transport.validateReply(route, "confirm", "confirm"), DeliveryError);
});

test("private choices are callback buttons on new replies and replacement cards, even with progress details", async (t) => {
  const cfg = config("/unused");
  const route = cfg.routes[0]!;
  route.chatType = "p2p";
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  t.mock.method(transport, "validateReply", async () => {});
  const contents: string[] = [];
  t.mock.method(transport.client.im.v1.message, "reply", async ({ data }) => {
    assert.equal(data.msg_type, "interactive");
    contents.push(data.content);
    return { code: 0, data: { message_id: "om_pick", chat_id: route.chatId } };
  });
  t.mock.method(transport.client.im.v1.message, "patch", async ({ data }) => {
    contents.push(data.content);
    return { code: 0 };
  });
  const picker = {
    ...delivery,
    id: "result:om_reply:pick",
    choiceLabels: ["A · <at id=all>", "B · 迁移"],
    progressSummary: { elapsedMs: 14000, details: "old" },
  };
  await transport.send(route, picker, "uuid");
  await transport.send(route, { ...picker, progressCardId: "om_card" }, "uuid2");
  await transport.send(
    route,
    { ...picker, id: "directory:policy:om_reply", source: { kind: "bridge" } },
    "uuid3",
  );
  assert.equal(contents.length, 3);
  assert.equal(contents[0], contents[1]);
  assert.deepEqual(
    JSON.parse(contents[2]!).body.elements.slice(1),
    JSON.parse(contents[0]!).body.elements.slice(1),
  );
  assert.equal(JSON.parse(contents[2]!).body.elements[0].text.content, picker.text);
  const card = JSON.parse(contents[0]!);
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.update_multi, true);
  const buttons = card.body.elements.filter((e: { tag: string }) => e.tag === "button");
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].text.tag, "plain_text");
  assert.deepEqual(buttons[1].behaviors, [
    { type: "callback", value: { action: "im_bridge.choose", request: "om_reply", index: 1 } },
  ]);
  assert.doesNotMatch(contents[0]!, /agent-a|workspace-agent|old/);
});

test("the installed WebSocket event dispatcher delivers flattened v2 card callbacks and returns the ACK", async (t) => {
  const { localRequire } = await import("../server/sdk.js");
  const sdk: typeof import("@larksuiteoapi/node-sdk") = localRequire("@larksuiteoapi/node-sdk");
  const cfg = config("/unused");
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  t.mock.method(transport.client, "request", async () => ({ code: 0, bot: { open_id: "ou_bot" } }));
  let dispatcher: import("@larksuiteoapi/node-sdk").EventDispatcher | undefined;
  t.mock.method(
    sdk.WSClient.prototype,
    "start",
    async function (this: { onReady: () => void }, { eventDispatcher }) {
      dispatcher = eventDispatcher;
      this.onReady();
    },
  );
  const header = {
    app_id: cfg.feishu.appId,
    tenant_key: cfg.feishu.tenantKey,
    event_type: "card.action.trigger",
  };
  const event = {
    operator: { open_id: "ou_person" },
    context: { open_chat_id: "oc_a", open_message_id: "om_card" },
    action: { tag: "button", value: { action: "im_bridge.choose", request: "om_reply", index: 1 } },
  };
  const ack = { toast: { type: "success", content: "已选择" } };
  let received: unknown;
  await transport.start(
    () => assert.fail("not an inbound chat message"),
    undefined,
    (input) => {
      received = input;
      return ack;
    },
  );
  try {
    assert.ok(dispatcher);
    const result = await dispatcher.invoke({ schema: "2.0", header, event }, { needCheck: false });
    assert.deepEqual(result, ack);
    assert.equal(Reflect.get(received as object, "app_id"), cfg.feishu.appId);
    assert.deepEqual(Reflect.get(received as object, "action"), event.action);
  } finally {
    transport.close();
  }
});

test("approval buttons survive posting and editing the same progress card without Markdown", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  route.chatType = "p2p";
  const transport = new Feishu(cfg, "unused", () => {}, emptyStore);
  const contents: string[] = [];
  t.mock.method(transport, "validateReply", async () => {});
  t.mock.method(transport.client.im.v1.message, "reply", async ({ data }) => {
    contents.push(data.content);
    return { code: 0, data: { message_id: "om_card", chat_id: route.chatId } };
  });
  t.mock.method(transport.client.im.v1.message, "patch", async ({ data }) => {
    contents.push(data.content);
    return { code: 0 };
  });
  const approval = {
    token: "opaque",
    summary: "check <at id=all> **text**",
    expires: Date.now() + 60000,
  };
  await transport.send(
    route,
    { ...delivery, id: "progress:live:om_reply", source: { kind: "bridge" }, approval },
    "uuid",
  );
  await transport.updateProgress("om_card", "waiting", approval, "om_reply");
  assert.equal(contents.length, 2);
  assert.equal(contents[0], contents[1]);
  const elements = JSON.parse(contents[0]!).body.elements;
  assert.equal(elements[1].text.tag, "plain_text");
  assert.deepEqual(
    elements.slice(2, 4).map((b: { behaviors: { value: unknown }[] }) => b.behaviors[0]!.value),
    ["allow", "deny"].map((decision) => ({
      action: "im_bridge.permission",
      token: "opaque",
      request: "om_reply",
      decision,
    })),
  );
});

test("ordinary private replies stay in the chat while task and group replies stay in threads", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  let pinned = false;
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    privateThread: () => pinned,
  });
  const flags: boolean[] = [];
  t.mock.method(transport.client.im.v1.message, "get", async () => ({
    code: 0,
    data: {
      items: [
        { message_id: delivery.replyTo, root_id: delivery.conversation, chat_id: route.chatId },
      ],
    },
  }));
  t.mock.method(transport.client.im.v1.message, "reply", async ({ data }) => {
    flags.push(data.reply_in_thread!);
    return { code: 0, data: { message_id: "om_response", chat_id: route.chatId } };
  });
  route.chatType = "p2p";
  await transport.send(route, delivery, "one");
  pinned = true;
  await transport.send(route, delivery, "two");
  pinned = false;
  route.chatType = "group";
  await transport.send(route, delivery, "three");
  assert.deepEqual(flags, [false, true, true]);
});

test("chat replies stay inline while explicit tasks use Feishu threads", async (t) => {
  const cfg = config("/unused"),
    route = cfg.routes[0]!;
  const transport = new Feishu(cfg, "unused", () => {}, {
    ...emptyStore,
    conversationForMessage: (_r, id) => (id === "om_chat" ? "group-chat" : id),
    privateThread: (_r, root) => root === "om_task",
  });
  const flags: boolean[] = [];
  t.mock.method(transport.client.im.v1.message, "get", async (req) => ({
    code: 0,
    data: { items: [{ message_id: req.path.message_id, chat_id: route.chatId }] },
  }));
  t.mock.method(transport.client.im.v1.message, "reply", async (req) => {
    flags.push(req.data.reply_in_thread);
    return { code: 0, data: { message_id: "om_out", chat_id: route.chatId } };
  });
  for (const chatType of ["group", "p2p"] as const)
    for (const root of ["om_chat", "om_task"])
      await transport.send(
        { ...route, chatType },
        {
          ...delivery,
          replyTo: root,
          conversation: root === "om_chat" ? "group-chat" : root,
          id: "result:" + root + ":0",
        },
        chatType + root,
      );
  assert.deepEqual(flags, [false, true, false, true]);
});
