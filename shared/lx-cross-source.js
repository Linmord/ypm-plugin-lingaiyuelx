// 通用多平台同曲兜底引擎（原生平台失败后按脚本声明平台搜索并严格匹配，再交给同一脚本取址）。
// 所有搜索适配器均为公开接口/仓内已有 provider 搜索能力，不接入登录态抓包或硬编码 token。
import { scoreCrossSourceCandidate } from './official-match.js';
import { SEARCHERS } from './searchid.js';
import { search as qqSearch } from '../providers/qq/api.js';
import { search as neteaseSearch } from '../providers/netease/api.js';

export const CROSS_FALLBACK_RESERVE_MS = 5000;
export const CROSS_FALLBACK_MIN_REMAINING_MS = 4000;
export const CROSS_FALLBACK_MIN_NATIVE_MS = 9000;
export const CROSS_SEARCH_TOTAL_MS = 3000;
export const CROSS_SEARCH_MIN_MS = 600;
export const CROSS_SCRIPT_MIN_MS = 2000;
export const CROSS_MAX_CONCURRENCY = 4;
export const CROSS_PLATFORM_PRIORITY = ['kw', 'wy', 'tx', 'kg', 'mg', 'qs'];

export const CROSS_PLATFORM_LABELS = {
  kw: '酷我', wy: '网易云', tx: 'QQ', kg: '酷狗', mg: '咪咕', qs: '汽水',
};

// 宿主侧平台搜索适配器健康/熔断（进程内状态，与脚本内后端管理表语义完全独立）。
// 只有搜索调用抛错/超时/HTTP 异常才计入故障；空结果、严格匹配不通过、abort/预算取消均不算平台故障。
export const CROSS_SEARCH_FAIL_THRESHOLD = 2;
export const CROSS_SEARCH_COOLDOWN_MS = 5 * 60 * 1000;
export const CROSS_SEARCH_MAX_COOLDOWN_MS = 30 * 60 * 1000;
export const CROSS_SEARCH_MAX_COOLDOWN_TIER = 4;

const crossSearchHealth = new Map();
let crossSearchHealthClock = () => Date.now();

/** 仅用于测试注入时间源；传 null/undefined 恢复 Date.now。 */
export function setCrossSearchHealthClockForTest(clockFn) {
  crossSearchHealthClock = typeof clockFn === 'function' ? clockFn : () => Date.now();
}

/** 清空进程内跨平台搜索适配器健康状态（测试隔离用）。 */
export function resetCrossSearchHealth() {
  crossSearchHealth.clear();
}

function crossSearchNow() {
  const value = Number(crossSearchHealthClock());
  return Number.isFinite(value) ? value : Date.now();
}

function emptyCrossSearchHealth(platform) {
  return {
    platform,
    failures: 0,
    consecutiveFailures: 0,
    lastError: '',
    lastFailureAt: 0,
    lastSuccessAt: 0,
    cooldownUntil: 0,
    coolingDown: false,
    calls: 0,
    ok: 0,
    fail: 0,
    aborted: 0,
    skipped: 0,
    breakerTier: 0,
    halfOpen: false,
    probeInFlight: false,
  };
}

function crossSearchHealthOf(platform) {
  const key = String(platform || '').toLowerCase();
  let state = crossSearchHealth.get(key);
  if (!state) {
    state = emptyCrossSearchHealth(key);
    crossSearchHealth.set(key, state);
  }
  return state;
}

function crossSearchCooldownForTier(tier) {
  const level = Math.max(1, Math.min(CROSS_SEARCH_MAX_COOLDOWN_TIER, Number(tier) || 1));
  return Math.min(CROSS_SEARCH_MAX_COOLDOWN_MS, CROSS_SEARCH_COOLDOWN_MS * (2 ** (level - 1)));
}

/** 只读快照：按平台码为键，字段均为可 JSON 序列化的普通值。 */
export function crossSearchHealthSnapshot() {
  const now = crossSearchNow();
  const snapshot = {};
  for (const platform of CROSS_PLATFORM_PRIORITY) {
    const state = crossSearchHealth.get(platform);
    const base = state || emptyCrossSearchHealth(platform);
    snapshot[platform] = {
      ...base,
      coolingDown: Number(base.cooldownUntil) > now,
      remainingCooldownMs: Math.max(0, Number(base.cooldownUntil) - now),
      halfOpen: Boolean(base.halfOpen || (Number(base.cooldownUntil) > 0 && Number(base.breakerTier) > 0 && Number(base.cooldownUntil) <= now)),
    };
  }
  return snapshot;
}

/** 纯只读探测平台搜索槽位（不修改 halfOpen/probeInFlight 等任何状态）。 */
function peekCrossSearchSlot(platform, now = crossSearchNow()) {
  const key = String(platform || '').toLowerCase();
  const state = crossSearchHealth.get(key) || emptyCrossSearchHealth(key);
  const cooldownUntil = Number(state.cooldownUntil) || 0;
  const tier = Number(state.breakerTier) || 0;
  if (cooldownUntil > now) {
    return { allowed: false, reason: 'cooldown', remainingMs: cooldownUntil - now, halfOpen: false };
  }
  const halfOpen = Boolean(state.halfOpen || (cooldownUntil > 0 && tier > 0));
  if (halfOpen) {
    if (state.probeInFlight) return { allowed: false, reason: 'probe_in_flight', remainingMs: 0, halfOpen: true };
    return { allowed: true, reason: 'half_open', remainingMs: 0, halfOpen: true };
  }
  return { allowed: true, reason: 'ok', remainingMs: 0, halfOpen: false };
}

/** 按健康状态纯只读过滤候选平台；冷却/半开占用者进入 skipped 列表，不修改健康状态。 */
export function filterCrossSearchCandidates(platforms, now = crossSearchNow()) {
  const candidates = [];
  const skipped = [];
  for (const platform of Array.isArray(platforms) ? platforms : []) {
    const slot = peekCrossSearchSlot(platform, now);
    if (slot.allowed) candidates.push(platform);
    else skipped.push({ platform, reason: slot.reason, remainingMs: slot.remainingMs });
  }
  return { candidates, skipped };
}

/** 显式占用搜索槽位（半开时只允许一个在途探针）。 */
function claimCrossSearchSlot(platform) {
  const slot = peekCrossSearchSlot(platform);
  if (!slot.allowed) return slot;
  const state = crossSearchHealthOf(platform);
  if (slot.halfOpen) {
    state.halfOpen = true;
    state.probeInFlight = true;
  }
  state.calls += 1;
  return slot;
}

function recordCrossSearchSuccess(platform) {
  const state = crossSearchHealthOf(platform);
  state.ok += 1;
  state.consecutiveFailures = 0;
  state.lastError = '';
  state.lastSuccessAt = crossSearchNow();
  state.cooldownUntil = 0;
  state.halfOpen = false;
  state.probeInFlight = false;
  state.breakerTier = 0;
}

function recordCrossSearchFailure(platform, error, halfOpen) {
  const state = crossSearchHealthOf(platform);
  const now = crossSearchNow();
  state.fail += 1;
  state.failures += 1;
  state.consecutiveFailures += 1;
  state.lastError = clipCrossSearchError(error);
  state.lastFailureAt = now;
  state.probeInFlight = false;
  if (halfOpen) {
    state.halfOpen = false;
    state.breakerTier = Math.min(CROSS_SEARCH_MAX_COOLDOWN_TIER, Math.max(1, Number(state.breakerTier) || 1) + 1);
    state.cooldownUntil = now + crossSearchCooldownForTier(state.breakerTier);
  } else if (state.consecutiveFailures >= CROSS_SEARCH_FAIL_THRESHOLD) {
    state.breakerTier = 1;
    state.cooldownUntil = now + crossSearchCooldownForTier(1);
  }
}

function recordCrossSearchAborted(platform) {
  const state = crossSearchHealthOf(platform);
  state.aborted += 1;
  state.probeInFlight = false;
  // 预算取消不算平台故障，也不消耗半开试探名额；回到待试探状态。
  if (state.halfOpen) state.halfOpen = true;
}

function recordCrossSearchSkipped(platform) {
  crossSearchHealthOf(platform).skipped += 1;
}

function recordCrossSearchSkips(skipped) {
  for (const item of Array.isArray(skipped) ? skipped : []) recordCrossSearchSkipped(item.platform);
}

function clipCrossSearchError(error) {
  return String(error && error.message || error || 'unknown').replace(/\s+/g, ' ').trim().slice(0, 160);
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function abortError(message = 'aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ').trim();
}

function mainArtist(value) {
  return String(value || '').split(/[&,、/]|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b/i)[0]
    .replace(/\(.*?\)|（.*?）/g, '').trim();
}

function artistText(value) {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'string') return item;
      return item && (item.name || item.artistName || item.singerName) ? String(item.name || item.artistName || item.singerName) : '';
    }).filter(Boolean).join(' / ');
  }
  if (value && typeof value === 'object') return String(value.name || value.artistName || value.singerName || '');
  return cleanText(value);
}

function titleText(value) {
  if (value && typeof value === 'object') return cleanText(value.name || value.title || value.songName || value.songname || '');
  return cleanText(value);
}

function looseJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch (_) { /* fall through */ }
  const fixed = raw.replace(/'/g, '"').replace(/\\(?!u[0-9a-fA-F]{4}|"|\\|\/)/g, '');
  return JSON.parse(fixed);
}

function durationSeconds(value, assumeMs = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (assumeMs) return Math.round((n / 1000) * 10) / 10;
  return n > 1000 ? Math.round((n / 1000) * 10) / 10 : Math.round(n * 10) / 10;
}

function normalizeCandidate(item, options = {}) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id ?? item.songmid ?? item.mid ?? item.hash ?? item.FileHash ?? item.rid ?? item.songId ?? item.contentId ?? '').trim();
  if (!id) return null;
  const title = titleText(item.title ?? item.name ?? item.songname ?? item.songName ?? item.SONGNAME ?? '');
  const artist = artistText(item.artist ?? item.artists ?? item.singer ?? item.singerName ?? item.SingerName ?? item.ARTIST ?? item.author ?? '');
  const duration = firstPositiveNumber(item.duration, item.interval, item.Duration, item.DURATION);
  return {
    id,
    title,
    artist,
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 10) / 10 : 0,
    raw: item.raw && typeof item.raw === 'object' ? item.raw : item,
    ...(options.extra || {}),
  };
}

async function raceWithSignal(promise, signal) {
  if (!signal || typeof signal.addEventListener !== 'function') return promise;
  if (signal.aborted) throw abortError('aborted');
  return new Promise((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(abortError('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then((value) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (err) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
  });
}

function makeSearchSignal(parent, budgetMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const ms = Math.max(1, Math.round(Number(budgetMs) || CROSS_SEARCH_TOTAL_MS));
  const timer = setTimeout(() => {
    if (!controller) return;
    const timeoutErr = abortError('search timeout');
    timeoutErr.code = 'search_timeout';
    try { controller.abort(timeoutErr); } catch (_) { try { controller.abort(); } catch (_) { /* ignore */ } }
  }, ms);
  let onAbort = null;
  if (controller && parent) {
    onAbort = () => {
      try { controller.abort(parent.reason || abortError('aborted')); } catch (_) { try { controller.abort(); } catch (_) { /* ignore */ } }
    };
    if (parent.aborted) onAbort();
    else if (typeof parent.addEventListener === 'function') parent.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller ? controller.signal : parent || null,
    cleanup() {
      clearTimeout(timer);
      if (onAbort && parent && typeof parent.removeEventListener === 'function') parent.removeEventListener('abort', onAbort);
    },
  };
}

function searchQuery(meta) {
  return [meta.title || meta.name, mainArtist(meta.artist || meta.singer)].filter(Boolean).join(' ').trim();
}

async function searchKwAdapter(meta, opts = {}) {
  const items = await SEARCHERS.kw(meta.title || meta.name || '', meta.artist || meta.singer || '', { rn: 10, signal: opts.signal });
  return (Array.isArray(items) ? items : []).map((item) => normalizeCandidate(item)).filter(Boolean);
}

async function searchKgAdapter(meta, opts = {}) {
  const items = await SEARCHERS.kg(meta.title || meta.name || '', meta.artist || meta.singer || '', { signal: opts.signal });
  return (Array.isArray(items) ? items : []).map((item) => normalizeCandidate(item)).filter(Boolean);
}

export async function providerItems(list, assumeDurationMs = true) {
  return (Array.isArray(list) ? list : []).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const raw = item.raw && typeof item.raw === 'object' ? { ...item.raw } : { ...item };
    const mediaMid = item.mediaMid ?? item.media_mid ?? item.strMediaMid ?? item.str_media_mid ?? item.mid ?? '';
    const strMediaMid = item.strMediaMid ?? item.str_media_mid ?? item.mediaMid ?? item.media_mid ?? item.mid ?? '';
    if (mediaMid && raw.mediaMid == null) raw.mediaMid = String(mediaMid);
    if (strMediaMid && raw.strMediaMid == null) raw.strMediaMid = String(strMediaMid);
    return normalizeCandidate({
      id: item.id ?? item.mid ?? item.songmid ?? item.songMid ?? item.song_mid,
      title: item.name || item.title || item.songname || item.songName || '',
      artist: Array.isArray(item.artists) ? item.artists.map((a) => a.name || a).join(' / ') : (item.artist || ''),
      duration: durationSeconds(firstPositiveNumber(item.duration, item.interval), assumeDurationMs),
      raw,
    });
  }).filter(Boolean);
}

async function searchTxAdapter(meta, opts = {}) {
  const query = searchQuery(meta);
  if (!query) return [];
  const result = await raceWithSignal(qqSearch({
    query, kind: 'tracks', offset: 0, deadline: Number.isFinite(opts.deadline) ? opts.deadline : Date.now() + 2500,
  }), opts.signal);
  return providerItems(result && result.tracks, true);
}

async function searchWyAdapter(meta, opts = {}) {
  const query = searchQuery(meta);
  if (!query) return [];
  const result = await raceWithSignal(neteaseSearch({
    query, kind: 'tracks', offset: 0, deadline: Number.isFinite(opts.deadline) ? opts.deadline : Date.now() + 2500,
  }), opts.signal);
  return providerItems(result && result.tracks, true);
}

function mgDurationSeconds(item) {
  const explicit = firstPositiveNumber(item?.duration, item?.songDuration, item?.length, item?.interval, item?.timeLength);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit > 1000 ? Math.round((explicit / 1000) * 10) / 10 : Math.round(explicit * 10) / 10;
  }
  // 咪咕搜索响应实测无 duration 字段（songResultData.result[]），但 rateFormats 提供 LQ/PQ/HQ size；
  // 用标称码率 64/128/320kbps 估算时长，取中位数（如 陨落 HQ 8432537B → ~210.8s，与 QQ 210s 差 <1s）。
  const bitrates = { LQ: 64000, PQ: 128000, HQ: 320000 };
  const formats = [...(Array.isArray(item?.rateFormats) ? item.rateFormats : []), ...(Array.isArray(item?.newRateFormats) ? item.newRateFormats : [])];
  const estimates = [];
  for (const fmt of formats) {
    const bitrate = bitrates[String(fmt?.formatType || '').toUpperCase()];
    const size = Number(fmt?.size);
    if (bitrate && Number.isFinite(size) && size > 0) estimates.push((size * 8) / bitrate);
  }
  if (!estimates.length) return 0;
  estimates.sort((a, b) => a - b);
  return Math.round(estimates[Math.floor(estimates.length / 2)] * 10) / 10;
}

async function searchMgAdapter(meta, opts = {}) {
  const query = searchQuery(meta);
  if (!query) return [];
  const switchParam = JSON.stringify({ song: 1, album: 0, singer: 0, tagSong: 0, mv: 0 });
  const url = 'https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do'
    + '?ua=' + encodeURIComponent(UA)
    + '&text=' + encodeURIComponent(query)
    + '&searchSwitch=' + encodeURIComponent(switchParam)
    + '&pageNo=1&pageSize=10&isCopyright=1';
  const response = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': UA, Referer: 'https://music.migu.cn/', Accept: 'application/json' },
    signal: opts.signal || AbortSignal.timeout(CappedSearchTimeout(opts.deadline)),
  });
  if (!response.ok) throw new Error('migu ' + response.status);
  const json = looseJson(await response.text());
  // 兼容实测新结构 songResultData.result（2026-12 真实响应）与旧 resultList
  const list = json?.songResultData?.result
    || json?.songResultData?.resultList
    || json?.resultList
    || json?.data?.resultList
    || json?.data?.songs
    || [];
  return (Array.isArray(list) ? list : []).map((item) => {
    const id = String(item.id || item.songId || item.copyrightId || item.contentId || '').trim();
    const songId = String(item.songId || item.id || id);
    const contentId = String(item.contentId || item.songId || id);
    const copyrightId = String(item.copyrightId || id);
    return normalizeCandidate({
      id,
      title: item.songName || item.name || item.title,
      artist: item.singers || item.singerList || item.singer || item.artists || item.singerName || '',
      duration: mgDurationSeconds(item),
      songId, contentId, copyrightId,
      raw: { ...item, songId, contentId, copyrightId },
    });
  }).filter(Boolean);
}

function CappedSearchTimeout(deadline) {
  if (!Number.isFinite(deadline)) return CROSS_SEARCH_TOTAL_MS;
  return Math.max(1, Math.min(CROSS_SEARCH_TOTAL_MS + 200, deadline - Date.now()));
}

export function buildMusicInfo(platform, candidate, originalMeta = {}) {
  const id = String(candidate && candidate.id || '').trim();
  const raw = candidate && candidate.raw && typeof candidate.raw === 'object' ? candidate.raw : {};
  const metaSource = originalMeta && typeof originalMeta === 'object' ? originalMeta : {};
  const title = candidate?.title || metaSource.title || metaSource.name || '';
  const artist = candidate?.artist || metaSource.artist || metaSource.singer || '';
  const duration = firstPositiveNumber(candidate?.duration, metaSource.duration, metaSource.interval);
  const album = metaSource.album || metaSource.albumName || '';
  const albumName = metaSource.albumName || metaSource.album || '';
  // 白名单构造目标平台 musicInfo：绝不整包展开原平台元数据，避免旧平台 meta/hash/mediaMid/songmid 等泄漏。
  const base = {
    source: platform,
    name: title, title, songname: title, songName: title,
    singer: artist, artist, artistName: artist, author: artist,
    interval: duration, duration,
    album, albumName,
    songmid: id, id, musicId: id, rid: id, hash: id, FileHash: id,
    HQFileHash: '', SQFileHash: '', songId: id, songMid: id, mid: id,
  };
  if (platform === 'kg') {
    base.hash = String(raw.FileHash || raw.hash || raw.id || id);
    base.FileHash = base.hash;
    base.SQFileHash = String(raw.SQFileHash || raw.sqhash || '');
    base.HQFileHash = String(raw.HQFileHash || raw.hqhash || '');
  } else if (platform === 'mg') {
    base.songId = String(raw.songId || id);
    base.contentId = String(raw.contentId || id);
    base.copyrightId = String(raw.copyrightId || id);
    base.songmid = base.songId;
    base.id = base.songId;
  } else if (platform === 'can') {
    // never
  } else if (platform === 'qs') {
    base.meta = { qs: { id } };
    base.trackId = id;
  } else if (platform === 'tx') {
    // QQ 的 mediaMid/strMediaMid 仅取目标候选 raw，缺失时回退目标候选 id，绝不回退原平台 mediaMid。
    const mediaMid = String(raw.mediaMid || raw.strMediaMid || id);
    base.mediaMid = mediaMid;
    base.strMediaMid = String(raw.strMediaMid || mediaMid);
  }
  return base;
}

function adapterFor(platform, id, label, searchByMeta) {
  return {
    id,
    label,
    supportsSearch: true,
    searchByMeta,
    buildMusicInfo: (candidate, originalMeta) => buildMusicInfo(id, candidate, originalMeta),
  };
}

export const DEFAULT_ADAPTERS = {
  kw: adapterFor('kw', 'kw', '酷我', searchKwAdapter),
  wy: adapterFor('wy', 'wy', '网易云', searchWyAdapter),
  tx: adapterFor('tx', 'tx', 'QQ', searchTxAdapter),
  kg: adapterFor('kg', 'kg', '酷狗', searchKgAdapter),
  mg: adapterFor('mg', 'mg', '咪咕', searchMgAdapter),
  qs: {
    id: 'qs', label: '汽水', supportsSearch: false,
    searchByMeta: async () => [],
    buildMusicInfo: (candidate, originalMeta) => buildMusicInfo('qs', candidate, originalMeta),
  },
};

export function platformLabel(platform) {
  return CROSS_PLATFORM_LABELS[String(platform || '').toLowerCase()] || String(platform || '');
}

/** 跨平台命中提示前缀：直接使用平台中文名（酷我/网易云/QQ/酷狗/咪咕/汽水），未知/缺省给简洁回退，不产生括号 */
export function crossPlatformNoticePrefix(via, sourcePlatform) {
  const key = String(via || sourcePlatform || '').trim();
  if (!key) return '跨平台·';
  const label = CROSS_PLATFORM_LABELS[key.toLowerCase()];
  return (label || '其它平台') + '·';
}

export function isCrossPlatformSupported(source) {
  return Object.prototype.hasOwnProperty.call(DEFAULT_ADAPTERS, String(source || '').toLowerCase());
}

export function scriptPlatformsFor(script) {
  const scriptObj = script || {};
  const sources = Array.isArray(scriptObj.sources)
    ? scriptObj.sources
    : (scriptObj.qualities && typeof scriptObj.qualities === 'object' ? Object.keys(scriptObj.qualities) : []);
  return [...new Set(sources.map((item) => String(item || '').toLowerCase()).filter(Boolean))].filter((platform) => {
    const qualities = scriptObj.qualities && scriptObj.qualities[platform];
    return !Array.isArray(qualities) || qualities.length > 0;
  });
}

export function candidatePlatformsFor(scriptPlatforms, originalPlatform, adapters = DEFAULT_ADAPTERS) {
  const original = String(originalPlatform || '').toLowerCase();
  const list = Array.isArray(scriptPlatforms) ? scriptPlatforms : [];
  const out = [];
  for (const raw of list) {
    const platform = String(raw || '').toLowerCase();
    if (!platform || platform === original || out.includes(platform)) continue;
    const adapter = adapters && adapters[platform];
    if (!adapter || adapter.supportsSearch === false) continue;
    out.push(platform);
  }
  const rank = (platform) => {
    const index = CROSS_PLATFORM_PRIORITY.indexOf(platform);
    return index >= 0 ? index : 99;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

export function computeNativePhaseDeadline({ deadline, startedAt = Date.now(), reserveMs = CROSS_FALLBACK_RESERVE_MS, minNativeMs = CROSS_FALLBACK_MIN_NATIVE_MS } = {}) {
  if (!Number.isFinite(deadline)) return deadline;
  return Math.min(deadline, Math.max(startedAt + minNativeMs, deadline - reserveMs));
}

export function hasCrossFallbackBudget(deadline, minRemainingMs = CROSS_FALLBACK_MIN_REMAINING_MS) {
  if (!Number.isFinite(deadline)) return true;
  return deadline - Date.now() >= minRemainingMs;
}

export function pickUniqueStrictMatch(meta, items) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map();
  for (let index = 0; index < list.length; index++) {
    const candidate = normalizeCandidate(list[index]);
    if (!candidate) continue;
    const score = scoreCrossSourceCandidate(meta, candidate);
    if (score < 0) continue;
    const previous = byId.get(candidate.id);
    if (!previous || score > previous.score) {
      byId.set(candidate.id, { candidate, score, index });
    }
  }
  const scored = [...byId.values()].sort((a, b) => (b.score - a.score) || (a.index - b.index));
  if (!scored.length) return { ok: false, reason: 'no_match' };
  if (scored.length > 1 && scored[1].score === scored[0].score) return { ok: false, reason: 'ambiguous_match' };
  const best = scored[0];
  const targetDuration = firstPositiveNumber(meta?.duration, meta?.interval);
  const durationDiff = targetDuration > 0 ? Math.abs(targetDuration - Number(best.candidate.duration || 0)) : 0;
  return { ok: true, candidate: best.candidate, score: best.score, durationDiff: Math.round(durationDiff * 10) / 10 };
}

async function runPool(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const current = index++;
      if (current >= items.length) return;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

export async function searchCrossSourceMatches({
  meta, originalPlatform, scriptPlatforms, deadline, signal,
  adapters = DEFAULT_ADAPTERS, maxConcurrency = CROSS_MAX_CONCURRENCY,
  searchBudgetMs = CROSS_SEARCH_TOTAL_MS,
} = {}) {
  const allPlatforms = candidatePlatformsFor(scriptPlatforms, originalPlatform, adapters);
  const now = Date.now();
  const remaining = Number.isFinite(deadline) ? Math.max(0, deadline - now) : searchBudgetMs;
  const budget = Math.max(CROSS_SEARCH_MIN_MS, Math.min(Number(searchBudgetMs) || CROSS_SEARCH_TOTAL_MS, remaining));
  const searchDeadline = now + budget;
  const { signal: searchSignal, cleanup } = makeSearchSignal(signal, budget);
  const healthFiltered = filterCrossSearchCandidates(allPlatforms, crossSearchNow());
  const platforms = healthFiltered.candidates;
  const skipped = [...healthFiltered.skipped];
  recordCrossSearchSkips(skipped);
  const results = [];
  try {
    await runPool(platforms, maxConcurrency, async (platform) => {
      const adapter = adapters[platform];
      if (searchSignal && searchSignal.aborted) {
        results.push({ platform, ok: false, items: [], reason: 'aborted' });
        return;
      }
      const slot = claimCrossSearchSlot(platform);
      if (!slot.allowed) {
        recordCrossSearchSkipped(platform);
        skipped.push({ platform, reason: slot.reason, remainingMs: slot.remainingMs });
        return;
      }
      try {
        const items = await raceWithSignal(Promise.resolve().then(() => adapter.searchByMeta({
          title: meta.title || meta.name || '',
          artist: meta.artist || meta.singer || '',
          duration: firstPositiveNumber(meta.duration, meta.interval),
        }, { deadline: searchDeadline, signal: searchSignal })), searchSignal);
        recordCrossSearchSuccess(platform);
        const list = Array.isArray(items) ? items : [];
        if (!list.length) {
          results.push({ platform, ok: false, items: [], reason: 'empty' });
          return;
        }
        const picked = pickUniqueStrictMatch(meta, list);
        if (!picked.ok) {
          results.push({ platform, ok: false, items: list, reason: picked.reason });
          return;
        }
        results.push({ platform, ok: true, items: list, match: picked });
      } catch (err) {
        const reason = searchSignal && searchSignal.reason;
        const internalTimeout = Boolean(
          (err && err.code === 'search_timeout')
          || (reason && reason.code === 'search_timeout')
        );
        // 只有调用方主动 abort 才不计平台故障；内部搜索预算超时（search timeout）必须计入失败并触发熔断/退避。
        const callerAborted = Boolean(!internalTimeout && signal && signal.aborted);
        if (callerAborted) recordCrossSearchAborted(platform);
        else recordCrossSearchFailure(platform, internalTimeout ? (reason || err) : err, slot.halfOpen);
        const failureReason = internalTimeout ? 'search timeout' : (callerAborted ? 'aborted' : String(err && err.message || err).slice(0, 120));
        results.push({ platform, ok: false, items: [], reason: failureReason });
      }
    });
  } finally {
    cleanup();
  }
  const matches = results
    .filter((item) => item && item.ok && item.match)
    .map((item) => ({
      platform: item.platform,
      candidate: item.match.candidate,
      score: item.match.score,
      durationDiff: item.match.durationDiff,
    }))
    .sort((a, b) => {
      const ai = CROSS_PLATFORM_PRIORITY.indexOf(a.platform);
      const bi = CROSS_PLATFORM_PRIORITY.indexOf(b.platform);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
  const failures = results.filter((item) => item && !item.ok).map((item) => ({
    platform: item.platform, reason: item.reason || 'failed', items: item.items || [],
  }));
  return { matches, failures, platforms, skipped, budget };
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

function clipLog(value, max = 80) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(1, max - 1)) + '…';
}

function logCrossSearchSkip(item, log) {
  if (!item || typeof log !== 'function') return;
  if (item.reason === 'cooldown') {
    log('[luoxue] 跨平台兜底：平台搜索冷却中跳过 ' + item.platform + '（剩余 ' +
      Math.round(Math.max(0, Number(item.remainingMs) || 0)) + 'ms）');
  } else if (item.reason === 'probe_in_flight') {
    log('[luoxue] 跨平台兜底：平台搜索半开试探中跳过 ' + item.platform + '（同时仅允许一个试探）');
  }
}

function crossSearchSkipText(skipped) {
  if (!skipped || !skipped.length) return '';
  return '；冷却/试探跳过：' + skipped.map((item) => item.platform + '=' +
    (item.reason === 'cooldown' ? '冷却' + Math.round(Math.max(0, Number(item.remainingMs) || 0)) + 'ms' : '半开试探中')).join(', ');
}

export async function resolveCrossSourceFallback({
  meta, originalPlatform, scriptPlatforms, deadline, signal,
  adapters = DEFAULT_ADAPTERS, tryPlatform, scriptName = '',
  log = (message) => { try { console.warn(message); } catch (_) { /* ignore */ } },
  searchBudgetMs = CROSS_SEARCH_TOTAL_MS, reason: nativeReason = '',
} = {}) {
  const original = String(originalPlatform || '').toLowerCase();
  const allCandidates = candidatePlatformsFor(scriptPlatforms, original, adapters);
  const healthFiltered = filterCrossSearchCandidates(allCandidates, crossSearchNow());
  const candidates = healthFiltered.candidates;
  const initialSkipped = healthFiltered.skipped;
  if (!candidates.length) {
    recordCrossSearchSkips(initialSkipped);
    for (const item of initialSkipped) logCrossSearchSkip(item, log);
    return {
      ok: false, skipped: true, reason: initialSkipped.length ? 'all_candidates_cooling_down' : 'no_candidate_platforms',
      matches: [], attempted: [], failures: [], skippedPlatforms: initialSkipped,
    };
  }
  if (!hasCrossFallbackBudget(deadline)) {
    log('[luoxue] 跨平台兜底跳过：剩余预算不足（<' + CROSS_FALLBACK_MIN_REMAINING_MS + 'ms），原平台=' + original + '《' +
      clipLog(meta?.title || meta?.name || '', 30) + '》');
    return { ok: false, skipped: true, reason: 'budget', matches: [], attempted: [], failures: [], skippedPlatforms: [] };
  }
  const remaining = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : CROSS_SEARCH_TOTAL_MS;
  const budget = Math.max(CROSS_SEARCH_MIN_MS, Math.min(Number(searchBudgetMs) || CROSS_SEARCH_TOTAL_MS, remaining - CROSS_SCRIPT_MIN_MS));
  const search = await searchCrossSourceMatches({
    meta, originalPlatform: original, scriptPlatforms, deadline, signal, adapters, searchBudgetMs: budget,
  });
  const skipped = [...initialSkipped];
  const seenSkipped = new Set(skipped.map((item) => item.platform));
  for (const item of Array.isArray(search.skipped) ? search.skipped : []) {
    if (seenSkipped.has(item.platform)) continue;
    seenSkipped.add(item.platform);
    skipped.push(item);
  }
  for (const item of skipped) logCrossSearchSkip(item, log);
  const skipText = crossSearchSkipText(skipped);
  const matchText = search.matches.length
    ? search.matches.map((item) => item.platform + '=' + item.candidate.id + '(差' + item.durationDiff.toFixed(1) + 's)').join(', ')
    : '无';
  const failureText = search.failures.length
    ? '；未命中/不可用：' + search.failures.map((item) => item.platform + '=' + item.reason).join(', ')
    : '';
  log('[luoxue] 跨平台兜底：' + platformLabel(original) + '《' + clipLog(meta?.title || meta?.name || '', 30) + '》原生失败' +
    (nativeReason ? '（' + clipLog(nativeReason, 60) + '）' : '') + ' → 候选匹配：' + matchText + failureText + skipText);
  const attempted = [];
  const failures = [...search.failures];
  if (signal && signal.aborted) {
    return { ok: false, reason: 'aborted', matches: search.matches, attempted, failures, skippedPlatforms: skipped };
  }
  for (const item of search.matches) {
    if (signal && signal.aborted) break;
    const left = Number.isFinite(deadline) ? deadline - Date.now() : Infinity;
    if (Number.isFinite(deadline) && left < 700) {
      failures.push({ platform: item.platform, reason: 'budget' });
      log('[luoxue] 跨平台兜底：预算剩余不足（' + Math.round(Math.max(0, left)) + 'ms），停止继续尝试平台');
      break;
    }
    const adapter = adapters[item.platform];
    if (!adapter || typeof tryPlatform !== 'function') continue;
    const info = adapter.buildMusicInfo(item.candidate, meta || {});
    let outcome;
    let failure = '';
    try {
      outcome = await tryPlatform(item.platform, info, { match: item, deadline, signal });
    } catch (err) {
      failure = String(err && err.message || err || 'failed').slice(0, 160);
    }
    const hit = outcome && outcome.hit ? outcome.hit : (outcome && outcome.url ? outcome : null);
    if (hit && typeof hit.url === 'string' && /^https?:\/\//i.test(hit.url)) {
      attempted.push({ platform: item.platform, ok: true, id: item.candidate.id });
      log('[luoxue] 跨平台兜底：用「' + (scriptName || '音源') + '」' + item.platform + ' 取址成功（' +
        platformLabel(item.platform) + ' id=' + item.candidate.id + '，差 ' + item.durationDiff.toFixed(1) + 's）');
      return {
        ok: true,
        via: item.platform,
        platform: item.platform,
        candidate: item.candidate,
        match: item,
        musicInfo: info,
        hit,
        matches: search.matches,
        attempted,
        failures,
        skippedPlatforms: skipped,
      };
    }
    if (outcome && outcome.ok === false && outcome.reason) failure = String(outcome.reason).slice(0, 160);
    attempted.push({ platform: item.platform, ok: false, id: item.candidate.id, reason: failure || 'failed' });
    failures.push({ platform: item.platform, reason: failure || 'failed' });
  }
  log('[luoxue] 跨平台兜底失败：' + platformLabel(original) + '《' + clipLog(meta?.title || meta?.name || '', 30) +
    '》尝试平台 ' + (attempted.length ? attempted.map((item) => item.platform + (item.ok ? '=ok' : '=' + (item.reason || 'failed'))).join(', ') : '无') +
    (Number.isFinite(deadline) ? '，预算剩余 ' + Math.round(Math.max(0, deadline - Date.now())) + 'ms' : '') + skipText);
  return {
    ok: false, reason: 'all_failed', matches: search.matches, attempted, failures, skippedPlatforms: skipped,
  };
}
