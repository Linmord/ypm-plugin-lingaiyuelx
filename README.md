# 小林的音源扩展

YesPlayMusic 3.0 插件。把网易云音乐和 QQ 音乐合成一个入口，共用一套搜索、歌单和播放；官方拿不到音频时，交给洛雪音源（lx-music）取址。

- **一个入口，两个平台**：搜索合并两个平台的结果，当前账号所属平台排前面
- **多账号**：同一平台可登录多个账号，随时切换，互不覆盖
- **洛雪音源**：导入 lx-music 格式的 `.js` 音源，官方放不了的歌交给它取址
- **控制台**：`http://127.0.0.1:47800` 管理账号、音源、音质

需要 YesPlayMusic 3.0.0 或更高。

Web 管理控制台需要 **Node.js 18+**（[下载](https://nodejs.org/)）。没装 Node 时插件本身照常工作，只是控制台起不来，账号管理和音源导入用不了。

可用洛雪音源仓库：[pdone/lx-music-source](https://github.com/pdone/lx-music-source)

![首页](docs/home.png)

首页：心动模式接着当前歌推荐，「我喜欢的音乐」「最近播放」并排，下面接推荐歌单。

![播放展示](docs/screenshot.png)

播放器、管理控制台与回落日志同屏：官方灰歌时由洛雪音源取址，日志可见命中过程。

## 安装

**从 GitHub 安装**：设置 → 插件 → 安装插件，粘贴 `github.com/Linmord/ypm-plugin-lingaiyuelx`。

**从本地安装**：下载 Release 里的 zip 解压，设置 → 插件 →「从本地文件夹安装…」选解压后的目录。

安装后到「设置 → 插件 → 音乐来源」选中它。

## 登录

两个平台各用各的账号体系，登录方式也不同。

### 网易云音乐

扫码登录。在控制台点「登录」，用网易云 App 扫码。

### QQ 音乐

三种方式，在控制台 QQ 音乐那一行直接选：

| 方式 | 说明 |
| --- | --- |
| 微信扫码 | 走微信开放平台，微信账号用这个 |
| QQ 扫码 | 走 QQ 互联，QQ 号账号用这个 |
| 手动 Cookie | 浏览器登录 y.qq.com 后复制 `qqmusic_key` 和 `qqmusic_uin` |

> QQ 音乐手机 App 扫码已移除：微信账号在 App 扫码路径上换不到凭据。

## 多账号

同一个平台可以登录多个账号。控制台「已保存的账号」里每个账号都能单独切换或删除。

删掉的账号不会自己回来：宿主每几秒会把自己内存里的插件数据写回磁盘，所以删除记录同时写进设置文件做兜底，插件下次加载时按它清掉残留。**删完要重新加载插件（或重启 YesPlayMusic），应用里的账号才真的消失。**

凭据过期的账号会标「登录已失效」，不会自动消失。点「检查登录状态」可以手动复查一遍，或者重新登录这个账号——重新登录会覆盖旧凭据，标记随之清掉。

宿主的插件设置面板只有一个账号槽位，所以账号管理放在控制台：

```
http://127.0.0.1:47800
```

启动方式：**插件加载时会自动拉起**，宿主退出时跟着退出。也可以手动运行 `console/启动管理控制台.bat`（Windows）或 `console/启动管理控制台.sh`（macOS / Linux）。

## 洛雪音源

官方接口拿不到音频时（要会员、地区无版权），插件会用你导入的洛雪音源取址。

**导入**：控制台「洛雪音源导入」，填名字 + 网络地址或选本地 `.js` 文件。脚本在启动时上报 `inited` 前后都行：同步发的立刻导入，需要先 `await` 拉配置或用 `setTimeout` 晚一步发的，插件会等最多 2 秒再判定，超时才算「没有完成初始化」。

> 只有一种情况仍然会失败：脚本从始至终没调 `inited`，或者明确报了 `status: false`（这时会带出脚本自己给的原因）。

**顺序**：拖动排序，序号 1 的最先被尝试。

**取址顺序**：

1. 用当前平台的官方歌曲 ID 直接问洛雪音源（最准，不会搜错版本）
2. 失败则按歌名 + 时长去其他平台搜同版本

没有导入任何音源时，官方放不了的歌就放不了，插件不会拿别的版本顶替。

**音质**：回落取址用和官方取址同一档音质（标准 128k / 高 320k / 无损 FLAC / 最好音质），音源不支持这一档时就退到它自己声明的最高档；播放器里显示的格式和码率按拿到的实际文件算，不是写死的 320k。

## 音质

音质是**全局一项**，两个平台共用，默认「最好音质」：

| 选项 | 官方取址 | 洛雪回落 |
| --- | --- | --- |
| 最好音质（默认） | 网易云 Hi-Res、QQ 无损 F000 FLAC | flac24bit |
| 无损 | FLAC | flac |
| 高音质 | 320k | 320k |
| 标准 | 128k | 128k |

两个地方都能改，写的是同一个值：

- **宿主的插件设置**（设置 → 插件 → 小林的音源扩展 → 音质）——不需要 Node.js
- 控制台 127.0.0.1:47800 的音质下拉

在**插件设置**里改完就对之后播放的歌曲生效，不用重载插件；在**控制台**里改，因为宿主只在加载插件时读一次设置文件，需要重新加载插件（或禁用再启用 / 重启 YesPlayMusic）才生效。

## 控制台

```
http://127.0.0.1:47800
```

**需要 Node.js 18 或更高版本**（[下载](https://nodejs.org/)）。

控制台是个本地网页服务，靠 Node 跑插件自己的登录与音源逻辑。没装 Node 的话：

- **插件本身照常工作**（搜索、播放、歌单都不受影响）
- 只是控制台起不来，账号管理和音源导入用不了；**音质可以直接在宿主的插件设置里改**，不用开控制台

**启动方式**：插件加载时自动启动，宿主退出时跟着退出。也可以手动运行 `console/启动管理控制台.bat`（Windows）或 `console/启动管理控制台.sh`（macOS / Linux）。

只监听 `127.0.0.1`，不对外网开放，也没有鉴权——用完请关掉。

### 看日志

控制台「插件设置」下面有个「查看宿主日志」按钮，点一下会在桌面弹出一个终端窗口，实时跟踪宿主的 `logs/app.log`：

| 平台 | 用什么打开 |
| --- | --- |
| Windows | `cmd start` + PowerShell：`Get-Content … -Wait -Tail 20 -Encoding UTF8` |
| macOS | 系统自带「终端」（AppleScript） |
| Linux | 依次尝试 `x-terminal-emulator` / `gnome-terminal` / `konsole` / `xfce4-terminal` / `xterm` |

都找不到时会返回可以手动粘贴的命令。宿主插件设置里没有「按钮」这种控件，所以按钮放在控制台；改完控制台代码要重载插件（让控制台进程重启）才生效。

## 开发

```sh
node --experimental-vm-modules test/host.test.mjs   # 模块图、命名空间、存储隔离
node --experimental-vm-modules test/e2e.test.mjs    # 搜索合并、回落、源分派
node --experimental-vm-modules test/merge.test.mjs  # 两源都成功时的合并
node --experimental-vm-modules test/accounts.test.mjs
node --experimental-vm-modules test/signout.test.mjs
node --experimental-vm-modules test/removed.test.mjs   # 账号删除的墓碑与登录失效标记
node --experimental-vm-modules test/quality.test.mjs   # 音质设置是否真的传到两个平台和洛雪
node --experimental-vm-modules test/manifest.test.mjs  # 插件清单、音质选项、文档一致性
```

打包：`python3 package.py`，产物在 `dist/`。

插件接口见 [YesPlayMusic 插件开发指南](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md)。

## 目录

```
plugin.json              插件清单
index.js                 入口：聚合两个音源、搜索合并、播放回落
providers/netease/       网易云：eapi 加密、登录、曲库、播放
providers/qq/            QQ 音乐：签名、三种登录、曲库、播放
  wxlogin.js             微信开放平台扫码
  qqlogin.js             QQ 互联扫码
  login.js               登录编排 + 多账号
shared/
  ids.js                 「音源:原始id」命名空间
  storage.js             按音源隔离的 storage
  accounts.js            多账号表
  luoxue.js              洛雪音源运行时（eval 隔离）
  searchid.js            按歌名搜各平台 ID
  policy.js              「灰歌是否可播」由回落开关决定
locales/                 9 种语言
```

## 更新记录

### 0.3.6

- 新增歌曲评论：播放页可以看热门评论和最新评论，最新评论下滑翻页，回复链显示「回复了谁的哪条」
- 评论只读（和上游一致）：发送评论、点赞评论暂不支持，点了不会假装成功
- 评论由网易云音源提供；切到 QQ 音乐时提示「该音源不支持评论」，不报错
- 播放页歌曲右键菜单新增「复制歌曲直链」：把当前音质档位的音频地址复制到剪贴板，走宿主菜单 API 的 `{ copy }`，不需要额外剪贴板权限；取不到地址时给提示，不复制空链接
- 菜单打开时不联网，直链在点击那一刻现取，避免踩宿主 2 秒的菜单超时
- 上述两项都移植/新增自上一版预发布，0.3.5-rc.1 的内容已全部并入本版

### 0.3.5-rc.1

- 播放页歌曲右键菜单新增「复制歌曲直链」：点一下把当前音质档位的音频播放地址复制到剪贴板，走宿主官方菜单 API（menuAction 返回 copy），不需要额外剪贴板权限
- 菜单打开时不联网，直链在点击那一刻现取；取不到地址时给提示，不会复制空链接
- 原有「心动模式」「在网页打开」菜单项保留，9 种语言翻译同步补齐

### 0.3.4

- 音质改成全局一项，默认「最好音质」，宿主插件设置和控制台读写同一个值——没有 Node 环境也能切档位；去掉了「跟随播放器」选项
- 修复音质设置从来没生效：读取设置时的键名拼错（`qq:quality` → `qq:quality:undefined`），两个平台一直按宿主默认档走
- QQ 音乐选 Hi-Res 时按无损 F000 FLAC 请求，不再静默退回 320k；无损码率不再显示 0
- 洛雪回落跟随音质设置，并按真实文件后缀回报格式与码率（flac 不再报成 mp3/320k）
- 全项目统一写作「洛雪」（此前文档里把「洛」写成了「落」）
- 修复 [#1](https://github.com/Linmord/ypm-plugin-lingaiyuelx/issues/1)：只发 `{ sources }` 而不带 `status` 的洛雪音源不再被误判为初始化失败
- 异步上报 `inited` 的洛雪音源也不再被误判：导入时最多等 2 秒，而不是脚本一跑完就下结论
- 修复删除已登录账号后，重载插件又出现：宿主每几秒把内存里的插件数据整表写回磁盘，删除改为同时写墓碑并在加载时清理
- 登录失效的账号不再静默保留，控制台标「登录已失效」并提供「检查登录状态」
## 第三方

业务逻辑基于两个 MIT 协议的社区插件，在此基础上增加了多音源聚合、多账号、洛雪音源接入：

- [lymzzyh/ypm-plugin-netease](https://github.com/lymzzyh/ypm-plugin-netease) — 见 `LICENSE-NETEASE`
- [lymzzyh/ypm-plugin-qqmusic](https://github.com/lymzzyh/ypm-plugin-qqmusic) — 见 `LICENSE-QQMUSIC`

图标来自 [lyswhut/lx-music-desktop](https://github.com/lyswhut/lx-music-desktop)（MIT），见 `THIRD_PARTY_MIT_LICENSE`。

## 免责声明

本插件不提供、不分发任何音频内容，只在你已登录的账号权限范围内取址。请遵守各平台的服务条款，不要用于商业用途。
