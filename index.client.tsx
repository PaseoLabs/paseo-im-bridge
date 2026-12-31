import {
  useRpc,
  useSettings,
  type PluginClientContext,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { View, Text, Pressable, Switch } from "react-native";
import { useState } from "react";
import { preferences, statusRpc, groupRpc } from "./shared/status.js";

const faults: Record<string, string> = {
  check_config:
    "首次使用请在主机的插件源码目录运行 npm run setup。已有配置请检查 config.json，然后重载插件。",
  wrong_paseo_host: "配置指向另一台 Paseo 主机，未启动连接。",
  bridge_already_running: "已有实例占用状态库。请停用旧服务。",
  port_in_use: "兼容端口正被占用。请检查旧服务。",
  private_env_required: "请将 bridge.env 的权限设为 600。",
  app_identity_mismatch: "凭据文件与配置中的应用不一致。",
  missing_credential: "请检查主机的 bridge.env 和渠道凭据。",
  startup_failed: "请检查主机连接、应用凭据和兼容配置。",
};
const labels: Record<string, string> = {
  unknown: "待核对",
  failed: "失败",
  queued: "重试中",
  permission: "待审批",
  waiting_project: "待选项目",
};

export function BridgeSettings({ theme, layout, host, navigation }: PluginSurfaceProps) {
  const c = theme.colors,
    base = theme.fontSize?.base ?? 14,
    sm = theme.fontSize?.sm ?? 12;
  const title = { fontSize: base, color: c.foreground, fontWeight: "600" as const };
  const muted = { fontSize: sm, color: c.foregroundMuted };
  const line = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    gap: 10,
  };
  const card = {
    padding: layout.compact ? 12 : 18,
    gap: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface1,
  };
  const status = useRpc(statusRpc);
  const change = useRpc(groupRpc);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const update = async (id: string, action: "approve" | "restore" | "block") => {
    if (busy) return;
    setBusy(true);
    setConfirm(null);
    try {
      const result = await change({ id, action });
      setFailure(!result.changed);
      await query.refetch();
    } catch {
      setFailure(true);
    } finally {
      setBusy(false);
    }
  };
  const query = useQuery({
    queryKey: ["im-bridge", host.id],
    queryFn: () => status({}),
    refetchInterval: 5000,
    retry: false,
  });
  const settings = useSettings(preferences);
  return (
    <View style={{ gap: 16, backgroundColor: c.surface0 }}>
      <View style={line}>
        <Text style={{ ...title, fontSize: theme.fontSize?.lg ?? 16 }}>消息渠道</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void query.refetch()}
          disabled={query.isFetching}
          hitSlop={8}
        >
          <Text style={{ fontSize: base, color: c.accent }}>
            {query.isFetching ? "刷新中…" : "刷新"}
          </Text>
        </Pressable>
      </View>
      {query.isError && (
        <Text style={{ ...muted, color: c.statusDanger }}>
          无法读取主机状态。请检查连接并刷新。
        </Text>
      )}
      {!query.isError &&
        query.data?.channels.map((channel) => (
          <View key={channel.channel} style={card}>
            <View style={line}>
              <Text style={title}>
                {channel.channel === "feishu"
                  ? channel.domain === "lark"
                    ? "Lark"
                    : "飞书"
                  : channel.channel}
              </Text>
              <Text
                style={{ fontSize: sm, color: channel.ready ? c.statusSuccess : c.statusWarning }}
              >
                {channel.ready
                  ? "已连接"
                  : channel.state === "stopped"
                    ? "未启动"
                    : channel.state === "starting"
                      ? "连接中"
                      : "等待重连"}
              </Text>
            </View>
            {!!channel.fault && (
              <Text selectable style={muted}>
                {faults[channel.fault] ?? channel.fault}
              </Text>
            )}
            {channel.ready && channel.routes.length === 1 && channel.routes[0]?.type === "p2p" && (
              <Text style={muted}>
                用已授权的飞书账号私聊机器人，例如「请回复连接成功」。答复会自动发回原对话。
              </Text>
            )}
            {channel.groupDefaults && (
              <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12 }}>
                <Text style={title}>
                  群聊 · {channel.groupDefaults.requireConfirmation ? "新群需确认" : "自动接入"}
                </Text>
                <Text selectable style={muted}>
                  {channel.groupDefaults.workspace} · Codex 只读 ·{" "}
                  {
                    { owner: "仅自己", members: "指定成员", all: "全体群成员" }[
                      channel.groupDefaults.access
                    ]
                  }
                </Text>
                <Text style={muted}>
                  将机器人加入群聊，发一条新消息 @机器人 提问。每个话题单独对话，答复全群可见。
                  {channel.groupDefaults.requireConfirmation
                    ? "首次提及后请在这里确认目标群，然后重新提问。"
                    : ""}
                </Text>
                {channel.groupDefaults.groups.map((group) => {
                  const route = channel.routes.find((r) => r.id === group.id);
                  const active = group.state === "active";
                  const pending = group.state === "pending";
                  const label = pending ? "允许接入" : active ? "停用" : "恢复";
                  return (
                    <View
                      key={group.id}
                      style={{
                        gap: 6,
                        borderTopWidth: 1,
                        borderTopColor: c.border,
                        paddingTop: 10,
                      }}
                    >
                      <View style={line}>
                        <Text selectable style={{ ...title, flex: 1 }}>
                          {group.name || "群聊"} · {group.chatId.slice(-8)}
                        </Text>
                        <Text style={muted}>
                          {pending ? "等待确认" : active ? "使用默认配置" : "已停用"}
                        </Text>
                      </View>
                      {route && (
                        <Text style={muted}>
                          执行中 {route.active}　排队 {route.queued}　需关注 {route.attention}
                        </Text>
                      )}
                      {confirm === group.id && (
                        <>
                          <Text selectable style={muted}>
                            {group.chatId}
                          </Text>
                          <Text style={muted}>
                            {active
                              ? "停止接收新消息和回传答复。已提交的任务仍可能在 Paseo 运行。"
                              : "确认目标群可查看该工作区的答复。此前忽略的消息不会重放，请重新 @机器人。"}
                          </Text>
                        </>
                      )}
                      <View style={{ flexDirection: "row", gap: 20 }}>
                        <Pressable
                          disabled={busy}
                          accessibilityRole="button"
                          hitSlop={6}
                          onPress={() =>
                            confirm === group.id
                              ? void update(
                                  group.id,
                                  pending ? "approve" : active ? "block" : "restore",
                                )
                              : setConfirm(group.id)
                          }
                        >
                          <Text
                            style={{ fontSize: base, color: active ? c.statusWarning : c.accent }}
                          >
                            {confirm === group.id ? "确认" + label : label}
                          </Text>
                        </Pressable>
                        {confirm === group.id ? (
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={6}
                            onPress={() => setConfirm(null)}
                          >
                            <Text style={muted}>取消</Text>
                          </Pressable>
                        ) : (
                          pending && (
                            <Pressable
                              disabled={busy}
                              accessibilityRole="button"
                              hitSlop={6}
                              onPress={() => void update(group.id, "block")}
                            >
                              <Text style={muted}>拒绝</Text>
                            </Pressable>
                          )
                        )}
                      </View>
                    </View>
                  );
                })}
                {failure && (
                  <Text style={{ ...muted, color: c.statusWarning }}>
                    未能确认最新状态，请刷新后核对。
                  </Text>
                )}
              </View>
            )}
            {channel.routes
              .filter((route) => !channel.groupDefaults?.groups.some((g) => g.id === route.id))
              .map((route) => (
                <View
                  key={route.id}
                  style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12, gap: 7 }}
                >
                  <View style={{ ...line, flexWrap: "wrap" }}>
                    <Text selectable style={title}>
                      {route.type === "p2p" && route.id === "personal" ? "默认私聊" : route.id}
                    </Text>
                    <Text style={muted}>
                      {route.type === "p2p"
                        ? "私聊"
                        : route.projects
                          ? "群话题 · " + route.projects + " 个项目"
                          : "群聊"}
                    </Text>
                  </View>
                  {channel.state === "running" && (
                    <Text style={muted}>
                      执行中 {route.active}　排队 {route.queued}　需关注 {route.attention}
                    </Text>
                  )}
                  {route.issues.map((issue, i) => (
                    <View key={i} style={line}>
                      <Text selectable style={{ ...muted, flex: 1 }}>
                        {issue.direction === "outbox" ? "发出" : "接收"} ·{" "}
                        {labels[issue.state] ?? issue.state} {issue.code}
                      </Text>
                      {issue.agent && navigation && (
                        <Pressable
                          accessibilityRole="button"
                          hitSlop={6}
                          onPress={() =>
                            navigation.openAgent({ agentId: issue.agent!, serverId: host.id })
                          }
                        >
                          <Text style={{ ...muted, color: c.accent }}>打开会话</Text>
                        </Pressable>
                      )}
                    </View>
                  ))}
                  {route.attention > route.issues.length && (
                    <Text style={muted}>另有 {route.attention - route.issues.length} 条记录</Text>
                  )}
                </View>
              ))}
            <Text style={muted}>
              本机 CLI / MCP 兼容接口{channel.compatibilityHttp ? "已启用" : "未启用"}
            </Text>
          </View>
        ))}
      <View style={card}>
        <View style={line}>
          <View style={{ flex: 1, gap: 5 }}>
            <Text style={title}>仅显示任务状态</Text>
            <Text style={muted}>
              隐藏进度卡中的阶段说明、步骤和工具活动。关闭后仍遵循各群的隐私设置。
            </Text>
          </View>
          {settings.status === "ready" && (
            <Switch
              accessibilityLabel="仅显示任务状态"
              value={settings.values.hideProgressDetails}
              disabled={settings.saving}
              onValueChange={(v) =>
                void settings.save({ hideProgressDetails: v }, settings.revision)
              }
            />
          )}
        </View>
        {(settings.status === "invalid" || settings.status === "error" || settings.saveError) && (
          <Pressable accessibilityRole="button" onPress={() => void settings.reload()}>
            <Text style={{ ...muted, color: c.statusWarning }}>
              设置不可用或已变更，点此重新读取
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "connections",
    title: "消息渠道",
    icon: "MessagesSquare",
    Component: BridgeSettings,
  });
}
