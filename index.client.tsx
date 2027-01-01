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
import { useState } from "react";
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
  const { locale } = useTranslation(messages);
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
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              {channels.length > 1 &&
                channels.map((row) => {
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
                        {row.management?.profile?.name ??
                          (row.domain === "lark" ? "Lark" : t("飞书", "Feishu"))}{" "}
                        · …{row.management?.app ?? "?"}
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
              <Pressable
                accessibilityRole="button"
                onPress={() => add(true)}
                style={{ padding: 10 }}
              >
                <Text style={{ color: c.accent, fontWeight: "600" }}>
                  {canResume(host.id)
                    ? t("继续连接飞书", "Resume Feishu setup")
                    : t("＋ 添加连接", "＋ Add connection")}
                </Text>
              </Pressable>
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
  const { locale, t: translate } = useTranslation(messages);
  const english = !locale.toLowerCase().startsWith("zh");
  const t = (zh: string, en: string) => (english ? en : zh);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const c = theme.colors,
    base = theme.fontSize?.base ?? 14,
    sm = theme.fontSize?.sm ?? 12;
  const title = { fontSize: base, color: c.foreground, fontWeight: "600" as const };
  const muted = { fontSize: sm, color: c.foregroundMuted };
  const heading = (
    <Text style={{ ...title, fontSize: theme.fontSize?.lg ?? 16 }}>{translate("title")}</Text>
  );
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
  const update = async (
    id: string,
    action: "approve" | "restore" | "block" | "chat" | "thread",
  ) => {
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
  const settings = useSettings(preferences);

  const section = { gap: 8, paddingTop: 14, borderTopWidth: 1, borderTopColor: c.border };
  const inline = { ...line, justifyContent: "flex-start" as const, rowGap: 4, columnGap: 12 };
  const taskCounts = (route: RouteStatus) => (
    <View style={{ ...inline, columnGap: 18 }}>
      <Text style={muted}>
        {t("执行中", "Active")} {route.active}
      </Text>
      <Text style={muted}>
        {t("排队", "Queued")} {route.queued}
      </Text>
      <Text style={route.attention ? { ...muted, color: c.statusWarning } : muted}>
        {t("需关注", "Attention")} {route.attention}
      </Text>
    </View>
  );
  const issues = (route: RouteStatus) => (
    <>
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
              {issue.direction === "outbox" ? t("发出", "Outgoing") : t("接收", "Incoming")} ·{" "}
              {english ? issue.state : (labels[issue.state] ?? issue.state)} {issue.code}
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
  return (
    <View style={{ gap: 16, paddingBottom: 16, backgroundColor: c.surface0 }}>
      {editing || channel.disabled ? (
        heading
      ) : (
        <ConnectionCheck
          connection={connection}
          key={host.id + ":" + (info?.revision ?? info?.kind ?? "")}
          theme={theme}
          english={english}
          heading={heading}
          pending={channel.groupDefaults?.groups.filter((g) => g.state === "pending").length ?? 0}
          refresh={refresh}
        />
      )}
      <View key={channel.channel} style={card}>
        <View style={line}>
          <View style={{ flex: 1, gap: 5 }}>
            <View style={inline}>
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
                {channel.disabled
                  ? t("已停用", "Disabled")
                  : info?.kind === "new"
                    ? t("未配置", "Not configured")
                    : channel.ready
                      ? t("已连接", "Connected")
                      : channel.state === "stopped"
                        ? t("未启动", "Stopped")
                        : channel.state === "starting"
                          ? t("连接中", "Connecting")
                          : t("等待重连", "Reconnecting")}
              </Text>
            </View>{" "}
            {info?.app && (
              <Text style={muted}>
                {host.label} · App ID …{info.app}
              </Text>
            )}
          </View>
          {!channel.disabled && !editing && info?.kind === "simple" && (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => setEditing(true)}
              style={{
                borderColor: c.border,
                borderWidth: 1,
                borderRadius: 8,
                paddingHorizontal: 12,
                paddingVertical: 8,
              }}
            >
              <Text style={{ color: c.foreground, fontSize: base }}>
                {t("编辑连接", "Edit connection")}
              </Text>
            </Pressable>
          )}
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
            {info?.agent && (
              <View style={section}>
                <View style={line}>
                  <View style={inline}>
                    <Text style={title}>{t("私聊", "Direct messages")}</Text>
                    {info.kind === "simple" && (
                      <Text style={muted}>{t("仅自己", "Owner only")}</Text>
                    )}
                  </View>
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
                      {navigation ? t("打开会话", "Open session") : t("会话", "Session")} ·{" "}
                      {info.agent.slice(0, 8)}
                    </Text>
                  </Pressable>
                </View>
                {info.kind === "simple" &&
                  channel.routes
                    .filter((r) => r.type === "p2p")
                    .map((route) => (
                      <View key={route.id} style={{ gap: 6 }}>
                        {channel.state === "running" && taskCounts(route)}
                        {issues(route)}
                      </View>
                    ))}
              </View>
            )}
            {info?.kind === "simple" && !info.agent && !info.direct && (
              <Text style={muted}>
                {t("私聊未启用 · 仅群聊", "Direct messages off · Groups only")}
              </Text>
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
          </>
        )}
        {!editing &&
          channel.routes
            .filter(
              (route) =>
                !(info?.kind === "simple" && info.agent && route.type === "p2p") &&
                !channel.groupDefaults?.groups.some((g) => g.id === route.id),
            )
            .map((route) => (
              <View key={route.id} style={section}>
                <View style={line}>
                  <Text selectable style={title}>
                    {route.type === "p2p" && /^personal(-|$)/.test(route.id)
                      ? t("默认私聊", "Default DM")
                      : route.type === "p2p" && info?.direct
                        ? t("独立私聊", "Individual DM") + " · " + route.id.slice(-6)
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
                {channel.state === "running" && taskCounts(route)}
                {issues(route)}
              </View>
            ))}
        {!editing && channel.groupDefaults && (
          <View style={section}>
            <Text style={title}>
              {info?.profile?.name ?? t("默认角色", "Default profile")} ·{" "}
              {info?.profile?.provider === "omp"
                ? t("OMP 询问权限", "OMP Ask")
                : t("Codex 只读", "Read-only Codex")}
            </Text>
            <Text style={muted} selectable>
              {channel.groupDefaults.workspace}
            </Text>
            {info?.direct && (
              <Text style={muted}>
                {t("独立私聊 · 每人一个会话", "Individual DMs · One session per user")}
              </Text>
            )}
            <Text style={muted}>
              {channel.groupDefaults.access === "owner"
                ? t("仅自己", "Owner only")
                : channel.groupDefaults.access === "members"
                  ? t("指定成员", "Selected members") + " · " + (info?.memberIds?.length ?? 0)
                  : t("全体群成员", "All group members")}
            </Text>
          </View>
        )}
        {!editing && !info?.disableGroups && channel.groupDefaults && (
          <View style={section}>
            <View style={line}>
              <View style={inline}>
                <Text style={title}>{t("群聊", "Groups")}</Text>
                <Text style={muted}>
                  {channel.groupDefaults.requireConfirmation
                    ? t("新群需确认", "Approval required")
                    : t("自动接入", "Automatic")}
                </Text>
              </View>
              <Text style={muted}>
                {t("已接入", "Active groups")}{" "}
                {channel.groupDefaults.groups.filter((g) => g.state === "active").length} ·{" "}
                {t("待确认", "Pending")}{" "}
                {channel.groupDefaults.groups.filter((g) => g.state === "pending").length}
              </Text>
            </View>
            <Text style={muted}>{t("答复全群可见", "Replies are visible to everyone")}</Text>
            <Text style={muted}>
              {channel.groupDefaults.groups.some((g) => g.state === "active")
                ? t(
                    "@机器人 直接提问，发送 @机器人 /task 任务内容 开启独立话题。",
                    "Mention the bot to chat. Mention it with /task and a description for a separate topic.",
                  )
                : t(
                    "将机器人加入群聊，在新消息中 @机器人 提问。",
                    "Invite the bot to a group and mention it in a new message.",
                  )}
              {channel.groupDefaults.requireConfirmation &&
                channel.groupDefaults.groups.some((g) => g.state === "pending") &&
                t("请先确认待接入的群，再重新提问。", "Approve pending groups, then ask again.")}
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
                <View key={group.id} style={section}>
                  <View style={line}>
                    <View style={{ ...inline, flex: 1 }}>
                      <Text selectable style={{ ...title, flexShrink: 1 }}>
                        {group.name || t("群聊", "Group")}
                      </Text>
                      <Text selectable style={muted}>
                        …{group.chatId.slice(-8)}
                      </Text>
                    </View>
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
                    </Text>
                  </View>
                  {group.mode && (active || pending) && (
                    <View style={line}>
                      <View style={{ flex: 1, gap: 4 }}>
                        <Text style={title}>{t("对话模式", "Conversation mode")}</Text>
                        <Text style={muted}>
                          {group.mode === "chat"
                            ? t(
                                "普通 @ 共享本群上下文，直接在群里回复。独立任务用 /task。",
                                "Mentions share this group’s context and replies appear in chat. Use /task for a separate topic.",
                              )
                            : t(
                                "话题模式 · 每次新 @ 都开启独立话题。",
                                "Topic mode · Each new mention starts a separate topic.",
                              )}
                        </Text>
                      </View>
                      <Switch
                        accessibilityLabel={
                          t("对话模式", "Conversation mode") +
                          " · " +
                          (group.name || group.chatId.slice(-8))
                        }
                        disabled={busy}
                        value={group.mode === "chat"}
                        onValueChange={(v) => void update(group.id, v ? "chat" : "thread")}
                      />
                    </View>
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
                  <View style={line}>
                    {route && taskCounts(route)}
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
                  </View>{" "}
                  {route && issues(route)}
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
        {!editing && info?.revision && (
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
                    {remove ? t("确认移除", "Confirm removal") : t("移除连接", "Remove connection")}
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
        )}
        {!editing && info?.kind !== "new" && (
          <View style={section}>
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
          </View>
        )}
        {channel.compatibilityHttp && (
          <Text style={muted}>
            {t("本机 CLI / MCP 兼容接口已启用", "Local CLI / MCP compatibility enabled")}
          </Text>
        )}
      </View>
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
