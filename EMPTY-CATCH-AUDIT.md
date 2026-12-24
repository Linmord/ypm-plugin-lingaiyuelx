# 静默异常审计报告

- **仓库**：`ypm-plugin-lingaiyuelx`（小林的音源扩展）
- **审计版本**：`1.0.5` @ `77bf058`
- **审计日期**：2026-12-24
- **审计范围**：`index.js`、`shared/*.js`、`providers/{netease,qq}/*.js`、`console/*.mjs`
  （排除 `providers/qq/vendor/*`、`shared/jsqr.js` 等第三方 vendor 代码）

## 一、总体数字

| 指标 | 数量 |
|---|---|
| `catch` 块总数 | **268** |
| 空 `catch {}` / `catch (_) {}`（完全吞掉） | **11** |
| 静默 promise 捕获 `.catch(() => null/{})` | **24** |
| 带注释的 `catch`（如 `/* 忽略 */`） | 若干，**为良好写法，不在问题项内** |

问题集中在 **3 个文件**：`index.js`(5)、`providers/qq/api.js`（4 空 + 4 静默）、`console/server.mjs`（2 空 + 2 静默）。
`shared/luoxue.js` 虽然有 50 个 `catch`，但都带处理或注释，没有一个是空块。

---

## 二、11 个空 catch 逐条判定

风险等级：**P0** = 会让用户看到错误/误导结果；**P1** = 故障无法排查；**P2** = 可接受，仅建议加注释。

### 1. `index.js:1749` —【P0·真 bug】打开控制台失败仍提示已打开

```js
if (args?.id === 'open-console') {
  if (!isConsoleAlive()) return { toast: t(CONSOLE_DEAD_MESSAGE) };
  try {
    if (typeof host !== 'undefined' && typeof host.openURL === 'function') host.openURL(CONSOLE_URL);
  } catch (_) {}                       // ← 这里
  return { toast: t('已在浏览器打开控制台') };
}
```

- **吞掉的是什么**：`host.openURL` 抛异常（宿主未实现、URL 被拦截、系统无默认浏览器）。
- **后果**：用户点「打开控制台」，什么都没打开，但弹出「已在浏览器打开控制台」，然后去猜是不是自己操作错了。
- **建议**：catch 里返回失败 toast。

```js
try {
  if (typeof host !== 'undefined' && typeof host.openURL === 'function') {
    host.openURL(CONSOLE_URL);
    return { toast: t('已在浏览器打开控制台') };
  }
} catch (e) {
  console.warn('[console] 打开控制台失败：' + (e?.message || e));
}
return { toast: t('无法打开浏览器，请手动访问 127.0.0.1:47800') };
```

> 注意：同文件 `openConsole()`（第 421 行）**没有** try/catch，如果 `host.openURL` 会抛，那条路径会直接把异常抛给宿主。两个入口要一致。

---

### 2. `index.js:1091` —【P1】音质命中提示整段静默失败

```js
async function showOfficialNotice(wanted, text) {
  try {
    ...
    if (live) { if (showLiveNotice(...)) console.warn(...); return; }
    deferNotice(wanted, 'official', text);
  } catch (_) {}                       // ← 这里
}
```

- **吞掉的是什么**：`currentHostTrackId()`、`showLiveNotice`、`deferNotice` 任一环节异常。
- **后果**：用户开了「每次播放」提示却什么都没看到，日志里也没有任何痕迹 —— 这是「提示规则失效」类 issue 最难查的一类。
- **建议**：至少 `console.warn('[official-bridge] 提示发送失败：' + e.message)`（`shared/diag-log.js` 会把 console 输出落到 `logs/diagnostics.log`，等于自动进诊断日志）。

---

### 3. `index.js:1099` —【P1】`catch(_){} finally{}` 组合，吞掉音频探测异常

```js
async function finishOfficialNotice(wanted, provider, account, result) {
  try {
    const audioInfo = await luoxue.probeAudioMeta(result?.url, OFFICIAL_NOTICE_PROBE_MS);
    const text = officialNoticeText(provider, account, result, audioInfo);
    await showOfficialNotice(wanted, text);
  } catch (_) {
  } finally {
    officialNoticeProbes.delete(wanted);
  }
}
```

- **额外问题**：空块还被拆成单独一行，代码风格与全仓 `catch (_) {}` 不一致，看起来像误删了内容。
- **后果**：探测超时会静默降级为接口档位显示，用户看到的音质可能与实际不符，但没有任何线索。
- **建议**：`catch (e) { console.warn('[official-bridge] 音质探测失败，改用接口档位：' + (e?.message || e)); }`

---

### 4. `index.js:242` —【P2】平台轮询失败静默

```js
function maybeInvalidateOnProviderChange() {
  try {
    ...
    if (changed) invalidateHostCache();
  } catch (_) {}                       // ← 这里
}
```

- **调用方**：`scheduleProviderPoll()` 每 2 秒 `setInterval` 触发。
- **判定**：**保留空 catch 是对的** —— 但必须加注释。若这里 `console.warn`，控制台不可达时会每 2 秒刷屏，反而污染诊断日志。
- **建议**：`catch (_) { /* 轮询失败静默：控制台未启动是常态，下个周期继续 */ }`

---

### 5. `index.js:98` —【P2】读取 `officialBridgeProvider` 设置失败

```js
function officialBridgeProvider() {
  try {
    if (typeof host !== 'undefined' && typeof host.setting === 'function') {
      const raw = String(host.setting('officialBridgeProvider') || '').trim().toLowerCase();
      if (PROVIDERS.includes(raw)) return raw;
    }
  } catch (_) {}                       // ← 这里
  return PRIMARY;
}
```

- **判定**：合理。catch 后自然落到 `return PRIMARY`，已有兜底。
- **建议**：补一句 `/* 宿主未提供 setting 时按默认平台 */`。

---

### 6–9. `providers/qq/api.js` — 4 处

#### 6. `:201` 关注状态（P2，合理）

```js
if (signedIn()) {
  try {
    const st = await cgi('Concern.ConcernSystemServer', 'cgi_qry_concern_status', ...);
    const v = st?.map_singer_status?.[id];
    if (typeof v === 'number') info.following = v === 1;
  } catch (_) {}                       // ← 这里
}
```

- 关注状态是**装饰性字段**，失败时 `info.following` 保持默认，不影响歌手页主体。
- **建议**：加注释 `/* 关注状态取不到不影响歌手页 */`。

#### 7. `:569` `saveAlbum` 里的 ID 归一（P1，值得改）

```js
if (/^\d+$/.test(rawId)) {
  try { albumId = numeric(rawId); } catch (_) {}   // ← 这里
}
if (albumId == null) { /* 走专辑 mid 详情分支 */ }
```

- **吞掉的是什么**：`numeric()` 内部 `fail('unavailable', '无效的 QQ 音乐资源编号')` —— 带着**明确错误码和文案**的业务异常。
- **后果**：一个「看起来是数字但超出安全整数范围」的 ID 会被静默丢弃，用户看到的是后续分支给出的模糊错误，真正的失败原因丢了。
- **建议**：把 `numeric` 换成不抛异常的校验，或保留错误留给后续 `fail` 使用：

```js
if (/^\d+$/.test(rawId) && Number.isSafeInteger(Number(rawId))) {
  albumId = Number(rawId);
}
```

> 顺带：`numeric` 本身就同时做了 `/^\d+$/` 与 `Number.isSafeInteger` 校验，这里的外层 `/^\d+$/` 是重复判断。

#### 8. `:641` 歌手 mid 归一（P2，且是**冗余 try**）

```js
if (/^\d+$/.test(mid)) {
  try {
    const info = await cgi(...).catch(() => null);   // 内层已经吞了
    if (info?.SingerMid) mid = String(info.SingerMid);
  } catch (_) {}                                     // ← 外层再吞一次
}
```

- 内层 `.catch(() => null)` 已经保证不抛，外层 try/catch 是死代码。
- **建议**：删掉外层 try/catch，只留一行。

#### 9. `:1010` `reportQQPlay` 播放上报（P1）

```js
async function reportQQPlay(midValue) {
  try {
    ...
    await cgi('music.musicasset.PlayRecentlyWrite', ...);
  } catch (_) {}                                       // ← 这里
}
```

- **吞掉的是什么**：整条上报链路，包括 `currentCredential()`、`songDetail()`、`cgi()`。
- **后果**：「最近播放」在 QQ 侧不更新时，用户和开发者都拿不到任何线索；而这条上报恰好是 PR 里刚修过的功能（`d821a3c fix: 最近播放上报`）。
- **建议**：`catch (e) { console.warn('[qq] 播放上报失败：' + (e?.message || e)); }`。上报是后台行为，warn 不会打扰用户。

---

### 10–11. `console/server.mjs:161 / :166` — 写 `providerOverride` 静默（P1）

```js
function syncProviderOverride(next, prevProvider) {
  try {
    const name = String(next?.activeProvider || '').trim();
    if (name !== prevProvider && ...) hostBridge.storage.set('p:core:providerOverride', name);
  } catch (_) {}                       // ← 161
}
function forceProviderOverride(name) {
  try {
    if (...) hostBridge.storage.set('p:core:providerOverride', name);
  } catch (_) {}                       // ← 166
}
```

- **后果**：控制台切平台 → 插件 storage 没写进去 → **播放器不跟随、界面看似「点了没反应」**。这正好是 1.0.5 里修过的那类问题（`b87fdcf`、`RELEASE.md` 里的「控制台切换使用平台后播放器 2 秒内自动同步」）。
- **建议**：控制台侧有 `log()`（`console/server.mjs:123`，同时写 stdout 与 `%TEMP%/ypm-probe.log`），直接记一条：

```js
} catch (e) {
  log('[settings] 同步 providerOverride 失败：' + (e?.message || e));
}
```

---

## 三、24 处静默 promise 捕获（`.catch(() => null/{})`）

按「保留 / 建议改」分类：

### 应当保留（有兜底语义，属正常写法）— 19 处

| 位置 | 说明 |
|---|---|
| `index.js:298` `resp.json().catch(() => null)` | 非 JSON 响应按空处理，后续有 `providers.includes(name)` 校验 |
| `index.js:413` `api.account().catch(() => null)` | 账号读取失败按未登录处理 |
| `index.js:1272`、`:1516` `describe(...).catch(() => null)` | 取不到曲目详情时降级 |
| `shared/luoxue.js:3071` `findId(...).catch(() => null)` | 兜底换源 |
| `providers/netease/api.js:243,244,348,731,732,1206` | 并行聚合里的可选区块（播放记录、新碟、推荐），缺一块不影响整页 |
| `providers/netease/client.js:159` `bridge.json().catch(() => null)` | 桥接返回非 JSON |
| `providers/netease/podcasts.js:101` | 分类列表可选 |
| `providers/qq/api.js:1035` `safe()` 辅助函数 | 设计如此 |
| `console/server.mjs:261`、`:364` | 读文件/加载 provider 失败降级 |

### 建议改（吞掉的是主流程错误）— 5 处

| 位置 | 问题 |
|---|---|
| `providers/qq/api.js:331` `radioQueue = request.catch(() => {})` | 这是**队列链的防污染写法**（正确），但上游 `return request` 之后若无人 catch 会产生 unhandled rejection。建议注释说明用途。 |
| `providers/qq/api.js:1003` `songDetail(mid).catch(() => null)` | 与 `:1010` 同链路，建议合并为一处带日志的失败处理 |
| `console/sources.mjs:495` `tracked.catch(() => {})` | **必要写法**：`tracked` 由 `pendingSourceRuns` 持有，调用方可能不 await。但应注明「避免 unhandled rejection」 |
| `console/sources.mjs:1722`、`:2582`、`:2584` | 评测 + 定时器里的 `run().catch(() => {})` —— 这些内部已有 `logf`（`:1369` 定义，包一层 `log`），**但 logf 在 `run()` 里，如果 `run()` 在最早期阶段就抛，就完全无日志**。建议改为 `.catch((e) => logf('[scheduler] 任务异常：' + e.message))` |

---

## 四、可执行的修复优先级

| 优先级 | 内容 | 预计改动 | 风险 |
|---|---|---|---|
| **P0** | `index.js:1749` open-console 成功/失败分离 | ~8 行 | 极低 |
| **P1** | 给 `index.js:1091/1099`、`qq/api.js:1010`、`console/server.mjs:161/166` 加 `console.warn` / `log` | ~10 行 | 极低 |
| **P1** | `qq/api.js:569` 用安全整数校验替代抛异常 + 空 catch | ~3 行 | 低 |
| **P2** | `qq/api.js:641` 删除冗余外层 try/catch | −3 行 | 极低 |
| **P2** | 剩余 5 处空 catch 补注释，统一写成 `catch (_) { /* 原因 */ }` | ~10 行注释 | 无 |
| **P2** | `console/sources.mjs` 三处定时器 catch 加 `logf` | ~3 行 | 极低 |

全部改完后建议验证：

```bash
node --check index.js && node --check providers/qq/api.js && node --check console/server.mjs
python package.py
```

---

## 五、值得注意的正面样本

仓库里已有正确的注释式空 catch，修复时照这个风格即可：

```js
// index.js:284
} catch (_) { /* 控制台不可达时下次轮询/重载会继续对齐 */ }

// index.js:1136
} catch (_) { /* 提示失败不影响播放 */ }

// shared/diag-log.js:106
} catch (_) { /* 采集失败不影响原生输出 */ }
```

这说明「空 catch」本身不是问题，**缺注释 + 缺日志**才是。建议后续把 `catch (_) {}` 无注释视为 lint 级告警项。
