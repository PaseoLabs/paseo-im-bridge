import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { View, Text, Pressable, TextInput, Switch } from "react-native";
import {
  connectRpc,
  type Management,
  type Options,
  type Result,
  type Target,
} from "../shared/connect.js";

type Props = Pick<PluginSurfaceProps, "theme" | "host"> & {
  info: Management;
  confirm: boolean;
  english: boolean;
  connection: string;
  done: (saved?: string) => void;
};
type Session = Extract<Result, { session: string }>;
type T = (zh: string, en: string) => string;

// Keep only a short-lived handle in this client process. Never persist a
// credential or verification code in device settings or a query cache.
const drafts = new Map<
  string,
  {
    appId: string;
    session: string;
    agent: string | null;
    workspace: string | null;
    profile?: Target["profile"];
    direct?: boolean | undefined;
    members: string;
    dm: boolean;
    groups: boolean;
    confirm: boolean;
  }
>();
export const canResume = (hostId: string) => drafts.has(hostId);

export function Picker({
  theme,
  items,
  label,
  selected,
  change,
  t,
}: {
  theme: Props["theme"];
  items: Options["agents"];
  label: string;
  selected: string | null;
  change: (id: string) => void;
  t: T;
}) {
  const [open, setOpen] = useState(!selected);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(6);
  const c = theme.colors;
  const active = items.find((item) => item.id === selected);
  const filtered = items.filter((item) =>
    (item.label + " " + item.id).toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ paddingVertical: 8, gap: 4 }}
      >
        <Text style={{ color: c.foreground, fontWeight: "600" }}>{label}</Text>
        <Text style={{ color: c.accent }}>
          {active?.label ??
            (selected
              ? t("原目标不可用，请重新选择", "Previous destination unavailable. Choose another.")
              : t("请选择", "Select"))}{" "}
          {open ? "▴" : "▾"}
        </Text>
      </Pressable>
      {open && (
        <>
          <TextInput
            accessibilityLabel={label}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t("按名称或 ID 搜索", "Search by name or ID")}
            placeholderTextColor={c.foregroundMuted}
            style={{
              color: c.foreground,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 8,
              padding: 10,
            }}
            value={search}
            onChangeText={(value) => {
              setSearch(value);
              setLimit(6);
            }}
          />
          {!filtered.length && (
            <Text style={{ color: c.foregroundMuted }}>
              {t(
                "没有可选项。请检查搜索条件，或在 Paseo 中创建后刷新。",
                "No matches. Check your search or create one in Paseo and refresh.",
              )}
            </Text>
          )}
          {filtered.slice(0, limit).map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityState={{ selected: selected === item.id }}
              onPress={() => {
                change(item.id);
                setOpen(false);
              }}
              style={{ paddingVertical: 9, borderBottomWidth: 1, borderColor: c.border }}
            >
              <Text style={{ color: selected === item.id ? c.accent : c.foreground }}>
                {item.label}
              </Text>
            </Pressable>
          ))}
          {filtered.length > limit && (
            <Pressable
              accessibilityRole="button"
              onPress={() => setLimit(limit + 10)}
              style={{ paddingVertical: 10 }}
            >
              <Text style={{ color: c.accent }}>{t("显示更多", "Show more")}</Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}

export function ConnectionEditor({ connection, theme, host, info, english, confirm, done }: Props) {
  const t: T = (zh, en) => (english ? en : zh);
  const c = theme.colors;
  const title = {
    color: c.foreground,
    fontWeight: "600" as const,
    fontSize: theme.fontSize?.base ?? 14,
  };
  const muted = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const field = {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: c.border,
    color: c.foreground,
  };
  const call = useRpc(connectRpc);
  const fresh = info.kind === "new";
  const [appId, setAppId] = useState(() => (fresh ? (drafts.get(host.id)?.appId ?? "") : ""));
  const [secret, setSecret] = useState("");
  const draft = fresh ? drafts.get(host.id) : undefined;
  const [stage, setStage] = useState<Session | undefined>(() =>
    draft ? { state: "connecting", session: draft.session } : undefined,
  );
  const session = useRef<string | null>(draft?.session ?? null);
  const [discard, setDiscard] = useState(false);
  const [showSetup, setShowSetup] = useState(false);
  const alive = useRef(true);
  const request = useRef(0);
  const [options, setOptions] = useState<Options>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pollFailures, setPollFailures] = useState(0);
  const [review, setReview] = useState(false);
  const [dm, setDm] = useState(draft?.dm ?? !!info.agent);
  const [groups, setGroups] = useState(draft?.groups ?? (!!info.workspace && !info.disableGroups));
  const [members, setMembers] = useState(draft?.members ?? info.memberIds?.join("\n") ?? "");
  const memberIds = [...new Set(members.split(/[\s,，]+/).filter(Boolean))];
  const [target, setTarget] = useState<Omit<Target, "workspaceLabel">>({
    agent: draft?.agent ?? info.agent ?? null,
    workspace: draft?.workspace ?? info.workspace ?? null,
    profile: draft ? draft.profile : info.profile,
    direct: draft?.direct ?? info.direct ?? false,
    confirm: draft?.confirm ?? confirm,
  });
  const shared = groups || !!target.direct;
  const invoke = useRef(call);
  invoke.current = call;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current++;
    };
  }, []);
  useEffect(() => {
    if (stage && session.current === stage.session)
      drafts.set(host.id, { appId, session: stage.session, dm, groups, members, ...target });
  }, [stage, host.id, dm, groups, members, target, appId]);
  const errors: Record<string, string> = {
    rpc:
      pollFailures > 0 && pollFailures < 3
        ? t("主机连接中断，正在自动重试…", "Host connection lost. Retrying…")
        : t("主机连接中断，请重新检查。", "Check the connection to your host."),
    start_rpc: t(
      "连接结果未收到，请检查主机连接并重新输入密钥。如果另一个窗口正在验证，请回到该窗口。",
      "No response from the host. Check the connection and re-enter the secret. If verification is active in another window, continue there.",
    ),
    duplicate: t(
      "这个飞书应用已经连接，请选择其他应用。",
      "Already connected. Choose a different Feishu app.",
    ),
    credentials: t("请检查 App ID 和 App Secret。", "Check the App ID and App Secret."),
    expired: t("本次设置已过期，请重新连接。", "Setup expired. Reconnect to continue."),
    in_use: t(
      "另一个设置窗口正在验证，请在原窗口继续或取消。原窗口丢失时可重载 IM Bridge 后重试。",
      "Another setup is active. Continue or cancel there. Reload IM Bridge if the original window is gone.",
    ),
    connection: t(
      "连接失败。请确认凭据和机器人权限，然后重新连接。",
      "Connection failed. Check credentials and permissions, then reconnect.",
    ),
    conflict: t("配置已更改，请取消并刷新后重试。", "Configuration changed. Cancel and refresh."),
    host: t(
      "无法读取会话。请检查本机免密连接，密码主机请使用手动配置。",
      "Check the local connection. Password-protected hosts require manual setup.",
    ),
    target: t("所选目标已不可用，请重新选择。", "Destination unavailable. Choose again."),
    busy: t("仍有任务或投递，稍后再保存。", "Wait for tasks and deliveries to finish."),
    save: t(
      "保存失败，请检查主机连接和配置文件权限，再刷新。",
      "Save failed. Check the host connection and file permissions, then refresh.",
    ),
  };
  function clearSession() {
    // Editing one bot must not discard another bot's verification on this host.
    if (session.current && drafts.get(host.id)?.session === session.current) drafts.delete(host.id);
    session.current = null;
  }
  async function send(cmd: Parameters<typeof call>[0], beforeReview = false, poll = false) {
    const id = ++request.current;
    if (!poll) {
      setBusy(true);
      setError("");
    }
    try {
      const result = await invoke.current({ ...cmd, connection });
      if (!alive.current || id !== request.current) {
        if (cmd.action === "start" && "session" in result)
          void invoke
            .current({ connection, action: "cancel", session: result.session })
            .catch(() => {});
        return;
      }
      setPollFailures(0);
      if (result.state === "error") {
        setError(result.reason);
        if (result.reason === "target") {
          setReview(false);
          setOptions(undefined);
        }
        if (result.reason === "expired" || result.reason === "connection") {
          clearSession();
          setReview(false);
          setDiscard(false);
          setOptions(undefined);
          setShowSetup(false);
          setStage(undefined);
        }
      } else if (result.state === "options") {
        setOptions(result);
        const missing =
          (dm && !result.agents.some((a) => a.id === target.agent)) ||
          (shared &&
            !!target.profile &&
            !result.profiles?.some((p) => p.revision === target.profile?.revision)) ||
          (shared && !result.workspaces.some((w) => w.id === target.workspace));
        if (beforeReview && !missing) setReview(true);
        setError(beforeReview && missing ? "target" : "");
      } else if (result.state === "saved" || result.state === "cancelled") {
        clearSession();
        done(result.state === "saved" ? result.connection : undefined);
      } else if ("session" in result) {
        session.current = result.session;
        setStage(result);
        setError("");
      }
    } catch {
      if (id === request.current) {
        if (cmd.action === "check") setPollFailures((n) => n + 1);
        setError(cmd.action === "start" ? "start_rpc" : "rpc");
      }
    } finally {
      if (alive.current && id === request.current && !poll) setBusy(false);
    }
  }
  const sendCurrent = useRef(send);
  sendCurrent.current = send;
  const choose = !fresh || stage?.state === "verified";
  useEffect(() => {
    if (choose) void sendCurrent.current({ action: "options" });
  }, [choose]);
  useEffect(() => {
    if (!stage || choose || busy || pollFailures >= 3) return;
    const timer = setTimeout(
      () => void sendCurrent.current({ action: "check", session: stage.session }, false, true),
      1800 * 2 ** pollFailures,
    );
    return () => clearTimeout(timer);
  }, [stage, choose, busy, error, pollFailures]);
  function button(label: string, press: () => void, disabled = false, primary = false) {
    const off = busy || disabled;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: off }}
        disabled={off}
        onPress={press}
        style={{
          alignSelf: "flex-start",
          paddingVertical: 10,
          paddingHorizontal: primary ? 14 : 0,
          backgroundColor: primary ? c.surface0 : "transparent",
          borderRadius: 8,
          borderWidth: primary ? 1 : 0,
          borderColor: c.accent,
          opacity: off ? 0.55 : 1,
        }}
      >
        <Text style={{ color: c.accent, fontWeight: "600" }}>{label}</Text>
      </Pressable>
    );
  }
  const toggle = (label: string, value: boolean, onChange: (v: boolean) => void) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      <Text style={[title, { flex: 1 }]}>{label}</Text>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} />
    </View>
  );
  const agent = options?.agents.find((a) => a.id === target.agent);
  const workspace = options?.workspaces.find((w) => w.id === target.workspace);
  const role = target.profile;
  const permission =
    role?.provider === "omp"
      ? t("OMP · 询问权限", "OMP · Ask")
      : t("Codex · 只读", "Codex · Read only");
  const membersValid =
    memberIds.length <= 256 && memberIds.every((id) => /^ou_[a-zA-Z0-9_-]{1,250}$/.test(id));
  const valid =
    (dm || shared) &&
    (!dm || agent) &&
    (!shared ||
      (workspace &&
        membersValid &&
        (!role || options?.profiles?.some((p) => p.revision === role.revision))));
  const policy = target.confirm ? t("逐群确认", "Approve each group") : t("自动接入", "Automatic");
  return (
    <View style={{ gap: 12 }}>
      <Text style={muted}>
        {host.label} · {fresh ? t("连接飞书", "Connect Feishu") : t("调整连接", "Edit connection")}
      </Text>
      {!choose && !stage && (
        <>
          <Text style={title}>{t("准备专用机器人", "Use a dedicated bot")}</Text>
          <Text selectable style={muted}>
            {t(
              "在 open.feishu.cn/app 创建企业自建应用，启用机器人，先仅对自己开放。请勿复用正在接收事件的应用。",
              "Create an internal app at open.feishu.cn/app, enable the bot and restrict it to yourself. Do not reuse a bot with an event consumer.",
            )}
          </Text>
          <Text style={muted}>
            {t(
              "凭据通过当前连接提交到主机。仅在可信的安全连接上输入，保存后无法查看密钥。",
              "Only enter credentials on a trusted secure connection. The host stores the secret and will not display it again.",
            )}
          </Text>
          <TextInput
            style={field}
            accessibilityLabel="App ID"
            placeholder="App ID"
            placeholderTextColor={c.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            value={appId}
            onChangeText={setAppId}
          />
          <TextInput
            style={field}
            accessibilityLabel="App Secret"
            placeholder="App Secret"
            placeholderTextColor={c.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            autoComplete="off"
            value={secret}
            onChangeText={setSecret}
          />
          {button(
            t("建立长连接", "Start connection"),
            () => {
              void send({ action: "start", appId: appId.trim(), secret: secret.trim() });
              setSecret("");
            },
            !secret.trim() || !appId.trim(),
            true,
          )}
        </>
      )}
      {stage?.state === "connecting" && (
        <Text style={title}>{t("正在连接飞书…", "Connecting to Feishu…")}</Text>
      )}
      {error !== "rpc" && (stage?.state === "code" || stage?.state === "code_expired") && (
        <>
          <Text style={title}>{t("已建立长连接", "Connected to Feishu")}</Text>
          <Text style={muted}>
            {t(
              "新应用请先在飞书配置事件订阅并发布。已完成配置可直接验证。",
              "For a new app, configure event subscriptions and publish it first. If already configured, verify it now.",
            )}
          </Text>
          {button(
            showSetup
              ? t("收起配置说明", "Hide instructions")
              : t("查看飞书配置步骤", "Show Feishu setup steps"),
            () => setShowSetup(!showSetup),
          )}
          {showSetup && (
            <>
              <Text selectable style={muted}>
                {t(
                  "申请以下权限，最后一项仅群聊需要。",
                  "Request these permissions. The last one is for groups only.",
                )}
                {"\n"}im:message.p2p_msg:readonly · im:message:send_as_bot · im:message:readonly ·
                im:message:update · im:message.group_at_msg:readonly
              </Text>
              <Text selectable style={muted}>
                {t(
                  "在飞书开放平台选择长连接，订阅 im.message.receive_v1。要使用卡片按钮，请在「回调配置」中也选择长连接并订阅 card.action.trigger。发布并通过审批后再发送验证码。",
                  "Enable long connections and subscribe to im.message.receive_v1. For card buttons, also select long connections in Callback Configuration and subscribe to card.action.trigger. Publish and wait for approval before sending the code.",
                )}
              </Text>
            </>
          )}
          {stage.state === "code" ? (
            <>
              <Text style={title}>
                {t("私聊机器人发送以下验证码", "Send this code to your bot in a direct message")}
              </Text>
              <Text selectable style={{ color: c.accent, fontWeight: "600" }}>
                {stage.code}
              </Text>
              <Text style={muted}>
                {t(
                  "验证码有效期 5 分钟。请勿发到群里。无需等待机器人回复。",
                  "Valid for five minutes. Never post in a group. The bot will not reply.",
                )}
              </Text>
            </>
          ) : (
            <Text style={{ color: c.statusWarning }}>
              {t(
                "验证码已过期。应用发布后可在这里重新生成。",
                "Code expired. Generate another here when the app is published.",
              )}
            </Text>
          )}
          {button(
            t("重新生成验证码", "Generate another code"),
            () => void send({ action: "issue", session: stage.session }),
            false,
            stage.state === "code_expired",
          )}
        </>
      )}
      {choose && (
        <>
          {fresh && (
            <Text style={title}>
              {t(
                "已收到验证码。请确认是你本人发送的。",
                "Code received. Confirm you sent it yourself.",
              )}
            </Text>
          )}
          {options && !review && (
            <>
              {fresh
                ? toggle(
                    t("绑定我的已有私聊会话", "Link my existing private session"),
                    dm,
                    (value) => {
                      setDm(value);
                      if (value) setTarget({ ...target, direct: false });
                    },
                  )
                : info.agent && <Text style={title}>{t("私聊", "Direct messages")}</Text>}
              {dm && (
                <>
                  <Text style={muted}>
                    {t(
                      "选择专用会话。私聊可使用该会话已有权限。",
                      "Choose a dedicated session. Its existing permissions apply.",
                    )}
                  </Text>
                  <Picker
                    theme={theme}
                    t={t}
                    items={options.agents}
                    label={t("默认会话", "Default session")}
                    selected={target.agent}
                    change={(agent) => setTarget({ ...target, agent })}
                  />
                </>
              )}
              {!dm &&
                toggle(t("独立私聊", "Individual DMs"), !!target.direct, (direct) =>
                  setTarget({ ...target, direct }),
                )}
              {toggle(t("群聊", "Group chats"), groups, setGroups)}
              {shared && (
                <>
                  <Picker
                    theme={theme}
                    t={t}
                    items={options.workspaces}
                    label={
                      groups && !target.direct
                        ? t("新群默认工作区", "Default for new groups")
                        : t("共享工作区", "Shared workspace")
                    }
                    selected={target.workspace}
                    change={(workspace) => setTarget({ ...target, workspace })}
                  />
                  <Picker
                    theme={theme}
                    t={t}
                    items={[
                      { id: "default", label: t("默认 · Codex 只读", "Default · Read-only Codex") },
                      ...(options.profiles ?? []).map((p) => ({
                        id: p.revision,
                        label: p.name + " · " + p.provider,
                      })),
                    ]}
                    label={
                      groups && !target.direct
                        ? t("新群默认角色", "Default group profile")
                        : t("智能体角色", "Agent profile")
                    }
                    selected={role?.revision ?? "default"}
                    change={(id) =>
                      setTarget({
                        ...target,
                        profile: options.profiles?.find((p) => p.revision === id),
                      })
                    }
                  />
                  <Text style={muted}>
                    {permission} ·{" "}
                    {t(
                      "独立私聊按人隔离。群聊仅用这些设置预填新群，已接入的群可单独编辑。",
                      "Individual DMs stay separate. Group defaults apply to new groups only. Edit connected groups individually.",
                    )}
                  </Text>
                  {groups &&
                    toggle(t("新群需确认", "Approve each new group"), target.confirm, (confirm) =>
                      setTarget({ ...target, confirm }),
                    )}
                  <Text style={title}>
                    {groups
                      ? target.direct
                        ? t(
                            "独立私聊和新群的成员（可选）",
                            "Individual DM users and new group defaults (optional)",
                          )
                        : t("新群默认成员（可选）", "Default members for new groups (optional)")
                      : t("允许私聊的同事（可选）", "Additional DM users (optional)")}
                  </Text>
                  <TextInput
                    accessibilityLabel={t("飞书 Open ID", "Feishu Open IDs")}
                    multiline
                    value={members}
                    onChangeText={setMembers}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="ou_…"
                    placeholderTextColor={c.foregroundMuted}
                    style={{
                      color: c.foreground,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 10,
                      minHeight: 50,
                    }}
                  />
                  <Text style={{ ...muted, ...(!membersValid ? { color: c.statusDanger } : {}) }}>
                    {t(
                      "留空仅限自己。填写这个应用下的 Open ID，每行一个，最多 256 人。",
                      "Leave empty for owner only. Use Open IDs from this app, one per line, up to 256.",
                    )}
                  </Text>
                </>
              )}
              {!valid && (
                <Text style={muted}>
                  {t(
                    !dm && !shared
                      ? "请开启私聊或群聊，至少选择一种。"
                      : "请为每个启用的选项选择目标。",
                    !dm && !shared
                      ? "Enable direct messages, groups or both."
                      : "Select each enabled destination.",
                  )}
                </Text>
              )}
              {button(
                t("核对设置", "Review"),
                () => void send({ action: "options" }, true),
                !valid,
                true,
              )}
            </>
          )}
          {review && (
            <>
              <Text style={title}>{t("请核对授权范围", "Review access")}</Text>
              <Text selectable style={muted}>
                {t("私聊", "Direct messages")} ·{" "}
                {dm
                  ? agent?.label
                  : target.direct
                    ? t("每人独立会话", "One session per user")
                    : t("关闭", "Off")}
              </Text>
              <Text selectable style={muted}>
                {t("群聊", "Groups")} · {groups ? policy : t("关闭", "Off")}
              </Text>
              {shared && (
                <>
                  <Text selectable style={muted}>
                    {groups && !target.direct && t("新群默认值 · ", "New group defaults · ")}
                    {workspace?.label} · {role?.name} {permission}
                  </Text>
                  <Text selectable style={muted}>
                    {t("授权给自己", "Owner")}
                    {memberIds.length ? " + " + memberIds.join(", ") : ""}
                  </Text>
                  <Text style={muted}>
                    {t(
                      "仅选择适合分享的角色和目录。共享文件可能出现在回复中。",
                      "Choose a profile and directory safe to share. Replies may include workspace files.",
                    )}
                  </Text>
                </>
              )}
              {groups && (
                <Text style={muted}>
                  {t(
                    "每个群独立设置提问权限。答复全群可见。",
                    "Each group has its own access list. Everyone in that group sees the replies.",
                  )}
                </Text>
              )}
              <Text style={muted}>
                {fresh
                  ? t(
                      "消息可能发送给模型服务商，并保存在主机上。",
                      "Messages are stored on this host and may reach your model provider.",
                    )
                  : t(
                      "保存会短暂重连。修改新群默认值不影响已接入的群。关闭群聊再开启时需要重新接入。更换私聊目标会切换私聊上下文。",
                      "Saving briefly reconnects. Defaults do not affect existing groups. Turning groups off requires approval again later. Changing a DM destination switches its context.",
                    )}
              </Text>
              {button(
                fresh
                  ? t("是我本人发送，确认连接", "I sent the code · connect")
                  : t("保存并重连", "Save and reconnect"),
                () =>
                  void send({
                    action: "save",
                    language: fresh ? (english ? "en" : "zh") : undefined,
                    revision: info.revision ?? null,
                    session: session.current,
                    target: {
                      ...target,
                      direct: !!target.direct,
                      disableGroups: !!target.direct && !groups,
                      profile: shared ? role : undefined,
                      memberIds: shared ? memberIds : [],
                      workspaceLabel: shared ? (workspace?.label ?? null) : null,
                      agent: dm ? target.agent : null,
                      workspace: shared ? target.workspace : null,
                    },
                  }),
                !valid,
                true,
              )}
              {button(t("返回修改", "Back"), () => {
                setReview(false);
                setError("");
              })}
            </>
          )}
          {!review &&
            button(
              t("刷新会话和工作区", "Refresh destinations"),
              () => void send({ action: "options" }),
            )}
        </>
      )}
      {busy && <Text style={muted}>{t("处理中…", "Working…")}</Text>}
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger }}>
          {errors[error] ?? t("主机连接中断，请重新检查。", "Check the connection to your host.")}
        </Text>
      )}
      {error === "rpc" &&
        stage &&
        !choose &&
        button(t("重试", "Retry"), () => {
          void send({ action: "check", session: stage.session });
        })}
      {stage && fresh ? (
        <>
          {discard ? (
            <>
              <Text style={muted}>
                {t("结束验证将清除本次未保存的设置。", "Ending verification discards this setup.")}
              </Text>
              {button(
                t("确认结束", "Discard setup"),
                () => void send({ action: "cancel", session: stage.session }),
              )}
              {button(t("继续设置", "Keep editing"), () => setDiscard(false))}
            </>
          ) : (
            <>
              <Text style={muted}>
                {t(
                  "可以离开此页，30 分钟内回到当前客户端继续。重启后需重新连接。",
                  "Return on this client within 30 minutes. Restarting ends setup.",
                )}
              </Text>
              <View style={{ flexDirection: "row", gap: 20, flexWrap: "wrap" }}>
                {button(t("返回连接列表", "Back to connections"), () => done())}
                {button(t("结束验证", "End verification"), () => setDiscard(true))}
              </View>
            </>
          )}
        </>
      ) : (
        button(t("取消", "Cancel"), () => done())
      )}
    </View>
  );
}
