// 宿主的真实限制（见 YesPlayMusic 插件文档 Limits 与 mygo/internal/plugin/runtime.go）：
// 单次函数调用上限 30 秒，stream 为 60 秒，超时只让本次调用失败、不会禁用插件；
// 另一条是同步执行片上限 5 秒——JS 连续不让出事件循环跑满 5 秒才会被禁用插件（Runaway），
// await 网络请求期间不计。syncFromDisk 的全量脚本执行正是踩在后者上，与本次调用总时长无关。
// 下面的墙钟预算只是产品层面的快速失败：一次 stream() 从入口起预算内，官方请求与洛雪回落
// 共用同一截止时刻，慢网络快速报错而不是让用户久等；同步片的防护靠懒加载与逐项让出事件循环。
export const HOST_STREAM_BUDGET_MS = 20000;
/** 非播放接口（首页/搜索/歌单等）的单次调用预算，留足序列化余量后压在 30 秒上限内 */
export const HOST_CALL_BUDGET_MS = 20000;

/** 距截止时刻还剩多少毫秒；未设截止时刻返回 undefined（调用方走默认超时） */
export function remainingMs(deadline) {
  if (!Number.isFinite(deadline)) return undefined;
  return Math.max(0, deadline - Date.now());
}

// 环境截止时刻：宿主入口函数进入时设置，嵌套的官方/脚本请求统一按剩余预算收紧超时。
// 宿主串行调用插件，入口每次进入都会覆盖为新的截止时刻；控制台进程不走这些入口，不受影响。
let activeDeadline;

export function enterCallBudget(budgetMs = HOST_CALL_BUDGET_MS) {
  activeDeadline = Date.now() + budgetMs;
  return activeDeadline;
}

export function activeDeadlineMs() {
  return activeDeadline;
}

/** 临时接管环境预算（后台分片用）；返回的令牌在 pop 时若未被宿主入口覆盖才还原 */
export function pushAmbientDeadline(budgetMs) {
  const prev = activeDeadline;
  const token = Date.now() + Math.max(1, budgetMs || 0);
  activeDeadline = token;
  return { prev, token };
}

export function popAmbientDeadline(saved) {
  if (saved && activeDeadline === saved.token) activeDeadline = saved.prev;
}

/** 把请求的超时压到环境剩余预算内；无环境预算时原样返回 */
export function cappedTimeoutMs(requestedMs) {
  const remaining = remainingMs(activeDeadline);
  if (remaining === undefined) return requestedMs;
  return Math.max(1, Math.min(requestedMs, remaining));
}
