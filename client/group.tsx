import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  groupOptionsRpc,
  groupRpc,
  type ChannelSnapshot,
  type GroupTarget,
} from "../shared/status.js";
import { Picker } from "./connect.js";

type Group = NonNullable<ChannelSnapshot["groupDefaults"]>["groups"][number];
type Props = Pick<PluginSurfaceProps, "theme" | "host"> & {
  connection: string;
  group: Group;
  english: boolean;
  refresh: () => void;
};

export function GroupSettings({ theme, host, connection, group, english, refresh }: Props) {
  const t = (zh: string, en: string) => (english ? en : zh);
  const colors = theme.colors;
  const muted = { color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const title = { color: colors.foreground, fontWeight: "600" as const };
  const inline = {
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    gap: 12,
    alignItems: "center" as const,
  };
  const pending = group.state === "pending",
    active = group.state === "active";
  const [mode, setMode] = useState<"view" | "edit" | "block">("view");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = useRpc(groupRpc);
  const options = useRpc(groupOptionsRpc);
  const choices = useQuery({
    queryKey: ["im-bridge", "group-options", host.id, connection, group.id, group.revision],
    enabled: mode === "edit",
    queryFn: () => options({ connection }),
    retry: false,
  });
  const { target } = group;
  const [workspaceId, setWorkspace] = useState(target.workspaceId);
  const [role, setRole] = useState(target.profile?.revision ?? "default");
  const [access, setAccess] = useState(target.access);
  const [members, setMembers] = useState(target.memberIds.join("\n"));
  const memberIds =
    access === "members" ? [...new Set(members.split(/[\s,，]+/).filter(Boolean))] : [];
  const valid =
    access !== "members" ||
    (memberIds.length > 0 &&
      memberIds.length <= 256 &&
      memberIds.every((id) => /^ou_[a-zA-Z0-9_-]{1,250}$/.test(id)));
  const workspace = choices.data?.workspaces.find((w) => w.id === workspaceId);
  const profile = choices.data?.profiles.find((p) => p.revision === role);
  const newSession =
    workspaceId !== target.workspaceId ||
    workspace?.cwd !== target.cwd ||
    role !== (target.profile?.revision ?? "default");
  const ready =
    valid &&
    workspace &&
    (profile || role === "default") &&
    !choices.isFetching &&
    !choices.isError;
  async function submit(next?: GroupTarget) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await change({
        connection,
        id: group.id,
        revision: group.revision,
        action: !next ? "block" : pending ? "approve" : active ? "edit" : "restore",
        target: next,
      });
      setFailed(!result.changed);
      if (result.changed) setMode("view");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      refresh();
    }
  }
  const button = (label: string, onPress: () => void, disabled = false, danger = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy || disabled }}
      disabled={busy || disabled}
      onPress={onPress}
      style={{ paddingVertical: 10 }}
    >
      <Text
        style={{
          fontWeight: "500",
          color:
            disabled || busy
              ? colors.foregroundMuted
              : danger
                ? colors.statusWarning
                : colors.accent,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
  const cancel = button(t("取消", "Cancel"), () => {
    setFailed(false);
    setMode("view");
  });
  const blockLabel = active ? t("停用此群", "Disable group") : t("拒绝接入", "Reject");
  return (
    <View style={{ gap: 8 }}>
      <Text selectable style={muted}>
        {t("群 ID", "Chat ID")} · {group.chatId}
      </Text>
      {mode === "view" ? (
        <View style={inline}>
          {button(
            pending
              ? t("配置并接入", "Set up group")
              : active
                ? t("编辑此群", "Edit group")
                : t("重新接入", "Reconnect group"),
            () => {
              setWorkspace(target.workspaceId);
              setRole(target.profile?.revision ?? "default");
              setAccess(target.access);
              setMembers(target.memberIds.join("\n"));
              setMode("edit");
            },
          )}
          {(pending || active) && button(blockLabel, () => setMode("block"), false, active)}
        </View>
      ) : mode === "block" ? (
        <>
          <Text style={muted}>
            {active
              ? t(
                  "此群将停止收发消息。已提交的任务可能仍在 Paseo 运行，重新接入时会创建新会话。",
                  "Messages and replies will stop. Submitted tasks may still run in Paseo. Reconnecting starts a new session.",
                )
              : t(
                  "拒绝后，此群的新消息将被忽略。",
                  "New messages from this group will be ignored.",
                )}
          </Text>
          <View style={inline}>
            {button(t("确认", "Confirm · ") + blockLabel, () => void submit(), false, true)}
            {cancel}
          </View>
        </>
      ) : !choices.data || choices.isError ? (
        <View style={inline}>
          {choices.isFetching ? (
            <Text style={muted}>
              {t("正在读取工作区和角色…", "Loading workspaces and profiles…")}
            </Text>
          ) : (
            button(t("读取失败，重试", "Could not load. Retry"), () => void choices.refetch())
          )}
          {cancel}
        </View>
      ) : (
        <>
          <Picker
            theme={theme}
            t={t}
            items={choices.data.workspaces}
            selected={workspaceId}
            change={setWorkspace}
            label={t("本群工作区", "Group workspace")}
          />
          <Picker
            theme={theme}
            t={t}
            items={[
              { id: "default", label: t("默认 · Codex 只读", "Default · Read-only Codex") },
              ...choices.data.profiles.map((p) => ({
                id: p.revision,
                label:
                  p.name +
                  " · " +
                  (p.provider === "omp"
                    ? t("OMP 询问权限", "OMP Ask")
                    : t("Codex 只读", "Read-only Codex")),
              })),
            ]}
            selected={role}
            change={setRole}
            label={t("本群角色", "Group profile")}
          />
          <Text style={title}>{t("谁可以提问", "Who can ask")}</Text>
          <View style={inline}>
            {(["owner", "members", "all"] as const).map((value) => (
              <Pressable
                key={value}
                accessibilityRole="radio"
                accessibilityState={{ checked: access === value }}
                onPress={() => setAccess(value)}
                style={{ paddingVertical: 9 }}
              >
                <Text style={{ color: access === value ? colors.accent : colors.foreground }}>
                  {access === value ? "● " : "○ "}
                  {value === "owner"
                    ? t("仅自己", "Only you")
                    : value === "members"
                      ? t("指定成员", "Selected members")
                      : t("全群成员", "Everyone")}
                </Text>
              </Pressable>
            ))}
          </View>
          {access === "members" && (
            <>
              <Text style={muted}>
                {t(
                  "你始终可以提问。其他成员请填本应用的飞书 Open ID，每行一个。",
                  "You always have access. Enter other members’ Open IDs for this app, one per line.",
                )}
              </Text>
              <TextInput
                accessibilityLabel={t("本群成员 Open ID", "Group member Open IDs")}
                multiline
                value={members}
                onChangeText={setMembers}
                autoCorrect={false}
                autoCapitalize="none"
                placeholder="ou_…"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  color: colors.foreground,
                  borderWidth: 1,
                  borderRadius: 8,
                  borderColor: valid ? colors.border : colors.statusWarning,
                  minHeight: 60,
                  padding: 10,
                }}
              />
              {!valid && (
                <Text style={muted}>
                  {t(
                    "请填写 1 到 256 个以 ou_ 开头的 Open ID。",
                    "Enter 1 to 256 Open IDs starting with ou_.",
                  )}
                </Text>
              )}
            </>
          )}
          <Text style={muted}>
            {active
              ? newSession
                ? t(
                    "更换工作区或角色会新建会话，旧会话和任务仍留在 Paseo。",
                    "Changing workspace or profile starts a new session. Previous tasks and history stay in Paseo.",
                  )
                : t(
                    "成员变更保留本群会话，新成员可以追问之前的内容。",
                    "Membership edits keep this conversation. New members can ask about earlier messages.",
                  )
              : t(
                  "确认后创建本群专用会话。请重新 @ 机器人提问。",
                  "Confirm to create this group's session. Mention the bot again to ask.",
                )}
          </Text>
          <Text
            style={{
              ...muted,
              color: access === "all" ? colors.statusWarning : colors.foregroundMuted,
            }}
          >
            {t(
              "答复全群可见，可能包含工作区文件内容。",
              "Everyone in this group can see replies, including any workspace content.",
            )}
          </Text>
          <View style={inline}>
            {button(
              busy
                ? t("保存中…", "Saving…")
                : active
                  ? newSession
                    ? t("确认切换会话", "Switch session")
                    : t("保存本群设置", "Save group")
                  : t("确认接入", "Connect group"),
              () => {
                if (workspace && ready)
                  void submit({ workspaceId, cwd: workspace.cwd, access, memberIds, profile });
              },
              !ready,
            )}
            {cancel}
            {button(
              t("刷新选项", "Refresh options"),
              () => void choices.refetch(),
              choices.isFetching,
            )}
          </View>
        </>
      )}
      {failed && (
        <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>
          {t(
            "未能确认修改。请检查本群是否有未完成的任务，刷新并核对工作区和角色。",
            "Change not confirmed. Check for pending work in this group and refresh its workspace and profile.",
          )}
        </Text>
      )}
    </View>
  );
}
