// Classification is for display. Only the caller that owns the submit boundary
// can decide whether it is safe to try again.
const delays = {
  quota: [300, 900, 1800, 3600],
  rate_limited: [60, 300, 900],
  busy: [60, 300, 900],
  network: [3, 10, 30, 60, 300],
  transient: [10, 30, 120, 600],
};
export type Interruption = keyof typeof delays;
const interruptionLabels: Record<Interruption, string> = {
  quota: "模型额度不足",
  rate_limited: "请求受到限流",
  busy: "服务暂时繁忙",
  network: "连接暂时不可用",
  transient: "暂时无法提交到 Paseo",
};
const englishLabels: Record<Interruption, string> = {
  quota: "Model quota exhausted",
  rate_limited: "Rate limit reached",
  busy: "Service temporarily busy",
  network: "Connection temporarily unavailable",
  transient: "Paseo temporarily unavailable",
};
export function interruptionLabel(reason: Interruption, english = false) {
  return (english ? englishLabels : interruptionLabels)[reason];
}
export function interruption(code: unknown): Interruption | undefined {
  if (typeof code !== "string" && typeof code !== "number") return;
  const value = String(code).toLowerCase();
  // Stored states carry the interruption name as a suffix. Recognize them exactly
  // so unclassified transient retries still render their schedule and exhaustion.
  for (const prefix of ["waiting_", "retry_exhausted_"]) {
    if (value.startsWith(prefix)) {
      const name = value.slice(prefix.length);
      if (name in delays) return name as Interruption;
    }
  }
  if (/quota|usage[_ -]?limit|insufficient[_ -]?credits/.test(value)) return "quota";
  if (/rate[_ -]?limit|too_many_requests|^429$|^feishu_code_(230020|230049|99991400)$/.test(value))
    return "rate_limited";
  if (/overload|busy|service_unavailable|^503$/.test(value)) return "busy";
  if (
    /network|connection_(lost|closed|not_verified)|timeout|^e(connreset|connrefused|timedout|ai_again)$|^media_fetch_retry$/.test(
      value,
    )
  )
    return "network";
}
export function retryDelay(reason: Interruption, attempt: number): number | undefined {
  const seconds = delays[reason][attempt];
  return seconds === undefined ? undefined : seconds * 1000;
}

export function preflightInterruption(error: unknown): Interruption | undefined {
  if (!(error instanceof Error)) return;
  const code = "code" in error ? error.code : undefined;
  const status = "status" in error ? error.status : undefined;
  return interruption(code) ?? interruption(status) ?? interruption(error.message);
}
