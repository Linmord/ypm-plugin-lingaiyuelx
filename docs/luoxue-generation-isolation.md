# 洛雪音源脚本的代次隔离与无 ALS 回退设计

## 背景
控制台（Node）通过 `shared/async-context.js` 注入 `AsyncLocalStorage`，可以精确识别脚本 handler 的异步调用链。
播放器 QuickJS 以及测试模拟的无 ALS 环境没有 `AsyncLocalStorage`，旧 handler 在超时/取消后的 `await`、timer、
原生 async helper 续体中仍可能调用 `lx.request`。为避免其迟到请求落入新 job 的 trace / allowlist / 网络，
`shared/luoxue.js` 使用「按代隔离 + 旧代退役」方案。

## 代次隔离
- 每次脚本执行生成独立 lx 宿主、独立 timerRuntime 与独立 `globalThis` 代理（同时遮蔽 `global`、`window`、`self`、
  `top`、`parent`、顶层 `this`；`Function` 构造器与 `eval` 也包装在该代上下文内执行）。
- 代理只读内置基底来自首次加载时捕获的宿主全局快照；脚本的写入、定义、删除只作用于该代 overlay，
  不发布 lx/代理/函数/包含 lx 的对象载体到真实全局；宿主内置键（如 `fetch`）受保护不可覆盖/删除。
- 某 job 因超时或 `abandonRequestsOnAbort` 被放弃时，其所属代被退役：旧代 lx 的任何 `lx.request` 异步返回
  `REQUEST_ABANDONED`，不会进入 trace / allowlist / backend 统计 / fetch；后续新 job 惰性重建新代执行。
- 跨代只继承纯数据观察值，不继承 lx/载体/函数；旧代读取不到新代 overlay 或真实全局中的新代状态。

## 已知限制：重建时重新执行脚本顶层代码
- 每次旧代被放弃/超时后，**下一个请求会重新执行一次完整脚本顶层代码**来构建新代。
- 因此脚本顶层若包含 `lx.request`、token/订阅拉取、非幂等副作用或本地闭包缓存，超时/取消后会重复一次初始化，
  闭包内会话缓存会丢失；若二次初始化失败，该源在本次请求中会失败并清理失败代（不泄漏 pending setup/lx）。
- 评估过“仅旧 handler 未 settle 才重建”与退避/限次：放弃 job 时 handler 通常尚未 settle（否则不会触发放弃），
  而缓存复用旧代可能让迟到 handler 重新获得可用 lx，存在 P1 风险；因此保留上述重初始化约束，不引入 P1。
- 产品预期：导入的洛雪脚本应允许顶层初始化被重试一次（不要在顶层做不可恢复的一次性副作用）；
  控制台 Node 环境优先走 `AsyncLocalStorage` 路径，不走重执行重建。长期应由宿主提供结构化 async context 替代。
