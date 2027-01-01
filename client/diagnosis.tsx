import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { restoreRpc, diagnoseRpc, type Diagnosis } from "../shared/status.js";

type Props = Pick<PluginSurfaceProps, "theme"> & {
  connection: string;
  heading: ReactNode;
  english: boolean;
  refresh: () => void;
  pending: number;
};

export function ConnectionCheck({ connection, theme, heading, english, refresh, pending }: Props) {
  const diagnose = useRpc(diagnoseRpc);
  const restore = useRpc(restoreRpc);
  const [confirm, setConfirm] = useState<string>();
  const [outcome, setOutcome] = useState<"restored" | "uncertain">();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<{ time: string; data: Diagnosis | null }>();
  const t = (zh: string, en: string) => (english ? en : zh);
  const c = theme.colors;
  const text = { fontSize: theme.fontSize?.base ?? 14, color: c.foreground };
  const muted = { fontSize: theme.fontSize?.sm ?? 12, color: c.foregroundMuted };
  const line = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    flexWrap: "wrap" as const,
    gap: 8,
  };
  async function check(ticket?: string) {
    if (busy) return;
    setBusy(true);
    setReport(undefined);
    setConfirm(undefined);
    setOutcome(undefined);
    if (ticket) {
      try {
        setOutcome((await restore({ connection, ticket })).restored ? "restored" : "uncertain");
      } catch {
        setOutcome("uncertain");
      }
    }
    refresh();
    try {
      const data = await diagnose({ connection });
      setReport({
        data,
        time: new Date().toLocaleTimeString(english ? "en-GB" : "zh-CN", { hour12: false }),
      });
    } catch {
      setReport({
        data: null,
        time: new Date().toLocaleTimeString(english ? "en-GB" : "zh-CN", { hour12: false }),
      });
    } finally {
      setBusy(false);
    }
  }
  function result(data: Diagnosis | null) {
    if (!data)
      return (
        <Text style={{ ...text, color: c.statusDanger }}>
          {t(
            "未能完成自检，请检查主机连接后重试。",
            "Could not run checks. Check your host connection and try again.",
          )}
        </Text>
      );
    if (data.state === "unconfigured")
      return (
        <Text style={text}>
          {t(
            "还没有连接飞书。请先在下方完成机器人设置。",
            "Connect your Feishu bot below before running checks.",
          )}
        </Text>
      );
    if (data.state === "unavailable")
      return (
        <Text style={text}>
          {t(
            "插件服务尚未就绪。请查看下方的连接状态和错误提示，恢复后再检查。",
            "The service is not ready. Check the connection details below and retry when ready.",
          )}
        </Text>
      );
    const features: Record<string, string> = {
      "im:message:send_as_bot": t("发送回复", "Send replies"),
      "im:message:readonly": t("读取消息和附件", "Read messages and attachments"),
      "im:message.p2p_msg:readonly": t("接收私聊", "Receive direct messages"),
      "im:message.group_at_msg:readonly": t("接收群内 @ 提及", "Receive group mentions"),
      "im:message:update": t("更新进度卡", "Update progress cards"),
    };
    const rows = [
      [
        data.host,
        t("Paseo 主机", "Paseo host"),
        t(
          "确认主机在线，配置指向当前主机。",
          "Check that the host is online and the configured host matches.",
        ),
      ],
      [
        data.socket,
        t("飞书长连接", "Event connection"),
        t(
          "检查网络和飞书长连接设置，等待机器人重新连接。",
          "Check networking and long connection settings, then wait for reconnection.",
        ),
      ],
      [
        data.bot,
        t("机器人身份", "Bot identity"),
        t(
          "请核对 App ID、凭据以及机器人能力是否已启用。",
          "Check the App ID and credentials and make sure the bot is enabled.",
        ),
      ],
      [
        data.permissions,
        t("消息权限", "Message permissions"),
        data.permissions === "unknown"
          ? t(
              "无法读取授权列表，请在开放平台核对应用身份权限。",
              "Could not read grants. Check app permissions in the developer console.",
            )
          : t(
              "请核对以下权限或等效授权，变更后重新发布应用。",
              "Check these scopes or equivalent grants. Publish the app after changes.",
            ) +
            "\n" +
            data.missing
              .map((scope) => (features[scope] ? features[scope] + "\n" + scope : scope))
              .join("\n"),
      ],
      [
        data.archived?.length
          ? data.otherSessions === "ok"
            ? undefined
            : data.otherSessions
          : data.sessions,
        t("固定会话", "Linked sessions"),
        t(
          "检查绑定的会话及工作区是否仍可用，必要时重新选择。",
          "Check that the linked sessions and workspaces are available. Select a new destination if needed.",
        ),
      ],
      [
        data.workspace,
        t("共享工作区与角色", "Shared workspace and profile"),
        t(
          "请核对工作区和角色是否已变更，必要时重新选择。",
          "Check for a changed workspace or profile. Select it again if needed.",
        ),
      ],
    ] as const;
    const passed = rows.filter(([state]) => state === "ok").map(([, label]) => label);
    return (
      <>
        {data.archived?.map(({ label, ticket }, i) => (
          <View key={i} style={{ gap: 8 }}>
            <Text style={{ ...text, color: c.statusWarning, fontWeight: "600" }}>
              {t("会话已归档", "Archived session")}
            </Text>
            <Text selectable style={text}>
              {label}
            </Text>
            {!ticket ? (
              <Text style={muted}>
                {t(
                  "请在 Paseo 已归档的智能体中找到该会话，取消归档后重新自检。",
                  "Find this session in Paseo’s archived agents, unarchive it and check again.",
                )}
              </Text>
            ) : confirm === ticket ? (
              <>
                <Text style={muted}>
                  {t(
                    "恢复后，已授权的私聊用户可以继续使用这个会话的权限。不会重发旧消息。",
                    "Authorized senders can use this session’s permissions again. This action does not resend messages.",
                  )}
                </Text>
                <View style={line}>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={6}
                    onPress={() => setConfirm(undefined)}
                  >
                    <Text style={text}>{t("暂不恢复", "Cancel")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={6}
                    onPress={() => void check(ticket)}
                  >
                    <Text style={{ ...text, color: c.accent }}>
                      {t("确认恢复会话", "Confirm unarchive")}
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <Pressable accessibilityRole="button" hitSlop={6} onPress={() => setConfirm(ticket)}>
                <Text style={{ ...text, color: c.accent }}>{t("取消归档…", "Unarchive…")}</Text>
              </Pressable>
            )}
          </View>
        ))}
        {rows.map(([state, label, hint]) =>
          !state || state === "ok" ? null : (
            <View key={label} style={{ gap: 4 }}>
              <Text
                style={{
                  ...text,
                  color: state === "failed" ? c.statusDanger : c.statusWarning,
                  fontWeight: "600",
                }}
              >
                {label} ·{" "}
                {state === "failed" ? t("需处理", "Needs attention") : t("未确认", "Unverified")}
              </Text>
              <Text selectable style={muted}>
                {hint}
              </Text>
            </View>
          ),
        )}
        {!!pending && (
          <Text style={{ ...text, color: c.statusWarning }}>
            {t("待确认群聊", "Groups pending approval")} · {pending} ·{" "}
            {t("请在下方核对目标群。", "Review the groups below.")}
          </Text>
        )}
        {!!passed.length && (
          <Text style={{ ...text, color: c.statusSuccess }}>
            {t("已通过", "Passed")} · {passed.join(english ? ", " : "、")}
          </Text>
        )}
        <Text selectable style={muted}>
          {t(
            "自检不发送消息，也不验证订阅。收不到回复请检查应用发布状态和 im.message.receive_v1。卡片按钮无响应请检查回调 card.action.trigger，可先输入文字命令。",
            "This check sends no messages and cannot verify subscriptions. For missing replies, check app publication and im.message.receive_v1. If buttons fail, check card.action.trigger or use text commands.",
          )}
          {data.groups
            ? t(" 群聊请新发一条消息 @ 机器人。", " In groups, mention the bot in a new message.")
            : ""}
        </Text>
      </>
    );
  }
  return (
    <>
      <View style={line}>
        {heading}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy, busy }}
          hitSlop={8}
          disabled={busy}
          onPress={() => void check()}
        >
          <Text style={{ ...text, color: c.accent }}>
            {busy ? t("检查中…", "Checking…") : t("连接自检", "Check connection")}
          </Text>
        </Pressable>
      </View>
      {report && (
        <View
          style={{
            gap: 10,
            padding: 12,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 12,
            backgroundColor: c.surface1,
          }}
        >
          <View style={line}>
            <Text style={{ ...text, fontWeight: "600" }}>
              {t("自检结果", "Check results")} · {report.time}
            </Text>
            <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setReport(undefined)}>
              <Text style={{ ...text, color: c.accent }}>{t("收起", "Dismiss")}</Text>
            </Pressable>
          </View>
          {outcome && (
            <Text
              style={{ ...text, color: outcome === "restored" ? c.statusSuccess : c.statusWarning }}
            >
              {outcome === "restored"
                ? t(
                    "已取消归档。请在飞书发一条新消息验证回复。",
                    "Session unarchived. Send a new message in Feishu to verify delivery.",
                  )
                : t(
                    "未能确认恢复结果，请核对最新状态后再操作。",
                    "Could not confirm the change. Review the latest status before trying again.",
                  )}
            </Text>
          )}
          {result(report.data)}
        </View>
      )}
    </>
  );
}
