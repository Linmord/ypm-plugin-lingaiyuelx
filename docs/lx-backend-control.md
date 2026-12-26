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

每个已加载音源维护后端运行态；其中统计与路由软隔离状态随 `luoxue/backend-stats.json` 持久化并在重启/重新 hydrate 时恢复（冷却/半开等瞬时运行态不持久化）：

`calls / ok / fail / timeouts / blocked / unattributed / httpOk / httpFail / cooldownUntil / coolingDown / halfOpenInFlight / avgMs / lastMs / lastStatus / lastError / firstSeen / lastSeen / consecutiveFailures / routes{platform:{quality:{calls,ok,fail,lastSeen,lastSuccessAt,lastResultOk,autoSkipUntil,autoSkipStage,autoSkipFailures,autoSkipLastFailureKind,autoSkipLastFailureAt}}}`。

归因语义：

- 每次进入 `lx.request` 计 `calls`（包括被策略阻塞的调用）；禁用/冷却快速失败计 `blocked`，不发真实 `fetch`，回调以 `setTimeout(0)` 异步触发以对齐 LX 回调时序。
- 真实 HTTP 2xx 计 `httpOk`；非 2xx、网络错误、超时计 `httpFail / fail / consecutiveFailures`，超时额外计 `timeouts`。
- `musicUrl` 成功归因：`register()` 包装的 handler 在调用原 `rawHandler` 前后开启 trace；每个 `lx.request` 归入当前 trace，回调在 trace 上下文中执行以把脚本回调里的下一跳请求继续归到同一 trace；同源 `musicUrl` 调用按到达顺序串行执行（排队完成后再开下一条 trace），避免异步脚本并发时把 A 的请求误归到 B 的 trace、进而把健康后端记失败；异步无同步栈的请求仍按同源活动 trace 兜底。
- handler 成功后按结果 URL 匹配 trace 中的请求：优先响应体包含结果 URL（含 JSON 转义形式），其次请求 URL 相同，其次结果 URL 归一化后与后端 key 相同，最后兜底最近一次 HTTP 2xx 请求。命中的后端 `ok++`、对应 `(source 平台, quality)` 的 `routes[platform][quality].ok++`，并清空连续失败/冷却/半开标志。其他 HTTP 2xx 但未产出结果的尝试只记 `unattributed`，不记失败，避免误伤辅助接口。
- handler 失败（抛错/reject/空 URL）时，trace 中 HTTP 2xx 但未产出结果的后端记 `fail / consecutiveFailures` 并参与冷却判定；非 2xx 已在 HTTP 完成时计过失败。
- trace 归因完成即清空请求响应体，历史只保留请求元信息；trace 历史上限 30 条/源，单 trace 请求上限 40 条，进行中响应体只保留前 64 KB；路由维度按平台/档位封顶。

## 自动软隔离（按路由持久化）与超时放弃

- 仅对动态多后端源生效：按同 `platform` 路由有真实结果（`routes[platform][*]` 中 `ok > 0 || fail > 0`）的独立音乐候选后端数 ≥2（排除无 trace/platform 的辅助初始化请求，也排除仅 HTTP 200 但 `ok=0、fail=0` 的令牌/配置辅助接口），且请求带 trace 的 `platform` + `quality`。单后端源（即使有辅助 URL）、无 trace/无平台信息时不自动软隔离，避免误伤唯一后端。
- 确认失败即写入该路由 cell 的持久软隔离：仅 `musicCandidate === true` 的真实音乐/直链后端，在 HTTP 非 2xx 且非 429 等明确失败证据下进入退避阶梯；`autoSkip:false` 或 `autoSkipTtlMs=0` 时不软隔离。阶梯：第 1 档 `min(autoSkipTtlMs, 60s)`，第 2 档 `min(autoSkipTtlMs, 60 分钟)`（默认 10 分钟），第 3 档及以上 60 分钟封顶且单调不缩短；只有窗口外（到期探针/手动重置后）的连续确认失败才升级，窗口内失败不重复升级。
- 持久化字段：每 `(source, 平台, 档位)` 的 `autoSkipUntil / autoSkipStage / autoSkipFailures / autoSkipLastFailureKind / autoSkipLastFailureAt` 随 `backend-stats.json` 落盘（仍受每源 80 后端、平台/档位上限、脏数据校验与节流写盘约束）；重启/重新 hydrate 恢复未到期软隔离与阶段，**不清零**。未到期时 `lx.request` 不联网，以 `Error('backend auto skipped')`（`code=BACKEND_AUTO_SKIPPED`，`resp.statusCode=503`）异步回调；到期后放行一次探针（`autoSkipProbe`），探针仍失败才升级。
- 防误伤：单纯超时、429 限流、用户取消/abort（完全不惩罚）、abandoned/迟到请求、辅助/令牌/配置接口、HTTP 200 但无音乐产出均不升级长档、不软隔离（仅保留失败统计语义）；预取失败仍不污染后端/路由统计。自动路径绝不写 `policy.enabled=false`，`backends.json` 的手动禁用策略保持不变；永久禁用只来自控制台手动动作。
- 成功即清：winner 归因成功、直链/媒体有效、检查探针有效与 `reenableSourceBackendAfterProbe` 成功会清除对应路由 cell 的 `autoSkipUntil / autoSkipProbeActive / autoSkipBypass / autoSkipStage / autoSkipFailures / 最后失败分类与时间` 并持久化；手动“重置冷却”（`resetSourceBackendCooldown` / `resetCooldown`）、清统计、手动启用/关闭 autoSkip 同样清除，后续确认失败从第 1 档重新开始。`ok > 0` 的后端永不被自动软隔离；其他平台/档位路由互不影响。
- 列表/API 条目暴露 `autoSkipUntil / autoSkipping / softQuarantined / autoSkipStage / autoSkipFailures / autoSkipLastFailureKind / autoSkipLastFailureAt` 与路由级同名字段（`autoSkipped` 仍为快速失败次数计数）。控制台动态后端行/状态徽标区分「自动软隔离 · 第 N 档至 …」与「已禁用（手动策略）」，路由标记 `（自动软隔离第 N 档）`。
- 超时放弃（abandoned）：评测/检查/播放取址超时时通过 `AbortSignal` 通知宿主 handler，`finishTrace` 以 `abandoned:true` 立即结束并清理 trace。**不对未完成/在途或已 HTTP 2xx 的后端写 `route.fail` / `noteFailure` 或作为 autoSkip 依据**（已完成的非 2xx/超时失败由 `finishHttp` 正常记录；`abandonedFailures` 仅记录放弃信号用于重试判断），因此慢但健康或已返回 2xx 的后端不会被误跳过。迟到 HTTP 完成只计 `lateCompletions`（不更新 ok/fail/路由/冷却），迟到 settle 的 `finishTrace` 为 no-op。同源串行队列中已 aborted 的排队任务在出队时直接拒绝，不执行 `rawHandler`/不发网络。
- 评测/检测重试（`console/sources.mjs` 的 `testCapability`，手动检查与音源评测共用）：首次因“音源取址超时”失败后，先等待 `pendingSourceRuns` 收尾，再按**同一 `source + platform`** 取本次超时前后的增量判断：同平台已观察后端数 ≥2，或本次 `abandonedDelta > 0` 且 `observedDelta > 0`，满足则重试一次（最多 1 次，仅超时场景）；单后端或仅其他平台达到 2 个后端时不会误重试。重试总预算（默认 4000ms，测试可注入）封顶等待与重试超时，避免单样本失控；第一次真实失败保留供宿主自动跳过，重试成功正常写回 `health.json`/路由表/评测 cell；cell/attempts/result 记录 `retried: true`、`retryReason: 'timeout_auto_skip_retry'`。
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
| `autoSkip` | `true` | 动态多后端源（运行态观察到 ≥2 个后端）按路由持久软隔离已确认失败的后端；设 `false` 关闭并清除既有软隔离 |
| `autoSkipTtlMs` | `600000` | 软隔离第 2 档 TTL（默认 10 分钟，超过 60 分钟按 60 分钟封顶）；第 1 档 `min(autoSkipTtlMs, 60s)`，第 3 档起 60 分钟封顶；到期允许一次试探，0 表示不启用自动软隔离 |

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
- `setSourceBackendAllowlist(name, keys)` / `acquireSourceBackendAllowlist(name, keys)` / `releaseSourceBackendAllowlist(name, token)` / `getSourceBackendAllowlist(name)`：设置/读取内存临时 allowlist；`acquire` 返回 token 并在已有临时 allowlist 时抛出 `code=BACKEND_ALLOWLIST_BUSY`，`release` 仅 token 匹配才清除，避免并发 `testCapability` 互相覆盖或提前清理。

删除音源时清理该源策略与运行态；`clearScripts()` 清理全部。

## 一键禁用与选中后端评测

- 动态后端面板顶部提供「一键禁用 0 成功后端（N）」：只针对该源已实际调用（`calls>0`）、存在真实失败（`fail>0`）且 `ok===0` 的后端，绝不触碰从未调用的后端，也不触碰 `calls>0、ok=0、fail=0` 的纯 HTTP 200 辅助/令牌接口；「全部启用（N）」恢复该源全部被禁用后端；操作前确认框列出将禁用的数量/来源与 key 列表，结果 toast 显示数量与 key，写入 `luoxue/backends.json` 并即时刷新列表。批量接口 `POST /api/sources/backends/bulk`（`action: 'disable-zero-ok' | 'enable-all' | 'enable' | 'disable'`，后两者可带 `backendKeys`）返回 `matched/changed/skipped/keys/errors`，部分失败时返回 400 与已成功数量。后端列表状态徽标：`ok>0` 才显示「正常」；`calls>0 && ok===0 && fail>0` 显示失败/连续失败；`calls>0 && ok===0 && fail===0` 显示「未产出/未证实（0/N）」（warn + tooltip 说明可能是辅助/令牌接口或 HTTP 200 未产出可用音频）；`calls===0` 显示「未调用」。
- 评测页对动态多后端源使用响应式卡片（窄屏单列，宽屏 auto-fit 多列不重叠）：每个源默认折叠，只显示源名、已选 N/M 后端与状态标签；点「选择后端」展开限高滚动面板，内含搜索、筛选（全部/有成功/仅启用）、「全选已启用」「只选有成功」「清空」与后端列表，host/path 省略显示并带完整 title、`word-break/overflow-wrap` 防溢出。开始评测时以 `backends: { 源名: [backendKey...] }` 随 `POST /api/evaluate/start` 提交，缺省时保持旧请求全量行为。
- 评测期间每次 `testCapability` 对对应源启用内存临时 allowlist（token 式 `acquireBackendAllowlist` / `releaseBackendAllowlist`，旧 entry 回退 `setBackendAllowlist` / `clearBackendAllowlist`）：未选中后端在 `lx.request` 拦截层立即异步快速失败 `Error('backend not selected')`（`code=BACKEND_NOT_SELECTED`，`resp.statusCode=503`），**不联网、不计 calls/fail/autoSkip/blocked 等统计、不修改持久化策略**；选中后端继续走既有 timeout/retry/autoSkip 规则（自动重试仅在选中集合内）。同一源已有临时 allowlist 时重叠 acquire 抛出 `BACKEND_ALLOWLIST_BUSY`，token 释放不会误清其他持有者。`testCapability` 无论成功、失败还是取消都在 `finally` 释放 allowlist；旧 entry 没有 allowlist 方法时如实不标记限定（不虚报 `backendSelectionLimited`）。评测结果与 UI 显示「仅评测所选 N 个后端」及重试提示。
- 评测/检查结果 cell 记录每个动态后端尝试：`attempts[].backends`（最多 40 条，超出保留首次/重试两阶段并置 `backendTraceTruncated`），字段含 `backendKey/key/host/path`、`status`（`ok / failed / timeout / auto-skipped / disabled / cooling / not-selected / unattributed / pending / late / no-request`）、`label`、`statusCode`、`durationMs`、`url`、`error`、`responsePreview`（最多 300 字 + `responseTruncated`）、`route: { platform, quality }`、`phase: 'first' | 'retry'`；无网络请求的同步失败生成 `no-request` 合成条目说明原因。未选中 allowlist 阻断也会进入摘要（零运行态统计）。`testCapability` 结果汇总 `backendAttempts`（去重尝试 key 数）、`backendSuccesses`（`status==='ok'` 去重 key 数）、`backendTraceTruncated`。详情弹窗在原有状态/原因/请求地址/最终地址/响应片段之外新增「后端尝试 / 各后端返回」区块（状态徽标、host/path、耗时、HTTP 码、错误/响应可展开 pre），「复制全部」包含这些内容；无数据时明确说明。结果卡 meta 显示「尝试 N 后端 · 成功 M」。

## 控制台 API 与 UI

`console/server.mjs` 新增（沿用本地无鉴权 JSON 路由模式）：

- `GET /api/sources/backends`（可选 `?name=`）→ `{ ok, sources }` 或 `{ ok, source, backends }`
- `POST /api/sources/backends` body `{ name, backendKey, patch }` → 更新策略并返回 `{ ok, backend, source, state }`
- `POST /api/sources/backends/reset` body `{ name, backendKey?, mode: 'stats' | 'cooldown' }` → 重置并返回 `{ ok, source, state }`
- `POST /api/sources/backends/bulk` body `{ name, action, backendKeys? }` → 一键禁用/批量启用，返回 `{ ok, action, matched, changed, skipped, errors, source, state }`
- `POST /api/evaluate/start` 可选 body `{ backends: { sourceName: [backendKeys...] } }` → 先由 `validateEvaluationBackends` 校验（非对象/空数组/空 key/未知后端 → 400）；缺省向后兼容
- `POST /api/sources/enable` body `{ name }` → 等待定向复检完成，返回 `{ ok, enabled, status, message, error, state }`；复检仍不可用时保持自动禁用并给出「复检仍不可用，已自动禁用：<error>」，UI 按钮 tooltip 说明重新启用会立即复检，toast 使用 `message`

`console/sources.mjs` 的 `getState()` 给每个 script 附加 `backends`；`console/index.html` 在音源行容量下方渲染可折叠「动态后端」表格：host/path、调用/成功/失败/阻塞、平均耗时、平台·档位（成功/调用，含 `（自动软隔离第 N 档）`）、状态（已禁用/冷却至…/自动软隔离 · 第 N 档至…/半开试探中/连续失败 n/失败（成功 0/N）/未产出/未证实（0/N）/正常/未调用）、启用/禁用、重置冷却、清统计。旧的静态 `多后端` 标签保留。

已知跨进程限制：播放器与控制台是不同进程，瞬时运行态（冷却/半开/在途）各自独立；策略文件与 `backend-stats.json` 中的持久统计/软隔离状态跨进程落盘，但各进程按自己的写入时机 hydrate/覆盖，控制台 UI 展示的是控制台进程当前读取到的统计。策略文件跨进程立即生效。

## 限制

- 不能真正拆分混淆脚本或改变其内部调用顺序；若脚本并行竞速多个后端，无法通过策略重排竞速顺序，只能禁用/冷却某个后端或让其快速失败。
- 为保证同源 trace 归因准确，同一音源的 `musicUrl` handler 调用会串行执行；若某个脚本 handler 永不 settle，串行队列看门狗会在 `TIMEOUT + 2000ms`（内部/测试可通过 `setHandlerWatchdogMsForTest` 调整）后以 `HANDLER_TIMEOUT` 结束当前调用、将该 trace 记为失败并释放槽位继续执行后续等待者；正常 settle 会清除看门狗定时器，晚到的原 Promise settle 会被忽略；卸载/重载音源时会 dispose 旧队列并清理定时器。
- 优先级仅作排序/语义；要在串行链里近似优先某个后端，可禁用其它后端或依赖失败快速回退。
- trace 关联基于同步栈 + 回调上下文 + 按源活动 trace 兜底，同源 handler 已串行化；但异步定时器在 handler 结束后发起的请求仍不保证绝对精确，成功结果按响应体/URL 归因尽量准确。
- 策略与持久统计/路由软隔离落盘，瞬时运行态（冷却/半开/在途）不持久化；跨进程瞬时运行态不共享，两个进程同时写 `backend-stats.json` 时以各自最后一次写为准。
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
15. 自动跳过/持久软隔离按路由生效（动态多后端 / 单后端不跳过 / 其他路由与平台隔离 / TTL 到期试探 / 手动 reset / ok>0 永不跳过 / autoSkip=false 关闭 / 重启恢复未到期软隔离与退避阶段 / 阶梯 60s→10m→60m 封顶 / 429·超时·abort·abandoned·HTTP 200 无音频·辅助令牌不升级 / 成功与 reenable 清除 / 多源同 key 独立 / 脏数据校验，见 `tests/lx-autoskip-persist.test.mjs`）；
16. 超时 abandoned：迟到 fetch/settle 只记 late、不记 ok/成功路由、不重复失败，且失败路由可供后续自动跳过；
17. 动态多后端标记：getLoadedSources/listScripts 观察到 ≥2 后端即 multiBackend=true，并带动态计数；
18. 控制台评测/检查重试：首次超时后等待 pending 收尾、自动跳过坏后端重试一次成功并写入 cell/routeTable，记录 retried 标记（`tests/eval-dynamic-backends.test.mjs`）；
19. getState 动态多后端路由排序：单后端排在动态多后端之前，输出动态标签字段；
20. 一键禁用/全部启用/显式批量/部分失败与路由冒烟（`tests/backends-bulk.test.mjs`、`tests/console-backends-route.test.mjs`）；
21. 临时 allowlist：未选中快速失败不联网/不计统计/不改策略、清除恢复、选中集合内自动跳过、失败路径恢复；
22. startEvaluation 透传选中后端集合并记录 selectedBackends/selectionLimited，不带 backends 旧请求向后兼容；
23. 安全回归：abandoned 不误伤 2xx/在途后端、A 2xx 业务失败/B 在途 abort 不触发 autoSkip、排队已 abort 不执行 rawHandler、单后端+辅助 URL 不算动态多后端、observed 1→2 重试与总预算封顶；
24. 纯 HTTP 200 辅助/令牌接口（`calls>0、ok=0、fail=0`）不被一键禁用、不被自动跳过；1 音频 + 1 令牌仍按单后端处理；
25. allowlist token 并发：重叠 acquire 抛 `BACKEND_ALLOWLIST_BUSY`、错误 token 释放无效、旧 entry 不虚报限定；`validateEvaluationBackends` 拒绝空数组/空 key/未知 key；
26. 后端尝试摘要：`request` 返回/`onTrace` 的 `backendTrace` 状态与 preview 300 字截断、not-selected 零统计、评测 cell 40 条上限与首/重试两阶段、no-request 合成条目、`backendAttempts/backendSuccesses`；
27. UI 源码/内联脚本断言：状态徽标、重新启用反馈、一键禁用确认 key、评测后端多选卡片/搜索筛选、详情「后端尝试」区块/复制全部/meta/详情按钮（`tests/ui-backend-attempts.test.mjs`）。

`tests/console-backends-route.test.mjs` 对控制台 `GET/POST /api/sources/backends` 与 `/reset` 做本地路由冒烟（随机端口 + 临时数据目录，不访问外网）。`tests/console-sources-state.test.mjs` 回归覆盖 `sourceManager.getState()` 在含音源数据时正确附加动态后端、不抛 `ReferenceError`，以及无 `listSourceBackends` 旧插件/调用异常时安全降级为空数组。

`tests/console-enable-recheck.test.mjs` 回归 `enableSource` 等待定向复检、仍不可用时保持自动禁用并返回明确 `message`/记录。

28. 评测详情后端分类：winner 标成功；非 winner 但请求 URL 归一化匹配结果 URL / HTTP 206 / 音频 Content-Type 或直链扩展名标直链成功/媒体成功；HTTP 200 未产出 URL 的候选/辅助标无结果/未采用；仅在放弃等不确定场景标未归因；
29. 瞬时失败恢复的辅助/令牌接口（首次 500、后续 200）不被一键禁用、不被 autoSkip、不计入动态多后端；`disable-zero-ok` 要求最后一次请求仍失败且为音乐候选后端；UI 状态徽标同步显示未产出/未证实而非长期连续失败；
30. 评测结果体积/性能：attempts 持久化裁剪为 8 次尝试 × 16 后端 × 120 字预览（轮询 4 × 12 × 80 字）并设 900KB 落盘上限，写盘节流（1s 合并）；`health.json` 写评测 cell 时剥离 `attempts[].backends` 调试载荷但保留 requestUrl/finalUrl/responsePreview；`evaluation.json` 仍保留裁剪后的后端尝试摘要；
31. 控制台折叠状态：动态后端、诊断、检查说明等 `<details>` 展开/折叠状态按 key 持久化到 localStorage 并在轮询重绘后恢复，删除音源时清理；评测源卡片通过 `evalState.backendUI` 保留展开/搜索/筛选状态，正在操作 `#eval-sources`/`#eval-detail-modal` 时跳过轮询重绘。

32. 平台隔离评测后端选择：选择状态按 `platform:source` 独立保存，默认全选所有后端（含未测/已禁用后端）；`非当前平台`/`当前平台未测`/`当前平台有记录` 标记；「只选有成功」仅按当前平台 route 统计，无成功后端时保留原选择并提示；仅选 wy 后端评测 tx 的冲突会在启动前阻止并明确提示；全 not-selected 时 cell 明确说明被 allowlist 全部过滤的 key/平台与修复方式；
33. 全局一键禁用失败后端：`POST /api/sources/backends/bulk-all` + 音源列表工具栏按钮，按 `calls>0 && fail>0 && ok===0 && lastRequestOk===false && musicCandidate!==false` 扫描所有源；不触碰纯 200 辅助/令牌、瞬时恢复、有成功历史或未调用后端；确认框/结果 toast 列出来源数与 key 数；全局「全部启用」恢复所有被禁后端；
34. 已禁用后端复检探针：仅检查/评测上下文（trace.probe）放行 enabled=false 后端一次真实请求（仍需在 allowlist 内）；正常播放保持 `BACKEND_DISABLED` 零 fetch；探针失败/超时/无有效地址/音频校验失败保持禁用；探针返回有效音频并通过 `probeAudioUrl` 后自动 `enabled=true` 并清 consecutiveFailures/cooldownUntil/autoSkip 记录，持久化 backends.json 且后续正常播放可请求；UI 显示「已禁用 · 复检中」/「已自动启用」/disable probe 注记；
35. 7ebfecf 评审 P1/P2：musicu.fcg 等官方 JSON 接口按路径段/后缀归为辅助不计候选/多后端/autoSkip；不透明路径产出成功后提升 musicCandidate；trace 整体失败不给 HTTP 200 辅助接口记失败/清 lastRequestOk；`backendSuccesses`/前端成功汇总计入 media-ok 直链成功；评测持久化与轮询统一 8×16×120 字上限并保留 900KB 软上限；
36. 已禁用/失效状态与平台测试：`tests/eval-platform-selection.test.mjs`、`tests/backend-probe-reenable.test.mjs`、`tests/eval-storage-trim.test.mjs`，全局 bulk 纯逻辑与路由冒烟，异步 UI 源码断言。

37. 播放预取 vs 现场播放：`stream()` 基于 `host.player.current()` 判断当前曲是否等于请求曲（silent/当前曲未知按预取）；预取失败不弹错误 toast、不重试、不记后端 fail/route.fail/autoSkip/冷却；预取 live 分开在途合并且成功仍缓存；live 指定源/自动源首次可重试失败（unavailable/network/timeout/chain failed 等，排除 signIn/unsupported/podcast）后短暂退避 400ms 重试一次，重试宽限最多 5s 并受总预算约束；重试时 `retryBypass` 放行 autoSkip/冷却一次但保留手动 enabled=false 阻断；自动官方链路重试绕过该曲 `officialAccountFailures` 缓存；失败提示仅在最终失败时出现一次，成功不提示错误；
38. 内置订阅 `hebijunge/musicfree-plugins`（`master` 分支 `plugins/lx.plugin.js`，label 六源合一，priority 4，direct-script）：同时加入 `console/sources.mjs` `SUBSCRIPTION_REPOS` 与 `shared/luoxue.js` `BOOTSTRAP_REPOS`，沿用 raw/jsDelivr/gh-proxy 镜像链，不复制脚本源码；README 同步列出五个内置订阅。

全量 `node --test tests/*.mjs` 通过（139/139）。
