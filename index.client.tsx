import { bridgeIcon } from "./client/brand.js";
import { lifecycleRpc } from "./shared/connect.js";
import { TaskArchive } from "./client/task-archive.js";
import { RecentActivity } from "./client/activity.js";
import { ConnectionCheck } from "./client/diagnosis.js";
import {
  defineTranslations,
  useTranslation,
  useRpc,
  useSettings,
  type PluginClientContext,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { View, Text, Pressable, Switch } from "react-native";
import { useState, type ReactNode } from "react";
import { ConnectionEditor, canResume } from "./client/connect.js";
import { preferences, statusRpc, groupRpc, type ChannelSnapshot } from "./shared/status.js";

type RouteStatus = ChannelSnapshot["routes"][number];

const messages = defineTranslations({
  resources: { en: { title: "Connections" }, zh: { title: "连接" } },
});

const faults: Record<string, string> = {
  check_config: "配置不可用。请检查主机上的 config.json 和目录权限，再重载 IM Bridge。",
  wrong_paseo_host: "配置指向另一台 Paseo 主机，未启动连接。",
  bridge_already_running: "已有实例占用状态库。请停用旧服务。",
  port_in_use: "兼容端口正被占用。请检查旧服务。",
  private_env_required: "请将 bridge.env 的权限设为 600。",
  app_identity_mismatch: "凭据文件与配置中的应用不一致。",
  missing_credential: "请检查主机的 bridge.env 和渠道凭据。",
  feishu_bot_identity_failed: "无法核实飞书机器人，请检查应用凭据和机器人是否已启用。",
  feishu_connection_failed: "飞书长连接失败，请检查网络、应用发布状态和长连接设置。",
  feishu_startup_failed: "飞书连接未启动，请检查应用凭据及主机网络。",
  startup_failed: "请检查主机连接、应用凭据和兼容配置。",
};
const labels: Record<string, string> = {
  unknown: "待核对",
  failed: "失败",
  queued: "重试中",
  permission: "待审批",
  waiting_project: "待选项目",
};

export function BridgeSettings(props: PluginSurfaceProps) {
  const { theme, host } = props;
  const { locale, t: translate } = useTranslation(messages);
  const english = !locale.toLowerCase().startsWith("zh");
  const t = (zh: string, en: string) => (english ? en : zh);
  const status = useRpc(statusRpc);
  const query = useQuery({
    queryKey: ["im-bridge", host.id],
    queryFn: () => status({}),
    refetchInterval: 5000,
    retry: false,
  });
  const [selected, select] = useState<string>();
  const [adding, add] = useState(false);
  const channels = query.data?.channels ?? [];
  const channel = channels.find((c) => c.connection === selected) ?? channels[0];
  const c = theme.colors;
  const refresh = () => void query.refetch();
  if (!query.data)
    return (
      <Text style={{ color: c.foregroundMuted }}>
        {query.isError
          ? t("无法读取主机状态。", "Host unavailable.")
          : t("正在读取主机设置…", "Loading host settings…")}
      </Text>
    );
  return (
    <View style={{ gap: 12 }}>
      {query.isError && (
        <Text style={{ color: c.statusWarning }}>
          {t("状态未更新，请检查主机连接。", "Status out of date. Check the host connection.")}
        </Text>
      )}
      {adding ? (
        <ConnectionEditor
          key="new"
          connection="new"
          theme={theme}
          host={host}
          info={{ kind: "new" }}
          confirm={true}
          english={english}
          done={(id) => {
            add(false);
            if (id) select(id);
            refresh();
          }}
        />
      ) : (
        <>
          {channel?.management?.kind !== "new" && (
            <View style={{ gap: 10 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 10,
                }}
              >
                <Text
                  style={{
                    fontSize: theme.fontSize?.lg ?? 16,
                    fontWeight: "600",
                    color: c.foreground,
                  }}
                >
                  {translate("title")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => add(true)}
                  style={{ paddingVertical: 10 }}
                >
                  <Text style={{ color: c.accent, fontWeight: "600" }}>
                    {canResume(host.id)
                      ? t("继续连接飞书", "Resume Feishu setup")
                      : t("＋ 添加机器人", "＋ Add bot")}
                  </Text>
                </Pressable>
              </View>
              {channels.length > 1 && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                  {channels.map((row) => {
                    const active = channel?.connection === row.connection;
                    const state = row.disabled
                      ? t("已停用", "Disabled")
                      : row.ready
                        ? t("已连接", "Connected")
                        : t("未就绪", "Not ready");
                    return (
                      <Pressable
                        key={row.connection}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => select(row.connection)}
                        style={{
                          maxWidth: "100%",
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          borderRadius: 9,
                          borderWidth: 1,
                          borderColor: active ? c.accent : c.border,
                          gap: 4,
                        }}
                      >
                        <Text numberOfLines={1} style={{ fontWeight: "600", color: c.foreground }}>
                          {row.botName ?? (row.domain === "lark" ? "Lark" : t("飞书", "Feishu"))} ·
                          …{row.management?.app ?? "?"}
                        </Text>
                        <Text
                          style={{
                            fontSize: theme.fontSize?.sm ?? 12,
                            color: row.disabled
                              ? c.foregroundMuted
                              : row.ready
                                ? c.statusSuccess
                                : c.statusWarning,
                          }}
                        >
                          {state}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </View>
          )}
          {channel && (
            <ChannelDetails
              key={channel.connection + ":" + channel.disabled + ":" + channel.management?.revision}
              {...props}
              channel={channel}
              refresh={refresh}
            />
          )}
        </>
      )}
    </View>
  );
}

function ChannelDetails({
  theme,
  layout,
  host,
  navigation,
  channel,
  refresh,
}: PluginSurfaceProps & { channel: ChannelSnapshot; refresh: () => void }) {
  const connection = channel.connection ?? "primary";
  const manage = useRpc(lifecycleRpc);
  const [remove, setRemove] = useState(false);
  const [issue, setIssue] = useState(false);
  const info = channel.management;
  const lifecycle = async (action: "disable" | "enable" | "remove") => {
    if (busy || !info?.revision) return;
    setBusy(true);
    setIssue(false);
    try {
      const result = await manage({ connection, revision: info.revision, action });
      setIssue(!result.changed);
    } catch {
      setIssue(true);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const { locale } = useTranslation(messages);
  const english = !locale.toLowerCase().startsWith("zh");
  const t = (zh: string, en: string) => (english ? en : zh);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const c = theme.colors,
    base = theme.fontSize?.base ?? 14,
    sm = theme.fontSize?.sm ?? 12;
  const title = { fontSize: base, color: c.foreground, fontWeight: "600" as const };
  const muted = { color: c.foregroundMuted, fontSize: sm };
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

  const change = useRpc(groupRpc);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const update = async (id: string, action: "approve" | "restore" | "block") => {
    if (busy) return;
    setBusy(true);
    setConfirm(null);
    try {
      const result = await change({ connection, id, action });
      setFailure(!result.changed);
      refresh();
    } catch {
      setFailure(true);
    } finally {
      setBusy(false);
    }
  };

  const section = { gap: 8, paddingTop: 14, borderTopWidth: 1, borderTopColor: c.border };
  const inline = { ...line, justifyContent: "flex-start" as const, rowGap: 4, columnGap: 12 };
  const taskCounts = (route: RouteStatus) => {
    const summary = [
      route.active > 0 && t("执行中 ", "Active ") + route.active,
      route.queued > 0 && t("排队 ", "Queued ") + route.queued,
    ]
      .filter(Boolean)
      .join(" · ");
    return summary ? <Text style={muted}>{summary}</Text> : null;
  };
  const issues = (route: RouteStatus) => (
    <>
      {route.attention > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: expanded === route.id }}
          onPress={() => setExpanded(expanded === route.id ? null : route.id)}
          style={{ paddingVertical: 6 }}
        >
          <Text style={{ color: c.statusWarning }}>
            {t("需关注 ", "Attention ")}
            {route.attention} ·{" "}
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
              {issue.direction === "outbox" ? t("发出", "Outgoing") : t("接收", "Incoming")} ·{" "}
              {issue.request && issue.request + " · "}
              {issue.code === "another_prompt_joined_the_turn"
                ? t(
                    "同一轮有其他输入，未转发结果",
                    "Another input joined this turn. Result withheld.",
                  )
                : (english ? issue.state : (labels[issue.state] ?? issue.state)) + " " + issue.code}
            </Text>
            {issue.agent && navigation && (
              <Pressable
                accessibilityRole="button"
                hitSlop={6}
                onPress={() => navigation.openAgent({ agentId: issue.agent!, serverId: host.id })}
              >
                <Text style={{ ...muted, color: c.accent }}>{t("打开会话", "Open session")}</Text>
              </Pressable>
            )}
          </View>
        ))}
      {expanded === route.id && route.attention > route.issues.length && (
        <Text style={muted}>
          {t("更多记录", "Additional records")} · {route.attention - route.issues.length}
        </Text>
      )}
      {route.canManageTasks && channel.state === "running" && (
        <TaskArchive
          connection={connection}
          key={"tasks:" + JSON.stringify([host.id, info?.revision, route.id])}
          route={route.id}
          host={host}
          theme={theme}
          {...(navigation ? { navigation } : {})}
          english={english}
        />
      )}
      {route.hasActivity && (
        <RecentActivity
          connection={connection}
          key={JSON.stringify([host.id, info?.revision, route.id])}
          host={host}
          route={route.id}
          theme={theme}
          {...(navigation ? { navigation } : {})}
          english={english}
        />
      )}
    </>
  );

  const [panel, setPanel] = useState<string>();
  const [groupId, setGroupId] = useState<string>();
  const settings = useSettings(preferences);
  const groups = channel.groupDefaults;
  const managed = info?.kind === "simple" || info?.canEdit;
  const platform = channel.domain === "lark" ? "Lark" : t("飞书", "Feishu");
  const status = channel.disabled
    ? t("已停用", "Disabled")
    : info?.kind === "new"
      ? t("未配置", "Not configured")
      : channel.ready
        ? t("已连接", "Connected")
        : channel.state === "starting"
          ? t("连接中", "Connecting")
          : channel.state === "stopped"
            ? t("未启动", "Stopped")
            : t("等待重连", "Reconnecting");
  const active = groups?.groups.filter((g) => g.state === "active").length ?? 0;
  const pending = groups?.groups.filter((g) => g.state === "pending").length ?? 0;
  const records = channel.routes.filter((r) => r.hasActivity || r.attention || r.canManageTasks);
  const alertCount = records.reduce((n, r) => n + r.attention, 0);
  const labelFor = (route: RouteStatus) => {
    const group = groups?.groups.find((g) => g.id === route.id);
    if (group) return group.name || t("群聊", "Group") + " · …" + group.chatId.slice(-6);
    if (route.type === "group") return route.id;
    if (info?.direct) return t("独立私聊", "Individual DM") + " · " + route.id.slice(-6);
    return t("私聊", "Direct messages") + (managed ? "" : " · " + route.id);
  };
  const link = { color: c.accent, fontSize: base, fontWeight: "500" as const };
  const sessionRow = (r: RouteStatus) => {
    const id = r.session;
    if (!id) return null;
    return (
      <View style={line}>
        <Text selectable style={{ color: c.foreground, fontSize: base, flexShrink: 1 }}>
          {r.sessionTitle ?? t("会话", "Session") + " · " + id.slice(0, 8)}
        </Text>
        {navigation && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              t("打开会话", "Open session") + " · " + (r.sessionTitle ?? labelFor(r))
            }
            hitSlop={8}
            onPress={() => navigation.openAgent({ agentId: id, serverId: host.id })}
          >
            <Text style={link}>{t("打开会话", "Open session")}</Text>
          </Pressable>
        )}
      </View>
    );
  };
  const disclosure = (id: string, label: string, summary: string, body: ReactNode) => {
    const open = panel === id;
    return (
      <View style={{ ...section, paddingTop: 0 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          style={{ ...line, paddingVertical: 14 }}
          onPress={() => {
            setPanel(open ? undefined : id);
            setRemove(false);
            setExpanded(null);
          }}
        >
          <Text style={title}>{label}</Text>
          <View style={inline}>
            {!!summary && (
              <Text
                style={{
                  ...muted,
                  color: id === "records" && alertCount ? c.statusWarning : c.foregroundMuted,
                }}
              >
                {summary}
              </Text>
            )}
            <Text style={muted}>{open ? "▴" : "▾"}</Text>
          </View>
        </Pressable>
        {open && <View style={{ gap: 12, paddingBottom: 14 }}>{body}</View>}
      </View>
    );
  };
  const shareSummary = groups && (
    <View style={{ gap: 5 }}>
      <Text style={muted}>
        {t("工作区", "Workspace")} ·{" "}
        {groups.workspace.split("/").filter(Boolean).pop() || groups.workspace}
      </Text>
      <Text style={muted}>
        {t("角色", "Profile")} · {info?.profile?.name ?? t("默认", "Default")} ·{" "}
        {info?.profile?.provider === "omp"
          ? t("OMP 询问权限", "OMP Ask")
          : t("Codex 只读", "Read-only Codex")}
      </Text>
      <Text style={muted}>
        {t("可提问", "Can ask")} ·{" "}
        {groups.access === "all"
          ? t("全体群成员", "Everyone")
          : groups.access === "members"
            ? t(
                "你和另外 " + (info?.memberIds?.length ?? 0) + " 位成员",
                "You and " + (info?.memberIds?.length ?? 0) + " additional member(s)",
              )
            : t("仅自己", "Only you")}
      </Text>
    </View>
  );
  return (
    <View style={{ gap: 14, paddingBottom: 16 }}>
      <View style={card}>
        <View style={line}>
          <Text style={{ ...title, fontSize: theme.fontSize?.lg ?? 16, flexShrink: 1 }}>
            {channel.botName
              ? channel.botName + " · " + platform
              : platform + (info?.app ? " · …" + info.app : "")}
          </Text>
          <Text style={{ ...muted, color: channel.ready ? c.statusSuccess : c.statusWarning }}>
            {status}
          </Text>
        </View>

        {!!channel.fault && (
          <Text selectable style={muted}>
            {english
              ? "Check the host configuration and reload IM Bridge · " + channel.fault
              : (faults[channel.fault] ?? channel.fault)}
          </Text>
        )}
        {info && editing && (info.kind === "new" || managed) ? (
          <ConnectionEditor
            connection={connection}
            key={host.id + (info.revision ?? "")}
            theme={theme}
            host={host}
            info={info}
            confirm={channel.groupDefaults?.requireConfirmation ?? true}
            english={english}
            done={() => {
              setEditing(false);
              refresh();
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
            {info?.kind === "new" && (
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
                  {canResume(host.id)
                    ? t("继续连接飞书", "Resume Feishu setup")
                    : t("连接飞书", "Connect Feishu")}
                </Text>
              </Pressable>
            )}

            {info?.kind === "advanced" && !managed && (
              <Text style={muted}>
                {t("此连接由主机配置文件管理。", "This connection is managed on the host.")}
              </Text>
            )}
          </>
        )}
        {!editing &&
          channel.routes
            .filter((r) => !groups?.groups.some((g) => g.id === r.id))
            .map((route) => (
              <View key={route.id} style={section}>
                <View style={line}>
                  <Text style={{ ...title, flexShrink: 1 }}>{labelFor(route)}</Text>
                  <Text style={muted}>
                    {route.type === "p2p" && route.users === 1
                      ? t("仅本人", "Private")
                      : (route.taskMode ??
                        (route.type === "group" ? t("群聊", "Group") : t("私聊", "DM")))}
                  </Text>
                </View>
                {sessionRow(route)}
                {route.projects > 0 && (
                  <Text style={muted}>{t("已配置项目", "Projects") + " · " + route.projects}</Text>
                )}
                {taskCounts(route)}
              </View>
            ))}
        {!editing && info?.direct && (
          <View style={section}>
            <Text style={title}>
              {t("私聊 · 每人独立会话", "Direct messages · One session per person")}
            </Text>
            {shareSummary}
          </View>
        )}
        {!editing && groups && !info?.disableGroups && (
          <View style={section}>
            <View style={line}>
              <Text style={title}>{t("群聊", "Groups") + " · " + active}</Text>
              <Text style={{ ...muted, color: pending ? c.statusWarning : c.foregroundMuted }}>
                {pending
                  ? t("待确认 ", "Pending ") + pending
                  : groups.requireConfirmation
                    ? t("新群需确认", "Approve new groups")
                    : t("新群自动接入", "Auto-join groups")}
              </Text>
            </View>
            {!info?.direct && shareSummary}
            <Text style={muted}>
              {t(
                "群内 @ 共享上下文，答复全群可见。",
                "Mentions share group context. Everyone sees replies.",
              )}
            </Text>
            {!active && !pending && (
              <Text style={muted}>
                {t(
                  "邀请机器人入群后，在新消息中 @ 它。",
                  "Invite the bot, then mention it in a new message.",
                )}
              </Text>
            )}
            {groups.groups.map((group) => {
              const route = channel.routes.find((r) => r.id === group.id);
              const opened = groupId === group.id;
              const active = group.state === "active",
                pending = group.state === "pending";
              const label = pending
                ? t("允许接入", "Approve")
                : active
                  ? t("停用此群", "Disable group")
                  : t("恢复此群", "Restore group");
              const duplicate = groups.groups.some(
                (other) => other.id !== group.id && other.name === group.name,
              );
              return (
                <View key={group.id} style={{ ...section, paddingTop: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: opened || pending }}
                    disabled={pending}
                    onPress={() => {
                      setGroupId(opened ? undefined : group.id);
                      setConfirm(null);
                    }}
                    style={{ ...line, paddingVertical: 7 }}
                  >
                    <Text style={{ ...title, flexShrink: 1 }}>
                      {group.name || t("群聊", "Group")}
                      {(duplicate || !group.name) && " · …" + group.chatId.slice(-6)}
                    </Text>
                    <Text
                      style={{
                        ...muted,
                        color: pending
                          ? c.statusWarning
                          : active
                            ? c.statusSuccess
                            : c.foregroundMuted,
                      }}
                    >
                      {pending
                        ? t("待确认", "Pending")
                        : active
                          ? t("已接入", "Active")
                          : t("已停用", "Disabled")}
                      {!pending && (opened ? "  ▴" : "  ▾")}
                    </Text>
                  </Pressable>
                  {route && sessionRow(route)}
                  {route && !route.session && channel.ready && (
                    <Text style={muted}>
                      {t(
                        "首次在群里 @ 机器人提问后建立会话。",
                        "Mention the bot to start the group conversation.",
                      )}
                    </Text>
                  )}
                  {route && taskCounts(route)}
                  {(opened || pending) && (
                    <>
                      {confirm !== group.id && (
                        <Text selectable style={muted}>
                          {t("群 ID", "Chat ID")} · {group.chatId}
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
                                  "确认群成员可以共享对话并查看该工作区的答复。此前忽略的消息不会重放，请重新 @机器人。",
                                  "Confirm this group can share context and see answers from this workspace. Mention the bot again. Ignored messages are not replayed.",
                                )}
                          </Text>
                        </>
                      )}
                      <View style={line}>
                        <View style={{ ...inline, columnGap: 20 }}>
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
                    </>
                  )}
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
        {!editing && !groups && managed && (
          <Text style={muted}>{t("群聊未启用", "Group chats off")}</Text>
        )}
        {!editing && managed && !info?.agent && !info?.direct && (
          <Text style={muted}>{t("私聊未启用", "Direct messages off")}</Text>
        )}
        {!editing && channel.ready && (managed || groups) && (
          <Text style={muted}>
            {t(
              "发送 /task 任务内容，另开独立话题。",
              "Send /task followed by a description to start a separate topic.",
            )}
          </Text>
        )}
        {!editing && !channel.disabled && info?.kind !== "new" && (
          <View style={section}>
            <ConnectionCheck
              connection={connection}
              key={connection}
              theme={theme}
              english={english}
              pending={pending}
              refresh={refresh}
              heading={
                managed ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => setEditing(true)}
                  >
                    <Text style={link}>{t("编辑配置", "Edit settings")}</Text>
                  </Pressable>
                ) : (
                  <View />
                )
              }
            />
          </View>
        )}
      </View>
      {!editing && info?.kind !== "new" && (
        <View style={{ paddingHorizontal: 4 }}>
          {!!records.length &&
            disclosure(
              "records",
              t("任务与记录", "Tasks and activity"),
              alertCount ? t(alertCount + " 条需核对", alertCount + " to review") : "",
              records.map((route) => (
                <View key={route.id} style={{ gap: 6 }}>
                  <Text style={title}>{labelFor(route)}</Text>
                  {issues(route)}
                </View>
              )),
            )}
          {disclosure(
            "preferences",
            t("进度显示", "Progress details"),
            t("所有机器人共用", "All bots"),
            <>
              {(["hidePrivateProgressDetails", "hideProgressDetails"] as const).map((key) => {
                const direct = key === "hidePrivateProgressDetails";
                const label = direct
                  ? t("私聊进度详情", "Private chat progress")
                  : t("群聊进度详情", "Group chat progress");
                return (
                  <View key={key} style={line}>
                    <View style={{ flex: 1, gap: 5 }}>
                      <Text style={title}>{label}</Text>
                      <Text style={muted}>
                        {direct
                          ? t(
                              "在所有私聊中显示阶段说明、任务步骤和工具活动摘要。",
                              "Show milestones, steps and tool summaries in all private chats.",
                            )
                          : t(
                              "所有连接共用此设置。仅在允许展示进度的群里显示详情，全群可见。",
                              "Applies to all connections. Everyone in eligible groups can see progress details.",
                            )}
                      </Text>
                    </View>
                    {settings.status === "ready" && (
                      <Switch
                        accessibilityLabel={label}
                        value={!settings.values[key]}
                        disabled={settings.saving}
                        onValueChange={(v) =>
                          void settings.save({ ...settings.values, [key]: !v }, settings.revision)
                        }
                      />
                    )}
                  </View>
                );
              })}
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
            </>,
          )}
          {info?.revision &&
            disclosure(
              "admin",
              t("管理机器人", "Manage bot"),
              channel.disabled ? t("已停用", "Disabled") : "",
              <>
                <Text selectable style={muted}>
                  {host.label} · App ID …{info.app}
                </Text>
                {groups && (
                  <Text selectable style={muted}>
                    {t("共享目录", "Shared directory")} · {groups.workspace}
                  </Text>
                )}
                <View style={section}>
                  {remove && (
                    <Text style={muted}>
                      {t(
                        "移除此应用凭据和连接配置？本机历史与 Paseo 会话会保留。",
                        "Remove this connection and its credentials? Local history and Paseo sessions will remain.",
                      )}
                    </Text>
                  )}
                  <View style={inline}>
                    {remove ? (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        style={{ paddingVertical: 10 }}
                        onPress={() => setRemove(false)}
                      >
                        <Text style={{ color: c.foreground }}>{t("取消", "Cancel")}</Text>
                      </Pressable>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        style={{ paddingVertical: 10 }}
                        onPress={() => void lifecycle(channel.disabled ? "enable" : "disable")}
                      >
                        <Text style={{ color: channel.disabled ? c.accent : c.statusWarning }}>
                          {channel.disabled
                            ? t("启用连接", "Enable connection")
                            : t("停用连接", "Disable connection")}
                        </Text>
                      </Pressable>
                    )}
                    {channel.disabled && info.kind === "simple" && (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        style={{ paddingVertical: 10 }}
                        onPress={() => (remove ? void lifecycle("remove") : setRemove(true))}
                      >
                        <Text style={{ color: c.statusDanger }}>
                          {remove
                            ? t("确认移除", "Confirm removal")
                            : t("移除连接", "Remove connection")}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                  {issue && (
                    <Text accessibilityRole="alert" style={{ color: c.statusWarning }}>
                      {t(
                        "更改失败。请等待任务和投递结束，刷新后再试。",
                        "Change failed. Wait for pending work and deliveries, refresh and retry.",
                      )}
                    </Text>
                  )}
                </View>
              </>,
            )}
        </View>
      )}
    </View>
  );
}
export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "connections",
    title: messages.message("title"),
    icon: bridgeIcon,
    Component: (props) => <BridgeSettings key={props.host.id} {...props} />,
  });
}
