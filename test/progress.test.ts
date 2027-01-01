import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeProgress, toolActivity } from "../server/progress.js";

test("progress projects only current same-workspace agent tickets and ignores partial lines and private fields", () => {
  const at = Date.now();
  const line = (type: string, info: object = {}) =>
    JSON.stringify({
      v: 1,
      ws: "workspace",
      by: "agent",
      ts: new Date(at).toISOString(),
      type,
      ...info,
    }) + "\n";
  const read = (data: string) => summarizeProgress(data, "workspace", "agent", at);
  const current =
    line("run.start") +
    line("ticket.add", { id: "T1", title: "分析" }) +
    line("ticket.update", { id: "T1", status: "done" }) +
    line("ticket.add", { id: "T2", title: "验证", status: "working" }) +
    line("ticket.update", { id: "T2", progress: 60, note: "private" }) +
    line("ticket.update", { id: "T2", by: "another", title: "private" }) +
    line("ticker.set", { text: "private" }) +
    line("ticket.add", { ws: "elsewhere", id: "T3", title: "private" });
  assert.equal(read(current + '{"type":'), "✅ 分析\n🔵 验证 · 60%\n已完成 1/2 步");
  assert.equal(
    summarizeProgress(current, "workspace", "agent", at, true),
    "✅ 分析\n🔵 验证 · 60%\nCompleted 1/2 steps",
  );
  assert.equal(read(current + line("run.start", { by: "another" })), undefined);
  assert.equal(summarizeProgress(current, "workspace", "agent", at + 1), undefined);
  assert.equal(
    read(current + line("run.start") + line("ticket.update", { id: "T2", status: "done" })),
    undefined,
  );
});

test("only recent same-turn actions are grouped, without arguments, paths, outputs or housekeeping", () => {
  const tool = (seq: number, name: string, callId = String(seq), turnId = "own") => ({
    provider: "codex" as const,
    turnId,
    seqStart: seq,
    seqEnd: seq,
    timestamp: "2026-12-24T00:00:00Z",
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    item: {
      type: "tool_call" as const,
      name,
      callId,
      status: "completed" as const,
      error: null,
      detail: { type: "unknown" as const, input: "private", output: "private" },
    },
  });
  const entries = [
    tool(1, "prior"),
    tool(2, "Read"),
    tool(3, "apply_patch"),
    tool(4, "web_search"),
    tool(5, "shell"),
    tool(6, "shell"),
    tool(7, "shell", "6"),
    tool(8, "paseo.progress_ticker"),
    tool(9, "codex_apps.github.search_prs"),
    tool(10, "paseo.feishu_check_updates"),
    tool(11, "spawn_agent", "11", "foreign"),
  ];
  assert.equal(toolActivity(entries, "own", 1), "修改文件\n查资料\n运行命令 ×2\n搜索");
  assert.equal(
    toolActivity(entries, "own", 1, true),
    "Editing files\nLooking up references\nRunning commands ×2\nSearching",
  );
  assert.equal(toolActivity(entries, "own", 7), "搜索");
  assert.equal(toolActivity(entries, "own", 9), null);
  assert.equal(toolActivity([tool(2, "private_unrecognized")], "own", 1), "使用工具");
});

test("a public progress line works without tickets and is scoped to this run and speaker", () => {
  const at = Date.now();
  const line = (type: string, info: object = {}) =>
    JSON.stringify({ v: 1, ws: "w", by: "a", ts: new Date(at).toISOString(), type, ...info }) +
    "\n";
  const read = (data: string) => summarizeProgress(data, "w", "a", at);
  const start = line("run.start");
  const ticker = (text: string, extra: object = {}) => line("ticker.set", { text, ...extra });
  const update = ticker("【飞书进度】已定位失败原因，正在验证修复。");
  assert.equal(read(start + update), "已定位失败原因，正在验证修复。");
  for (const other of [
    { by: "another" },
    { ws: "another" },
    { ts: new Date(at - 1).toISOString() },
  ])
    assert.equal(read(start + ticker("【飞书进度】不属于本轮", other)), undefined);
  assert.equal(read(start + ticker("private 【飞书进度】不会公开")), undefined);
  assert.equal(read(start + ticker("【飞书进度】多行\nprivate")), undefined);
  assert.equal(read(start + update + ticker("private update")), undefined);
  const finished = start + update + line("run.finish");
  assert.equal(read(finished + ticker("【飞书进度】迟到的事件")), "已定位失败原因，正在验证修复。");
  assert.equal(read(finished + start), undefined);
  assert.equal(read(start + update + line("run.start", { by: "another" })), undefined);
  assert.equal(
    read(
      start + update + line("ticket.add", { id: "T01", title: "Step 01: 验证", status: "working" }),
    ),
    "已定位失败原因，正在验证修复。\n\n🔵 验证\n已完成 0/1 步",
  );
});

test("only sealed public assistant updates from this turn reach private milestone cards", async () => {
  const { privateMilestone, progressFrame } = await import("../server/progress.js");
  const message = (text: string) => ({
    turnId: "mine",
    seqStart: 11,
    seqEnd: 12,
    item: { type: "assistant_message", text },
  });
  const tool = {
    turnId: "mine",
    seqStart: 13,
    seqEnd: 14,
    item: { type: "tool_call", name: "shell" },
  };
  const read = (...entries: unknown[]) =>
    privateMilestone(entries as Parameters<typeof privateMilestone>[0], "mine", 10);
  const valid = message("【飞书进度】构建成功，正在验证。");
  assert.equal(read(valid), null);
  assert.equal(read(valid, tool), "构建成功，正在验证。");
  assert.equal(read({ ...valid, turnId: "other" }, tool), null);
  assert.equal(read({ ...valid, seqStart: 10 }, tool), null);
  assert.equal(read({ ...valid, item: { ...valid.item, type: "reasoning" } }, tool), null);
  for (const text of [
    "internal",
    "【飞书进度】token=secret",
    "【飞书进度】读取 /Users/demo/data",
    "【飞书进度】ok\nprivate",
    "【飞书进度】<at id=all>",
  ])
    assert.equal(read(message(text), tool), null);
  const ticker = {
    ...tool,
    item: {
      ...tool.item,
      status: "completed",
      name: "paseo.progress_ticker",
      mcp: { server: "paseo", tool: "progress_ticker" },
      detail: { type: "unknown", input: { text: "【飞书进度】测试完成" } },
    },
  };
  assert.equal(read(ticker), "测试完成");
  assert.equal(read({ ...ticker, item: { ...ticker.item, status: "running" } }), null);
  assert.equal(
    progressFrame("测试完成", "早期进展\n\n✅ 测试\n已完成 1/1 步"),
    "测试完成\n\n✅ 测试\n已完成 1/1 步",
  );
});
