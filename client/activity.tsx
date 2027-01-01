import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { activityRpc } from "../shared/status.js";

const states: Record<string, [string, string]> = {
  queued: ["排队中", "Queued"],
  running: ["执行中", "Running"],
  dispatching: ["分派中", "Starting"],
  permission: ["待审批", "Approval needed"],
  waiting_project: ["待选项目", "Choose project"],
  routed: ["已分派", "Routed"],
  sending: ["发送中", "Sending"],
  sent: ["已发送", "Sent"],
  completed: ["已完成", "Completed"],
  failed: ["失败", "Failed"],
  unknown: ["待核对", "Unconfirmed"],
  superseded: ["已替代", "Replaced"],
  superseded_unconfirmed: ["已替代，未确认", "Replaced, unconfirmed"],
  abandoned: ["已停止", "Stopped"],
};

type Props = Pick<PluginSurfaceProps, "theme" | "host" | "navigation"> & {
  connection: string;
  route: string;
  english: boolean;
};
export function RecentActivity({ connection, route, english, theme, navigation, host }: Props) {
  const load = useRpc(activityRpc);
  const [events, setEvents] = useState<Awaited<ReturnType<typeof load>>["events"]>();
  const [busy, setBusy] = useState(false);
  const t = (zh: string, en: string) => (english ? en : zh);
  const c = theme.colors;
  const text = { fontSize: theme.fontSize?.sm ?? 12, color: c.foregroundMuted };
  const link = { ...text, color: c.accent };
  const line = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    flexWrap: "wrap" as const,
    gap: 8,
    justifyContent: "space-between" as const,
  };
  const open = events !== undefined;
  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      setEvents((await load({ connection, route })).events);
    } catch {
      setEvents(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={line}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open, busy }}
          disabled={busy}
          hitSlop={6}
          onPress={() => (open ? setEvents(undefined) : void refresh())}
        >
          <Text style={link}>
            {busy
              ? t("读取中…", "Loading…")
              : open
                ? t("收起收发记录 ▴", "Hide activity ▴")
                : t("近期收发 ▾", "Recent activity ▾")}
          </Text>
        </Pressable>
        {open && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            hitSlop={6}
            onPress={() => void refresh()}
          >
            <Text style={link}>{t("刷新", "Refresh")}</Text>
          </Pressable>
        )}
      </View>
      {events === null && (
        <Text style={text}>
          {t(
            "无法读取，请刷新或检查连接。",
            "Activity unavailable. Refresh or check the connection.",
          )}
        </Text>
      )}
      {events?.length === 0 && <Text style={text}>{t("暂无收发记录", "No activity yet")}</Text>}
      {!!events?.length && (
        <Text style={text}>
          {t("最近 " + events.length + " 条 · 本地时间", "Recent activity · Local time")}
        </Text>
      )}
      {events?.map((item, i) => {
        const time = new Date(item.at).toLocaleString(english ? "en-GB" : "zh-CN", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        });
        const warning = [
          "failed",
          "unknown",
          "permission",
          "waiting_project",
          "superseded_unconfirmed",
        ].includes(item.state);
        const agentId = item.agent;
        return (
          <View key={i} style={{ ...line, paddingVertical: 4 }}>
            <View style={{ gap: 3, flexShrink: 1 }}>
              <Text selectable style={{ ...text, color: warning ? c.statusWarning : c.foreground }}>
                {item.direction === "inbox" ? t("接收", "Incoming") : t("发出", "Outgoing")} ·{" "}
                {item.request && item.request + " · "}
                {states[item.state]?.[english ? 1 : 0] ?? t("其他", "Other")}
              </Text>
              <Text style={text}>{time}</Text>
            </View>
            {agentId && navigation && (
              <Pressable
                accessibilityRole="button"
                hitSlop={5}
                onPress={() => navigation.openAgent({ agentId, serverId: host.id })}
              >
                <Text style={link}>
                  {t("打开会话", "Open session")} · {agentId.slice(0, 8)}
                </Text>
              </Pressable>
            )}
          </View>
        );
      })}
    </View>
  );
}
