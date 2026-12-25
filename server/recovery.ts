// Classification is for display. Only the caller that owns the submit boundary
// can decide whether it is safe to try again.
const delays = {
  quota: [300, 900, 1800, 3600],
  rate_limited: [60, 300, 900],
  busy: [60, 300, 900],
  network: [3, 10, 30, 60, 300],
};
export type Interruption = keyof typeof delays;
export const interruptionLabels: Record<Interruption, string> = {
  quota: "模型额度不足",
  rate_limited: "请求受到限流",
  busy: "服务暂时繁忙",
  network: "连接暂时不可用",
};
export function interruption(code: unknown): Interruption | undefined {
  if (typeof code !== "string" && typeof code !== "number") return;
  const value = String(code).toLowerCase();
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
