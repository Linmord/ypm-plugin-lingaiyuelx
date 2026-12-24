# 静默 catch 审计报告（独立重做）

- 审计基线：`master` @ `77bf058`
- 审计范围：`index.js`、`shared/*.js`、`providers/{netease,qq}/*.js`、`console/*.mjs`
- 排除范围：`providers/qq/vendor/*`、`shared/jsqr.js`（第三方/vendor 代码）
- 审计人：Pi + DeepSeek V4.1 Flash（独立重做，不采信旧 `fix/silent-catch-audit` / PR #10 结果）
- 行号说明：表中行号为审计基线 `77bf058` 的位置；修复提交后部分文件行号有偏移，可按文件与附近标识/函数检索。

## 统计

- 指定模式命中 **131 处**：空 `catch` **11 处**、仅注释的 `catch` **91 处**、静默 `.catch(() => ...)` **29 处**
- 「吞掉错误还返回成功提示」路径 **1 处**（`index.js:1749` 打开控制台，与其中一处空 catch 同一段代码）
- 补充发现非空但静默兜底的 `catch` **7 处**
- 去重后合计 **138 处**：**P0 1 处、P1 41 处、P2 96 处**
- 本次修复 **46 处代码点**：P0 1 处（含 2 个 warn 分支）、P1 41 处（全部改为可排查日志/更稳行为）、P2 4 处（补充静默原因注释），实际新增 **43 条日志语句**（P1 41 条 + P0 的 2 个分支）；其余 92 处 P2 原本已有注释说明，保持不变

## P0（误导用户 / 真 bug）

| 位置 | 问题 | 处理 |
| --- | --- | --- |
| `index.js:1749` | `host.openURL` 缺失或抛异常时仍返回「已在浏览器打开控制台」成功提示，误导用户。 | 已改为：缺 `host.openURL` 或调用抛错时记录 warn，并提示「无法自动打开浏览器，请手动访问 {url}」；9 个 locale 同步补齐。 |

## P1 / P2：空 catch（11 处）

| 位置 | 级别 | 问题 | 建议与处理 |
| --- | --- | --- | --- |
| `index.js:98` | P1 | 读取官方音源平台设置失败，静默回落默认平台无法排查。 | 已改为 `console.warn` 后回落 `PRIMARY`。 |
| `index.js:242` | P1 | 轮询平台/账号状态失败被静默吞掉。 | 已改为 `console.warn`。 |
| `index.js:1091` | P1 | 官方音源前台提示异常被静默吞掉。 | 已改为 `console.warn`。 |
| `index.js:1099` | P1 | 官方音源音频探测/补发提示异常被静默吞掉。 | 已改为 `console.warn`。 |
| `index.js:1749` | P0 | `host.openURL` 缺失或抛异常时仍返回「已在浏览器打开控制台」成功提示，误导用户。 | 见上方 P0 表：缺失与抛错两个分支均记录 warn，并提示「无法自动打开浏览器，请手动访问 {url}」。 |
| `providers/qq/api.js:201` | P1 | 读取歌手关注状态失败静默，用户看到的关注状态可能失真且无日志。 | 已改为 `console.warn`。 |
| `providers/qq/api.js:569` | P2 | 纯数字专辑 ID 转 number 失败属正常兼容分支，随后会按专辑 MID 查详情。 | 已补注释说明为何静默。 |
| `providers/qq/api.js:641` | P1 | 歌手 MID 解析失败被静默吞掉。 | 已改为 `console.warn`。 |
| `providers/qq/api.js:1010` | P1 | QQ 播放上报失败静默，无法排查上报链路。 | 已改为 `console.warn`。 |
| `console/server.mjs:161` | P1 | 控制台写设置后同步平台覆盖值到插件存储失败被静默吞掉。 | 已改为 `console.warn`。 |
| `console/server.mjs:166` | P1 | 强制写入平台覆盖值失败被静默吞掉。 | 已改为 `console.warn`。 |

## 静默 `.catch(() => ...)`（29 处）

| 位置 | 级别 | 问题 | 建议与处理 |
| --- | --- | --- | --- |
| `index.js:286` | P1 | 切换平台后同步到控制台失败无任何日志。 | 已改为 `console.warn`。 |
| `index.js:298` | P1 | 控制台平台响应 JSON 解析失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `index.js:413` | P1 | 账号读取失败被当成未登录，且无日志无法区分网络问题。 | 已改为 `console.warn` 后仍按未登录处理。 |
| `index.js:1272` | P1 | 官方音源跨平台检索时读取歌曲详情失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `index.js:1516` | P1 | 洛雪回落读取歌曲详情失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `shared/luoxue.js:3071` | P1 | 按歌名搜索歌曲 ID 失败时异常原因丢失，只提示没搜到。 | 已改为 `console.warn`。 |
| `providers/netease/api.js:243` | P1 | 个人主页听歌排行旁路读取失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `providers/netease/api.js:244` | P1 | 个人主页收藏专辑概览读取失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `providers/netease/api.js:245` | P1 | 个人主页歌单读取失败静默。 | 已改为 `console.warn` 并返回空数组。 |
| `providers/netease/api.js:348` | P2 | 专辑收藏状态为账号旁路数据，失败不应挡住曲目加载（原注释已说明）。 | 保留原样；已有注释说明为何静默。 |
| `providers/netease/api.js:364` | P1 | 歌手专辑列表读取失败静默，页面只剩空专辑。 | 已改为 `console.warn` 并返回 `{}`。 |
| `providers/netease/api.js:369` | P1 | 相似歌手读取失败静默。 | 已改为 `console.warn` 并返回 `{}`。 |
| `providers/netease/api.js:731` | P1 | 首页榜单列表读取失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `providers/netease/api.js:732` | P1 | 首页推荐新歌读取失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `providers/netease/api.js:743` | P1 | 首页榜单歌曲填充失败静默。 | 已改为 `console.warn` 并返回空数组。 |
| `providers/netease/api.js:1206` | P2 | 专辑详情仅用于补充发行公司，失败不影响歌曲信息。 | 已补注释说明为何静默。 |
| `providers/netease/client.js:159` | P1 | 控制台上报响应解析失败静默回落直连，无法判断控制台通道是否异常。 | 已改为 `console.warn` 后回落直连。 |
| `providers/netease/podcasts.js:101` | P1 | 播客分类读取失败静默，只剩热门电台。 | 已改为 `console.warn` 并返回 null。 |
| `providers/qq/api.js:331` | P2 | 电台队列 catch 只用于保持 Promise 链不断，错误仍由返回的 request 抛给调用方。 | 已补注释说明为何静默。 |
| `providers/qq/api.js:639` | P1 | 歌手 MID 查询失败静默回落原始 ID。 | 已改为 `console.warn` 并返回 null。 |
| `providers/qq/api.js:1003` | P1 | 播放上报查询歌曲 ID 失败静默。 | 已改为 `console.warn` 并返回 null。 |
| `providers/qq/api.js:1035` | P1 | 个人资料多个分段请求失败被统一吞掉，页面缺块无日志。 | 已改为 `console.warn` 并返回 null。 |
| `console/server.mjs:261` | P1 | 控制台加载 QQ 模型失败静默，后续评测功能异常无法排查。 | 已改为 `console.warn` 并返回 null。 |
| `console/server.mjs:364` | P1 | 状态接口加载音源模块失败静默，页面表现像未登录且无错误信息。 | 已改为 `console.warn` 并返回 null；失败结果做负缓存且只记一次 warn，避免状态轮询刷屏。 |
| `console/server.mjs:920` | P1 | 账号校验接口读取请求体失败静默按空对象处理。 | 已改为 `console.warn` 并返回 `{}`。 |
| `console/sources.mjs:495` | P2 | 预挂拒绝处理只为避免未处理拒绝告警，错误仍由返回的 tracked 抛给调用方。 | 已补注释说明为何静默。 |
| `console/sources.mjs:1722` | P1 | 评测后台任务异常退出静默（任务内部虽处理多数错误，外层仍未记日志）。 | 已改为 `logf` 记录。 |
| `console/sources.mjs:2582` | P1 | 启动自动同步任务失败静默。 | 已改为 `logf` 记录。 |
| `console/sources.mjs:2584` | P1 | 定时自动同步任务失败静默。 | 已改为 `logf` 记录。 |

## 补充发现：非空但静默兜底的 catch（7 处，均为 P1）

| 位置 | 级别 | 问题 | 建议与处理 |
| --- | --- | --- | --- |
| `index.js:320` | P1 | 控制台轮询 `catch` 只 toast 不记日志，故障无法排查。 | 已补 `console.warn`；只在控制台存活状态由真翻假时记录一次，常态不可达不再周期性刷日志。 |
| `index.js:549` | P1 | 热门搜索请求失败静默返回空数组。 | 已改为 `console.warn`。 |
| `index.js:1067` | P1 | 读取宿主当前曲目失败静默返回 null，会影响提示补发判断。 | 已改为 `console.warn`。 |
| `index.js:1119` | P1 | 安排官方音源提示失败时只清理 probe 不记日志。 | 已改为 `console.warn`。 |
| `providers/netease/api.js:225` | P1 | 账号登录态校验的非 `signIn` 错误被静默忽略，网络故障无法区分。 | 已补 `console.warn`（仍只对 `signIn` 标记失效）。 |
| `providers/qq/login.js:301` | P1 | QQ 账号登录态校验失败直接标失效且无日志，网络抖动也会被误标。 | 已与网易云对齐：仅在 `signIn` 时标记失效，其他错误记录 `console.warn` 且不改标记。 |
| `console/server.mjs:479` | P1 | QQ 图片代理请求失败直接返回 502，没有服务端日志。 | 已补 `console.warn`。 |

## 仅注释的 catch（91 处，均为 P2）

以下 catch 已带注释说明为何静默（正常降级、optional 字段、资源清理或宿主兼容兜底），属于可接受范围，本次未改动代码，仅在报告中逐条登记。

| 位置 | 现有静默原因注释 |
| --- | --- |
| `index.js:52` | 缓存迁移失败不影响播放 |
| `index.js:67` | 已登出 |
| `index.js:114` | 设置读不到就用自动最高可用 |
| `index.js:144` | 本地状态读不到时按未登录处理 |
| `index.js:154` | 设置读取失败时使用自动 |
| `index.js:259` | 老版本宿主没有 ui.toast 时只写日志 |
| `index.js:268` | 缓存失效失败不影响本次切换 |
| `index.js:287` | 控制台不可达时下次轮询/重载会继续对齐 |
| `index.js:387` | 某个音源未登录或离线不影响另一个 |
| `index.js:442` | 取消失败不影响本次登录 |
| `index.js:456` | 退出失败不影响界面状态 |
| `index.js:470` | 已登出 |
| `index.js:539` | 忽略单源失败 |
| `index.js:559` | 换下一个音源 |
| `index.js:752` | 这个音源没登录，换下一个 |
| `index.js:833` | 换下一个音源 |
| `index.js:844` | 换下一个音源 |
| `index.js:857` | 换下一个音源 |
| `index.js:879` | 忽略 |
| `index.js:1134` | 提示失败不影响播放 |
| `index.js:1680` | 账号表读不到时按未登录显示 |
| `index.js:1704` | 账号列表读取失败不影响菜单其余项 |
| `index.js:1742` | 账号表读不到时按未登录提示 |
| `shared/audio-probe.js:122` | 保留原值 |
| `shared/audio-probe.js:123` | 保留原值 |
| `shared/audio-probe.js:147` | 保留原值 |
| `shared/console-launcher.js:61` | 老版本宿主没有 ui.toast 时只写日志 |
| `shared/console-launcher.js:114` | 已结束 |
| `shared/credential-store.js:41` | 写失败时内存值仍保留在本次调用内，下次操作会重试落盘 |
| `shared/credential-store.js:70` | 文件损坏时按缺失处理，走迁入逻辑 |
| `shared/credential-store.js:99` | 老宿主无存储时按未登录处理 |
| `shared/diag-log.js:42` | 循环对象改用 String |
| `shared/diag-log.js:66` | 日志落盘失败不影响插件 |
| `shared/diag-log.js:72` | 忽略 |
| `shared/diag-log.js:114` | 采集失败不影响原生输出 |
| `shared/diag-log.js:116` | 忽略宿主 console 异常 |
| `shared/diag-log.js:128` | 宿主拒绝替换 console 时仍保留原输出 |
| `shared/luoxue.js:282` | 日志捕获失败不影响脚本 |
| `shared/luoxue.js:287` | 忽略脚本日志异常 |
| `shared/luoxue.js:301` | 已清除 |
| `shared/luoxue.js:345` | 已清除 |
| `shared/luoxue.js:762` | 有些实现不支持遍历 |
| `shared/luoxue.js:1478` | 已关闭 |
| `shared/luoxue.js:1501` | 已结束 |
| `shared/luoxue.js:1513` | 忽略 |
| `shared/luoxue.js:1520` | 忽略 |
| `shared/luoxue.js:1528` | 忽略 |
| `shared/luoxue.js:1558` | 忽略 |
| `shared/luoxue.js:1660` | 前台提示失败不影响播放 |
| `shared/luoxue.js:1715` | 前台提示失败不影响播放 |
| `shared/luoxue.js:1725` | 前台提示失败不影响播放 |
| `shared/luoxue.js:1916` | 播放学习失败不影响播放 |
| `shared/luoxue.js:2524` | 状态损坏时按缺失处理 |
| `shared/luoxue.js:2529` | 无订阅记录则首次全量拉取 |
| `shared/luoxue.js:2537` | 状态写入失败不影响维护本身 |
| `shared/luoxue.js:3050` | 忽略 |
| `shared/notice.js:31` | 读不到设置时用默认规则 |
| `shared/notice.js:115` | 提示记忆读取失败不影响播放 |
| `shared/notice.js:128` | 提示记忆写入失败不影响播放 |
| `shared/terminal-command.js:39` | 保留原样 |
| `providers/netease/api.js:37` | 老宿主没有缓存失效接口时忽略 |
| `providers/netease/api.js:67` | 失效标记清理失败不影响返回 |
| `providers/netease/api.js:75` | 失效标记失败不影响退出 |
| `providers/netease/api.js:155` | 入表失败不影响本次登录会话 |
| `providers/netease/api.js:763` | 拿不到就只传 playlist id |
| `providers/netease/api.js:772` | 取不到就不放这一项 |
| `providers/netease/api.js:777` | 取不到就不放这一项 |
| `providers/netease/api.js:1100` | 内嵌歌词是可选的，取不到时保持无歌词 |
| `providers/netease/client.js:55` | 迁移失败不影响当前会话 |
| `providers/netease/client.js:162` | 控制台不在时回落直连 |
| `providers/netease/models.js:63` | 尝试下一个候选链接 |
| `console/host-shim.mjs:182` | 进程已退出 |
| `console/host-shim.mjs:183` | 已关闭 |
| `console/host-shim.mjs:190` | 已结束 |
| `console/host-shim.mjs:205` | 已结束 |
| `console/logtail.mjs:48` | 终端关闭时退出 |
| `console/logtail.mjs:66` | 忽略 |
| `console/server.mjs:127` | 落盘失败不影响主流程 |
| `console/server.mjs:141` | 忽略 |
| `console/server.mjs:372` | 账号表损坏时忽略 |
| `console/server.mjs:396` | 读不到就不显示 |
| `console/server.mjs:530` | 忽略 |
| `console/sources.mjs:286` | 忽略损坏的自定义项 |
| `console/sources.mjs:570` | 已关闭 |
| `console/sources.mjs:638` | 忽略预览读取失败 |
| `console/sources.mjs:640` | 已关闭 |
| `console/sources.mjs:657` | 已关闭 |
| `console/sources.mjs:1369` | 忽略 |
| `console/sources.mjs:2254` | 保留检查结果 |
| `console/sources.mjs:2282` | 保留已有结果 |
| `console/sources.mjs:2442` | 继续清理其他项 |

## 验证记录

- 所有改动过的 `.js` / `.mjs` 均通过 `node --check`
- `git diff --check` 通过
- 9 个 locale 文件均可 `JSON.parse`，key 集合一致（各 234 个 key），已补齐新文案 key
- P0 冒烟（临时脚本打桩 `host` 后 `import('./index.js')`）：验证控制台未存活、`host.openURL` 缺失、`host.openURL` 抛异常三种情况均不再返回「已在浏览器打开控制台」成功提示，而是提示手动访问 `http://127.0.0.1:47800`；正常 `host.openURL` 仍返回成功提示并传入正确 URL
