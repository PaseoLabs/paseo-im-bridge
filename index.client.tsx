import {
  useRpc,
  useSettings,
  type PluginClientContext,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { View, Text, Pressable, Switch } from "react-native";
import { useState } from "react";
import { ConnectionEditor, canResume } from "./client/connect.js";
import { preferences, statusRpc, groupRpc } from "./shared/status.js";

const faults: Record<string, string> = {
  check_config: "配置不可用。请检查主机上的 config.json 和目录权限，再重载 IM Bridge。",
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

export function BridgeSettings({
  theme,
  layout,
  host,
  navigation,
  englishByDefault = false,
}: PluginSurfaceProps & { englishByDefault?: boolean }) {
  const [english, setEnglish] = useState(englishByDefault);
  const t = (zh: string, en: string) => (english ? en : zh);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const c = theme.colors,
    base = theme.fontSize?.base ?? 14,
    sm = theme.fontSize?.sm ?? 12;
  const title = { fontSize: base, color: c.foreground, fontWeight: "600" as const };
  const muted = { fontSize: sm, color: c.foregroundMuted };
  const line = {
    flexWrap: "wrap" as const,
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
  const info = query.data?.management;
  return (
    <View style={{ gap: 16, backgroundColor: c.surface0 }}>
      <View style={line}>
        <Text style={{ ...title, fontSize: theme.fontSize?.lg ?? 16 }}>
          {t("消息渠道", "Connections")}
        </Text>
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setEnglish(!english)}>
          <Text style={{ color: c.accent }}>{english ? "中文" : "English"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => void query.refetch()}
          disabled={query.isFetching}
          hitSlop={8}
        >
          <Text style={{ fontSize: base, color: c.accent }}>
            {query.isFetching ? t("刷新中…", "Checking…") : t("检查连接", "Check status")}
          </Text>
        </Pressable>
      </View>
      {query.isError && (
        <Text style={{ ...muted, color: c.statusDanger }}>
          {t(
            "无法读取主机状态。请检查连接并刷新。",
            "Host unavailable. Check your connection and try again.",
          )}
        </Text>
      )}
      {query.isLoading && (
        <Text style={muted}>{t("正在读取主机设置…", "Loading host settings…")}</Text>
      )}
      {query.data?.channels.map((channel) => (
        <View key={channel.channel} style={card}>
          <View style={line}>
            <Text style={title}>
              {channel.channel === "feishu"
                ? channel.domain === "lark"
                  ? "Lark"
                  : t("飞书", "Feishu")
                : channel.channel}
            </Text>
            <Text
              style={{ fontSize: sm, color: channel.ready ? c.statusSuccess : c.statusWarning }}
            >
              {info?.kind === "new"
                ? t("未配置", "Not configured")
                : channel.ready
                  ? t("已连接", "Connected")
                  : channel.state === "stopped"
                    ? t("未启动", "Stopped")
                    : channel.state === "starting"
                      ? t("连接中", "Connecting")
                      : t("等待重连", "Reconnecting")}
            </Text>
          </View>
          {!!channel.fault && (
            <Text selectable style={muted}>
              {english
                ? "Check the host configuration and reload IM Bridge · " + channel.fault
                : (faults[channel.fault] ?? channel.fault)}
            </Text>
          )}
          {info && editing && (info.kind === "new" || info.kind === "simple") ? (
            <ConnectionEditor
              key={host.id + (info.revision ?? "")}
              theme={theme}
              host={host}
              info={info}
              confirm={channel.groupDefaults?.requireConfirmation ?? true}
              english={english}
              done={() => {
                setEditing(false);
                void query.refetch();
              }}
            />
          ) : (
            <>
              {info?.kind === "new" && (
                <>
                  <Text style={muted}>
                    {t(
                      "从飞书私聊 Paseo，或在群里 @ 机器人。先准备一个专用的飞书自建应用。",
                      "Talk to Paseo in Feishu DMs or mention the bot in a group. Use a dedicated internal app.",
                    )}
                  </Text>
                  <Text style={muted}>
                    {t(
                      "适用于本机免密连接。密码主机或 Lark 请使用手动配置。",
                      "For local passwordless hosts. Use manual setup for Lark or password-protected hosts.",
                    )}
                  </Text>
                </>
              )}
              {info?.app && (
                <Text style={muted}>
                  {host.label} · App ID …{info.app}
                </Text>
              )}
              {info?.kind === "simple" && (
                <Text style={title}>
                  {info.agent
                    ? t("私聊已启用 · 仅自己", "Direct messages on · Owner only")
                    : t("私聊未启用 · 仅群聊", "Direct messages off · Groups only")}
                </Text>
              )}
              {info?.agent && (
                <View style={line}>
                  <Text style={title}>{t("私聊会话", "Private session")}</Text>
                  <Pressable
                    disabled={!navigation}
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() =>
                      info.agent &&
                      navigation?.openAgent({ agentId: info.agent, serverId: host.id })
                    }
                  >
                    <Text style={{ color: navigation ? c.accent : c.foreground }}>
                      {info.agent.slice(0, 8)}
                      {navigation ? t(" · 打开", " · Open") : ""}
                    </Text>
                  </Pressable>
                </View>
              )}
              {info?.kind === "advanced" && (
                <Text selectable style={muted}>
                  {t(
                    "由主机配置文件管理。请在主机修改 config.json，再重载 IM Bridge。",
                    "Managed by the host. Edit config.json and reload IM Bridge.",
                  )}
                </Text>
              )}
              {info?.kind === "simple" && !channel.groupDefaults && (
                <Text style={muted}>
                  {t(
                    "群聊未启用 · 在编辑连接中选择共享工作区。",
                    "Groups off · choose a workspace in Edit connection.",
                  )}
                </Text>
              )}
              {info?.kind === "advanced" && !channel.groupDefaults && (
                <Text style={muted}>
                  {t(
                    "新群自动接入未启用。已配置的群仍使用各自的权限。",
                    "New groups off. Manually configured groups retain their access.",
                  )}
                </Text>
              )}
              {(info?.kind === "new" || info?.kind === "simple") && (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setEditing(true)}
                  style={{
                    alignSelf: "flex-start",
                    backgroundColor: c.accent,
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    borderRadius: 8,
                  }}
                >
                  <Text style={{ color: c.accentForeground, fontWeight: "600" }}>
                    {info.kind === "new"
                      ? canResume(host.id)
                        ? t("继续连接飞书", "Resume Feishu setup")
                        : t("连接飞书", "Connect Feishu")
                      : t("编辑连接", "Edit connection")}
                  </Text>
                </Pressable>
              )}
              {channel.ready && info?.kind === "simple" && info.agent && (
                <Text style={muted}>
                  {t(
                    "私聊机器人发送「请回复连接成功」，确认收到答复。",
                    "Send a test message to the bot in a DM and check for its reply.",
                  )}
                </Text>
              )}
            </>
          )}
          {!editing && channel.groupDefaults && (
            <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12 }}>
              <Text style={title}>
                {t("群聊", "Groups")} ·{" "}
                {channel.groupDefaults.requireConfirmation
                  ? t("新群需确认", "Approval required")
                  : t("自动接入", "Automatic")}
              </Text>
              <Text selectable style={muted}>
                {t("共享工作区", "Shared workspace")} · {channel.groupDefaults.workspace}
                {"\n"} {t("Codex 只读", "Read-only Codex")} ·{" "}
                {
                  {
                    owner: t("仅自己", "Owner only"),
                    members: t("指定成员", "Selected members"),
                    all: t("全体群成员", "All members"),
                  }[channel.groupDefaults.access]
                }
              </Text>
              <Text style={muted}>
                {t(
                  "将机器人加入群聊，发一条新消息 @机器人 提问。每个话题单独对话，答复全群可见。",
                  "Invite the bot and mention it in a new message. Each topic is separate. Everyone can see replies.",
                )}
                {channel.groupDefaults.requireConfirmation
                  ? t(
                      "首次提及后请在这里确认目标群，然后重新提问。",
                      " Approve the first mention here, then ask again.",
                    )
                  : ""}
              </Text>
              <Text style={muted}>
                {t("已接入", "Active groups")}{" "}
                {channel.groupDefaults.groups.filter((g) => g.state === "active").length} ·{" "}
                {t("待确认", "Pending")}{" "}
                {channel.groupDefaults.groups.filter((g) => g.state === "pending").length}
              </Text>
              {channel.groupDefaults.groups.map((group) => {
                const route = channel.routes.find((r) => r.id === group.id);
                const active = group.state === "active";
                const pending = group.state === "pending";
                const label = pending
                  ? t("允许接入", "Approve")
                  : active
                    ? t("停用", "Disable")
                    : t("恢复", "Restore");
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
                        {group.name || t("群聊", "Group")} · {group.chatId.slice(-8)}
                      </Text>
                      <Text style={muted}>
                        {pending
                          ? t("等待确认", "Pending")
                          : active
                            ? t("使用默认配置", "Active")
                            : t("已停用", "Disabled")}
                      </Text>
                    </View>
                    {route && (
                      <Text style={muted}>
                        {t("执行中", "Active")} {route.active}　{t("排队", "Queued")} {route.queued}
                        　{t("需关注", "Attention")} {route.attention}
                      </Text>
                    )}
                    {confirm === group.id && (
                      <>
                        <Text selectable style={muted}>
                          {group.chatId}
                        </Text>
                        <Text style={muted}>
                          {active
                            ? t(
                                "停止接收新消息和回传答复。已提交的任务仍可能在 Paseo 运行。",
                                "New requests and replies stop. Submitted tasks may still run in Paseo.",
                              )
                            : t(
                                "确认目标群可查看该工作区的答复。此前忽略的消息不会重放，请重新 @机器人。",
                                "Confirm this group can see answers from this workspace. Mention the bot again. Ignored messages are not replayed.",
                              )}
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
                          {confirm === group.id ? t("确认", "Confirm · ") + label : label}
                        </Text>
                      </Pressable>
                      {confirm === group.id ? (
                        <Pressable
                          accessibilityRole="button"
                          hitSlop={6}
                          onPress={() => setConfirm(null)}
                        >
                          <Text style={muted}>{t("取消", "Cancel")}</Text>
                        </Pressable>
                      ) : (
                        pending && (
                          <Pressable
                            disabled={busy}
                            accessibilityRole="button"
                            hitSlop={6}
                            onPress={() => void update(group.id, "block")}
                          >
                            <Text style={muted}>{t("拒绝", "Reject")}</Text>
                          </Pressable>
                        )
                      )}
                    </View>
                  </View>
                );
              })}
              {failure && (
                <Text style={{ ...muted, color: c.statusWarning }}>
                  {t(
                    "未能确认最新状态，请刷新后核对。",
                    "Could not confirm the change. Refresh to check.",
                  )}
                </Text>
              )}
            </View>
          )}
          {!editing && info?.kind !== "new" && (
            <View style={{ gap: 6, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12 }}>
              <View style={line}>
                <View style={{ flex: 1, gap: 5 }}>
                  <Text style={title}>{t("仅显示任务状态", "Show status only")}</Text>
                  <Text style={muted}>
                    {t(
                      "隐藏进度卡中的阶段说明、步骤和工具活动。关闭后仍遵循各群的隐私设置。",
                      "Hide step descriptions and tools on progress cards. Group privacy rules still apply.",
                    )}
                  </Text>
                </View>
                {settings.status === "ready" && (
                  <Switch
                    accessibilityLabel={t("仅显示任务状态", "Show status only")}
                    value={settings.values.hideProgressDetails}
                    disabled={settings.saving}
                    onValueChange={(v) =>
                      void settings.save({ hideProgressDetails: v }, settings.revision)
                    }
                  />
                )}
              </View>
              {(settings.status === "invalid" ||
                settings.status === "error" ||
                settings.saveError) && (
                <Pressable accessibilityRole="button" onPress={() => void settings.reload()}>
                  <Text style={{ ...muted, color: c.statusWarning }}>
                    {t(
                      "设置不可用或已变更，点此重新读取",
                      "Settings changed or unavailable. Reload settings.",
                    )}
                  </Text>
                </Pressable>
              )}
            </View>
          )}
          {!editing &&
            channel.routes
              .filter((route) => !channel.groupDefaults?.groups.some((g) => g.id === route.id))
              .map((route) => (
                <View
                  key={route.id}
                  style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12, gap: 7 }}
                >
                  <View style={{ ...line, flexWrap: "wrap" }}>
                    <Text selectable style={title}>
                      {route.type === "p2p" && /^personal(-|$)/.test(route.id)
                        ? t("默认私聊", "Default DM")
                        : route.id}
                    </Text>
                    <Text style={muted}>
                      {route.type === "p2p"
                        ? t("私聊", "Direct message")
                        : route.projects
                          ? t(
                              "群话题 · " + route.projects + " 个项目",
                              "Group · " + route.projects + " projects",
                            )
                          : t("群聊", "Group")}
                    </Text>
                  </View>
                  {info?.kind === "advanced" && route.users !== undefined && (
                    <Text style={muted}>
                      {t("指定用户", "Named users")} {route.users}
                      {route.workspaceRouting
                        ? t(" · 已启用工作区路由", " · Workspace routing on")
                        : ""}
                      {route.taskMode
                        ? t(" · 任务权限模式 · ", " · Task mode · ") + route.taskMode
                        : ""}
                    </Text>
                  )}
                  {channel.state === "running" && (
                    <Text style={muted}>
                      {t("执行中", "Active")} {route.active}　{t("排队", "Queued")} {route.queued}　
                      {t("需关注", "Attention")} {route.attention}
                    </Text>
                  )}
                  {route.attention > 0 && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: expanded === route.id }}
                      onPress={() => setExpanded(expanded === route.id ? null : route.id)}
                      style={{ paddingVertical: 6 }}
                    >
                      <Text style={{ color: c.accent }}>
                        {expanded === route.id
                          ? t("收起记录 ▴", "Hide issues ▴")
                          : t("查看记录 ▾", "Show issues ▾")}
                      </Text>
                    </Pressable>
                  )}
                  {expanded === route.id &&
                    route.issues.map((issue, i) => (
                      <View key={i} style={line}>
                        <Text selectable style={{ ...muted, flex: 1 }}>
                          {issue.direction === "outbox"
                            ? t("发出", "Outgoing")
                            : t("接收", "Incoming")}{" "}
                          · {english ? issue.state : (labels[issue.state] ?? issue.state)}{" "}
                          {issue.code}
                        </Text>
                        {issue.agent && navigation && (
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={6}
                            onPress={() =>
                              navigation.openAgent({ agentId: issue.agent!, serverId: host.id })
                            }
                          >
                            <Text style={{ ...muted, color: c.accent }}>
                              {t("打开会话", "Open session")}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    ))}
                  {expanded === route.id && route.attention > route.issues.length && (
                    <Text style={muted}>
                      {t("更多记录", "Additional records")} ·{" "}
                      {route.attention - route.issues.length}
                    </Text>
                  )}
                </View>
              ))}
          {channel.compatibilityHttp && (
            <Text style={muted}>
              {t("本机 CLI / MCP 兼容接口已启用", "Local CLI / MCP compatibility enabled")}
            </Text>
          )}
        </View>
      ))}
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const english = !!client.i18n?.locale && !client.i18n.locale.toLowerCase().startsWith("zh");
  return client.addSettingsScreen({
    id: "connections",
    title: english ? "Connections" : "消息渠道",
    icon: "MessagesSquare",
    Component: (props) => (
      <BridgeSettings key={props.host.id} {...props} englishByDefault={english} />
    ),
  });
}
