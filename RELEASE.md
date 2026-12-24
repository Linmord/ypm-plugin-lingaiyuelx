> 本插件不提供、不分发任何音频内容、仅作研习用途、请遵守各平台的服务条款，勿用于商业用途。
> 特别说明：受近期第三方音源收紧影响，公益 QQ（TX）音源可用性正在下降，有的音源存在分时段开放、请求受限等情况，音源评分也可能随时失效，从而影响音质体验；如果你对音质有要求，建议优先使用网易云曲目资源，或自行寻找可靠的音源服务，并在控制台设置为手动选择音源。

# 小林的音源扩展 1.0.6 发布说明

- **版本**：1.0.6
- **发布日期**：2026-12-25
- **适用宿主**：YesPlayMusic 3.2.0 或更高
- **平台**：网易云音乐 / QQ 音乐双平台
- **插件 ID**：`multisource`

## 版本概览

1.0.6 是 1.0.5 之后的稳定修复版，主线是「切号不串数据、出错不静默也不刷屏」。本轮新增 YesPlayMusic 3.2.0 的歌单曲目拖拽排序接口 `movePlaylistTrack`，修复多账号切换时在途请求把旧账号结果写进新会话的竞态问题；同时独立重做了静默 catch 审计，修掉「打开控制台失败仍提示已打开」的问题，补齐可排查的诊断日志并收敛日志格式。

本轮改动由 PR #11（合并提交 `73b601f`）、PR #12（合并提交 `eb62e14`）与 PR #14（合并提交 `f60d532`）交付，均已合入 `master`（`f60d532`）。三轮改动经过代码评审与安全检查（PR #14）及多轮回归测试后合并，本版在此基础上统一升级为正式版 `1.0.6`。

## 1.0.6 更新内容

- 发版版本号统一升级为 `1.0.6`，作为 1.0.5 之后的正式修复版；包含此前 PR #11、PR #12 与 PR #14 的全部修复与改进。
- 新增网易云歌单曲目拖拽排序（`movePlaylistTrack`）：在本人创建的非固定歌单中调整曲目顺序，带远端顺序基线校验与并发串行队列。
- 修复多账号在途请求竞态：首页、榜单、喜欢列表与收藏、歌单排序等操作在请求途中切换账号时，不再把旧账号的数据写进新账号会话或误删新账号缓存。
- 修复打开控制台误报成功：宿主不支持自动打开浏览器或调用异常时如实提示手动访问 `http://127.0.0.1:47800`，9 个语言包同步补齐文案。
- 补齐静默 catch 诊断日志并收敛日志输出：控制台断连不再每 2 秒刷 warn，错误文本中的 URL 统一收敛为域名并截断过长内容；QQ 登录态检查只在确认过期时标记失效，网络抖动不再误标。

### 歌单曲目拖拽排序（PR #14）

- 新增宿主 3.2.0 接口 `movePlaylistTrack`：支持在网易云本人创建的非固定歌单中拖拽调整曲目顺序（`to` 为移除该曲目后的最终位置）。
- 非本人歌单、系统固定歌单（`fixed`，如「我喜欢的音乐」）与播客不支持排序，直接拒绝且不发出修改请求；QQ 歌单暂未实现该接口，统一返回 `unsupported`。
- 顺序基线校验：提交调整前读取歌单远端顺序，与打开歌单时（或队列中上一次拖动后）记录的顺序基线比对；若不一致（例如别的客户端刚改过顺序），拒绝覆盖并提示重新打开歌单后再排序。
- 按歌单串行队列（按账号与歌单维度 `serializeMove`）：`movePlaylistTrack` 与增删曲目（`manipulatePlaylist`）共用同一条队列，连续快速拖动不会基于同一个旧顺序互相覆盖；增删曲目成功后旧顺序基线自动失效。
- 拖动入队前先做位置整数与非负校验，`from === to` 直接短路，不发多余请求。

### 多账号切换与在途会话保护（PR #14）

- 首页 `home()` 在各阶段请求（歌单列表、歌单详情、榜单 detail、新歌与推荐歌单等）返回后复查当前会话（`sessionKey`，含会话代次 `sessionEpoch`）：请求途中切换账号时，旧账号的结果直接丢弃，`mine`（本人歌单标记）也不再使用切号后的当前账号 ID 计算；A→B→A 切回同一账号时，早先那一代的旧结果同样会被丢弃。
- 「我喜欢的音乐」快照与收藏接口（`likedSnapshot` / `likedIds` / `like()`）增加代次（`likedRevision`）与切号校验：收藏操作在途或切号后，过期快照不会覆盖新数据，`manipulatePlaylist` 与 `like()` 也不会误删新账号的喜欢缓存。
- 歌单曲目排序在入队后、详情读取后以及远端写回后均复查会话：在途切号抛出 `signIn`（提示重新打开歌单后再排序），不写顺序缓存、不向调用方报成功。

### 控制台打开修复与日志可排查性（PR #11、PR #12）

- 修复「已在浏览器打开控制台」误报（P0）：当 `isConsoleAlive()` 存活但宿主缺少 `host.openURL`，或调用 `host.openURL` 抛出异常时，记录 warn 日志并返回提示「无法自动打开浏览器，请手动访问 {url}」（地址为 `http://127.0.0.1:47800`）；`host.openURL` 正常时仍提示已在浏览器打开。删除了无人调用的旧 `openConsole()` 死代码。
- 多语言文案同步：9 个 locale 文件（`zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`de`、`fr`、`es`、`ru`）均补齐该新文案，各语言 key 集合一致（各 234 个 key）。
- 轮询与加载日志降噪：播放器对控制台的 2 秒轮询失败只在 `isConsoleAlive()` 由真翻假时记录一次 warn 并失效缓存（连接中断期间保持静默，恢复后轮询照常）；控制台服务 `console/server.mjs` 加载 provider 模块失败时做负缓存，也只记录一次 warn，避免页面定时刷新状态反复刷写诊断日志。
- 统一错误文本格式：新增 `shared/error-text.js` 的 `cleanErrorText()`，供播放器插件与控制台共用——解开内部 `<<E:…>>` 编码包裹文本后，把完整 URL 收敛为域名（host）、压缩换行与多余空白，并截断到 180 字以内，避免长链接或超长错误载荷写满 256KB 环形诊断日志。
- QQ 登录态检查修正：`verifyAccounts` 只对 `signIn`（登录确实过期）标记账号失效并更新时间；网络超时或其它非 `signIn` 错误只记录 warn 日志，不再误把仍可用的账号标成「已失效」（与网易云侧对齐）。

### 静默 catch 审计重做（PR #11、PR #12）

- 独立重做审计（不采信已关闭的旧 PR #10），审计报告 `EMPTY-CATCH-AUDIT.md` 以 `v1.0.5` 提交 `77bf058` 为基线：指定模式命中 131 处，另补充发现非空但静默兜底的 catch 7 处，去重后合计 138 处（P0 1 / P1 41 / P2 96）。
- 实际修复 46 处代码点：P0 1 处（打开控制台，含 2 个 warn 分支）、P1 41 处（全部改为 `console.warn` 等可排查日志或更稳的行为）、P2 4 处（补充说明为何静默的注释），实际新增 43 条日志语句；其余 92 处原本已注明原因的 P2 分支保持不变。
- 覆盖范围包括：官方音源平台设置读取与跨平台检索、切平台同步、首页榜单/推荐/热搜、歌手专辑与相似歌手、个人主页听歌排行/收藏专辑/歌单概览、QQ 歌手关注状态与 MID 解析、QQ 播放上报、控制台平台与状态同步等原先完全静默的分支。界面原有回落行为保持不变，出问题时可从控制台日志定位具体环节。

## 升级与兼容

- 插件版本由 `1.0.5` 升级为 `1.0.6`，安装或更新后请在播放器中重新加载插件。
- 本轮无新增第三方运行时依赖、无新增 `plugin.json` settings 设置键，也不改动缓存或数据格式；已有设置项、多账号记录、音质与离线缓存保持兼容。
- 歌单曲目拖拽排序（`movePlaylistTrack`）需要 **YesPlayMusic 3.2.0 或更高**版本的宿主支持（宿主 3.2.0 打开歌单时会先建立顺序基线），且**仅支持网易云本人创建的非固定歌单**；非本人/固定歌单与播客不支持，QQ 歌单暂不支持拖拽排序（按 `unsupported` 处理）。
- 控制台与日志轮询的行为变化对正常使用无感：控制台在线时同步行为与 1.0.5 一致；控制台暂时不可达时不再每 2 秒刷 warn 日志，只在断连瞬间提示一次，恢复连接后轮询自动继续。若点击「打开控制台」提示无法自动打开浏览器，按提示手动在浏览器访问 `http://127.0.0.1:47800` 即可。
- 控制台仍为可选组件，未安装 Node 时播放器内登录、切号、播放与音源自动维护照常工作。

## 验证记录

- 自动化测试：在 `master` 合并后提交 `f60d532` 上运行 `node --test tests/*.mjs`，**21 / 21 全部通过**（0 失败）：`tests/open-console.test.mjs` 4 例（`host.openURL` 缺失、抛异常、正常打开、控制台未存活分支）与 `tests/session-races-and-move.test.mjs` 17 例（首页及榜单 detail 在途切号、A→B→A 代次丢弃、喜欢快照与收藏在途切号、`manipulatePlaylist` 与 `movePlaylistTrack` 并发串行与基线校验、增删后基线失效、非本人/fixed 拒绝、QQ `unsupported` 等）。
- 静态检查：本轮改动的全部 `.js` / `.mjs` 文件 `node --check` 通过；9 个 `locales/*.json` 均可 `JSON.parse`，key 集合一致（各 234 个 key）。
- 评审与安全检查：PR #11、PR #12、PR #14 均经代码评审多轮修复后复审通过；PR #14 另经安全检查与评审 P1/P2 项修复后合入。
- 本机安装测试：基于 `f60d532` 构建的测试包 `1.0.5-local-102` 已在本机安装测试通过；正式发版包会将版本号统一更新为 `1.0.6`。

## 贡献者与致谢

本轮改动由维护者完成，并参考了上游开源实现的思路：

- **[@Linmord](https://github.com/Linmord)**：本插件维护者，完成本轮静默 catch 审计重做、控制台打开与登录态修复、多账号在途会话竞态防护与 `movePlaylistTrack` 接口适配（PR #11、PR #12、PR #14）。
- **[@Erfan817](https://github.com/Erfan817)**：向 `lymzzyh/ypm-plugin-netease` 提交 [PR #39](https://github.com/lymzzyh/ypm-plugin-netease/pull/39)（含 `0a1a127` 等 3 个提交），其在途请求期间切换账号即复查会话、丢弃旧会话结果的校验思路，为本轮首页与喜欢列表等缓存的切号竞态防护提供了参考。
- **[@lymzzyh](https://github.com/lymzzyh)**：持续维护上游 [`lymzzyh/ypm-plugin-netease`](https://github.com/lymzzyh/ypm-plugin-netease)，合并并提供上述社区修复供下游参考。
- **[@youradoptyd](https://github.com/youradoptyd)**：上游 [`youradoptyd/ypm-plugin-netease`](https://github.com/youradoptyd/ypm-plugin-netease) v1.5.0 的 `movePlaylistTrack` 实现（顺序基线记录与校验）为本轮歌单曲目拖拽排序提供了重要参考。

## 相关链接

- 项目主页：<https://github.com/Linmord/ypm-plugin-lingaiyuelx>
- 上一正式版 1.0.5：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/releases/tag/v1.0.5>
- 本轮合并的 PR：[#11](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/11)（静默 catch 审计重做与控制台打开修复）· [#12](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/12)（轮询日志收敛、错误文本格式与 QQ 登录态修复）· [#14](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/14)（多账号在途会话保护与歌单拖拽排序）
- 上游参考：[lymzzyh PR #39](https://github.com/lymzzyh/ypm-plugin-netease/pull/39) · [youradoptyd v1.5.0](https://github.com/youradoptyd/ypm-plugin-netease/tree/v1.5.0)
- 问题反馈：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/issues>
