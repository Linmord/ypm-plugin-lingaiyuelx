// 多音源播放器插件：网易云 + QQ 音乐共用一个入口，id 用「provider:原始id」区分。
// 宿主只把 id 原样回传，所以命名空间是唯一能区分来源的办法。
import { markDiagnostic } from './shared/diag-log.js';
import { cleanErrorText } from './shared/error-text.js';
import * as netease from './providers/netease/api.js';
import * as qq from './providers/qq/api.js';
import { encode, decode, PROVIDERS } from './shared/ids.js';
import { scoped } from './shared/storage.js';
import { normalizeQualityMode, qualityModeBand, normalizeCoreQuality, qualityLabel } from './shared/audio-probe.js';
import { OFFICIAL_PLATFORM_LABEL, platformQualityLabel } from './shared/quality-labels.js';
import * as accountStore from './shared/accounts.js';
import { t } from './shared/i18n.js';
import { isConsoleAlive, setConsoleAlive } from './shared/console-state.js';
import { HOST_STREAM_BUDGET_MS, enterCallBudget, remainingMs } from './shared/deadline.js';
import { credGet } from './shared/credential-store.js';
import * as luoxue from './shared/luoxue.js';
import { rankOfficialCandidates } from './shared/official-match.js';
import { fallbackEnabled } from './shared/policy.js';
import {
  currentNoticeMode, noticeSeen, hasPendingNotice, deferNotice,
  showLiveNotice, consumeNoticeStart, sameNoticeTrack, setNoticeStartHandler,
} from './shared/notice.js';
import { buildTerminalLogCommand } from './shared/terminal-command.js';
// 副作用导入：模块加载时把 Web 控制台拉起来，宿主关插件它就跟着结束
import './shared/console-launcher.js';

const registry = { netease, qq };
luoxue.kickAutoMaintenance();
const LABEL = { netease: '网易云音乐', qq: 'QQ 音乐' };
const PLATFORM_TAG = { netease: '网易云音乐', qq: 'QQ音乐' };
// 菜单切换项用的短标签（菜单宽有限，全称会截断）
const MENU_TAG = { netease: '网易', qq: 'QQ' };
const CONSOLE_URL = 'http://127.0.0.1:47800';
/** 搜索默认查哪些音源；网易云作为主音源，官方优先 */
const PRIMARY = 'netease';
const SEARCH_MODES = ['auto', 'alternate', 'netease', 'qq'];
/** 搜索结果总量上限：超过就不再返回 more，避免宿主无限加载把内存撑爆 */
const SEARCH_MAX_ITEMS = 300;

/** 单源返回的歌曲上限，合并后按此截断，避免一次拉太多 */
const MERGE_LIMIT = 40;

const store = scoped('core');
const NOTICE_CACHE_VERSION = '2';

/** 1.0.4-fix：旧版缓存的播放地址没有可恢复的音质提示，首次加载时清一次 stream 缓存重新取址。 */
function migrateLegacyStreamCache() {
  try {
    if (String(store.get('noticeCacheVersion') || '') === NOTICE_CACHE_VERSION) return;
    const canInvalidate = typeof host !== 'undefined' && host.cache && typeof host.cache.invalidate === 'function';
    if (!canInvalidate) return;
    host.cache.invalidate('stream');
    store.set('noticeCacheVersion', NOTICE_CACHE_VERSION);
  } catch (_) { /* 缓存迁移失败不影响播放 */ }
}

migrateLegacyStreamCache();

/** 设置项 clearSessions 是自毁开关：读到 true 就清凭据，提示用户手动关掉 */
function honorClear() {
  if (typeof host.setting !== 'function') return;
  if (host.setting('clearSessions') !== 'true') return;
  for (const name of PROVIDERS) {
    try {
      // signOut 只是切走当前账号；真正删凭据要清账号表
      const api = registry[name];
      if (typeof api.clearAll === 'function') api.clearAll();
      else api.signOut();
    } catch (_) { /* 已登出 */ }
  }
  store.set('hiddenProviders', []);
  store.set('shownProvider', '');
  console.warn('[multisource] 已清除全部登录凭据，请手动关闭「清除全部登录」开关');
}
const enabled = fallbackEnabled;

/** 官方音源策略：off 关闭，auto 逐账号尝试，fallback 仅在源平台官方失败时借用，prefer 优先尝试指定平台官方。 */
function officialBridgeMode() {
  try {
    if (typeof host === 'undefined' || typeof host.setting !== 'function') return 'off';
    const raw = host.setting('officialBridge');
    if (raw === true || raw === 1) return 'fallback';
    if (raw === false || raw === 0) return 'off';
    const value = String(raw ?? '').trim().toLowerCase();
    if (value === 'auto') return 'auto';
    if (value === 'fallback' || value === 'true' || value === '1' || value === 'on') return 'fallback';
    if (value === 'prefer') return 'prefer';
    return 'off';
  } catch (_) {
    return 'off';
  }
}

function officialBridgeProvider() {
  try {
    if (typeof host !== 'undefined' && typeof host.setting === 'function') {
      const raw = String(host.setting('officialBridgeProvider') || '').trim().toLowerCase();
      if (PROVIDERS.includes(raw)) return raw;
    }
  } catch (e) {
    console.warn('[multisource] 读取官方音源平台设置失败，使用默认平台：' + cleanErrorText(e));
  }
  return PRIMARY;
}

function otherProvider(provider) {
  return PROVIDERS.find((name) => name !== provider) || '';
}

function readQuality(provider, fallback = '') {
  try {
    if (typeof host.setting === 'function') {
      const global = normalizeQualityMode(host.setting('quality'));
      if (global) return global;
      const own = normalizeQualityMode(host.setting(provider + ':quality'));
      if (own) return own;
    }
  } catch (_) { /* 设置读不到就用自动最高可用 */ }
  return normalizeQualityMode(fallback) || 'auto_best';
}

/**
 * 用户数据（歌单、喜欢的歌、收藏专辑）只显示当前账号所属的音源。
 * 不合并两个平台的歌单，切换「使用平台」后数据跟着改变。
 * 没有当前账号时才退回全部音源。
 */
function currentSources() {
  const account = activeAccountProvider();
  if (!account) return PROVIDERS;
  return [account, ...PROVIDERS.filter((x) => x !== account)];
}

function librarySources() {
  const account = activeAccountProvider();
  return account ? [account] : PROVIDERS;
}

function hasLocalLogin(name) {
  try {
    if (name === 'qq') {
      const current = accountStore.current('qq');
      return Boolean(current && current.credential && current.credential.musickey && !current.invalid);
    }
    if (name === 'netease') {
      const cookies = credGet('p:netease:cookies');
      return Boolean(cookies && cookies.MUSIC_U);
    }
  } catch (_) { /* 本地状态读不到时按未登录处理 */ }
  return false;
}

function readSearchMode() {
  try {
    if (typeof host !== 'undefined' && typeof host.setting === 'function') {
      const raw = String(host.setting('searchMode') || '').trim().toLowerCase();
      if (SEARCH_MODES.includes(raw)) return raw;
    }
  } catch (_) { /* 设置读取失败时使用自动 */ }
  return 'auto';
}

/**
 * 搜索平台：
 * - auto：只搜索「使用平台」选中的当前平台
 * - alternate：同时搜索两个平台，已登录/当前平台优先并交替排列
 * - netease / qq：只返回指定平台
 */
async function searchSources() {
  const mode = readSearchMode();
  if (mode === 'netease') return ['netease'];
  if (mode === 'qq') return ['qq'];
  if (mode === 'auto') return [activeAccountProvider() || PRIMARY];
  const base = currentSources();
  if (base.length < 2) return base;
  const logged = [];
  const others = [];
  for (const name of base) (hasLocalLogin(name) ? logged : others).push(name);
  return [...logged, ...others];
}

function homeOrder() {
  // 首页发现严格跟随「使用平台」设置，不混入另一个平台。
  const account = activeAccountProvider();
  return account ? [account] : PROVIDERS;
}

/**
 * 当前音源。用户在控制台点「使用这个平台」时写入 activeProvider；
 * 没手动选过就用最近登录的平台，避免出现「刚登完 QQ 却还在看网易云」。
 */
function hostProviderSetting() {
  const raw = typeof host.setting === 'function' ? host.setting('activeProvider') : '';
  const name = String(raw || '').trim();
  return PROVIDERS.includes(name) ? name : '';
}

/**
 * 当前平台只存插件 storage 的 providerOverride 一份：宿主没有写设置项的 API，
 * 设置页里的下拉也不会跟随它变化，所以插件设置不再提供「使用平台」下拉，
 * 切换走歌曲右键菜单或控制台。旧版残留的 activeProvider 设置值若还在，
 * 它变化时仍视为更新的明确选择并覆盖 override。
 */
function effectiveProvider() {
  const hostNow = hostProviderSetting();
  const seen = String(store.get('hostProviderSeen') || '').trim();
  if (hostNow && seen && hostNow !== seen) store.remove('providerOverride');
  if (hostNow && hostNow !== seen) store.set('hostProviderSeen', hostNow);
  const override = String(store.get('providerOverride') || '').trim();
  if (PROVIDERS.includes(override)) return override;
  if (hostNow) return hostNow;
  const recent = store.get('lastSignInProvider');
  return PROVIDERS.includes(recent) ? recent : '';
}

function activeAccountProvider() {
  return effectiveProvider();
}

function activeAccountStamp() {
  try {
    return PROVIDERS.map((name) => name + '=' + String(accountStore.activeId(name) || '')).join('|');
  } catch (_) {
    return '';
  }
}

let polledProvider = '';
let polledAccountStamp = '';

function maybeInvalidateOnProviderChange() {
  try {
    let changed = false;
    const current = effectiveProvider();
    if (current) {
      const last = String(store.get('activeProviderCache') || '').trim();
      if (last && last !== current) changed = true;
      if (current !== last) store.set('activeProviderCache', current);
      polledProvider = current;
    }
    const accountsNow = activeAccountStamp();
    if (accountsNow) {
      if (polledAccountStamp && accountsNow !== polledAccountStamp) changed = true;
      if (accountsNow !== polledAccountStamp) polledAccountStamp = accountsNow;
    }
    if (changed) invalidateHostCache();
  } catch (e) {
    console.warn('[multisource] 轮询平台/账号状态失败：' + cleanErrorText(e));
  }
}

/**
 * 控制台是另一个进程，写 settings.json / storage.json 后播放器运行时不会立刻看到
 * （宿主内存里缓存着设置与存储）。这里每 2 秒轻量轮询控制台当前平台，
 * 发现变化就写入本进程的覆盖值并失效全部缓存，控制台切换无需重载插件即可在
 * 下次进入首页/发现页时生效。头像仍由宿主在启动/设置保存时刷新，不受轮询影响。
 */
const CONSOLE_DEAD_MESSAGE = '控制台未启动：登录与音源管理暂不可用，请在插件设置开启「允许运行本机程序」并重新加载插件';

function toastNotice(message) {
  try {
    if (typeof host !== 'undefined' && host.ui && typeof host.ui.toast === 'function') {
      host.ui.toast(String(t(message)).slice(0, 120));
      return true;
    }
  } catch (_) { /* 老版本宿主没有 ui.toast 时只写日志 */ }
  return false;
}

function invalidateHostCache() {
  try {
    if (typeof host !== 'undefined' && host.cache && typeof host.cache.invalidate === 'function') {
      host.cache.invalidate();
    }
  } catch (_) { /* 缓存失效失败不影响本次切换 */ }
}

/** 播放器内切平台/切号后同步控制台设置，并更新轮询基线，避免下一次轮询误报成控制台切换。 */
function activateLocalProvider(name) {
  if (!PROVIDERS.includes(name)) return;
  store.set('providerOverride', name);
  store.set('activeProviderCache', name);
  polledProvider = name;
  polledAccountStamp = activeAccountStamp();
  invalidateHostCache();
  if (!isConsoleAlive()) return;
  try {
    fetch(CONSOLE_URL + '/api/activeProvider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: name }),
      signal: AbortSignal.timeout(1500),
    }).catch((e) => {
      console.warn('[multisource] 同步平台到控制台失败：' + cleanErrorText(e));
    });
  } catch (_) { /* 控制台不可达时下次轮询/重载会继续对齐 */ }
}

function scheduleProviderPoll() {
  if (typeof host === 'undefined' || host.__console) return;
  if (typeof setTimeout !== 'function') return;
  const tick = async () => {
    try {
      const resp = await fetch(CONSOLE_URL + '/api/provider', { signal: AbortSignal.timeout(1500) });
      setConsoleAlive(true);
      if (resp.ok) {
        const data = await resp.json().catch((e) => {
          console.warn('[multisource] 解析控制台平台响应失败：' + cleanErrorText(e));
          return null;
        });
        const name = String(data?.provider || '').trim();
        if (PROVIDERS.includes(name)) {
          if (!polledProvider) polledProvider = effectiveProvider() || name;
          if (name !== polledProvider) {
            polledProvider = name;
            store.set('providerOverride', name);
            store.set('activeProviderCache', name);
            invalidateHostCache();
            console.warn(`[multisource] 检测到控制台切换平台 → ${name}，已失效全部缓存`);
          }
        }
        const accountsNow = activeAccountStamp();
        if (accountsNow) {
          if (!polledAccountStamp) polledAccountStamp = accountsNow;
          else if (accountsNow !== polledAccountStamp) {
            polledAccountStamp = accountsNow;
            invalidateHostCache();
            console.warn('[multisource] 检测到控制台切换账号，已失效全部缓存');
          }
        }
      }
    } catch (e) {
      // 控制台连不上：依赖本机代理的地址（如 QQ 封面）改走直连；只在状态由真翻假时提示一次，
      // 常态不可达期间保持静默，避免每 2 秒一条 warn 写满 256KB 环形诊断日志。
      if (isConsoleAlive()) {
        console.warn('[multisource] 控制台轮询失败：' + cleanErrorText(e));
        setConsoleAlive(false);
        invalidateHostCache();
        toastNotice('控制台连接中断，登录与音源管理暂不可用，QQ 封面已回落直连');
      }
    }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 2000);
}
scheduleProviderPoll();

function target(value) {
  const { provider, id } = decode(value);
  // 裸 id 优先归当前账号所属音源，而不是写死网易云：
  // 宿主的页面缓存里可能存着切换前的 id，跟着账号走才不会张冠李戴。
  const name = provider || activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api) throw Object.assign(new Error(t('未知音源')), { code: 'unsupported' });
  return { provider: name, api, id };
}

/** 把 provider 返回的实体里的 id 全部加上命名空间 */
const tagTrack = (provider, track) => track && { ...track, id: encode(provider, track.id) };
const tagAlbum = (provider, album) => album && { ...album, id: encode(provider, album.id) };
const tagArtist = (provider, artist) => artist && { ...artist, id: encode(provider, artist.id) };
const tagPlaylist = (provider, playlist) => playlist && {
  ...playlist,
  id: encode(provider, playlist.id),
  tracks: Array.isArray(playlist.tracks) ? playlist.tracks.map((x) => tagTrack(provider, x)) : playlist.tracks,
};

function withSearchPlatform(provider, entity) {
  if (!entity || typeof entity !== 'object') return entity;
  const key = PLATFORM_TAG[provider];
  const label = key ? t(key) : '';
  if (!label) return entity;
  return { ...entity, name: '【' + label + '】' + String(entity.name || '') };
}

/** 当前要显示哪个音源的账号；被 signOut 隐藏的音源不进候选 */
const hidden = () => {
  const raw = store.get('hiddenProviders');
  return Array.isArray(raw) ? raw : [];
};

export async function account() {
  enterCallBudget();
  luoxue.kickAutoMaintenance();
  // 设置项可以填账号 ID，也可以填昵称（模糊匹配），都找不到就退回「最近登录」。
  honorClear();
  const skip = hidden();
  // 用户切换过账号就以它为准，否则按 PROVIDERS 顺序
  const preferred = activeAccountProvider();
  const order = preferred ? [preferred, ...PROVIDERS.filter((x) => x !== preferred)] : PROVIDERS;
  for (const name of order) {
    if (skip.includes(name)) continue;
    try {
      const value = await registry[name].account();
      if (value) {
        // 记下当前展示的音源，供账号切换与状态展示使用
        store.set('shownProvider', name);
        return { ...value, id: encode(name, value.id), name: value.name };
      }
    } catch (_) { /* 某个音源未登录或离线不影响另一个 */ }
  }
  return null;
}

/** 个人主页：优先当前账号所属音源，QQ 暂无详细资料时给基础资料。 */
export async function profile() {
  enterCallBudget();
  const name = activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api) throw Object.assign(new Error(t("未知音源")), { code: "unsupported" });
  if (typeof api.profile === "function") {
    const result = await api.profile();
    return {
      ...result,
      playlists: Array.isArray(result?.playlists)
        ? result.playlists.map((x) => tagPlaylist(name, x))
        : result?.playlists,
      topTracks: result?.topTracks
        ? { ...result.topTracks, tracks: (result.topTracks.tracks || []).map((x) => tagTrack(name, x)) }
        : result?.topTracks,
      topArtists: Array.isArray(result?.topArtists)
        ? result.topArtists.map((x) => ({ ...x, artist: x?.artist ? tagArtist(name, x.artist) : x?.artist }))
        : result?.topArtists,
    };
  }
  const acct = await api.account().catch((e) => {
    console.warn('[multisource] 读取当前账号失败：' + cleanErrorText(e));
    return null;
  });
  if (!acct) {
    const message = name === "netease" ? t("请先登录网易云音乐") : t("请先登录QQ音乐");
    throw Object.assign(new Error(message), { code: "signIn" });
  }
  return { name: acct.name, imageUrl: acct.imageUrl, badges: [LABEL[name]] };
}

/** 播放器原生扫码登录：按面板「登录平台」设置（缺省当前平台）扫码，成功后账号入账号表并成为当前平台。加新账号走面板退出→选平台→登录，不从菜单进。 */
export async function signIn() {
  honorClear();
  const chosen = typeof host !== 'undefined' && typeof host.setting === 'function'
    ? String(host.setting('signInProvider') || '').trim()
    : '';
  const name = PROVIDERS.includes(chosen) ? chosen : (effectiveProvider() || PRIMARY);
  enterCallBudget(9 * 60 * 1000);
  for (const other of PROVIDERS) {
    if (other === name) continue;
    try {
      if (typeof registry[other].cancelSignIn === 'function') registry[other].cancelSignIn();
    } catch (_) { /* 取消失败不影响本次登录 */ }
  }
  const value = await registry[name].signIn();
  if (!value) return null;
  store.set('shownProvider', name);
  store.set('lastSignInProvider', name);
  activateLocalProvider(name);
  return { ...value, id: encode(name, value.id), name: value.name };
}

/** 原生退出当前平台账号：清掉当前会话与活跃指针，账号保留在账号表，随时可在右键菜单切回。 */
export function signOut() {
  const shown = String(store.get('shownProvider') || '').trim();
  const name = PROVIDERS.includes(shown) ? shown : (effectiveProvider() || PRIMARY);
  try { registry[name].signOut(); } catch (_) { /* 退出失败不影响界面状态 */ }
  store.remove('shownProvider');
  polledAccountStamp = activeAccountStamp();
  invalidateHostCache();
  toastNotice('已退出当前账号，账号仍在账号表；点登录按钮可扫码添加新账号，右键菜单可切换已保存账号');
}

/** 设置项 clearSessions 打开时，把所有音源的凭据真正删掉 */
export function clearSessions() {
  for (const name of PROVIDERS) {
    try {
      const api = registry[name];
      if (typeof api.clearAll === 'function') api.clearAll();
      else api.signOut();
    } catch (_) { /* 已登出 */ }
  }
  store.set('hiddenProviders', []);
  polledAccountStamp = activeAccountStamp();
  invalidateHostCache();
}

/** 单个音源的音乐库/搜索入口；id 全部加命名空间 */
export async function search({ query = '', kind = 'tracks', offset = 0, provider = '' }) {
  enterCallBudget();
  // 当前账号所属音源排第一，它的结果会出现在最前面
  const names = provider ? [provider] : await searchSources();
  const showPlatform = readSearchMode() === 'alternate';
  const start = Math.max(0, Number(offset) || 0);
  // 每个音源分一半配额：合并后总数稳定在 MERGE_LIMIT 以内。
  // 不这么做的话两个音源各返回 40 条、合并 80 条，宿主翻十几页就是上千条 DOM，
  // 内存涨上去客户端会闪退；而事后截断又会让 offset 推进失真。
  const quota = Math.max(1, Math.floor(MERGE_LIMIT / names.length));
  // 各音源分别收集，最后交替排列：
  // 这样不会出现「前 20 条全是网易云、后 20 条全是 QQ」，两边的结果都能露出来。
  const buckets = [];
  let more = false;
  let total = 0;
  for (const name of names) {
    const api = registry[name];
    if (!api || typeof api.search !== 'function') continue;
    let result;
    try { result = await api.search({ query, kind, offset: start }); }
    catch (e) {
      if (names.length === 1) throw e;
      continue;
    }
    const list = result?.[kind] || [];
    const tag = { tracks: tagTrack, albums: tagAlbum, artists: tagArtist, playlists: tagPlaylist }[kind];
    buckets.push(list.slice(0, quota).map((x) => {
      const item = tag(name, x);
      return showPlatform ? withSearchPlatform(name, item) : item;
    }));
    if (result?.more) more = true;
    if (typeof result?.total === 'number') total += result.total;
  }

  // 交替排列：第 1 条来自音源 A、第 2 条来自 B、第 3 条回到 A……
  const merged = [];
  const maxLen = buckets.reduce((n, b) => Math.max(n, b.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const b of buckets) {
      if (i < b.length) merged.push(b[i]);
    }
  }
  // 去重：不同音源可能有相同 id（罕见，但去了更稳）
  const seen = new Set();
  const page = [];
  for (const item of merged) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    page.push(item);
  }
  // 空页必须终止；offset 超过上限也终止。
  // 否则宿主会一直往下翻，几千条 DOM 会让客户端闪退。
  const beyond = start + page.length >= SEARCH_MAX_ITEMS;
  return { [kind]: page, more: (page.length === 0 || beyond) ? false : more, total: Math.min(total || page.length, SEARCH_MAX_ITEMS) };
}

export async function suggest({ query = '', provider = '' }) {
  enterCallBudget();
  const all = [];
  const names = provider ? [provider] : await searchSources();
  for (const name of names) {
    try { all.push(...await registry[name].suggest({ query })); } catch (_) { /* 忽略单源失败 */ }
  }
  return [...new Set(all)].slice(0, 10);
}

export async function hotSearches() {
  enterCallBudget();
  const name = activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api || typeof api.hotSearches !== 'function') return [];
  try { return await api.hotSearches(); } catch (e) {
    console.warn('[multisource] 读取热门搜索失败：' + cleanErrorText(e));
    return [];
  }
}

export async function home() {
  enterCallBudget();
  maybeInvalidateOnProviderChange();
  for (const name of homeOrder()) {
    try {
      const page = await registry[name].home();
      if (page) return retagPage(name, page);
    } catch (_) { /* 换下一个音源 */ }
  }
  throw Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
}

function retagChoice(provider, choice) {
  if (!choice || typeof choice !== 'object') return choice;
  const out = { ...choice };
  if (typeof choice.page === 'string') {
    const value = choice.page;
    out.page = value.startsWith(provider + ':') ? value : provider + ':' + value;
  }
  if (Array.isArray(choice.groups)) {
    out.groups = choice.groups.map((group) => ({
      ...group,
      options: Array.isArray(group.options) ? group.options.map((option) => retagChoice(provider, option)) : group.options,
    }));
  }
  if (Array.isArray(choice.options)) out.options = choice.options.map((option) => retagChoice(provider, option));
  return out;
}

function retagPage(provider, page) {
  if (!page || typeof page !== 'object') return page;
  const out = { ...page };
  if (Array.isArray(page.tabs)) out.tabs = page.tabs.map((tab) => retagChoice(provider, tab));
  if (Array.isArray(page.filters)) {
    out.filters = page.filters.map((row) => Array.isArray(row) ? row.map((item) => retagChoice(provider, item)) : row);
  }
  if (Array.isArray(page.sections)) {
    out.sections = page.sections.map((section) => {
      const next = { ...section };
      if (Array.isArray(section.tracks)) next.tracks = section.tracks.map((x) => tagTrack(provider, x));
      if (Array.isArray(section.albums)) next.albums = section.albums.map((x) => tagAlbum(provider, x));
      if (Array.isArray(section.artists)) next.artists = section.artists.map((x) => tagArtist(provider, x));
      if (Array.isArray(section.playlists)) next.playlists = section.playlists.map((x) => tagPlaylist(provider, x));
      if (Array.isArray(section.links)) next.links = section.links.map((x) => retagChoice(provider, x));
      if (Array.isArray(section.modes)) {
        next.modes = section.modes.map((mode) => ({
          ...mode,
          playlist: mode.playlist ? encode(provider, mode.playlist) : mode.playlist,
          tracks: Array.isArray(mode.tracks) ? mode.tracks.map((x) => tagTrack(provider, x)) : mode.tracks,
        }));
      }
      return next;
    });
  }
  return out;
}

async function browseProvider(name, pageId, allowRootFallback) {
  const api = registry[name];
  if (!api || typeof api.browse !== 'function') {
    throw Object.assign(new Error(t('未知音源')), { code: 'unsupported' });
  }
  try {
    const page = await api.browse({ page: pageId });
    if (page) return retagPage(name, page);
  } catch (e) {
    const unsupported = e?.code === 'unsupported';
    if (!(allowRootFallback && unsupported && pageId !== '')) throw e;
    const root = await api.browse({ page: '' });
    if (root) return retagPage(name, root);
  }
  return null;
}

export async function browse({ page = '' }) {
  enterCallBudget();
  maybeInvalidateOnProviderChange();
  // 页面名可能带音源前缀（netease:charts / qq:charts）。宿主会记住上次点开的子页，
  // 切平台后仍可能把旧前缀传回来，这里按当前平台重映射，避免发现页固定在旧平台。
  const { provider: asked, id } = decode(page);
  const active = activeAccountProvider();
  if (asked && active && asked !== active) {
    const result = await browseProvider(active, id, true);
    if (result) return result;
    throw Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
  }
  if (asked) {
    const result = await browseProvider(asked, id, false);
    if (result) return result;
    throw Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
  }
  // 没指定音源时依次尝试：某个音源要求登录不该让整个发现页空白
  let first = null;
  for (const name of librarySources()) {
    try {
      const result = await browseProvider(name, id, true);
      if (result) return result;
    } catch (e) {
      if (!first) first = e;
    }
  }
  throw first || Object.assign(new Error(t('没有可用的音源')), { code: 'setup' });
}

export async function album({ id }) {
  enterCallBudget();
  const { provider, api, id: raw } = target(id);
  const result = await api.album({ id: raw });
  return { album: tagAlbum(provider, result.album), tracks: (result.tracks || []).map((x) => tagTrack(provider, x)) };
}

export async function artist({ id }) {
  enterCallBudget();
  const { provider, api, id: raw } = target(id);
  const result = await api.artist({ id: raw });
  return {
    artist: tagArtist(provider, result.artist),
    tracks: (result.tracks || []).map((x) => tagTrack(provider, x)),
    albums: (result.albums || []).map((x) => tagAlbum(provider, x)),
    related: (result.related || []).map((x) => tagArtist(provider, x)),
  };
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  enterCallBudget();
  const name = activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api || typeof api.followedArtists !== 'function') return { artists: [], more: false };
  const page = await api.followedArtists({ offset, limit });
  const list = Array.isArray(page) ? page : (page?.artists || []);
  const more = Array.isArray(page) ? Boolean(page.more) : Boolean(page?.more);
  return { artists: list.map((x) => tagArtist(name, x)), more };
}

export async function followArtist({ id: value, on } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.followArtist !== 'function') {
    throw Object.assign(new Error(t("不支持的操作")), { code: "unsupported" });
  }
  return api.followArtist({ id, on });
}

export async function similar({ id: value } = {}) {
  enterCallBudget();
  const { provider, api, id } = target(value);
  if (typeof api.similar !== 'function') return [];
  const tracks = await api.similar({ id });
  return (tracks || []).map((x) => tagTrack(provider, x));
}

/**
 * 音乐库的「歌曲 / 专辑 / 艺人」三个 tab 走这个函数。
 * 不实现的话宿主会退回 liked / savedAlbums，来源会混乱。
 * 这里只聚合当前账号所属音源的数据。
 */
export async function library({ kind = "tracks", offset = 0 } = {}) {
  enterCallBudget();
  const name = activeAccountProvider() || PRIMARY;
  const api = registry[name];
  if (!api) throw Object.assign(new Error(t("未知音源")), { code: "unsupported" });

  if (kind === "tracks") {
    if (typeof api.liked !== "function") return { tracks: [], more: false };
    const page = await api.liked({ offset });
    return { tracks: (page.tracks || []).map((x) => tagTrack(name, x)), more: Boolean(page.more) };
  }

  if (kind === "albums") {
    if (typeof api.savedAlbums !== "function") return { albums: [], more: false };
    const list = await api.savedAlbums({ offset });
    // 兼容两种 provider 返回：老路径直接给数组（收藏专辑修复），新路径给 {albums, more}。
    const albums = (Array.isArray(list) ? list : (list?.albums || [])).map((x) => tagAlbum(name, x));
    const more = Array.isArray(list) ? Boolean(list.more) : Boolean(list?.more);
    return { albums, more };
  }

  if (kind === "artists") {
    if (typeof api.followedArtists !== "function") return { artists: [], more: false };
    const page = await api.followedArtists({ offset, limit: 50 });
    const list = Array.isArray(page) ? page : (page?.artists || []);
    const more = Array.isArray(page) ? Boolean(page.more) : Boolean(page?.more);
    return { artists: list.map((x) => tagArtist(name, x)), more };
  }

  if (kind === "playlists") {
    if (typeof api.playlists !== "function") return { playlists: [], more: false };
    const list = await api.playlists();
    return { playlists: (Array.isArray(list) ? list : []).map((x) => tagPlaylist(name, x)), more: false };
  }

  return { more: false };
}
export async function playlists() {
  enterCallBudget();
  // 只显示当前账号所属平台的歌单；切换账号后这里跟着变
  for (const name of librarySources()) {
    try {
      const list = await registry[name].playlists();
      if (Array.isArray(list) && list.length) return list.map((x) => tagPlaylist(name, x));
    } catch (_) { /* 这个音源没登录，换下一个 */ }
  }
  return [];
}

export async function playlist({ id }) {
  enterCallBudget();
  const { provider, api, id: raw } = target(id);
  return tagPlaylist(provider, await api.playlist({ id: raw }));
}

function unsupportedOperation() {
  return Object.assign(new Error(t("不支持的操作")), { code: "unsupported" });
}

export async function savePlaylist({ id: value, on } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.savePlaylist !== "function") throw unsupportedOperation();
  return api.savePlaylist({ id, on });
}

export async function createPlaylist({ name } = {}) {
  enterCallBudget();
  const provider = activeAccountProvider() || PRIMARY;
  const api = registry[provider];
  if (!api || typeof api.createPlaylist !== "function") throw unsupportedOperation();
  return tagPlaylist(provider, await api.createPlaylist({ name }));
}

export async function renamePlaylist({ id: value, name } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.renamePlaylist !== "function") throw unsupportedOperation();
  return api.renamePlaylist({ id, name });
}

export async function deletePlaylist({ id: value } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.deletePlaylist !== "function") throw unsupportedOperation();
  return api.deletePlaylist({ id });
}

function rawPlaylistTrackIds(provider, trackIds) {
  return (Array.isArray(trackIds) ? trackIds : []).map((value) => {
    const parsed = decode(value);
    if (parsed.provider && parsed.provider !== provider) throw unsupportedOperation();
    return parsed.id;
  });
}

export async function addToPlaylist({ id: value, trackIds = [] } = {}) {
  enterCallBudget();
  const { provider, api, id } = target(value);
  if (typeof api.addToPlaylist !== "function") throw unsupportedOperation();
  return api.addToPlaylist({ id, trackIds: rawPlaylistTrackIds(provider, trackIds) });
}

export async function removeFromPlaylist({ id: value, trackIds = [] } = {}) {
  enterCallBudget();
  const { provider, api, id } = target(value);
  if (typeof api.removeFromPlaylist !== "function") throw unsupportedOperation();
  return api.removeFromPlaylist({ id, trackIds: rawPlaylistTrackIds(provider, trackIds) });
}
export async function movePlaylistTrack({ id: value, from, to } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.movePlaylistTrack !== "function") throw unsupportedOperation();
  return api.movePlaylistTrack({ id, from, to });
}

export async function saveAlbum({ id: value, on } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.saveAlbum !== "function") throw unsupportedOperation();
  return api.saveAlbum({ id, on });
}

export async function recent() {
  enterCallBudget();
  for (const name of librarySources()) {
    try {
      const api = registry[name];
      if (!api || typeof api.recent !== "function") continue;
      const tracks = await api.recent();
      if (Array.isArray(tracks) && tracks.length) return tracks.map((x) => tagTrack(name, x));
    } catch (_) { /* 换下一个音源 */ }
  }
  return [];
}

export async function liked({ offset = 0 }) {
  enterCallBudget();
  for (const name of librarySources()) {
    try {
      const page = await registry[name].liked({ offset });
      if (page?.tracks?.length) return { tracks: page.tracks.map((x) => tagTrack(name, x)), more: page.more };
    } catch (_) { /* 换下一个音源 */ }
  }
  return { tracks: [], more: false };
}

export async function savedAlbums({ offset = 0 }) {
  enterCallBudget();
  for (const name of librarySources()) {
    try {
      const list = await registry[name].savedAlbums({ offset });
      // 顶层 savedAlbums 对外必须是数组（宿主音乐库读取路径要求）。
      const albums = Array.isArray(list) ? list : (list?.albums || []);
      if (albums.length) return albums.map((x) => tagAlbum(name, x));
    } catch (_) { /* 换下一个音源 */ }
  }
  return [];
}

export async function isLiked({ ids = [] }) {
  enterCallBudget();
  const groups = new Map();
  for (const value of ids) {
    const { provider, id } = decode(value);
    const name = provider || activeAccountProvider() || PRIMARY;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(id);
  }
  const out = {};
  for (const [name, list] of groups) {
    const api = registry[name];
    if (!api || typeof api.isLiked !== 'function') continue;
    try {
      const result = await api.isLiked({ ids: list });
      if (Array.isArray(result)) list.forEach((id, i) => { out[encode(name, id)] = Boolean(result[i]); });
      else for (const [id, on] of Object.entries(result || {})) out[encode(name, id)] = on;
    } catch (_) { /* 忽略 */ }
  }
  return out;
}

export async function like({ id, on }) {
  enterCallBudget();
  const { provider, api, id: raw } = target(id);
  if (typeof api.like !== 'function') throw Object.assign(new Error(t('不支持的操作')), { code: 'unsupported' });
  return api.like({ id: raw, on });
}

export async function lyrics({ id }) {
  enterCallBudget();
  const { provider, api, id: raw } = target(id);
  return api.lyrics({ id: raw });
}

/**
 * 歌曲评论。宿主的评论页调 comments({id, sort, offset, cursor})：
 * sort 为 hot（热门，默认，对齐 App 评论区默认排序）、recommend（推荐）或 new（最新）；
 * offset 兼容旧宿主，cursor 用于继续翻页（返回对象带下一页 cursor）。
 */
export async function comments({ id: value, sort = 'hot', offset = 0, cursor = '' } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.comments !== 'function') throw Object.assign(new Error(t('该音源不支持评论')), { code: 'unsupported' });
  return api.comments({ id, sort, offset, cursor });
}

export async function commentReplies({ id: value, commentId, offset = 0, cursor = '', context = '' } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.commentReplies !== 'function') throw Object.assign(new Error(t('该音源不支持评论')), { code: 'unsupported' });
  return api.commentReplies({ id, commentId, offset, cursor, context });
}

export async function albumComments({ id: value, sort = 'hot', offset = 0, cursor = '' } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.albumComments !== 'function') throw Object.assign(new Error(t('该音源不支持评论')), { code: 'unsupported' });
  return api.albumComments({ id, sort, offset, cursor });
}

export async function albumCommentReplies({ id: value, commentId, offset = 0, cursor = '', context = '' } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.albumCommentReplies !== 'function') throw Object.assign(new Error(t('该音源不支持评论')), { code: 'unsupported' });
  return api.albumCommentReplies({ id, commentId, offset, cursor, context });
}

export async function trackStats({ id: value } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.trackStats !== 'function') return { likes: 0, comments: 0 };
  return api.trackStats({ id });
}

export async function chorus({ id: value } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.chorus !== 'function') return [];
  return api.chorus({ id });
}

export async function postComment({ id: value, text, replyTo } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.postComment !== "function") {
    throw Object.assign(new Error(t("该音源不支持评论")), { code: "unsupported" });
  }
  return api.postComment({ id, text, replyTo });
}

export async function likeComment({ id: value, commentId, on } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.likeComment !== "function") {
    throw Object.assign(new Error(t("该音源不支持评论")), { code: "unsupported" });
  }
  return api.likeComment({ id, commentId, on });
}

export async function deleteComment({ id: value, commentId } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.deleteComment !== "function") {
    throw Object.assign(new Error(t("该音源不支持评论")), { code: "unsupported" });
  }
  return api.deleteComment({ id, commentId });
}

export async function dislike({ id: value, station: stationId } = {}) {
  enterCallBudget();
  const { api, id } = target(value);
  if (typeof api.dislike !== "function") return {};
  return api.dislike({ id, station: stationId });
}

// 只缓存跨平台歌曲编号，不缓存会过期的播放地址；最多保留 300 首。
const officialMatches = new Map();
const OFFICIAL_MATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OFFICIAL_MATCH_LIMIT = 300;
const OFFICIAL_BRIDGE_DEADLINE_MS = 1500;
const OFFICIAL_ACCOUNT_ATTEMPT_MS = 4000;
const OFFICIAL_AUTO_BUDGET_MS = 12000;
const OFFICIAL_ACCOUNT_FAILURE_TTL_MS = 60 * 1000;
const OFFICIAL_ACCOUNT_FAILURE_LIMIT = 400;
const officialAccountFailures = new Map();
const inFlightStreams = new Map();
const STREAM_RETRY_BACKOFF_MS = 400;
const STREAM_RETRY_GRACE_MS = 5000;
const STREAM_INFLIGHT_LIMIT = 64;

function officialAccountFailureKey(label, params, account) {
  const quality = readQuality(label, params?.quality) || normalizeCoreQuality(params?.quality) ||
    String(params?.quality || '').toLowerCase();
  const stamp = Number(account?.updatedAt) || 0;
  return [label, String(params?.id ?? ''), quality, String(account?.id || 'guest'), stamp].join('|');
}

function recentOfficialAccountFailure(key, now = Date.now()) {
  const item = officialAccountFailures.get(key);
  if (!item) return null;
  if (now - item.at >= OFFICIAL_ACCOUNT_FAILURE_TTL_MS) {
    officialAccountFailures.delete(key);
    return null;
  }
  return item;
}

function rememberOfficialAccountFailure(key, error) {
  if (!['unavailable', 'signIn'].includes(error?.code)) return;
  if (!officialAccountFailures.has(key) && officialAccountFailures.size >= OFFICIAL_ACCOUNT_FAILURE_LIMIT) {
    officialAccountFailures.delete(officialAccountFailures.keys().next().value);
  }
  officialAccountFailures.set(key, {
    code: error.code,
    message: String(error?.message || '').slice(0, 200),
    at: Date.now(),
  });
}

function officialAccountSkipError(item) {
  const error = new Error(item?.message || '当前账号刚取址失败，稍后会自动重试');
  error.code = item?.code || 'unavailable';
  return error;
}

function officialMatchKey(provider, target, id) {
  return provider + '>' + target + ':' + id;
}

function queryArtist(value) {
  return String(value || '')
    .split(/\s*[/、,，&＆]\s*/)[0]
    .split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0]
    .trim();
}

async function findOfficialMatches(target, detail, deadline) {
  const api = registry[target];
  if (typeof api?.search !== 'function') return [];
  const result = await api.search({
    query: [detail.title, queryArtist(detail.artist)].filter(Boolean).join(' '),
    kind: 'tracks', offset: 0, deadline,
  });
  return rankOfficialCandidates(detail, result?.tracks || []);
}

function definitiveBridgeError(error) {
  return ['unavailable', 'signIn', 'unsupported'].includes(error?.code);
}

const officialNoticeProbes = new Map();
const OFFICIAL_NOTICE_PROBE_MS = 1200;

function cleanNoticePart(value, max) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function officialQualityText(provider, result, audioInfo) {
  return platformQualityLabel(provider, result, audioInfo);
}

async function currentHostTrackId() {
  try {
    if (typeof host === 'undefined' || !host.player || typeof host.player.current !== 'function') return null;
    const state = await host.player.current();
    const id = state && state.track && state.track.id;
    return id != null ? String(id) : null;
  } catch (e) {
    console.warn('[multisource] 读取宿主当前曲目失败：' + cleanErrorText(e));
    return null;
  }
}

function officialNoticeText(provider, account, result, audioInfo) {
  const platform = cleanNoticePart(OFFICIAL_PLATFORM_LABEL[provider] || LABEL[provider] || provider, 12) || '官方平台';
  const accountName = cleanNoticePart(account?.name || accountStore.current(provider)?.name || '当前账号', 24) || '当前账号';
  // 平台与账号已各自限长，音质代号留足 64 字，确保总长 ≤120 且不会截掉音质/规格
  const quality = cleanNoticePart(officialQualityText(provider, result, audioInfo), 64) || '官方音质';
  return ('来自官方音源·' + platform + '·' + accountName + '·' + quality).slice(0, 120);
}

async function showOfficialNotice(wanted, text) {
  try {
    if (!wanted || !text) return;
    const mode = currentNoticeMode();
    if (mode === 'off' || (mode === 'unique' && noticeSeen(wanted))) return;
    const current = await currentHostTrackId();
    const live = !current || sameNoticeTrack(current, wanted);
    if (live) {
      if (showLiveNotice(wanted, 'official', text)) console.warn('[official-bridge] 提示：' + text);
      return;
    }
    deferNotice(wanted, 'official', text);
  } catch (e) {
    console.warn('[official-bridge] 显示官方音源提示失败：' + cleanErrorText(e));
  }
}

async function finishOfficialNotice(wanted, provider, account, result) {
  try {
    const audioInfo = await luoxue.probeAudioMeta(result?.url, OFFICIAL_NOTICE_PROBE_MS);
    const text = officialNoticeText(provider, account, result, audioInfo);
    await showOfficialNotice(wanted, text);
  } catch (e) {
    console.warn('[official-bridge] 探测并补发提示失败：' + cleanErrorText(e));
  } finally {
    officialNoticeProbes.delete(wanted);
  }
}

async function notifyOfficialBridge(noticeId, provider, account, result) {
  try {
    const wanted = String(noticeId || '');
    if (!wanted) return;
    const mode = currentNoticeMode();
    if (mode === 'off') return;
    if (mode === 'unique' && noticeSeen(wanted)) return;
    const now = Date.now();
    for (const [key, at] of officialNoticeProbes) {
      if (!at || now - at > OFFICIAL_NOTICE_PROBE_MS + 2000) officialNoticeProbes.delete(key);
    }
    if (hasPendingNotice(wanted) || officialNoticeProbes.has(wanted)) return;
    officialNoticeProbes.set(wanted, now);
    finishOfficialNotice(wanted, provider, account, result);
  } catch (e) {
    console.warn('[official-bridge] 安排官方音源提示失败：' + cleanErrorText(e));
    officialNoticeProbes.delete(String(noticeId || ''));
  }
}

function handleTrackStart(trackId) {
  try {
    const result = consumeNoticeStart(trackId);
    if (!result || !result.shown) return;
    if (result.kind === 'official') {
      console.warn('[official-bridge] 提示已补发' + (result.source === 'memory' ? '(开播)' : '') + '：' + result.text);
    } else {
      console.warn('[luoxue] 命中提示已补发' + (result.source === 'memory' ? '(开播)' : '') + ': ' + result.text +
        ' (trackId=' + result.trackId + ', storedKey=' + result.storedKey + ')');
    }
  } catch (_) { /* 提示失败不影响播放 */ }
}

// 预取提示兜底：宿主未回调 playback/nowPlaying 时，由开播观察器轮询当前曲目后补发
setNoticeStartHandler(handleTrackStart);

function rememberOfficialMatch(key, targetId, accountId = '') {
  if (!officialMatches.has(key) && officialMatches.size >= OFFICIAL_MATCH_LIMIT) {
    officialMatches.delete(officialMatches.keys().next().value);
  }
  officialMatches.set(key, { targetId, accountId, at: Date.now() });
}

function accountsForProvider(provider) {
  const activeId = accountStore.activeId(provider);
  if (!activeId) return [];
  return [...accountStore.list(provider)]
    .filter((account) => account?.id && account.credential && !account.invalid)
    .sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId)
      || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

function orderedTryAccounts(accounts, preferredId) {
  if (!preferredId) return accounts;
  const at = accounts.findIndex((account) => account?.id === preferredId);
  if (at <= 0) return accounts;
  return [accounts[at], ...accounts.slice(0, at), ...accounts.slice(at + 1)];
}

async function tryStreamAccounts(api, params, accounts, deadline, preferredId = '', label = '', options = {}) {
  const bypassFailureCache = options.bypassFailureCache === true;
  const prefetch = options.prefetch === true;
  const ordered = orderedTryAccounts(accounts, preferredId);
  let firstError = null;
  let unavailableError = null;
  let attempts = 0;
  for (let index = 0; index < ordered.length; index++) {
    const account = ordered[index];
    if (remainingMs(deadline) < OFFICIAL_BRIDGE_DEADLINE_MS) break;
    const failureKey = officialAccountFailureKey(label, params, account);
    const recentFailure = recentOfficialAccountFailure(failureKey);
    if (recentFailure) {
      if (bypassFailureCache) {
        // live 播放重试：绕过该曲刚失败账号缓存，允许重新尝试官方链路
        officialAccountFailures.delete(failureKey);
      } else {
        const skipped = officialAccountSkipError(recentFailure);
        if (!firstError) firstError = skipped;
        if (!unavailableError && skipped.code === 'unavailable') unavailableError = skipped;
        console.warn('[official-bridge] auto ' + label + ' 跳过刚失败的账号：第 ' + (index + 1) + '/' + ordered.length +
          ' 个（' + skipped.code + '）');
        continue;
      }
    }
    attempts++;
    const attemptDeadline = Math.min(deadline, Date.now() + OFFICIAL_ACCOUNT_ATTEMPT_MS);
    try {
      const payload = account?.credential
        ? { ...params, deadline: attemptDeadline, credential: account.credential }
        : { ...params, deadline: attemptDeadline };
      const result = await api.stream(payload);
      return { result, account, position: index + 1, attempts, error: null, unavailableError };
    } catch (e) {
      if (!prefetch) rememberOfficialAccountFailure(failureKey, e);
      if (!firstError) firstError = e;
      if (!unavailableError && e?.code === 'unavailable') unavailableError = e;
      console.warn('[official-bridge] auto ' + label + ' 第 ' + (index + 1) + '/' + ordered.length + ' 个账号失败：' + (e?.code || 'failed'));
      if (e?.code !== 'unavailable' && e?.code !== 'signIn') break;
    }
  }
  return { result: null, account: null, position: 0, attempts, error: firstError, unavailableError };
}

async function tryAutoOfficial({ provider, id, quality, deadline, noticeId, prefetch = false, bypassFailureCache = false }) {
  const target = otherProvider(provider);
  const accountOptions = { prefetch, bypassFailureCache };
  const reserve = enabled() ? Math.min(deadline, Date.now() + OFFICIAL_AUTO_BUDGET_MS) : deadline;
  let firstError = null;
  let unavailableError = null;

  const sourceAccounts = accountsForProvider(provider);
  const sourceTry = await tryStreamAccounts(
    registry[provider],
    { id, quality },
    sourceAccounts.length ? sourceAccounts : [null],
    reserve,
    '',
    provider,
    accountOptions,
  );
  if (sourceTry.result) {
    const usedAlternateAccount = sourceTry.account
      && (sourceTry.position > 1 || sourceTry.account.id !== accountStore.activeId(provider));
    if (usedAlternateAccount) {
      console.warn('[official-bridge] auto ' + provider + ' 第 ' + sourceTry.position + ' 个账号取址成功');
    }
    // 当前账号直接成功同样要提示来源与音质；只在这里通知一次，外层不再重复
    await notifyOfficialBridge(noticeId, provider, sourceTry.account || accountStore.current(provider), sourceTry.result);
    return { result: sourceTry.result };
  }
  firstError = sourceTry.error || firstError;
  unavailableError = sourceTry.unavailableError || unavailableError;
  if (!target || remainingMs(reserve) < OFFICIAL_BRIDGE_DEADLINE_MS) {
    return { result: null, error: firstError, unavailableError };
  }

  const targetApi = registry[target];
  if (typeof targetApi?.stream !== 'function') return { result: null, error: firstError, unavailableError };
  const targetHasSaved = accountStore.list(target).length > 0;
  let targetAccounts = accountsForProvider(target);
  if (!targetAccounts.length) {
    if (targetHasSaved || (typeof targetApi.preparePlayback === 'function' && !targetApi.preparePlayback())) {
      return { result: null, error: firstError, unavailableError };
    }
    targetAccounts = [null];
  }

  const cacheKey = officialMatchKey(provider, target, id);
  let skipTargetId = '';
  const cached = officialMatches.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.at >= OFFICIAL_MATCH_TTL_MS) {
      officialMatches.delete(cacheKey);
    } else {
      const cachedTry = await tryStreamAccounts(
        targetApi,
        { id: cached.targetId, quality },
        targetAccounts,
        reserve,
        cached.accountId,
        target,
        accountOptions,
      );
      if (cachedTry.result) {
        rememberOfficialMatch(cacheKey, cached.targetId, cachedTry.account?.id || '');
        console.warn('[official-bridge] 使用缓存匹配：' + cacheKey + ' → ' + target + ':' + cached.targetId);
        await notifyOfficialBridge(noticeId, target, cachedTry.account || accountStore.current(target), cachedTry.result);
        return { result: cachedTry.result };
      }
      skipTargetId = cached.targetId;
      firstError = firstError || cachedTry.error;
      unavailableError = unavailableError || cachedTry.unavailableError;
      if (cachedTry.unavailableError || ['signIn', 'unsupported'].includes(cachedTry.error?.code)) {
        officialMatches.delete(cacheKey);
        console.warn('[official-bridge] 缓存匹配失效，已淘汰：' + cacheKey + ' → ' + target + ':' + cached.targetId);
      }
    }
  }

  if (remainingMs(reserve) < OFFICIAL_BRIDGE_DEADLINE_MS) {
    return { result: null, error: firstError, unavailableError };
  }
  const detail = await describe(provider, id, reserve).catch((e) => {
    console.warn('[official-bridge] 读取歌曲详情失败：' + cleanErrorText(e));
    return null;
  });
  if (!detail?.title) return { result: null, error: firstError, unavailableError };
  if (remainingMs(reserve) < OFFICIAL_BRIDGE_DEADLINE_MS) {
    return { result: null, error: firstError, unavailableError };
  }

  console.warn('[official-bridge] auto 跨平台检索：' + provider + ':' + id + ' → ' + target);
  let matches = [];
  try {
    matches = await findOfficialMatches(target, detail, reserve);
  } catch (e) {
    firstError = firstError || e;
    if (!unavailableError && e?.code === 'unavailable') unavailableError = e;
    return { result: null, error: firstError, unavailableError };
  }
  if (skipTargetId) matches = matches.filter((match) => match.id !== skipTargetId);
  if (!matches.length) {
    console.warn('[official-bridge] 未找到高置信度匹配：' + detail.title + ' / ' + detail.artist);
    return { result: null, error: firstError, unavailableError };
  }

  for (const match of matches) {
    if (remainingMs(reserve) < OFFICIAL_BRIDGE_DEADLINE_MS) break;
    const targetTry = await tryStreamAccounts(
      targetApi,
      { id: match.id, quality },
      targetAccounts,
      reserve,
      '',
      target,
      accountOptions,
    );
    if (targetTry.result) {
      rememberOfficialMatch(cacheKey, match.id, targetTry.account?.id || '');
      const accountNote = targetTry.account ? '，第 ' + targetTry.position + ' 个账号' : '';
      console.warn('[official-bridge] ' + detail.title + '：' + cacheKey + ' → ' + target + ':' + match.id +
        '（匹配分 ' + match.score + accountNote + '）');
      await notifyOfficialBridge(noticeId, target, targetTry.account || accountStore.current(target), targetTry.result);
      return { result: targetTry.result };
    }
    firstError = firstError || targetTry.error;
    unavailableError = unavailableError || targetTry.unavailableError;
    if (targetTry.error?.code === 'signIn' || targetTry.error?.code === 'unsupported') break;
  }
  return { result: null, error: firstError, unavailableError };
}

/** 用歌曲原平台的元数据匹配目标平台，再走该平台现有的会员取址与音质校验。 */
async function tryOtherOfficial({ provider, target, id, quality, deadline, noticeId }) {
  if (remainingMs(deadline) < 2500) return null;
  if (!PROVIDERS.includes(target) || target === provider) return null;
  const targetApi = registry[target];
  if (typeof targetApi?.stream !== 'function') return null;
  if (typeof targetApi.preparePlayback === 'function' && !targetApi.preparePlayback()) return null;

  const cacheKey = officialMatchKey(provider, target, id);
  const cached = officialMatches.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.at >= OFFICIAL_MATCH_TTL_MS) {
      officialMatches.delete(cacheKey);
    } else {
      try {
        console.warn('[official-bridge] 使用缓存匹配：' + cacheKey + ' → ' + target + ':' + cached.targetId);
        const result = await targetApi.stream({ id: cached.targetId, quality, deadline });
        await notifyOfficialBridge(noticeId, target, accountStore.current(target), result);
        return result;
      } catch (e) {
        if (!definitiveBridgeError(e)) throw e;
        officialMatches.delete(cacheKey);
        console.warn('[official-bridge] 缓存匹配失效，已淘汰：' + cacheKey + ' → ' + target + ':' + cached.targetId + '（' + (e?.message || e) + '）');
        if (e?.code !== 'unavailable') throw e;
      }
    }
  }

  if (remainingMs(deadline) < OFFICIAL_BRIDGE_DEADLINE_MS) return null;
  const detail = await describe(provider, id, deadline);
  if (!detail?.title) return null;
  if (remainingMs(deadline) < OFFICIAL_BRIDGE_DEADLINE_MS) return null;
  const matches = await findOfficialMatches(target, detail, deadline);
  if (!matches.length) {
    console.warn('[official-bridge] 未找到高置信度匹配：' + detail.title + ' / ' + detail.artist);
    return null;
  }

  let lastError = null;
  for (const match of matches) {
    if (remainingMs(deadline) < OFFICIAL_BRIDGE_DEADLINE_MS) break;
    try {
      const result = await targetApi.stream({ id: match.id, quality, deadline });
      rememberOfficialMatch(cacheKey, match.id, accountStore.activeId(target) || '');
      console.warn('[official-bridge] ' + detail.title + '：' + cacheKey + ' → ' + target + ':' + match.id +
        '（匹配分 ' + match.score + '）');
      await notifyOfficialBridge(noticeId, target, accountStore.current(target), result);
      return result;
    } catch (e) {
      lastError = e;
      if (e?.code !== 'unavailable') break;
    }
  }
  if (lastError) throw lastError;
  return null;
}

function cloneStreamResult(result) {
  return result && typeof result === 'object' ? { ...result } : result;
}

const recentStreamResults = new Map();
const RECENT_STREAM_TTL_MS = 5 * 60 * 1000;
const RECENT_STREAM_LIMIT = 32;

function streamCacheKey(value, quality) {
  const providerHint = decode(value).provider;
  const qualityKey = readQuality(providerHint, quality) || normalizeQualityMode(quality) ||
    normalizeCoreQuality(quality) || String(quality ?? '');
  return String(value ?? '') + '|' + qualityKey;
}

function rememberRecentStream(key, result) {
  if (!result?.url) return;
  recentStreamResults.delete(key);
  recentStreamResults.set(key, { result: cloneStreamResult(result), at: Date.now() });
  while (recentStreamResults.size > RECENT_STREAM_LIMIT) {
    recentStreamResults.delete(recentStreamResults.keys().next().value);
  }
}

function recentStreamResult(key) {
  const entry = recentStreamResults.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > RECENT_STREAM_TTL_MS) {
    recentStreamResults.delete(key);
    return null;
  }
  return cloneStreamResult(entry.result);
}

async function streamNoticeLive(value, silent) {
  if (silent) return false;
  try {
    if (typeof host === 'undefined' || !host.player || typeof host.player.current !== 'function') return false;
    const state = await host.player.current();
    const current = state && state.track && state.track.id;
    if (current == null) return false;
    return sameNoticeTrack(String(current), String(value ?? ''));
  } catch (_) {
    return false;
  }
}

function streamRetryableError(err, id) {
  if (String(id || '').startsWith('podcast-program:')) return false;
  const code = String((err && err.code) || '');
  if (code === 'signIn' || code === 'unsupported') return false;
  if (code === 'unavailable' || code === 'failed' || code === 'timeout' || code === 'network') return true;
  const message = String((err && err.message) || err || '');
  return /超时|timeout|timed out|network|网络|all backends failed|取址失败|未找到可播|无可用|未返回/.test(message);
}

function sleepStreamRetry(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export async function stream({ id: value, quality = 'high', reuse = false, silent = false } = {}) {
  const key = streamCacheKey(value, quality);
  if (reuse) {
    const cached = recentStreamResult(key);
    if (cached) return cached;
  }
  // 预取与现场播放分开在途：live 请求不合并预取失败结果，且只有 live 才走现场重试
  const live = await streamNoticeLive(value, silent);
  const flightKey = key + (silent ? '|silent' : '') + (live ? '|live' : '|prefetch');
  const running = inFlightStreams.get(flightKey);
  if (running) return running.then(cloneStreamResult);
  let shared;
  shared = streamOnce({ id: value, quality, silent, live }).then((result) => {
    rememberRecentStream(key, result);
    return result;
  }).finally(() => {
    if (inFlightStreams.get(flightKey) === shared) inFlightStreams.delete(flightKey);
  });
  inFlightStreams.set(flightKey, shared);
  while (inFlightStreams.size > STREAM_INFLIGHT_LIMIT) {
    const oldest = inFlightStreams.keys().next().value;
    if (oldest === flightKey) break;
    inFlightStreams.delete(oldest);
  }
  return shared.then(cloneStreamResult);
}

/**
 * 播放：先走官方链路，官方判为 unavailable 时才回落第三方。
 * 回落失败仍然抛原始错误，让用户看到「需要会员」而不是「未知错误」。
 * 现场播放（当前曲=请求曲）首次解析失败后会在有限宽限预算内自动重试一次；
 * 预取请求（当前曲≠请求曲或当前曲未知/silent）不重试、不弹错、不喂失败统计。
 */
async function streamOnce({ id: value, quality = 'high', silent = false, live = null }) {
  const { provider, api, id } = target(value);
  const noticeId = silent ? '' : value;
  const notice = silent ? { trackId: value, silent: true } : { trackId: value };
  const liveContext = typeof live === 'boolean' ? live : await streamNoticeLive(value, silent);
  const startedAt = Date.now();
  const initialDeadline = enterCallBudget(HOST_STREAM_BUDGET_MS);

  const resolveAttempt = async ({ deadline, retryBypass = false }) => {
    const prefetch = !liveContext;
    const bridgeMode = officialBridgeMode();
    if (bridgeMode === 'auto' && !String(id).startsWith('podcast-program:')) {
      const auto = await tryAutoOfficial({
        provider, id, quality, deadline, noticeId,
        prefetch, bypassFailureCache: retryBypass,
      }).catch((e) => ({
        result: null, error: e, unavailableError: null,
      }));
      if (auto?.result) return { ...auto.result, url: auto.result.url };
      const failure = auto?.unavailableError || auto?.error;
      if (!failure) throw Object.assign(new Error(t('无法从官方音源取址')), { code: 'unavailable' });
      if (!enabled() || failure.code !== 'unavailable') throw failure;
      const officialError = failure.message || '';
      const direct = await tryLuoxueWithId(provider, id, quality, officialError, deadline, startedAt, { retryBypass }).catch(() => null);
      if (direct) return direct;
      throw failure;
    }
    const bridgeProvider = officialBridgeProvider();
    const fallbackTarget = otherProvider(provider);
    const preferPlatformFirst = bridgeMode === 'prefer' && bridgeProvider !== provider;
    const tryBridge = async (budget, target) => {
      if (bridgeMode === 'off' || !target) return null;
      try {
        return await tryOtherOfficial({ provider, target, id, quality, deadline: budget, noticeId });
      } catch (e) {
        console.warn('[official-bridge] ' + target + ' 官方取址失败：' + (e?.message || e));
        return null;
      }
    };

    if (preferPlatformFirst) {
      const bridged = await tryBridge(Math.min(deadline, Date.now() + 8000), bridgeProvider);
      if (bridged) return { ...bridged, url: bridged.url };
    }

    try {
      const result = await api.stream({ id, quality, deadline });
      // 原生官方直连成功（off / fallback / prefer 回原平台）同样提示来源与音质
      await notifyOfficialBridge(noticeId, provider, accountStore.current(provider), result);
      return { ...result, url: result.url };
    } catch (e) {
      // 播客节目没有可替代的第三方音源，失败直接返回。
      if (String(id).startsWith('podcast-program:')) throw e;
      const bridgeOnSourceFailure = bridgeMode === 'fallback'
        || (bridgeMode === 'prefer' && !preferPlatformFirst);
      if (bridgeOnSourceFailure && (e?.code === 'unavailable' || e?.code === 'signIn')) {
        const bridged = await tryBridge(deadline, fallbackTarget);
        if (bridged) return { ...bridged, url: bridged.url };
      }
      if (!enabled() || e?.code !== 'unavailable') throw e;

      // 先用官方 ID 问第三方音源：当前平台有这首歌的 ID，
      // 第三方音源往往支持同一个平台，能直接换到可播地址。
      // 这条比「按歌名去别的平台搜」准确得多，不会搜错版本。
      const officialError = e && e.message ? e.message : '';
      const direct = await tryLuoxueWithId(provider, id, quality, officialError, deadline, startedAt, { retryBypass }).catch(() => null);
      if (direct) return direct;

      // 官方 ID 这条路也失败，直接报原始错误。
      // 不再按歌名去酷我搜（内置那条路命中率低，而且容易匹配到翻唱）。
      throw e;
    }

    /** 用当前平台的官方 ID 直接向洛雪音源要地址 */
    async function tryLuoxueWithId(provider, id, quality, officialError = '', deadline, startedAt, attemptOptions = {}) {
      if (!luoxue.listScripts().length) return null;
      const detail = await describe(provider, id, deadline).catch((e) => {
        console.warn('[luoxue] 读取歌曲详情失败：' + cleanErrorText(e));
        return null;
      });
      if (!detail) return null;
      // 洛雪音源的平台代号：网易云 wy / QQ tx / 酷我 kw / 酷狗 kg
      const code = { netease: 'wy', qq: 'tx' }[provider];
      if (!code) return null;
      const musicInfo = {
        name: detail.title, singer: detail.artist, title: detail.title, artist: detail.artist,
        interval: detail.duration, duration: detail.duration,
        songmid: id, id, musicId: id, rid: id, hash: id, FileHash: id,
        HQFileHash: '', SQFileHash: '',
        source: code,
      };
      // 回落跟随设置：自动档进入策略判断，固定档位只走对应档位的路由表且不降级。
      const mode = readQuality(provider, quality);
      const band = qualityModeBand(mode);
      const hit = await luoxue.resolveUrlWithId({
        musicInfo, source: code, quality: band, mode,
        notice,
        officialError,
        deadline,
        startedAt,
        live: liveContext,
        suppressFailureNotice: true,
        retryBypass: attemptOptions.retryBypass === true,
        crossPlatformFallback: true,
      });
      if (!hit) return null;
      const losslessBands = ['flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'];
      const knownBands = ['low', '128k', '192k', '320k', ...losslessBands];
      const effective = knownBands.includes(hit.type) ? hit.type : band;
      const ext = (String(hit.url).split('?')[0].match(/\.(flac|mp3|m4a|ogg|aac)$/i) || [])[1] || '';
      const lossless = ext.toLowerCase() === 'flac' || losslessBands.includes(effective);
      const type = ext ? ext.toLowerCase() : (lossless ? 'flac' : 'mp3');
      const actualCore = normalizeCoreQuality(effective);
      const sameBand = actualCore === normalizeCoreQuality(band);
      const downgradeNote = !sameBand && hit.type ? '，请求 ' + qualityLabel(band) + '，实际 ' + qualityLabel(hit.type) : '';
      const crossNote = hit.crossSource ? '（跨平台兜底：' + (hit.via || hit.sourcePlatform || '') +
        (hit.matchedPlatformId ? ' id=' + hit.matchedPlatformId : '') + '）' : '';
      console.warn('[fallback] ' + detail.title + ' 用官方 ID 从「' + hit.from + '」取到地址（' +
        qualityLabel(effective) + downgradeNote + '）' + crossNote);
      return {
        url: hit.url,
        type,
        quality: lossless ? 'lossless' : (actualCore === '128k' ? 'standard' : 'high'),
        bitRate: lossless ? 1411200
          : (effective === 'low' ? 64000 : effective === '128k' ? 128000 : effective === '192k' ? 192000 : 320000),
      };
    }
  };

  try {
    return await resolveAttempt({ deadline: initialDeadline, retryBypass: false });
  } catch (firstError) {
    if (!liveContext || !streamRetryableError(firstError, id)) {
      if (liveContext) await luoxue.notifyFinalFailure(notice, (firstError && firstError.message) || '');
      throw firstError;
    }
    await sleepStreamRetry(STREAM_RETRY_BACKOFF_MS);
    const retryDeadline = Math.min(startedAt + HOST_STREAM_BUDGET_MS + STREAM_RETRY_GRACE_MS, Date.now() + STREAM_RETRY_GRACE_MS);
    const retryBudget = retryDeadline - Date.now();
    if (retryBudget < 800) {
      await luoxue.notifyFinalFailure(notice, (firstError && firstError.message) || '');
      throw firstError;
    }
    enterCallBudget(retryBudget);
    try {
      return await resolveAttempt({ deadline: retryDeadline, retryBypass: true });
    } catch (retryError) {
      await luoxue.notifyFinalFailure(notice, (retryError && retryError.message) || (firstError && firstError.message) || '');
      throw retryError;
    }
  }
}

/** 预取歌曲真正开始播放时补发命中提示；暂停、恢复与拖动进度不算新开播。 */
export function playback({ track, playing, position } = {}) {
  if (!track || track.id == null) return;
  if (playing === false || playing === 0) return;
  const pos = Number(position);
  if (position != null && Number.isFinite(pos) && pos > 1500) return;
  handleTrackStart(track.id);
}

function eventTarget(track) {
  if (!track || track.id == null) return null;
  const { provider, id } = decode(track.id);
  if (!provider) return null;
  const api = registry[provider];
  return api ? { provider, api, id } : null;
}

export async function nowPlaying({ track } = {}) {
  if (track && track.id != null) handleTrackStart(track.id);
  enterCallBudget();
  const target = eventTarget(track);
  if (!target || typeof target.api.nowPlaying !== "function") return;
  return target.api.nowPlaying({ track: { ...track, id: target.id, source: target.provider } });
}

export async function scrobble({ track, startedAt, played } = {}) {
  enterCallBudget();
  const target = eventTarget(track);
  if (!target || typeof target.api.scrobble !== "function") return;
  return target.api.scrobble({ track: { ...track, id: target.id, source: target.provider }, startedAt, played });
}

export async function playEnded({ track, startedAt, played } = {}) {
  enterCallBudget();
  const target = eventTarget(track);
  if (!target || typeof target.api.playEnded !== "function") return;
  return target.api.playEnded({ track: { ...track, id: target.id, source: target.provider }, startedAt, played });
}

/** 回落需要歌名和时长，而 stream 只拿到 id，所以查一次详情 */
async function describe(provider, id, deadline) {
  const found = await registry[provider]?.detail?.(id, { deadline });
  return found || null;
}

/** 账号管理：给控制台用，宿主 UI 不调用 */

/** 洛雪音源管理：导入 / 列出 / 删除，由控制台调用 */
export async function importSource({ name, source, meta }) {
  return luoxue.importScript(name, source, meta || {});
}
export async function importSourceFromUrl({ name, url, meta }) {
  return luoxue.importFromUrl(name, url, meta || {});
}
export function listSources() {
  return luoxue.listScripts();
}
export async function getLoadedSourcesForHealth() {
  return luoxue.getLoadedSources();
}
export function reorderSources({ names }) {
  return luoxue.setOrder(names);
}

export function removeSource({ name }) {
  luoxue.removeScript(name);
  return luoxue.listScripts();
}
export function clearSources() {
  luoxue.clearScripts();
  return [];
}
export function listSourceBackends(name) {
  return luoxue.listSourceBackends(name);
}

export function listSharedBackends() {
  return luoxue.listSharedBackends();
}
export function setSourceBackendPolicy(nameOrObj, backendKey, patch) {
  return luoxue.setSourceBackendPolicy(nameOrObj, backendKey, patch);
}
export function resetSourceBackendStats(nameOrObj, backendKey) {
  return luoxue.resetSourceBackendStats(nameOrObj, backendKey);
}
export function resetSourceBackendCooldown(nameOrObj, backendKey) {
  return luoxue.resetSourceBackendCooldown(nameOrObj, backendKey);
}
export function reenableSourceBackendAfterProbe(nameOrObj, backendKey) {
  return luoxue.reenableSourceBackendAfterProbe(nameOrObj, backendKey);
}
export function setSourceBackendAllowlist(nameOrObj, keys) {
  return luoxue.setSourceBackendAllowlist(nameOrObj, keys);
}
export function clearSourceBackendAllowlist(nameOrObj) {
  return luoxue.clearSourceBackendAllowlist(nameOrObj);
}
export function getSourceBackendAllowlist(nameOrObj) {
  return luoxue.getSourceBackendAllowlist(nameOrObj);
}

export function accounts() {
  return {
    netease: netease.accounts_ ? netease.accounts_() : [],
    qq: qq.accounts_ ? qq.accounts_() : [],
  };
}
export function switchAccount({ provider, id }) {
  const api = registry[provider];
  if (!api || typeof api.switchAccount !== 'function') throw Object.assign(new Error(t('该音源不支持多账号')), { code: 'unsupported' });
  return api.switchAccount(id);
}
export function removeAccount({ provider, id }) {
  const api = registry[provider];
  if (!api || typeof api.removeAccount !== 'function') throw Object.assign(new Error(t('该音源不支持多账号')), { code: 'unsupported' });
  return api.removeAccount(id);
}

function rawPlaylistRef(playlist) {
  if (!playlist) return playlist;
  if (typeof playlist === 'string') return decode(playlist).id;
  if (typeof playlist === 'object' && playlist.id != null) return decode(playlist.id).id;
  return playlist;
}

export function trackMenu({ track, playlist } = {}) {
  const { provider, id } = decode(track?.id);
  const api = registry[provider || PRIMARY];
  const rawTrack = track ? { ...track, id, ...(provider ? { source: provider } : {}) } : track;
  const result = api?.trackMenu ? api.trackMenu({ track: rawTrack, playlist: rawPlaylistRef(playlist) }) : [];
  // 菜单打开时不能联网，这里只加条目；实际动作在 menuAction 里执行。
  const items = Array.isArray(result) ? result : (result?.items || []);
  const current = effectiveProvider() || PRIMARY;
  const other = PROVIDERS.find((x) => x !== current) || PRIMARY;
  // 切平台实际切的是该平台当前账号用户，标题写清对方账号名：切号·网易·happy…；未登录就写未登录。
  let otherUser = '';
  try {
    const otherList = other === 'netease'
      ? (netease.accounts_ ? netease.accounts_() : [])
      : (qq.accounts_ ? qq.accounts_() : []);
    const activeOther = (otherList || []).find((a) => a.active);
    otherUser = activeOther ? String(activeOther.name || activeOther.id) : t('未登录');
  } catch (_) { /* 账号表读不到时按未登录显示 */ }
  if (otherUser.length > 12) otherUser = otherUser.slice(0, 12) + '…';
  const extra = [
    { id: 'switch-provider', title: t('切号·{other}·{user}', { other: MENU_TAG[other], user: otherUser }) },
    { id: 'open-console', title: t('打开控制台') },
    { id: 'copy-terminal-command', title: t('复制终端命令') },
  ];
  if (track?.id) extra.push({ id: 'copy-direct-url', title: t('复制歌曲直链') });
  const switchItems = [];
  for (const provider of PROVIDERS) {
    try {
      const list = provider === 'netease'
        ? (netease.accounts_ ? netease.accounts_() : [])
        : (qq.accounts_ ? qq.accounts_() : []);
      let shownCount = 0;
      for (const accountItem of list || []) {
        if (accountItem.active || shownCount >= 5) continue;
        const aname = String(accountItem.name || accountItem.id);
        switchItems.push({
          id: 'switch-account:' + provider + ':' + accountItem.id,
          title: t('切号·{name}·「{aname}」', { name: MENU_TAG[provider], aname: aname.length > 12 ? aname.slice(0, 12) + '…' : aname }),
        });
        shownCount++;
      }
    } catch (_) { /* 账号列表读取失败不影响菜单其余项 */ }
  }
  const next = [...items, ...extra.filter((x) => !items.some((y) => y?.id === x.id)), ...switchItems.filter((x) => !items.some((y) => y?.id === x.id))];
  return Array.isArray(result) ? next : { ...result, items: next };
}

export async function menuAction(args) {
  enterCallBudget();
  if (typeof args?.id === 'string' && args.id.startsWith('switch-account:')) {
    const parts = args.id.split(':');
    const provider = parts[1];
    const accountId = parts.slice(2).join(':');
    const api = registry[provider];
    if (!api || typeof api.switchAccount !== 'function') return { toast: t('该音源不支持多账号') };
    try {
      const list = provider === 'netease'
        ? (netease.accounts_ ? netease.accounts_() : [])
        : (qq.accounts_ ? qq.accounts_() : []);
      const target = (list || []).find((a) => String(a.id) === String(accountId));
      api.switchAccount(accountId);
      store.set('shownProvider', provider);
      activateLocalProvider(provider);
      return { toast: t('已切换到{name}账号「{aname}」，请重新进入首页、发现页或音乐库后生效', { name: PLATFORM_TAG[provider], aname: String(target?.name || accountId) }) };
    } catch (e) {
      return { toast: (e && e.message) || t('切换账号失败') };
    }
  }
  if (args?.id === 'switch-provider') {
    const current = effectiveProvider() || PRIMARY;
    const other = PROVIDERS.find((x) => x !== current) || PRIMARY;
    activateLocalProvider(other);
    let otherUser = t('未登录');
    try {
      const otherList = other === 'netease'
        ? (netease.accounts_ ? netease.accounts_() : [])
        : (qq.accounts_ ? qq.accounts_() : []);
      const activeOther = (otherList || []).find((a) => a.active);
      if (activeOther) otherUser = String(activeOther.name || activeOther.id);
    } catch (_) { /* 账号表读不到时按未登录提示 */ }
    return { toast: t('已切换到{other}·{user}，重新进入首页或发现页后生效（头像将在重载插件后更新）', { other: PLATFORM_TAG[other], user: otherUser }) };
  }
  if (args?.id === 'open-console') {
    if (!isConsoleAlive()) return { toast: t(CONSOLE_DEAD_MESSAGE) };
    if (typeof host === 'undefined' || typeof host.openURL !== 'function') {
      console.warn('[multisource] 宿主不支持 host.openURL，无法自动打开控制台，请手动访问 ' + CONSOLE_URL);
      return { toast: t('无法自动打开浏览器，请手动访问 {url}', { url: CONSOLE_URL }) };
    }
    try {
      host.openURL(CONSOLE_URL);
    } catch (e) {
      console.warn('[multisource] 自动打开控制台失败：' + cleanErrorText(e) + '，请手动访问 ' + CONSOLE_URL);
      return { toast: t('无法自动打开浏览器，请手动访问 {url}', { url: CONSOLE_URL }) };
    }
    return { toast: t('已在浏览器打开控制台') };
  }
  if (args?.id === 'copy-terminal-command') {
    const result = buildTerminalLogCommand();
    if (!result.ok) return { toast: result.error || '无法生成终端命令' };
    return { copy: result.command, toast: t('已复制终端命令，粘贴到终端运行即可') };
  }
  if (args?.id === 'copy-direct-url') {
    try {
      const { url } = await stream({ id: args?.track?.id, reuse: true, silent: true });
      if (!url) return { toast: t('没有可用的直链') };
      return { copy: url };
    } catch (e) {
      return { toast: e?.message || t('复制直链失败') };
    }
  }
  const parsed = decode(args?.track?.id);
  const { provider, api, id } = target(args?.track?.id);
  if (typeof api.menuAction !== "function") return {};
  const track = args?.track ? { ...args.track, id, ...(parsed.provider ? { source: provider } : {}) } : args?.track;
  const result = await api.menuAction({ ...args, track, playlist: rawPlaylistRef(args?.playlist) });
  if (result?.open?.id && provider && !String(result.open.id).startsWith(provider + ":")) {
    return { ...result, open: { ...result.open, id: encode(provider, result.open.id) } };
  }
  return result;
}

/**
 * 电台下一批歌。宿主按 Mode.station 或 menuAction 返回的 station 调用。
 * 带平台前缀的 id 由对应平台处理；裸 id 沿用当前主平台。
 */
export async function station({ id: value = "", seed = "" } = {}) {
  enterCallBudget();
  const head = String(value || "").split(":")[0];
  const name = PROVIDERS.includes(head) ? head : PRIMARY;
  const api = registry[name];
  if (!api || typeof api.station !== "function") throw Object.assign(new Error("这个音源没有电台"), { code: "unsupported" });
  const page = await api.station({ id: value, seed });
  return { ...page, tracks: (page.tracks || []).map((x) => tagTrack(name, x)), more: Boolean(page.more) };
}

markDiagnostic('loaded', '插件模块已加载，控制台诊断日志已开启');
