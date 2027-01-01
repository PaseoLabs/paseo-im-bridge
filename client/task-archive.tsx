import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { taskArchiveRpc } from "../shared/status.js";

type Props = Pick<PluginSurfaceProps, "theme" | "navigation" | "host"> & {
  english: boolean;
  route: string;
  connection: string;
};
export function TaskArchive({ theme, host, navigation, english, connection, route }: Props) {
  const request = useRpc(taskArchiveRpc);
  const [result, setResult] = useState<Awaited<ReturnType<typeof request>>>();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const t = (zh: string, en: string) => (english ? en : zh);
  const c = theme.colors;
  const body = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const row = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    flexWrap: "wrap" as const,
    gap: 12,
  };
  const link = (title: string, action: () => void, warning = false) => (
    <Pressable accessibilityRole="button" disabled={busy} hitSlop={5} onPress={action}>
      <Text style={{ ...body, color: warning ? c.statusWarning : c.accent }}>{title}</Text>
    </Pressable>
  );
  async function load(submit = false) {
    if (busy) return;
    setBusy(true);
    try {
      setResult(await request({ connection, route, ...(submit ? { tickets: selected } : {}) }));
    } catch {
      setResult(null);
    } finally {
      setConfirm(false);
      setSelected([]);
      setBusy(false);
    }
  }
  const open = result !== undefined;
  return (
    <View style={{ gap: 10 }}>
      <View style={row}>
        {link(
          busy
            ? t("处理中…", "Working…")
            : open
              ? t("收起独立任务 ▴", "Hide tasks ▴")
              : t("整理独立任务 ▾", "Manage separate tasks ▾"),
          () => {
            if (!open) void load();
            else {
              setResult(undefined);
              setSelected([]);
              setConfirm(false);
            }
          },
        )}
        {open && !confirm && link(t("刷新", "Refresh"), () => void load())}
      </View>
      {result === null && (
        <Text style={body}>
          {t(
            "无法确认最新状态，请在 Paseo 核对后刷新。",
            "Check the sessions in Paseo, then refresh.",
          )}
        </Text>
      )}
      {result &&
        (result.archived + result.skipped > 0 ? (
          <Text style={body}>
            {t(
              "已归档 " + result.archived + " · 未确认或跳过 " + result.skipped,
              "Archived " + result.archived + " · Unconfirmed or skipped " + result.skipped,
            )}
          </Text>
        ) : !result.items.length ? (
          <Text style={body}>
            {t(
              "暂无可归档的独立任务。用 /task 加任务描述新建，答复送达后可在这里整理。",
              "No tasks ready to archive. Use /task with a description. Check here after the reply arrives.",
            )}
          </Text>
        ) : (
          <>
            <Text style={body}>
              {t(
                "仅列出已回复且空闲的独立任务，最早的 10 项优先。",
                "Up to 10 idle tasks with confirmed replies, oldest first.",
              )}
            </Text>
            {result.items.map((item) => {
              const checked = selected.includes(item.ticket);
              if (confirm && !checked) return null;
              const time = new Date(item.at).toLocaleString(english ? "en-GB" : "zh-CN", {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              });
              return (
                <View key={item.ticket} style={{ ...row, justifyContent: "space-between" }}>
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: confirm || busy }}
                    disabled={busy || confirm}
                    onPress={() =>
                      setSelected((old) =>
                        checked ? old.filter((k) => k !== item.ticket) : [...old, item.ticket],
                      )
                    }
                    style={{ paddingVertical: 6 }}
                  >
                    <Text style={{ ...body, color: checked ? c.accent : c.foreground }}>
                      {checked ? "☑ " : "☐ "}
                      {t("话题 ", "Topic ")}
                      {item.task} · {time}
                    </Text>
                  </Pressable>
                  {navigation &&
                    link(t("打开会话", "Open session") + " · " + item.agent.slice(0, 8), () =>
                      navigation.openAgent({ serverId: host.id, agentId: item.agent }),
                    )}
                </View>
              );
            })}
            {confirm && (
              <Text style={body}>
                {t(
                  "归档后，所有设备都会隐藏这些会话。历史和文件保留。继续原话题前，请在 Paseo 恢复会话。",
                  "Archiving hides these sessions on all devices. History and files stay intact. Restore the agent in Paseo before continuing its topic.",
                )}
              </Text>
            )}
            <View style={row}>
              {!confirm &&
                link(
                  selected.length === result.items.length
                    ? t("取消全选", "Deselect all")
                    : t("全选", "Select all"),
                  () =>
                    setSelected(
                      selected.length === result.items.length
                        ? []
                        : result.items.map((i) => i.ticket),
                    ),
                )}
              {!!selected.length &&
                link(
                  (confirm
                    ? t("确认归档", "Confirm archive")
                    : t("归档所选", "Archive selection")) +
                    " (" +
                    selected.length +
                    ")",
                  () => (confirm ? void load(true) : setConfirm(true)),
                  confirm,
                )}
              {confirm && link(t("取消", "Cancel"), () => setConfirm(false))}
            </View>
          </>
        ))}
    </View>
  );
}
