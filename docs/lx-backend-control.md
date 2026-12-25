# 洛雪音源黑盒后端管理

不反混淆、不改脚本，在宿主垫片层管理 LX 音源内部的多个网络「后端」。

## 背景

PR #18 让插件可以导入、探测混淆后的洛雪音源，但静态后端分析（`detectBackendProfile` / `buildWrapperPlans`）依赖明文结构，混淆脚本无法拆出内部后端。无论脚本如何混淆，请求最终都会经过 `createHost()` 注入的 `lx.request(url, options, callback)`（`shared/luoxue.js`），`musicUrl` 结果则通过 `register()` 包装的 handler 返回。因此可以在宿主侧做后端发现、统计与治理：

- 不反混淆、不改脚本；
- 不访问真实外网即可测试（测试全部 mock `fetch`）；
- 对普通明文多后端源同样有效，与旧静态 `多后端` 标签并存。

## 黑盒后端识别

`shared/lx-backends.js` 的 `normalizeBackendKey(method, url)` 只看 host + pathname：

- 去 query / hash，host 小写（保留显式端口）；
- 压缩重复斜杠、去尾部斜杠；
- 动态段归一：纯数字 → `:n`，UUID / 长 hex / 日期 / 长度 ≥ 12 且字母数字混合 / 长不透明串 → `:id`；
- 例：`https://api.vkeys.cn/music/tencent/song/link?mid=...` → `api.vkeys.cn/music/tencent/song/link`；
- 同域不同路径保持区分：`103.79.184.97/api/music/url` 与 `103.79.184.97/api/music/decrypt` 是两个后端；
- 非法/空/非 http(s) URL 不抛错，归为 `invalid:<method>:<片段>`；
- 单源运行态保留 80 个独立后端（各自可命中自己的策略），第 81 个起归入额外的 `overflow:other` 溢出桶承接请求；策略普通条目上限同为 80，overflow 桶不占普通额度。

## 运行态统计与成功归因

每个已加载音源在内存中维护后端运行态（统计不持久化）：

`calls / ok / fail / timeouts / blocked / unattributed / httpOk / httpFail / cooldownUntil / coolingDown / halfOpenInFlight / avgMs / lastMs / lastStatus / lastError / firstSeen / lastSeen / consecutiveFailures / routes{platform:{quality:{calls,ok,fail,lastSeen,lastSuccessAt}}}`。

归因语义：

- 每次进入 `lx.request` 计 `calls`（包括被策略阻塞的调用）；禁用/冷却快速失败计 `blocked`，不发真实 `fetch`，回调以 `setTimeout(0)` 异步触发以对齐 LX 回调时序。
- 真实 HTTP 2xx 计 `httpOk`；非 2xx、网络错误、超时计 `httpFail / fail / consecutiveFailures`，超时额外计 `timeouts`。
- `musicUrl` 成功归因：`register()` 包装的 handler 在调用原 `rawHandler` 前后开启 trace；每个 `lx.request` 归入当前 trace，回调在 trace 上下文中执行以把脚本回调里的下一跳请求继续归到同一 trace；同源 `musicUrl` 调用按到达顺序串行执行（排队完成后再开下一条 trace），避免异步脚本并发时把 A 的请求误归到 B 的 trace、进而把健康后端记失败；异步无同步栈的请求仍按同源活动 trace 兜底。
- handler 成功后按结果 URL 匹配 trace 中的请求：优先响应体包含结果 URL（含 JSON 转义形式），其次请求 URL 相同，其次结果 URL 归一化后与后端 key 相同，最后兜底最近一次 HTTP 2xx 请求。命中的后端 `ok++`、对应 `(source 平台, quality)` 的 `routes[platform][quality].ok++`，并清空连续失败/冷却/半开标志。其他 HTTP 2xx 但未产出结果的尝试只记 `unattributed`，不记失败，避免误伤辅助接口。
- handler 失败（抛错/reject/空 URL）时，trace 中 HTTP 2xx 但未产出结果的后端记 `fail / consecutiveFailures` 并参与冷却判定；非 2xx 已在 HTTP 完成时计过失败。
- trace 归因完成即清空请求响应体，历史只保留请求元信息；trace 历史上限 30 条/源，单 trace 请求上限 40 条，进行中响应体只保留前 64 KB；路由维度按平台/档位封顶。

## 自动跳过（按路由）与超时放弃

- 仅对动态多后端源生效：按同 `platform` 路由实际尝试过的独立后端数 ≥2（`routes[platform][*].calls > 0`，排除无 trace/platform 的辅助初始化请求），且请求带 trace 的 `platform` + `quality`。单后端源（即使有辅助 URL）、无 trace/无平台信息时不自动跳过，避免误伤唯一后端。
- 判定：该后端在 `routes[platform][quality]` 中 `ok === 0 && fail >= 1`（已有真实失败且在该路由从未成功），且策略 `autoSkip !== false`、`autoSkipTtlMs > 0`。命中时 `lx.request` 不真正联网，立即以 `Error('backend auto skipped')`（`code=BACKEND_AUTO_SKIPPED`，`resp.statusCode=503`）异步回调，并按 TTL 设置该路由的 `autoSkipUntil`：首次失败（`fail<=1`）使用较短试探 TTL `min(autoSkipTtlMs, 60s)`，再次真实失败后升级为策略完整 `autoSkipTtlMs`（默认 10 分钟），避免单次失败即硬跳过 10 分钟。`ok > 0` 的后端永不被自动跳过；其他平台/档位路由互不影响。
- TTL 到期自动允许一次重新试探；手动“重置冷却”（`resetSourceBackendCooldown` / `resetCooldown`）会清除冷却与自动跳过并允许立即试探；成功归因（`ok++`）清零自动跳过。动态后端列表展示 `自动跳过至 …` 状态、路由 `（自动跳过）` 标记与自动跳过次数，并提供重置冷却/清统计与 autoSkip 开关。
- 超时放弃（abandoned）：评测/检查/播放取址超时时通过 `AbortSignal` 通知宿主 handler，`finishTrace` 以 `abandoned:true` 立即结束并清理 trace。**不对未完成/在途或已 HTTP 2xx 的后端写 `route.fail` / `noteFailure` 或作为 autoSkip 依据**（已完成的非 2xx/超时失败由 `finishHttp` 正常记录；`abandonedFailures` 仅记录放弃信号用于重试判断），因此慢但健康或已返回 2xx 的后端不会被误跳过。迟到 HTTP 完成只计 `lateCompletions`（不更新 ok/fail/路由/冷却），迟到 settle 的 `finishTrace` 为 no-op。同源串行队列中已 aborted 的排队任务在出队时直接拒绝，不执行 `rawHandler`/不发网络。
- 评测/检测重试（`console/sources.mjs` 的 `testCapability`，手动检查与音源评测共用）：首次因“音源取址超时”失败后，先等待 `pendingSourceRuns` 收尾，再判断运行态同平台已观察后端数 ≥2 或 `abandonedFailures>0`，满足则重试一次（最多 1 次，仅超时场景）。重试总预算（默认 4000ms，测试可注入）封顶等待与重试超时，避免单样本失控；第一次真实失败保留供宿主自动跳过，重试成功正常写回 `health.json`/路由表/评测 cell；cell/attempts/result 记录 `retried: true`、`retryReason: 'timeout_auto_skip_retry'`。
- 动态多后端源：`getLoadedSources()`/`listScripts()`/控制台 `getState()` 若运行态观察到 ≥2 个后端，将 `multiBackend` 置为 `true`（附带 `dynamicMultiBackend`、`dynamicBackendCount`），路由表/检查/评测按既有规则排在单后端之后、使用多后端间隔；UI 标签显示「动态多后端 N」，不影响静态 `多后端`/托管逻辑。

## 策略与持久化

策略按 `source + backendKey` 保存到 `luoxue/backends.json`（经现有 `host.files.readText/write`，无 files 时回落 storage），结构带版本号：

```json
{
  "version": 1,
  "sources": {
    "音源名": {
      "api.example.test/music/url": {
        "enabled": true,
        "priority": 0,
        "preferred": false,
        "tier": 0,
        "failureThreshold": 3,
        "cooldownMs": 0,
        "timeoutMs": 0,
        "maxConcurrent": 0,
        "minIntervalMs": 0,
        "autoSkip": true,
        "autoSkipTtlMs": 600000,
        "updatedAt": 1760000000000
      }
    }
  }
}
```

字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 只认布尔值 `false`（API 传入字符串/数字会拒绝）；为 `false` 时 `lx.request` 不真正发网络，立即回调 `Error('backend disabled')`（`code=BACKEND_DISABLED`，`resp.statusCode=503`），脚本自己的失败回退会立刻尝试下一个后端 |
| `priority` / `preferred` / `tier` | `0` / `false` / `0` | 仅用于列表排序/语义提示；脚本内部调用顺序不可改写，优先级通过屏蔽其它后端让固定串行链快速失败来近似体现 |
| `failureThreshold` | `3` | 连续真实失败/归因失败达到阈值进入冷却 |
| `cooldownMs` | `0` | 冷却时长；默认 0 表示不自动冷却（避免单后端源短暂断网 3 次后恢复仍被拦 5 分钟），需要时显式配置 |
| `timeoutMs` | `0` | 单请求超时覆盖，实际取与脚本超时、全局 `TIMEOUT(5000)` 的最小值；只能缩短，不能放宽脚本/宿主既有超时上限 |
| `maxConcurrent` | `0` | 该后端并发上限；0 不限制 |
| `minIntervalMs` | `0` | 该后端相邻请求启动的最小间隔；0 不限制 |
| `autoSkip` | `true` | 动态多后端源（运行态观察到 ≥2 个后端）按路由自动跳过已证实失败的后端；设 `false` 关闭 |
| `autoSkipTtlMs` | `600000` | 自动跳过 TTL（10 分钟）；TTL 到期允许一次重新试探，0 表示不启用自动跳过 |

冷却与半开：

- 连续失败达到阈值且 `cooldownMs > 0` 时设置 `cooldownUntil = now + cooldownMs`；
- 冷却期内请求快速失败：`Error('backend cooling down')`（`code=BACKEND_COOLDOWN`，`resp.statusCode=503`），不发网络；
- 到期后只放行一个半开试探请求，其他并发请求继续快速失败；试探请求的 HTTP 2xx 一旦完成即释放半开锁（即使脚本 handler 永不 settle 也不会永久卡死，最终归因仍由 trace 决定成功清空或失败重新冷却）；
- 手动“重置冷却”会清零 `consecutiveFailures / cooldownUntil / halfOpenInFlight`，下一次请求即可试探。

策略每次请求按文件文本缓存读取（跨进程控制台改写文件后播放器下一次请求即生效，无需重新导入或重载脚本）；API 修改也会立即写入并生效；`timeoutMs` 在真正开始 `fetch` 时创建 `AbortSignal`，`maxConcurrent` / `minIntervalMs` 排队时间不计入请求超时。

## 插件 / 运行时 API

`shared/luoxue.js` 导出，`index.js` 透传：

- `listSourceBackends(name?)`
  - 不传参数返回 `[{ name, backends: [...] }]`；传音源名返回单个 `{ name, backends: [...] }`。
  - 每个 backend 同时带策略字段（顶层 + `policy`）和运行统计、`coolingDown`、`halfOpenInFlight`、`routes` 等。
- `setSourceBackendPolicy(name, backendKey, patch)`，也支持对象参数 `{ name, backendKey, patch }`；patch 支持上述策略字段，以及 `resetCooldown: true`、`remove: true`、`resetStats: true`；每源普通策略条目上限 80（overflow 桶不占额度），`enabled`/`autoSkip` 非布尔值会被拒绝。
- `resetSourceBackendStats(name, backendKey?)`：清空统计（保留策略）；对象参数支持 `{ name, backendKey, mode: 'stats' | 'cooldown' }`。
- `resetSourceBackendCooldown(name, backendKey?)`：只重置冷却/连续失败/半开标志。

删除音源时清理该源策略与运行态；`clearScripts()` 清理全部。

## 一键禁用与选中后端评测

- 动态后端面板顶部提供「一键禁用 0 成功后端（N）」：只针对该源已实际调用（`calls>0`）且 `ok===0` 的后端，绝不触碰从未调用的后端；「全部启用（N）」恢复该源全部被禁用后端；操作前确认、结果 toast 显示数量、写入 `luoxue/backends.json` 并即时刷新列表。批量接口 `POST /api/sources/backends/bulk`（`action: 'disable-zero-ok' | 'enable-all' | 'enable' | 'disable'`，后两者可带 `backendKeys`）返回 `matched/changed/skipped/errors`，部分失败时返回 400 与已成功数量。
- 评测页对动态多后端源展示自动发现后端的多选（默认勾选已启用后端，显示 host/path、平台·档位统计与状态），支持「全选已启用」「清空」；开始评测时以 `backends: { 源名: [backendKey...] }` 随 `POST /api/evaluate/start` 提交，缺省时保持旧请求全量行为。
- 评测期间每次 `testCapability` 对对应源启用内存临时 allowlist（`setSourceBackendAllowlist` / entry.setBackendAllowlist）：未选中后端在 `lx.request` 拦截层立即异步快速失败 `Error('backend not selected')`（`code=BACKEND_NOT_SELECTED`，`resp.statusCode=503`），**不联网、不计 calls/fail/autoSkip/blocked 等统计、不修改持久化策略**；选中后端继续走既有 timeout/retry/autoSkip 规则（自动重试仅在选中集合内）。`testCapability` 无论成功、失败还是取消都在 `finally` 清除 allowlist，不影响其它源与后续正常播放。评测结果与 UI 显示「仅评测所选 N 个后端」及重试提示。

## 控制台 API 与 UI

`console/server.mjs` 新增（沿用本地无鉴权 JSON 路由模式）：

- `GET /api/sources/backends`（可选 `?name=`）→ `{ ok, sources }` 或 `{ ok, source, backends }`
- `POST /api/sources/backends` body `{ name, backendKey, patch }` → 更新策略并返回 `{ ok, backend, source, state }`
- `POST /api/sources/backends/reset` body `{ name, backendKey?, mode: 'stats' | 'cooldown' }` → 重置并返回 `{ ok, source, state }`
- `POST /api/sources/backends/bulk` body `{ name, action, backendKeys? }` → 一键禁用/批量启用，返回 `{ ok, action, matched, changed, skipped, errors, source, state }`
- `POST /api/evaluate/start` 可选 body `{ backends: { sourceName: [backendKeys...] } }` → 本次评测临时 allowlist；缺省向后兼容

`console/sources.mjs` 的 `getState()` 给每个 script 附加 `backends`；`console/index.html` 在音源行容量下方渲染可折叠「动态后端」表格：host/path、调用/成功/失败/阻塞、平均耗时、平台·档位（成功/调用）、状态（已禁用/冷却至…/半开试探中/连续失败 n/正常）、启用/禁用、重置冷却、清统计。旧的静态 `多后端` 标签保留。

已知跨进程限制：播放器与控制台是不同进程，内存运行态统计各自独立；控制台 UI 看到的是控制台进程内的统计（导入/检查/评测流量），策略文件跨进程立即生效。

## 限制

- 不能真正拆分混淆脚本或改变其内部调用顺序；若脚本并行竞速多个后端，无法通过策略重排竞速顺序，只能禁用/冷却某个后端或让其快速失败。
- 为保证同源 trace 归因准确，同一音源的 `musicUrl` handler 调用会串行执行；若某个脚本 handler 永不 settle，串行队列看门狗会在 `TIMEOUT + 2000ms`（内部/测试可通过 `setHandlerWatchdogMsForTest` 调整）后以 `HANDLER_TIMEOUT` 结束当前调用、将该 trace 记为失败并释放槽位继续执行后续等待者；正常 settle 会清除看门狗定时器，晚到的原 Promise settle 会被忽略；卸载/重载音源时会 dispose 旧队列并清理定时器。
- 优先级仅作排序/语义；要在串行链里近似优先某个后端，可禁用其它后端或依赖失败快速回退。
- trace 关联基于同步栈 + 回调上下文 + 按源活动 trace 兜底，同源 handler 已串行化；但异步定时器在 handler 结束后发起的请求仍不保证绝对精确，成功结果按响应体/URL 归因尽量准确。
- 运行态统计不持久化；策略持久化；跨进程运行态不共享。
- 非法 URL 或高度动态路径会被归到 `invalid:*` / `:id` / overflow 桶，粒度有限。

## 测试

`tests/lx-backend-control.test.mjs`（全部 mock `fetch`，不访问真实外网）覆盖：

1. 混淆风格脚本串行 3 个不同 URL 后端：自动发现、去 query、500 / HTTP 200 业务错误 / 成功 JSON URL 的归因与平台档位统计；
2. 禁用第 1 个后端：快速失败且不真实 fetch、第 2 个立即接管；重新启用恢复；策略写入 `luoxue/backends.json`；
3. 连续失败达阈值 → 冷却期不发网络 → 到期半开试探成功恢复；手动 reset 立即试探；半开并发只放行一个试探；
4. 策略字段持久化/外部改写重读立即生效/删除音源清理/默认无策略不生成文件且行为不变；
5. URL 归一化（含 `103.79.184.97/api/music/url` vs `/decrypt`）、90 个不同后端保留 80 个独立 key + `overflow:other` 桶、畸形 URL 不崩；
6. `timeoutMs` 覆盖单请求超时且不超过全局上限，重置统计清零并保留策略；
7. `maxConcurrent` / `minIntervalMs` 限流调度，且排队时间不计入请求超时（P1-1 回归）；
8. 同源并发异步 `musicUrl` 串行 trace 归因，健康后端不被并发失败误记 fail；
9. 默认策略不自动冷却：单后端连续失败 3 次恢复后立即真实请求；
10. 半开探测在 handler 永不 settle 时也会释放 `halfOpenInFlight`；
11. 后端上限 80 独立 key + overflow 桶策略对齐、`enabled` 非布尔拒绝；
12. 禁用快速失败回调异步触发（同步栈内不调用）；
13. 原型键安全：拒绝 `__proto__` / `constructor` / `prototype`、不会污染 `Object.prototype`、外部恶意策略被安全跳过；
14. 同源串行 handler 看门狗：handler 永不 settle 时超时拒绝当前调用（`HANDLER_TIMEOUT`）、标记 trace 失败并 drain 后续同源请求，晚到 settle 不重复释放；正常快速 handler 不受短看门狗窗口干扰；
15. 自动跳过按路由生效（动态多后端 / 单后端不跳过 / 其他路由与平台隔离 / TTL 到期试探 / 手动 reset / ok>0 永不跳过 / autoSkip=false 关闭）；
16. 超时 abandoned：迟到 fetch/settle 只记 late、不记 ok/成功路由、不重复失败，且失败路由可供后续自动跳过；
17. 动态多后端标记：getLoadedSources/listScripts 观察到 ≥2 后端即 multiBackend=true，并带动态计数；
18. 控制台评测/检查重试：首次超时后等待 pending 收尾、自动跳过坏后端重试一次成功并写入 cell/routeTable，记录 retried 标记（`tests/eval-dynamic-backends.test.mjs`）；
19. getState 动态多后端路由排序：单后端排在动态多后端之前，输出动态标签字段；
20. 一键禁用/全部启用/显式批量/部分失败与路由冒烟（`tests/backends-bulk.test.mjs`、`tests/console-backends-route.test.mjs`）；
21. 临时 allowlist：未选中快速失败不联网/不计统计/不改策略、清除恢复、选中集合内自动跳过、失败路径恢复；
22. startEvaluation 透传选中后端集合并记录 selectedBackends/selectionLimited，不带 backends 旧请求向后兼容；
23. 安全回归：abandoned 不误伤 2xx/在途后端、A 2xx 业务失败/B 在途 abort 不触发 autoSkip、排队已 abort 不执行 rawHandler、单后端+辅助 URL 不算动态多后端、observed 1→2 重试与总预算封顶。

`tests/console-backends-route.test.mjs` 对控制台 `GET/POST /api/sources/backends` 与 `/reset` 做本地路由冒烟（随机端口 + 临时数据目录，不访问外网）。`tests/console-sources-state.test.mjs` 回归覆盖 `sourceManager.getState()` 在含音源数据时正确附加动态后端、不抛 `ReferenceError`，以及无 `listSourceBackends` 旧插件/调用异常时安全降级为空数组。

全量 `node --test tests/*.mjs` 通过（102/102）。
