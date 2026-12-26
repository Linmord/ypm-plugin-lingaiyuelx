// 洛雪音源「后端」黑盒治理。
//
// 不反混淆脚本、不改脚本：所有网络请求最终都要走宿主注入的 lx.request，所以
// 在垫片层按 (host + 归一化 pathname) 识别后端，记录运行态并执行策略。策略持久化
// 到 luoxue/backends.json，运行态只保存在内存里（跨进程不共享，策略每次按文件文本刷新）。

export const BACKENDS_FILE = 'luoxue/backends.json';
export const BACKENDS_VERSION = 1;
export const BACKEND_STATS_FILE = 'luoxue/backend-stats.json';
export const BACKEND_STATS_VERSION = 1;
export const STATS_DEBOUNCE_MS = 1200;
export const MAX_BACKENDS_PER_SOURCE = 80;
export const MAX_TRACE_HISTORY = 30;
export const MAX_TRACE_REQUESTS = 40;
export const MAX_TRACE_ACTIVE = 12;
export const MAX_RESPONSE_BODY = 64 * 1024;
export const MAX_TRACE_PREVIEW_CHARS = 300;
const AUXILIARY_BACKEND_RE = /(?:^|[\/._-])(?:token|auth|login|logout|config|setting|settings|sign|signature|key|lyric|lyrics|search|playlist|user|account|comment|artist|album|songlist|detail|ping|init|musicu|fcg(?:-bin)?)(?:[\/._-]|$)/i;
// 明确音频取址/媒体路径才算音乐候选；通用 url/link 子串与官方 JSON 接口（musicu.fcg 等）不算，避免辅助接口误入多后端/autoSkip
const MUSIC_CANDIDATE_PATH_RE = /(?:^|\/)(?:music|song|songs|audio|stream|media|track|tracks|qqmusic|tencent|netease|wy|kugou|kuwo|migu|meting)(?:[\/_.-]|$)|(?:^|\/)(?:geturl|get_url|resolve|decrypt|playurl|song_url|download)(?:[\/_.-]|$)/i;
const MEDIA_CONTENT_TYPE_RE = /^(?:audio\/|video\/)|mpegurl|octet-stream|flac|mp3|mp4|mpeg|aac|ogg|wav/i;
const MEDIA_EXT_RE = /\.(flac|mp3|m4a|aac|ogg|wav|opus)(?:[?#]|$)/i;
const SENSITIVE_KEYS = [
  'vkey', 'guid', 'token', 'access_token', 'refresh_token', 'api_key', 'apikey',
  'key', 'sign', 'signature', 'cookie', 'auth', 'authkey', 'session', 'session_key',
  'skey', 'pskey', 'g_tk', 'csrf', 'csrf_token', 'pkey', 'ekey', 'secret', 'password',
  'pass', 'uin', 'qq', 'music_key', 'quality_key', 'qrc', 'tgt', 'ticket',
].join('|');
const SENSITIVE_QUERY_RE = new RegExp("([?&](?:" + SENSITIVE_KEYS + ")=)([^&#\\s\"'<>]+)", 'gi');
const SENSITIVE_QUOTED_RE = new RegExp("((?:^|[^A-Za-z0-9_-])(?:\"|')?(?:" + SENSITIVE_KEYS + ")(?:\"|')?\\s*[:=]\\s*)([\"'])([\\s\\S]*?)\\2", 'gi');
const SENSITIVE_ASSIGN_RE = new RegExp("((?:^|[^A-Za-z0-9_-])(?:\"|')?(?:" + SENSITIVE_KEYS + ")(?:\"|')?\\s*[:=]\\s*)([^\"'\\r\\n&<>},]+)", 'gi');

/** 对日志/摘要中的敏感 query、JSON 字段和表单值打码（保留字段名便于排障） */
export function redactSensitiveText(value) {
  return String(value == null ? '' : value)
    .replace(SENSITIVE_QUERY_RE, '$1***')
    .replace(SENSITIVE_QUOTED_RE, '$1$2***$2')
    .replace(SENSITIVE_ASSIGN_RE, '$1***');
}

/** 有界响应摘要：JSON 仅保留排障字段，其余按前缀截断；始终先脱敏 */
export function summarizeResponseSnippet(value, maxLen = 200) {
  const raw = String(value == null ? '' : value);
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let text = '';
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const picked = {};
        for (const key of ['code', 'subcode', 'status', 'result', 'message', 'msg', 'reason', 'error', 'errmsg', 'errMsg']) {
          if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key] !== undefined && parsed[key] !== null) {
            picked[key] = parsed[key];
          }
        }
        if (Object.keys(picked).length) text = JSON.stringify(picked);
      }
    } catch (_) { /* 非完整 JSON 时按原始文本摘要 */ }
  }
  if (!text) text = trimmed;
  text = redactSensitiveText(text).replace(/\s+/g, ' ').trim();
  const limit = Math.max(16, Math.round(Number(maxLen) || 200));
  if (text.length > limit) text = text.slice(0, Math.max(0, limit - 1)) + '…';
  return text;
}

function extractBusinessFailure(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return '';
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return ''; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const pick = (keys) => {
    for (const key of keys) {
      const value = parsed[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).replace(/\s+/g, ' ').trim();
    }
    return '';
  };
  const code = pick(['code', 'subcode', 'errno', 'status', 'ret', 'result']);
  const message = pick(['message', 'msg', 'reason', 'error', 'errmsg', 'errMsg']);
  const reasonCode = pick(['reasonCode', 'reason_code']);
  if (!message && (!code || code === '0' || code === '200')) return '';
  const head = [code, reasonCode && reasonCode !== code ? reasonCode : ''].filter(Boolean).join('/');
  const text = [head, message].filter(Boolean).join(': ');
  return text ? redactSensitiveText(text) : '';
}

function compactFailureAttempt(entry, options = {}) {
  const item = entry || {};
  const key = String(item.backendKey || item.key || 'unknown');
  const method = String(item.method || 'GET').toUpperCase();
  const statusCode = Number(item.statusCode) || 0;
  const statusText = String(item.status || 'failed');
  const label = String(item.label || '');
  const durationMs = Math.max(0, Math.round(Number(item.durationMs) || 0));
  const bodyLimit = Math.max(16, Math.round(Number(options.bodyLimit) || 160));
  const errorLimit = Math.max(16, Math.round(Number(options.errorLimit) || 100));
  const phaseText = redactSensitiveText(String(item.phase || '')).replace(/\s+/g, ' ').trim();
  const errorText = redactSensitiveText(String(item.error || '')).replace(/\s+/g, ' ').trim();
  const bodyText = summarizeResponseSnippet(item.responsePreview || item.body || '', bodyLimit);
  const businessText = extractBusinessFailure(item.responsePreview || item.body || '');
  let line = key + ' ' + method + ' HTTP' + (statusCode || '-');
  if (businessText) {
    // HTTP 200 + 业务错误码（如 vkeys 110001/503、haitang APP_UPGRADE_REQUIRED）比泛化状态标签更有排障价值，优先放在前缀内
    line += ' biz=' + businessText + ' ' + durationMs + 'ms';
  } else {
    line += ' ' + statusText +
      (label && label !== statusText ? '/' + label : '') + ' ' + durationMs + 'ms';
    if (bodyText) line += ' body=' + bodyText;
  }
  if (phaseText) line += ' stage=' + phaseText.slice(0, 60);
  if (errorText) line += ' err=' + errorText.slice(0, errorLimit);
  const maxChars = Number(options.maxChars);
  if (Number.isFinite(maxChars) && maxChars > 0 && line.length > maxChars) {
    line = line.slice(0, Math.max(0, maxChars - 1)) + '…';
  }
  return line;
}

/** 单次失败后端尝试的有界摘要（供 trace 记录/日志使用） */
export function summarizeFailureAttempt(entry, options = {}) {
  return compactFailureAttempt(entry, {
    bodyLimit: options.bodyLimit || 200,
    errorLimit: options.errorLimit || 160,
    maxChars: options.maxChars || 360,
  });
}

/** 把一次脚本 trace 的失败尝试压成单行汇总（最多 N 条，超长/超出有界） */
export function formatFailureTraceSummary(attempts, options = {}) {
  const list = Array.isArray(attempts) ? attempts : [];
  const failed = list.filter((item) => {
    if (!item) return false;
    return item.status !== 'ok' && item.status !== 'media-ok';
  });
  const source = failed.length ? failed : list;
  if (!source.length) return '';
  const maxAttempts = Math.max(1, Math.min(20, Math.round(Number(options.maxAttempts) || 8)));
  const maxChars = Math.max(120, Math.min(1200, Math.round(Number(options.maxChars) || 600)));
  // 真实失败（非 2xx/超时/守卫或媒体探测失败）优先于 HTTP200 但业务未产出（no-result）；同类保持原时间顺序
  const prioritized = source.map((item, index) => ({
    item,
    index,
    rank: String(item.status || '') === 'no-result' ? 1 : 0,
  })).sort((a, b) => a.rank - b.rank || a.index - b.index).map((row) => row.item);
  const shown = prioritized.slice(0, maxAttempts);
  const overflowCount = Math.max(0, source.length - shown.length);
  const overflow = overflowCount ? ' …+' + overflowCount : '';
  const separator = ' | ';
  const budget = Math.max(80, maxChars - overflow.length - separator.length * Math.max(0, shown.length - 1));
  const perAttempt = Math.max(48, Math.floor(budget / shown.length));
  const parts = shown.map((item) => {
    const base = compactFailureAttempt(item, {
      bodyLimit: 200,
      errorLimit: 120,
      maxChars: perAttempt,
    });
    if (base.length <= perAttempt) return base;
    return base.slice(0, Math.max(0, perAttempt - 1)) + '…';
  });
  let line = parts.join(separator);
  if (line.length + overflow.length > maxChars) {
    line = line.slice(0, Math.max(0, maxChars - overflow.length - 1)) + '…';
  }
  line += overflow;
  if (line.length > maxChars) line = line.slice(0, maxChars);
  return line;
}

function isMusicCandidateKey(key, url) {
  const keyText = String(key || '');
  let urlPath = '';
  try {
    const u = new URL(String(url || ''));
    urlPath = u.host + u.pathname;
  } catch (_) { urlPath = ''; }
  const pathText = keyText || urlPath;
  const slash = pathText.indexOf('/');
  const pathOnly = slash >= 0 ? pathText.slice(slash) : pathText;
  if (/\.(?:fcg|json|js|css|html?)(?:$|[?#])/i.test(pathOnly)) return false;
  if (AUXILIARY_BACKEND_RE.test(pathOnly)) return false;
  return MUSIC_CANDIDATE_PATH_RE.test(pathOnly);
}

function isMediaContentType(value) {
  return MEDIA_CONTENT_TYPE_RE.test(String(value || '').trim());
}

function normalizeUrlForCompare(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const u = new URL(text);
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch (_) {
    return text.split('#')[0].split('?')[0].replace(/\/+$/, '');
  }
}

function isDirectMediaRecord(r, trace) {
  if (!r) return false;
  const status = Number(r.status) || 0;
  if (status === 206) return true;
  if (isMediaContentType(r.contentType)) return true;
  const resultUrl = trace && trace.resultUrl ? normalizeUrlForCompare(trace.resultUrl) : '';
  if (resultUrl && normalizeUrlForCompare(r.url) === resultUrl) return true;
  if (MEDIA_EXT_RE.test(String(r.url || ''))) return true;
  if (r.body && resultUrl) {
    const escaped = String(trace.resultUrl || '').replace(/\//g, '\\/');
    if (r.body.includes(String(trace.resultUrl || '')) || (escaped && r.body.includes(escaped))) return true;
  }
  return false;
}
export const MAX_BACKEND_TRACE_ENTRIES = 40;
export const MAX_ROUTE_PLATFORMS = 12;
export const MAX_ROUTE_QUALITIES = 16;
export const OVERFLOW_BACKEND_KEY = 'overflow:other';
/** 首次失败自动跳过的短路 TTL 上限（再次试探失败后升级到策略完整 TTL） */
export const AUTO_SKIP_FIRST_TTL_MS = 60 * 1000;
/** 退避阶梯最高档封顶 TTL（第 3 档及以上） */
export const AUTO_SKIP_CAP_TTL_MS = 60 * 60 * 1000;
const AUTO_SKIP_FAILURE_KINDS = new Set(['', 'http', 'invalid_content', 'handler_error', 'rate_limit', 'timeout', 'abort', 'no_audio', 'auxiliary', 'disabled_probe']);
function normalizeAutoSkipFailureKind(value) {
  const kind = String(value == null ? '' : value).trim().toLowerCase();
  return AUTO_SKIP_FAILURE_KINDS.has(kind) ? kind : '';
}
function isConfirmedAutoSkipFailureKind(kind) {
  return kind === 'http' || kind === 'invalid_content' || kind === 'handler_error';
}
/** 退避阶梯：第 1 档 min(policy.autoSkipTtlMs, 60s)，第 2 档 min(policy.autoSkipTtlMs, 60m)，第 3 档及以上 60 分钟封顶（单调不缩短） */
function autoSkipTtlForStage(stage, policy) {
  const policyTtl = Number(policy && policy.autoSkipTtlMs) || 0;
  if (policyTtl <= 0) return 0;
  const level = Math.max(1, Math.min(3, Math.round(Number(stage) || 1)));
  if (level <= 1) return Math.min(policyTtl, AUTO_SKIP_FIRST_TTL_MS);
  if (level === 2) return Math.min(policyTtl, AUTO_SKIP_CAP_TTL_MS);
  return AUTO_SKIP_CAP_TTL_MS;
}

export const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  priority: 0,
  preferred: false,
  tier: 0,
  failureThreshold: 3,
  cooldownMs: 0,
  timeoutMs: 0,
  maxConcurrent: 0,
  minIntervalMs: 0,
  autoSkip: true,
  autoSkipTtlMs: 10 * 60 * 1000,
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const isForbiddenKey = (key) => FORBIDDEN_KEYS.has(String(key));
const nullDict = () => Object.create(null);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{16,}$/i;
const LONG_OPAQUE_RE = /^[A-Za-z0-9_-]{24,}={0,2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T_]\d{2}:\d{2}(?::\d{2})?)?$/;

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeSegment(segment) {
  if (!segment) return '';
  if (/^\d+$/.test(segment)) return ':n';
  if (UUID_RE.test(segment) || HEX_RE.test(segment) || DATE_RE.test(segment)) return ':id';
  if (segment.length >= 12 && /[a-z]/i.test(segment) && /\d/.test(segment)) return ':id';
  if (LONG_OPAQUE_RE.test(segment)) return ':id';
  return segment;
}

function sanitizeInvalidPart(value) {
  return String(value == null ? '' : value)
    .split(/[?#]/)[0]
    .replace(/\s+/g, '_')
    .slice(0, 120) || 'empty';
}

/**
 * 把一次请求的 URL 归一化成后端 key：host + 去动态串后的 pathname，去 query/hash。
 * 例：https://api.vkeys.cn/music/tencent/song/link?mid=123 -> api.vkeys.cn/music/tencent/song/link
 * 非法 URL 不抛错，退化为 invalid:<method>:<片段>。
 */
export function normalizeBackendKey(method, url) {
  const verb = String(method || 'GET').toLowerCase() || 'get';
  if (typeof url !== 'string' || !url.trim()) return `invalid:${verb}:empty`;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch (_) {
    return `invalid:${verb}:${sanitizeInvalidPart(url)}`;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `invalid:${verb}:${parsed.protocol.replace(/:$/, '') || 'unknown'}`;
  }
  const host = String(parsed.host || '').toLowerCase().replace(/\.$/, '');
  let path = parsed.pathname || '/';
  path = path.replace(/\/{2,}/g, '/');
  const segments = path.split('/').filter(Boolean).map(normalizeSegment);
  path = '/' + segments.join('/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  let key = `${host}${path || '/'}`;
  if (key.length > 240) key = key.slice(0, 239) + '…';
  return key;
}

export function splitBackendKey(key) {
  const text = String(key || '');
  const idx = text.indexOf('/');
  if (idx < 0) return { host: text, path: '/' };
  return { host: text.slice(0, idx), path: text.slice(idx) || '/' };
}

function statsInt(value, max = 1e9) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.round(num));
}

function normalizePersistedRoutes(raw) {
  const out = nullDict();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let platformCount = 0;
  for (const [platform, table] of Object.entries(raw)) {
    if (!platform || isForbiddenKey(platform) || !table || typeof table !== 'object' || Array.isArray(table)) continue;
    if (platformCount >= MAX_ROUTE_PLATFORMS) break;
    const qs = nullDict();
    let qualityCount = 0;
    for (const [quality, cell] of Object.entries(table)) {
      if (!quality || isForbiddenKey(quality) || !cell || typeof cell !== 'object' || Array.isArray(cell)) continue;
      if (qualityCount >= MAX_ROUTE_QUALITIES) break;
      const calls = statsInt(cell.calls);
      const ok = statsInt(cell.ok);
      const fail = statsInt(cell.fail);
      const autoSkipUntil = statsInt(cell.autoSkipUntil, Number.MAX_SAFE_INTEGER);
      const autoSkipStage = clampInt(cell.autoSkipStage, 0, 3, 0);
      const autoSkipFailures = statsInt(cell.autoSkipFailures, 1e6);
      const autoSkipLastFailureKind = normalizeAutoSkipFailureKind(cell.autoSkipLastFailureKind);
      const autoSkipLastFailureAt = statsInt(cell.autoSkipLastFailureAt, Number.MAX_SAFE_INTEGER);
      if (!calls && !ok && !fail && !autoSkipUntil && !autoSkipStage && !autoSkipFailures) continue;
      const persistedCell = {
        calls, ok, fail,
        lastSeen: statsInt(cell.lastSeen, Number.MAX_SAFE_INTEGER),
        lastSuccessAt: statsInt(cell.lastSuccessAt, Number.MAX_SAFE_INTEGER),
        lastResultOk: cell.lastResultOk !== false,
      };
      if (autoSkipUntil) persistedCell.autoSkipUntil = autoSkipUntil;
      if (autoSkipStage) persistedCell.autoSkipStage = autoSkipStage;
      if (autoSkipFailures) persistedCell.autoSkipFailures = autoSkipFailures;
      if (autoSkipLastFailureKind) persistedCell.autoSkipLastFailureKind = autoSkipLastFailureKind;
      if (autoSkipLastFailureAt) persistedCell.autoSkipLastFailureAt = autoSkipLastFailureAt;
      qs[quality] = persistedCell;
      qualityCount++;
    }
    if (qualityCount) {
      out[platform] = qs;
      platformCount++;
    }
  }
  return out;
}

function normalizeAbandonedByPlatform(raw) {
  const out = nullDict();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [platform, count] of Object.entries(raw)) {
    if (!platform || isForbiddenKey(platform)) continue;
    const value = statsInt(count, 1e6);
    if (value) out[String(platform)] = value;
  }
  return out;
}

function normalizeBackendSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const calls = statsInt(raw.calls);
  const ok = statsInt(raw.ok);
  const fail = statsInt(raw.fail);
  const httpOk = statsInt(raw.httpOk);
  const httpFail = statsInt(raw.httpFail);
  const blocked = statsInt(raw.blocked);
  const unattributed = statsInt(raw.unattributed);
  const timeouts = statsInt(raw.timeouts);
  const routes = normalizePersistedRoutes(raw.routes);
  const lastSeen = statsInt(raw.lastSeen, Number.MAX_SAFE_INTEGER);
  if (!calls && !ok && !fail && !httpOk && !httpFail && !blocked && !unattributed && !timeouts && !lastSeen && !Object.keys(routes).length) {
    return null;
  }
  const completed = statsInt(raw.completed);
  const totalMs = statsInt(raw.totalMs, 1e12);
  return {
    calls, ok, fail, timeouts, blocked, unattributed, httpOk, httpFail,
    totalMs, completed,
    lastMs: statsInt(raw.lastMs),
    lastStatus: statsInt(raw.lastStatus),
    lastError: String(raw.lastError || '').slice(0, 240),
    lastRequestOk: raw.lastRequestOk !== false,
    firstSeen: statsInt(raw.firstSeen, Number.MAX_SAFE_INTEGER),
    lastSeen,
    lastOkAt: statsInt(raw.lastOkAt, Number.MAX_SAFE_INTEGER),
    consecutiveFailures: statsInt(raw.consecutiveFailures),
    musicCandidate: raw.musicCandidate === true,
    autoReenabled: raw.autoReenabled === true,
    lastAutoReenabledAt: statsInt(raw.lastAutoReenabledAt, Number.MAX_SAFE_INTEGER),
    autoSkipped: statsInt(raw.autoSkipped),
    lateCompletions: statsInt(raw.lateCompletions),
    abandonedFailures: statsInt(raw.abandonedFailures),
    abandonedByPlatform: normalizeAbandonedByPlatform(raw.abandonedByPlatform),
    routes,
  };
}

function emptyTombstones() {
  return { sources: nullDict(), backends: nullDict() };
}

function normalizeTombstones(raw) {
  const out = emptyTombstones();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : null;
  if (sources) {
    for (const [source, at] of Object.entries(sources)) {
      if (!source || isForbiddenKey(source)) continue;
      const value = statsInt(at, Number.MAX_SAFE_INTEGER);
      if (value) out.sources[source] = value;
    }
  }
  const backends = raw.backends && typeof raw.backends === 'object' && !Array.isArray(raw.backends) ? raw.backends : null;
  if (backends) {
    for (const [source, table] of Object.entries(backends)) {
      if (!source || isForbiddenKey(source) || !table || typeof table !== 'object' || Array.isArray(table)) continue;
      const qs = nullDict();
      for (const [key, at] of Object.entries(table)) {
        if (!key || isForbiddenKey(key)) continue;
        const value = statsInt(at, Number.MAX_SAFE_INTEGER);
        if (value) qs[key] = value;
      }
      if (Object.keys(qs).length) out.backends[source] = qs;
    }
  }
  return out;
}

function mergeTombstones(left, right) {
  const out = emptyTombstones();
  const add = (raw) => {
    const t = normalizeTombstones(raw);
    for (const [source, at] of Object.entries(t.sources)) out.sources[source] = Math.max(Number(out.sources[source]) || 0, at);
    for (const [source, table] of Object.entries(t.backends)) {
      if (!out.backends[source]) out.backends[source] = nullDict();
      for (const [key, at] of Object.entries(table)) {
        out.backends[source][key] = Math.max(Number(out.backends[source][key]) || 0, at);
      }
    }
  };
  add(left);
  add(right);
  return out;
}

function emptyStatsState() {
  return { version: BACKEND_STATS_VERSION, updatedAt: 0, sources: nullDict(), tombstones: emptyTombstones() };
}

function normalizeStatsState(raw) {
  const state = emptyStatsState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  if (Number(raw.version) !== BACKEND_STATS_VERSION) return state;
  if (Number.isFinite(Number(raw.updatedAt))) state.updatedAt = Number(raw.updatedAt);
  state.tombstones = normalizeTombstones(raw.tombstones);
  const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : null;
  if (!sources) return state;
  for (const [source, table] of Object.entries(sources)) {
    if (!source || isForbiddenKey(source) || !table || typeof table !== 'object' || Array.isArray(table)) continue;
    const entries = [];
    for (const [key, snapshot] of Object.entries(table)) {
      if (!key || isForbiddenKey(key)) continue;
      const made = normalizeBackendSnapshot(snapshot);
      if (made) entries.push([key, made]);
    }
    entries.sort((a, b) => ((b[1].lastSeen || b[1].lastOkAt || 0) - (a[1].lastSeen || a[1].lastOkAt || 0)) || String(a[0]).localeCompare(String(b[0])));
    const out = nullDict();
    let kept = 0;
    for (const [key, snapshot] of entries) {
      if (kept >= MAX_BACKENDS_PER_SOURCE) break;
      out[key] = snapshot;
      kept++;
    }
    if (kept) state.sources[source] = out;
  }
  return state;
}

function mergeMaxNumber(a, b) {
  return Math.max(Number(a) || 0, Number(b) || 0);
}

function mergeMinPositive(a, b) {
  const left = Number(a) || 0;
  const right = Number(b) || 0;
  if (left > 0 && right > 0) return Math.min(left, right);
  return left || right;
}

function mergeRoutesForStats(left = {}, right = {}) {
  const out = nullDict();
  const platforms = new Set([...Object.keys(left || {}), ...Object.keys(right || {})]);
  for (const platform of platforms) {
    if (!platform || isForbiddenKey(platform)) continue;
    const leftTable = left && left[platform] && typeof left[platform] === 'object' ? left[platform] : {};
    const rightTable = right && right[platform] && typeof right[platform] === 'object' ? right[platform] : {};
    const qs = nullDict();
    const qualities = new Set([...Object.keys(leftTable), ...Object.keys(rightTable)]);
    for (const quality of qualities) {
      if (!quality || isForbiddenKey(quality)) continue;
      const a = leftTable[quality] || {};
      const b = rightTable[quality] || {};
      const stateTime = (cell) => Math.max(Number(cell.lastSuccessAt) || 0, Number(cell.autoSkipLastFailureAt) || 0, Number(cell.lastSeen) || 0);
      const stateSide = stateTime(b) >= stateTime(a) ? b : a;
      const cell = {
        calls: mergeMaxNumber(a.calls, b.calls),
        ok: mergeMaxNumber(a.ok, b.ok),
        fail: mergeMaxNumber(a.fail, b.fail),
        lastSeen: mergeMaxNumber(a.lastSeen, b.lastSeen),
        lastSuccessAt: mergeMaxNumber(a.lastSuccessAt, b.lastSuccessAt),
        lastResultOk: stateSide.lastResultOk !== false,
      };
      const autoSkipUntil = Number(stateSide.autoSkipUntil) || 0;
      const autoSkipStage = Number(stateSide.autoSkipStage) || 0;
      const autoSkipFailures = Number(stateSide.autoSkipFailures) || 0;
      const autoSkipLastFailureKind = normalizeAutoSkipFailureKind(stateSide.autoSkipLastFailureKind);
      const autoSkipLastFailureAt = Number(stateSide.autoSkipLastFailureAt) || 0;
      if (autoSkipUntil) cell.autoSkipUntil = autoSkipUntil;
      if (autoSkipStage) cell.autoSkipStage = autoSkipStage;
      if (autoSkipFailures) cell.autoSkipFailures = autoSkipFailures;
      if (autoSkipLastFailureKind) cell.autoSkipLastFailureKind = autoSkipLastFailureKind;
      if (autoSkipLastFailureAt) cell.autoSkipLastFailureAt = autoSkipLastFailureAt;
      qs[quality] = cell;
    }
    if (Object.keys(qs).length) out[platform] = qs;
  }
  return out;
}

function mergeBackendSnapshots(left, right) {
  const a = left || {};
  const b = right || {};
  const timeOf = (snap) => Math.max(Number(snap.lastSeen) || 0, Number(snap.lastOkAt) || 0);
  const newer = timeOf(b) >= timeOf(a) ? b : a;
  const abandonedByPlatform = normalizeAbandonedByPlatform(a.abandonedByPlatform);
  const rightAbandoned = normalizeAbandonedByPlatform(b.abandonedByPlatform);
  for (const [platform, count] of Object.entries(rightAbandoned)) {
    abandonedByPlatform[platform] = Math.max(Number(abandonedByPlatform[platform]) || 0, Number(count) || 0);
  }
  return {
    calls: mergeMaxNumber(a.calls, b.calls),
    ok: mergeMaxNumber(a.ok, b.ok),
    fail: mergeMaxNumber(a.fail, b.fail),
    timeouts: mergeMaxNumber(a.timeouts, b.timeouts),
    blocked: mergeMaxNumber(a.blocked, b.blocked),
    unattributed: mergeMaxNumber(a.unattributed, b.unattributed),
    httpOk: mergeMaxNumber(a.httpOk, b.httpOk),
    httpFail: mergeMaxNumber(a.httpFail, b.httpFail),
    totalMs: mergeMaxNumber(a.totalMs, b.totalMs),
    completed: mergeMaxNumber(a.completed, b.completed),
    lastMs: Number(newer.lastMs) || 0,
    lastStatus: Number(newer.lastStatus) || 0,
    lastError: String(newer.lastError || '').slice(0, 240),
    lastRequestOk: newer.lastRequestOk !== false,
    firstSeen: mergeMinPositive(a.firstSeen, b.firstSeen),
    lastSeen: mergeMaxNumber(a.lastSeen, b.lastSeen),
    lastOkAt: mergeMaxNumber(a.lastOkAt, b.lastOkAt),
    consecutiveFailures: timeOf(a) === timeOf(b)
      ? mergeMaxNumber(a.consecutiveFailures, b.consecutiveFailures)
      : (Number(newer.consecutiveFailures) || 0),
    musicCandidate: a.musicCandidate === true || b.musicCandidate === true,
    autoReenabled: newer.autoReenabled === true,
    lastAutoReenabledAt: mergeMaxNumber(a.lastAutoReenabledAt, b.lastAutoReenabledAt),
    autoSkipped: mergeMaxNumber(a.autoSkipped, b.autoSkipped),
    lateCompletions: mergeMaxNumber(a.lateCompletions, b.lateCompletions),
    abandonedFailures: mergeMaxNumber(a.abandonedFailures, b.abandonedFailures),
    abandonedByPlatform,
    routes: mergeRoutesForStats(a.routes, b.routes),
  };
}

/** 单调合并两份统计：保留双方新增 source/backend/route，计数取 max，状态字段按更新时间较新的一侧。 */
function mergeStatsStates(diskRaw, localRaw) {
  const disk = normalizeStatsState(diskRaw);
  const local = normalizeStatsState(localRaw);
  const out = emptyStatsState();
  out.updatedAt = Math.max(Number(disk.updatedAt) || 0, Number(local.updatedAt) || 0);
  const sourceNames = new Set([...Object.keys(disk.sources || {}), ...Object.keys(local.sources || {})]);
  for (const source of sourceNames) {
    if (!source || isForbiddenKey(source)) continue;
    const leftTable = disk.sources && disk.sources[source] ? disk.sources[source] : {};
    const rightTable = local.sources && local.sources[source] ? local.sources[source] : {};
    const keys = new Set([...Object.keys(leftTable), ...Object.keys(rightTable)]);
    const table = nullDict();
    for (const key of keys) {
      if (!key || isForbiddenKey(key)) continue;
      const left = leftTable[key] || null;
      const right = rightTable[key] || null;
      const merged = left && right ? mergeBackendSnapshots(left, right) : (right || left);
      if (!merged) continue;
      const normalized = normalizeBackendSnapshot(merged);
      if (normalized) table[key] = normalized;
    }
    if (Object.keys(table).length) out.sources[source] = table;
  }
  return normalizeStatsState(out);
}

const ADDITIVE_STATS_FIELDS = [
  'calls', 'ok', 'fail', 'timeouts', 'blocked', 'unattributed',
  'httpOk', 'httpFail', 'totalMs', 'completed', 'autoSkipped',
  'lateCompletions', 'abandonedFailures',
];

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

function cloneSnapshot(value) {
  if (!value || typeof value !== 'object') return null;
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
}

function snapshotActivity(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return 0;
  let max = Math.max(
    Number(snapshot.lastSeen) || 0,
    Number(snapshot.firstSeen) || 0,
    Number(snapshot.lastOkAt) || 0,
    Number(snapshot.lastAutoReenabledAt) || 0,
  );
  for (const table of Object.values(snapshot.routes || {})) {
    for (const cell of Object.values(table || {})) {
      if (!cell || typeof cell !== 'object') continue;
      max = Math.max(
        max,
        Number(cell.lastSeen) || 0,
        Number(cell.lastSuccessAt) || 0,
        Number(cell.autoSkipLastFailureAt) || 0,
      );
    }
  }
  return max;
}

function tombstoneAtFor(tombstones, source, key) {
  if (!tombstones) return 0;
  const sourceAt = Number(tombstones.sources && tombstones.sources[source]) || 0;
  const backendAt = Number(tombstones.backends && tombstones.backends[source] && tombstones.backends[source][key]) || 0;
  return Math.max(sourceAt, backendAt);
}

function isTombstoned(tombstones, source, key, snapshot) {
  const at = tombstoneAtFor(tombstones, source, key);
  if (!at) return false;
  return at >= snapshotActivity(snapshot);
}

function snapshotCountersDelta(localSnap, baseSnap) {
  const fields = {};
  let any = false;
  for (const field of ADDITIVE_STATS_FIELDS) {
    const delta = Math.max(0, (Number(localSnap && localSnap[field]) || 0) - (Number(baseSnap && baseSnap[field]) || 0));
    fields[field] = delta;
    if (delta > 0) any = true;
  }
  const abandonedByPlatform = nullDict();
  const localAbandoned = normalizeAbandonedByPlatform(localSnap && localSnap.abandonedByPlatform);
  const baseAbandoned = normalizeAbandonedByPlatform(baseSnap && baseSnap.abandonedByPlatform);
  for (const [platform, count] of Object.entries(localAbandoned)) {
    const delta = Math.max(0, count - (Number(baseAbandoned[platform]) || 0));
    if (delta > 0) { abandonedByPlatform[platform] = delta; any = true; }
  }
  const routes = nullDict();
  for (const [platform, table] of Object.entries((localSnap && localSnap.routes) || {})) {
    if (isForbiddenKey(platform) || !table || typeof table !== 'object') continue;
    const baseTable = baseSnap && baseSnap.routes && baseSnap.routes[platform] ? baseSnap.routes[platform] : {};
    for (const [quality, cell] of Object.entries(table)) {
      if (isForbiddenKey(quality) || !cell || typeof cell !== 'object') continue;
      const baseCell = baseTable[quality] || {};
      const dCalls = Math.max(0, (Number(cell.calls) || 0) - (Number(baseCell.calls) || 0));
      const dOk = Math.max(0, (Number(cell.ok) || 0) - (Number(baseCell.ok) || 0));
      const dFail = Math.max(0, (Number(cell.fail) || 0) - (Number(baseCell.fail) || 0));
      if (!dCalls && !dOk && !dFail) continue;
      if (!routes[platform]) routes[platform] = nullDict();
      routes[platform][quality] = { calls: dCalls, ok: dOk, fail: dFail };
      any = true;
    }
  }
  return { fields, abandonedByPlatform, routes, any };
}

function bumpLocalTombstoneActivity(snapshot, localSourceTombstoneAt, localBackendTombstoneAt) {
  const at = Math.max(Number(localSourceTombstoneAt) || 0, Number(localBackendTombstoneAt) || 0);
  if (!at || !snapshot) return;
  const bump = at + 1;
  if (snapshotActivity(snapshot) <= at) {
    snapshot.lastSeen = Math.max(Number(snapshot.lastSeen) || 0, bump);
    if ((Number(snapshot.calls) || 0) > 0 || (Number(snapshot.ok) || 0) > 0 || (Number(snapshot.fail) || 0) > 0) {
      if ((Number(snapshot.lastOkAt) || 0) > 0) snapshot.lastOkAt = Math.max(snapshot.lastOkAt, bump);
    }
    for (const table of Object.values(snapshot.routes || {})) {
      for (const cell of Object.values(table || {})) {
        if (!cell || typeof cell !== 'object') continue;
        if ((Number(cell.calls) || 0) > 0 || (Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0) {
          cell.lastSeen = Math.max(Number(cell.lastSeen) || 0, bump);
          if ((Number(cell.lastSuccessAt) || 0) > 0) cell.lastSuccessAt = Math.max(cell.lastSuccessAt, bump);
        }
      }
    }
  }
}

function applyLocalDeltaToDiskEntry(diskEntry, localSnap, delta) {
  if (diskEntry) {
    const merged = mergeBackendSnapshots(diskEntry, localSnap);
    for (const field of ADDITIVE_STATS_FIELDS) {
      merged[field] = (Number(diskEntry[field]) || 0) + (Number(delta.fields[field]) || 0);
    }
    const abandoned = nullDict();
    for (const [platform, count] of Object.entries(normalizeAbandonedByPlatform(diskEntry.abandonedByPlatform))) abandoned[platform] = count;
    for (const [platform, count] of Object.entries(delta.abandonedByPlatform)) {
      abandoned[platform] = (Number(abandoned[platform]) || 0) + (Number(count) || 0);
    }
    merged.abandonedByPlatform = abandoned;
    const routes = nullDict();
    const platforms = new Set([
      ...Object.keys(merged.routes || {}),
      ...Object.keys(diskEntry.routes || {}),
      ...Object.keys(localSnap.routes || {}),
    ]);
    for (const platform of platforms) {
      if (isForbiddenKey(platform)) continue;
      const qualities = new Set([
        ...Object.keys((merged.routes && merged.routes[platform]) || {}),
        ...Object.keys((diskEntry.routes && diskEntry.routes[platform]) || {}),
        ...Object.keys((localSnap.routes && localSnap.routes[platform]) || {}),
      ]);
      const qs = nullDict();
      for (const quality of qualities) {
        if (isForbiddenKey(quality)) continue;
        const baseCell = diskEntry.routes && diskEntry.routes[platform] ? diskEntry.routes[platform][quality] : null;
        const mergedCell = merged.routes && merged.routes[platform] ? merged.routes[platform][quality] : null;
        const dCell = delta.routes[platform] ? delta.routes[platform][quality] : null;
        if (!baseCell && !mergedCell && !dCell) continue;
        const cell = mergedCell ? { ...mergedCell } : {};
        cell.calls = (Number(baseCell && baseCell.calls) || 0) + (Number(dCell && dCell.calls) || 0);
        cell.ok = (Number(baseCell && baseCell.ok) || 0) + (Number(dCell && dCell.ok) || 0);
        cell.fail = (Number(baseCell && baseCell.fail) || 0) + (Number(dCell && dCell.fail) || 0);
        qs[quality] = cell;
      }
      if (Object.keys(qs).length) routes[platform] = qs;
    }
    merged.routes = routes;
    return normalizeBackendSnapshot(merged);
  }
  const out = cloneSnapshot(localSnap) || {};
  for (const field of ADDITIVE_STATS_FIELDS) out[field] = Number(delta.fields[field]) || 0;
  out.abandonedByPlatform = delta.abandonedByPlatform;
  const routes = nullDict();
  for (const [platform, table] of Object.entries(localSnap.routes || {})) {
    if (isForbiddenKey(platform) || !table || typeof table !== 'object') continue;
    const qs = nullDict();
    for (const [quality, cell] of Object.entries(table)) {
      if (isForbiddenKey(quality) || !cell || typeof cell !== 'object') continue;
      const dCell = delta.routes[platform] ? delta.routes[platform][quality] : null;
      if (!dCell) continue;
      const next = { ...cell, calls: dCell.calls || 0, ok: dCell.ok || 0, fail: dCell.fail || 0 };
      qs[quality] = next;
    }
    if (Object.keys(qs).length) routes[platform] = qs;
  }
  out.routes = routes;
  return normalizeBackendSnapshot(out);
}

/**
 * 跨源归纳去重：按归一化 backend key（host+path）聚合多个音源的后端记录。
 * 输入为 listAll()/listSourceBackends() 形状：[{ name, backends: [...] }]。
 */
export function summarizeSharedBackends(sourceList = []) {
  const grouped = new Map();
  const current = Date.now();
  const list = Array.isArray(sourceList) ? sourceList : [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.backends)) continue;
    const sourceName = String(item.name || '').trim();
    if (!sourceName) continue;
    for (const backend of item.backends) {
      if (!backend || typeof backend !== 'object') continue;
      const rawKey = String(backend.key || backend.backendKey || '').trim();
      if (!rawKey || isForbiddenKey(rawKey)) continue;
      const key = /^https?:\/\//i.test(rawKey) ? normalizeBackendKey('GET', rawKey) : rawKey;
      if (!key || isForbiddenKey(key)) continue;
      const { host, path } = splitBackendKey(key);
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { key, host, path, sources: [], calls: 0, ok: 0, fail: 0, routes: nullDict() };
        grouped.set(key, bucket);
      }
      const calls = Number(backend.calls) || 0;
      const ok = Number(backend.ok) || 0;
      const fail = Number(backend.fail) || 0;
      const enabled = backend.enabled !== false;
      const routes = backend.routes && typeof backend.routes === 'object' ? backend.routes : {};
      let lastSuccessAt = Number(backend.lastSuccessAt || backend.lastOkAt) || 0;
      const sourceRoutes = nullDict();
      for (const [platform, table] of Object.entries(routes)) {
        if (isForbiddenKey(platform) || !table || typeof table !== 'object') continue;
        const qs = nullDict();
        for (const [quality, cell] of Object.entries(table)) {
          if (isForbiddenKey(quality) || !cell || typeof cell !== 'object') continue;
          const cellCalls = Number(cell.calls) || 0;
          const cellOk = Number(cell.ok) || 0;
          const cellFail = Number(cell.fail) || 0;
          if (!cellCalls && !cellOk && !cellFail) continue;
          const cellSeen = Number(cell.lastSeen) || 0;
          const cellSuccess = Number(cell.lastSuccessAt) || 0;
          if (cellSuccess > lastSuccessAt) lastSuccessAt = cellSuccess;
          const cellUntil = Number(cell.autoSkipUntil) || 0;
          const cellStage = Number(cell.autoSkipStage) || 0;
          const cellFailures = Number(cell.autoSkipFailures) || 0;
          qs[quality] = {
            calls: cellCalls, ok: cellOk, fail: cellFail,
            lastSeen: cellSeen, lastSuccessAt: cellSuccess,
            lastResultOk: cell.lastResultOk !== false,
            autoSkipUntil: cellUntil,
            autoSkipping: Boolean(cellUntil > current),
            softQuarantined: Boolean(cellUntil > current),
            autoSkipStage: cellStage,
            autoSkipFailures: cellFailures,
            ...(cellOk > 0 ? { success: true } : {}),
          };
          if (!bucket.routes[platform]) bucket.routes[platform] = nullDict();
          const target = bucket.routes[platform];
          if (!target[quality]) {
            target[quality] = {
              calls: 0, ok: 0, fail: 0, lastSeen: 0, lastSuccessAt: 0, success: false,
              autoSkipUntil: 0, autoSkipStage: 0, autoSkipFailures: 0,
            };
          }
          const mergedCell = target[quality];
          mergedCell.calls += cellCalls;
          mergedCell.ok += cellOk;
          mergedCell.fail += cellFail;
          if (cellSeen > mergedCell.lastSeen) mergedCell.lastSeen = cellSeen;
          if (cellSuccess > mergedCell.lastSuccessAt) mergedCell.lastSuccessAt = cellSuccess;
          if (cellUntil > (Number(mergedCell.autoSkipUntil) || 0)) mergedCell.autoSkipUntil = cellUntil;
          if (cellStage > (Number(mergedCell.autoSkipStage) || 0)) mergedCell.autoSkipStage = cellStage;
          if (cellFailures > (Number(mergedCell.autoSkipFailures) || 0)) mergedCell.autoSkipFailures = cellFailures;
          mergedCell.softQuarantined = Boolean((Number(mergedCell.autoSkipUntil) || 0) > current);
          if (cellOk > 0) mergedCell.success = true;
        }
        if (Object.keys(qs).length) sourceRoutes[platform] = qs;
      }
      const autoSkipping = backend.autoSkipping === true || Number(backend.autoSkipUntil) > current;
      const coolingDown = backend.coolingDown === true || Number(backend.cooldownUntil) > current;
      const sourceEntry = {
        name: sourceName,
        enabled,
        policy: backend.policy ? { ...backend.policy } : undefined,
        calls, ok, fail,
        lastStatus: Number(backend.lastStatus) || 0,
        lastError: String(backend.lastError || ''),
        lastSeen: Number(backend.lastSeen) || 0,
        lastSuccessAt,
        historical: backend.historical === true,
        autoSkip: backend.autoSkip !== false,
        autoSkipping,
        softQuarantined: autoSkipping,
        autoSkipUntil: autoSkipping ? Number(backend.autoSkipUntil) || 0 : 0,
        autoSkipStage: Number(backend.autoSkipStage) || 0,
        autoSkipFailures: Number(backend.autoSkipFailures) || 0,
        autoSkipLastFailureKind: String(backend.autoSkipLastFailureKind || ''),
        autoSkipLastFailureAt: Number(backend.autoSkipLastFailureAt) || 0,
        coolingDown,
        routes: sourceRoutes,
      };
      const existing = bucket.sources.find((s) => s.name === sourceName);
      if (existing) {
        existing.calls += calls;
        existing.ok += ok;
        existing.fail += fail;
        existing.enabled = existing.enabled || enabled;
        existing.lastSeen = Math.max(existing.lastSeen, sourceEntry.lastSeen);
        existing.lastSuccessAt = Math.max(existing.lastSuccessAt, lastSuccessAt);
        existing.historical = existing.historical && sourceEntry.historical;
        existing.autoSkipping = existing.autoSkipping || autoSkipping;
        existing.softQuarantined = existing.autoSkipping;
        existing.autoSkipUntil = Math.max(Number(existing.autoSkipUntil) || 0, sourceEntry.autoSkipUntil || 0);
        existing.autoSkipStage = Math.max(Number(existing.autoSkipStage) || 0, sourceEntry.autoSkipStage || 0);
        existing.autoSkipFailures = Math.max(Number(existing.autoSkipFailures) || 0, sourceEntry.autoSkipFailures || 0);
        existing.coolingDown = existing.coolingDown || coolingDown;
        existing.autoSkip = existing.autoSkip && sourceEntry.autoSkip;
        for (const [platform, table] of Object.entries(sourceRoutes)) {
          if (!existing.routes[platform]) existing.routes[platform] = nullDict();
          for (const [quality, cell] of Object.entries(table)) {
            const dst = existing.routes[platform][quality] || (existing.routes[platform][quality] = { calls: 0, ok: 0, fail: 0, lastSeen: 0, lastSuccessAt: 0, lastResultOk: true, success: false });
            dst.calls += cell.calls; dst.ok += cell.ok; dst.fail += cell.fail;
            dst.lastSeen = Math.max(dst.lastSeen, cell.lastSeen);
            dst.lastSuccessAt = Math.max(dst.lastSuccessAt, cell.lastSuccessAt);
            dst.lastResultOk = dst.lastResultOk && cell.lastResultOk !== false;
            if (cell.success || cell.ok > 0) dst.success = true;
          }
        }
      } else {
        bucket.sources.push(sourceEntry);
      }
      bucket.calls += calls;
      bucket.ok += ok;
      bucket.fail += fail;
    }
  }
  const out = [];
  for (const bucket of grouped.values()) {
    const sources = bucket.sources;
    const enabledCount = sources.filter((s) => s.enabled).length;
    const enabledEverywhere = enabledCount === sources.length;
    const disabledEverywhere = enabledCount === 0;
    const mixed = !enabledEverywhere && !disabledEverywhere;
    const routeCoverage = Object.values(bucket.routes).reduce((sum, table) => {
      return sum + Object.values(table || {}).filter((cell) => cell && (Number(cell.ok) || 0) > 0).length;
    }, 0);
    out.push({
      key: bucket.key,
      host: bucket.host,
      path: bucket.path,
      sources,
      sourceCount: sources.length,
      shared: sources.length > 1,
      calls: bucket.calls,
      ok: bucket.ok,
      fail: bucket.fail,
      routes: bucket.routes,
      hasSuccess: bucket.ok > 0,
      routeCoverage,
      enabledEverywhere,
      disabledEverywhere,
      mixed,
      autoSkipDisabled: sources.some((s) => s.autoSkip === false),
      autoSkipping: sources.some((s) => s.autoSkipping),
      softQuarantined: sources.some((s) => s.autoSkipping),
      autoSkipUntil: Math.max(0, ...sources.map((s) => Number(s.autoSkipUntil) || 0)),
      autoSkipStage: Math.max(0, ...sources.map((s) => Number(s.autoSkipStage) || 0)),
      autoSkipFailures: Math.max(0, ...sources.map((s) => Number(s.autoSkipFailures) || 0)),
      coolingDown: sources.some((s) => s.coolingDown),
      historicalOnly: sources.length > 0 && sources.every((s) => s.historical),
      historical: sources.some((s) => s.historical),
    });
  }
  out.sort((a, b) => {
    const sa = a.ok > 0 ? 1 : 0;
    const sb = b.ok > 0 ? 1 : 0;
    if (sb !== sa) return sb - sa;
    if (b.sourceCount !== a.sourceCount) return b.sourceCount - a.sourceCount;
    if (b.ok !== a.ok) return b.ok - a.ok;
    if (b.routeCoverage !== a.routeCoverage) return b.routeCoverage - a.routeCoverage;
    if (b.calls !== a.calls) return b.calls - a.calls;
    return String(a.key).localeCompare(String(b.key));
  });
  return out;
}

function basePolicy() {
  return { ...DEFAULT_POLICY };
}

/** 合并并约束策略字段。patch 支持 priority/tier/preferred/enabled/阈值/冷却/超时/并发/间隔。 */
export function normalizePolicy(patch, base = DEFAULT_POLICY) {
  const safeBase = base && typeof base === 'object' ? base : DEFAULT_POLICY;
  const raw = patch && typeof patch === 'object' ? patch : {};
  const merged = { ...DEFAULT_POLICY, ...safeBase, ...raw };
  let priority;
  if (Number.isFinite(Number(raw.priority))) priority = Number(raw.priority);
  else if (Number.isFinite(Number(raw.tier))) priority = Number(raw.tier);
  else priority = Number.isFinite(Number(safeBase.priority)) ? Number(safeBase.priority) : 0;
  return {
    enabled: merged.enabled === false ? false : true,
    priority: Number.isFinite(priority) ? priority : 0,
    preferred: merged.preferred === true,
    tier: clampInt(merged.tier, -1e6, 1e6, 0),
    failureThreshold: clampInt(merged.failureThreshold, 1, 1000, DEFAULT_POLICY.failureThreshold),
    cooldownMs: clampInt(merged.cooldownMs, 0, 24 * 60 * 60 * 1000, DEFAULT_POLICY.cooldownMs),
    timeoutMs: clampInt(merged.timeoutMs, 0, 10 * 60 * 1000, 0),
    maxConcurrent: clampInt(merged.maxConcurrent, 0, 64, 0),
    minIntervalMs: clampInt(merged.minIntervalMs, 0, 60 * 1000, 0),
    autoSkip: merged.autoSkip === false ? false : true,
    autoSkipTtlMs: clampInt(merged.autoSkipTtlMs, 0, 24 * 60 * 60 * 1000, DEFAULT_POLICY.autoSkipTtlMs),
  };
}

function emptyRuntime() {
  return {
    calls: 0,
    ok: 0,
    fail: 0,
    timeouts: 0,
    blocked: 0,
    unattributed: 0,
    httpOk: 0,
    httpFail: 0,
    cooldownUntil: 0,
    cooldownCount: 0,
    halfOpenInFlight: false,
    autoSkipped: 0,
    lateCompletions: 0,
    abandonedFailures: 0,
    abandonedByPlatform: nullDict(),
    totalMs: 0,
    completed: 0,
    avgMs: 0,
    lastMs: 0,
    lastStatus: 0,
    lastError: '',
    lastRequestOk: true,
    lastOkAt: 0,
    musicCandidate: false,
    disabledProbeInFlight: false,
    lastAutoReenabledAt: 0,
    autoReenabled: false,
    firstSeen: 0,
    lastSeen: 0,
    restored: false,
    liveCalls: 0,
    lastPolicy: basePolicy(),
    consecutiveFailures: 0,
    routes: nullDict(),
    inFlight: 0,
    lastStartAt: 0,
    queue: [],
    timer: null,
  };
}

function emptySourceRuntime() {
  return {
    backends: new Map(),
    traces: [],
    activeTraces: [],
  };
}

function emptyPolicyState() {
  return { version: BACKENDS_VERSION, sources: nullDict() };
}

function normalizePolicyState(raw) {
  const state = emptyPolicyState();
  if (!raw || typeof raw !== 'object') return state;
  const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : null;
  if (!sources) return state;
  for (const [source, table] of Object.entries(sources)) {
    if (!source || isForbiddenKey(source) || !table || typeof table !== 'object' || Array.isArray(table)) continue;
    const out = nullDict();
    for (const [key, policy] of Object.entries(table)) {
      if (!key || isForbiddenKey(key) || !policy || typeof policy !== 'object' || Array.isArray(policy)) continue;
      const normalized = normalizePolicy(policy);
      if (Number.isFinite(Number(policy.updatedAt))) normalized.updatedAt = Number(policy.updatedAt);
      out[key] = normalized;
    }
    if (Object.keys(out).length) state.sources[source] = out;
  }
  return state;
}

function ensureRoute(runtime, platform, quality) {
  if (!platform) return null;
  if (!runtime.routes || typeof runtime.routes !== 'object') runtime.routes = nullDict();
  const rawP = String(platform);
  const p = isForbiddenKey(rawP) ? 'other' : rawP;
  const rawQ = String(quality || '') || 'default';
  const q = isForbiddenKey(rawQ) ? 'other' : rawQ;
  let table = hasOwn(runtime.routes, p) ? runtime.routes[p] : null;
  if (!table) {
    if (Object.keys(runtime.routes).length >= MAX_ROUTE_PLATFORMS) {
      table = hasOwn(runtime.routes, 'other') ? runtime.routes.other : (runtime.routes.other = nullDict());
    } else {
      table = nullDict();
      runtime.routes[p] = table;
    }
  }
  let qKey = q;
  if (!hasOwn(table, qKey) && Object.keys(table).length >= MAX_ROUTE_QUALITIES) qKey = 'other';
  if (!hasOwn(table, qKey)) {
    table[qKey] = {
      calls: 0, ok: 0, fail: 0, lastSeen: 0, lastSuccessAt: 0,
      lastResultOk: true,
      autoSkipUntil: 0, autoSkipProbeActive: false, autoSkipBypass: false,
      autoSkipStage: 0, autoSkipFailures: 0, autoSkipLastFailureKind: '', autoSkipLastFailureAt: 0,
    };
  }
  return table[qKey];
}

function routeAttemptedBackend(b, platform) {
  if (!b || !b.routes || typeof b.routes !== 'object') return false;
  // 仅统计真实音乐候选后端；从未参与音乐/直链产出的辅助/令牌接口不计入动态多后端与 autoSkip 判定
  if (b.musicCandidate !== true) return false;
  const tables = platform ? (hasOwn(b.routes, platform) ? [b.routes[platform]] : []) : Object.values(b.routes);
  for (const table of tables) {
    if (!table || typeof table !== 'object') continue;
    for (const cell of Object.values(table)) {
      if (cell && ((Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0)) return true;
    }
  }
  return false;
}

function observedRuntimeBackendCount(rt, platform = '') {
  if (!rt || !rt.backends) return 0;
  let count = 0;
  for (const b of rt.backends.values()) {
    if (routeAttemptedBackend(b, platform || '')) count++;
  }
  return count;
}
/** 仅对确认的音乐候选失败写入/升级路由软隔离；辅助接口、单后端源、限流/超时/abort/无音频不升级 */
function maybeSoftIsolateFailure(rt, b, cell, policy, platform, kind, current) {
  if (!rt || !b || !cell || !isConfirmedAutoSkipFailureKind(kind)) return false;
  if (!platform || b.musicCandidate !== true) return false;
  const pol = policy || basePolicy();
  if (pol.autoSkip === false || !(Number(pol.autoSkipTtlMs) > 0)) return false;
  if (observedRuntimeBackendCount(rt, platform) < 2) return false;
  if ((Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) < 1) return false;
  if ((Number(cell.autoSkipUntil) || 0) > current) return false; // 窗口内不重复升级
  const prevStage = Math.max(0, Math.min(3, Number(cell.autoSkipStage) || 0));
  const nextStage = Math.min(3, Math.max(1, prevStage + 1));
  const ttl = autoSkipTtlForStage(nextStage, pol);
  if (ttl <= 0) return false;
  cell.autoSkipStage = nextStage;
  cell.autoSkipFailures = (Number(cell.autoSkipFailures) || 0) + 1;
  cell.autoSkipUntil = current + ttl;
  cell.autoSkipProbeActive = false;
  cell.autoSkipBypass = false;
  cell.autoSkipLastFailureKind = kind;
  cell.autoSkipLastFailureAt = current;
  return true;
}

function resetCellAutoSkip(cell) {
  if (!cell || typeof cell !== 'object') return;
  cell.autoSkipUntil = 0;
  cell.autoSkipProbeActive = false;
  cell.autoSkipBypass = false;
  cell.autoSkipStage = 0;
  cell.autoSkipFailures = 0;
  cell.autoSkipLastFailureKind = '';
  cell.autoSkipLastFailureAt = 0;
}
function clearAutoSkip(runtime) {
  if (!runtime || !runtime.routes) return;
  for (const table of Object.values(runtime.routes)) {
    for (const cell of Object.values(table || {})) {
      if (!cell || typeof cell !== 'object') continue;
      resetCellAutoSkip(cell);
      cell.autoSkipBypass = (Number(cell.fail) || 0) >= 1 && (Number(cell.ok) || 0) === 0 && cell.lastResultOk !== true;
    }
  }
}

function cloneRoutes(routes, current = Date.now()) {
  const out = nullDict();
  for (const [platform, table] of Object.entries(routes || {})) {
    if (isForbiddenKey(platform) || !table || typeof table !== 'object') continue;
    const qs = nullDict();
    for (const [quality, cell] of Object.entries(table)) {
      if (isForbiddenKey(quality) || !cell || typeof cell !== 'object') continue;
      const until = Number(cell.autoSkipUntil) || 0;
      qs[quality] = {
        calls: cell.calls || 0,
        ok: cell.ok || 0,
        fail: cell.fail || 0,
        lastSeen: cell.lastSeen || 0,
        lastSuccessAt: cell.lastSuccessAt || 0,
        lastResultOk: cell.lastResultOk !== false,
        autoSkipUntil: until,
        autoSkipping: Boolean(until > current),
        softQuarantined: Boolean(until > current),
        autoSkipStage: Number(cell.autoSkipStage) || 0,
        autoSkipFailures: Number(cell.autoSkipFailures) || 0,
        autoSkipLastFailureKind: String(cell.autoSkipLastFailureKind || ''),
        autoSkipLastFailureAt: Number(cell.autoSkipLastFailureAt) || 0,
        autoSkipProbeActive: cell.autoSkipProbeActive === true,
      };
    }
    out[platform] = qs;
  }
  return out;
}

function httpTimeoutError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || err);
  return name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out|timeout|aborted/i.test(msg);
}
function classifyHttpFailure({ status = 0, err = null, timedOut = false, prefetch = false, disabledProbe = false } = {}) {
  if (disabledProbe) return 'disabled_probe';
  if (prefetch) return 'prefetch';
  if (Number(status) === 429) return 'rate_limit';
  const name = err && err.name ? String(err.name) : '';
  const msg = err ? safeErrorMessage(err) : '';
  if (name === 'TimeoutError' || /timed?\s*out|timeout|超时/i.test(msg)) return 'timeout';
  if (timedOut && name !== 'AbortError') return 'timeout';
  if (name === 'AbortError' || /abort|cancel|取消|中止/i.test(msg)) return 'abort';
  if (err) return 'http';
  if (Number(status) === 0) return 'http';
  return 'http';
}

function safeErrorMessage(err) {
  if (!err) return '';
  if (typeof err === 'string') return err.slice(0, 240);
  const msg = err && err.message ? String(err.message) : String(err);
  return msg.slice(0, 240);
}

function fastFailError(message, code, backendKey) {
  const err = new Error(message);
  err.code = code;
  if (backendKey) err.backendKey = backendKey;
  return err;
}

function makeResp(statusCode) {
  return { statusCode, headers: {}, body: '' };
}

/**
 * 创建后端管理器。files/store 是惰性 getter（由 luoxue.js 注入宿主文件 / storage）。
 */
export function createBackendManager({ files = () => null, store = null, now = () => Date.now(), persistDebounceMs = STATS_DEBOUNCE_MS } = {}) {
  const runtimes = new Map();
  let policyCache = null;
  let policyCacheRaw = undefined;
  let traceSeq = 0;
  const traceStack = [];
  const sourceAllowlists = new Map();
  let allowSeq = 0;
  let statsHydrated = false;
  let persistTimer = null;
  let statsDirty = false;
  const statsBaseline = new Map();
  const localSourceTombstones = new Map();
  const localBackendTombstones = new Map();
  const statsKey = (source, key) => String(source || '') + '\u0000' + String(key || '');
  const clearBaselineForBackend = (source, key) => { statsBaseline.delete(statsKey(source, key)); };
  const clearBaselineForSource = (source) => {
    const prefix = String(source || '') + '\u0000';
    for (const key of [...statsBaseline.keys()]) {
      if (key.startsWith(prefix)) statsBaseline.delete(key);
    }
    localBackendTombstones.delete(String(source || ''));
  };
  const statsDelay = Number.isFinite(Number(persistDebounceMs)) ? Math.max(0, Number(persistDebounceMs)) : STATS_DEBOUNCE_MS;

  function filesApi() {
    try {
      const api = typeof files === 'function' ? files() : files;
      return api && typeof api.readText === 'function' && typeof api.write === 'function' ? api : null;
    } catch (_) {
      return null;
    }
  }

  function readPolicies() {
    const fp = filesApi();
    if (fp) {
      let raw = undefined;
      try { raw = fp.readText(BACKENDS_FILE); } catch (_) { raw = undefined; }
      if (raw === policyCacheRaw && policyCache) return policyCache;
      let parsed = null;
      try { parsed = raw ? JSON.parse(String(raw)) : null; } catch (_) { parsed = null; }
      policyCache = normalizePolicyState(parsed);
      policyCacheRaw = raw;
      return policyCache;
    }
    if (store && typeof store.get === 'function') {
      let raw;
      try { raw = store.get('backends'); } catch (_) { raw = null; }
      const marker = raw ? 'store:' + JSON.stringify(raw) : 'store:null';
      if (marker === policyCacheRaw && policyCache) return policyCache;
      policyCache = normalizePolicyState(raw);
      policyCacheRaw = marker;
      return policyCache;
    }
    policyCache = policyCache || emptyPolicyState();
    policyCacheRaw = 'memory';
    return policyCache;
  }

  function writePolicies(state) {
    const normalized = normalizePolicyState(state);
    const text = JSON.stringify(normalized, null, 2);
    const fp = filesApi();
    if (fp) {
      fp.write(BACKENDS_FILE, text);
      policyCache = normalized;
      policyCacheRaw = text;
      return;
    }
    if (store && typeof store.set === 'function') {
      store.set('backends', normalized);
      policyCache = normalized;
      policyCacheRaw = 'store:' + JSON.stringify(normalized);
      return;
    }
    policyCache = normalized;
    policyCacheRaw = null;
  }

  function readStatsFile() {
    const fp = filesApi();
    if (fp) {
      let raw = undefined;
      try { raw = fp.readText(BACKEND_STATS_FILE); } catch (_) { raw = undefined; }
      if (!raw) return emptyStatsState();
      try { return normalizeStatsState(JSON.parse(String(raw))); } catch (_) { return emptyStatsState(); }
    }
    if (store && typeof store.get === 'function') {
      let raw = null;
      try { raw = store.get('backendStats'); } catch (_) { raw = null; }
      return normalizeStatsState(raw);
    }
    return emptyStatsState();
  }

  function applySnapshotToRuntime(b, snapshot) {
    b.calls = snapshot.calls;
    b.ok = snapshot.ok;
    b.fail = snapshot.fail;
    b.timeouts = snapshot.timeouts;
    b.blocked = snapshot.blocked;
    b.unattributed = snapshot.unattributed;
    b.httpOk = snapshot.httpOk;
    b.httpFail = snapshot.httpFail;
    b.totalMs = snapshot.totalMs;
    b.completed = snapshot.completed;
    b.avgMs = snapshot.completed ? Math.round((snapshot.totalMs / snapshot.completed) * 10) / 10 : 0;
    b.lastMs = snapshot.lastMs;
    b.lastStatus = snapshot.lastStatus;
    b.lastError = snapshot.lastError;
    b.lastRequestOk = snapshot.lastRequestOk;
    b.firstSeen = snapshot.firstSeen;
    b.lastSeen = snapshot.lastSeen;
    b.lastOkAt = snapshot.lastOkAt;
    b.consecutiveFailures = snapshot.consecutiveFailures;
    b.musicCandidate = snapshot.musicCandidate;
    b.autoReenabled = snapshot.autoReenabled;
    b.lastAutoReenabledAt = snapshot.lastAutoReenabledAt;
    b.autoSkipped = snapshot.autoSkipped;
    b.lateCompletions = snapshot.lateCompletions;
    b.abandonedFailures = snapshot.abandonedFailures;
    b.abandonedByPlatform = normalizeAbandonedByPlatform(snapshot.abandonedByPlatform);
    const routes = nullDict();
    for (const [platform, table] of Object.entries(snapshot.routes || {})) {
      if (isForbiddenKey(platform)) continue;
      const qs = nullDict();
      for (const [quality, cell] of Object.entries(table || {})) {
        if (isForbiddenKey(quality)) continue;
        qs[quality] = {
          calls: cell.calls || 0,
          ok: cell.ok || 0,
          fail: cell.fail || 0,
          lastSeen: cell.lastSeen || 0,
          lastSuccessAt: cell.lastSuccessAt || 0,
          lastResultOk: cell.lastResultOk !== false,
          autoSkipUntil: Number(cell.autoSkipUntil) || 0,
          autoSkipProbeActive: false,
          autoSkipBypass: false,
          autoSkipStage: Number(cell.autoSkipStage) || 0,
          autoSkipFailures: Number(cell.autoSkipFailures) || 0,
          autoSkipLastFailureKind: String(cell.autoSkipLastFailureKind || ''),
          autoSkipLastFailureAt: Number(cell.autoSkipLastFailureAt) || 0,
        };
      }
      if (Object.keys(qs).length) routes[platform] = qs;
    }
    b.routes = routes;
  }

  function ensureHydrated() {
    if (statsHydrated) return;
    statsHydrated = true;
    const state = readStatsFile();
    for (const [source, table] of Object.entries(state.sources || {})) {
      if (isForbiddenKey(source)) continue;
      let rt = runtimes.get(source);
      if (!rt) {
        rt = emptySourceRuntime();
        runtimes.set(source, rt);
      }
      for (const [key, snapshot] of Object.entries(table || {})) {
        if (isForbiddenKey(key) || rt.backends.has(key)) continue;
        if (isTombstoned(state.tombstones, source, key, snapshot)) continue;
        const b = emptyRuntime();
        b.key = key;
        b.restored = true;
        b.liveCalls = 0;
        applySnapshotToRuntime(b, snapshot);
        rt.backends.set(key, b);
        statsBaseline.set(statsKey(source, key), cloneSnapshot(snapshotBackend(b)));
      }
    }
  }

  function shouldPersistBackend(b) {
    if (!b) return false;
    if ((Number(b.calls) || 0) > 0 || (Number(b.ok) || 0) > 0 || (Number(b.fail) || 0) > 0
      || (Number(b.httpOk) || 0) > 0 || (Number(b.httpFail) || 0) > 0
      || (Number(b.timeouts) || 0) > 0 || (Number(b.blocked) || 0) > 0
      || (Number(b.unattributed) || 0) > 0 || (Number(b.lastSeen) || 0) > 0) return true;
    for (const table of Object.values(b.routes || {})) {
      for (const cell of Object.values(table || {})) {
        if (!cell || typeof cell !== 'object') continue;
        if ((Number(cell.calls) || 0) > 0 || (Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0
          || (Number(cell.autoSkipUntil) || 0) > 0 || (Number(cell.autoSkipStage) || 0) > 0
          || (Number(cell.autoSkipFailures) || 0) > 0) return true;
      }
    }
    return false;
  }

  function snapshotBackend(b) {
    const routes = nullDict();
    for (const [platform, table] of Object.entries(b.routes || {})) {
      if (isForbiddenKey(platform) || !table || typeof table !== 'object') continue;
      const qs = nullDict();
      for (const [quality, cell] of Object.entries(table)) {
        if (isForbiddenKey(quality) || !cell || typeof cell !== 'object') continue;
        const calls = Number(cell.calls) || 0;
        const ok = Number(cell.ok) || 0;
        const fail = Number(cell.fail) || 0;
        const autoSkipUntil = Number(cell.autoSkipUntil) || 0;
        const autoSkipStage = Number(cell.autoSkipStage) || 0;
        const autoSkipFailures = Number(cell.autoSkipFailures) || 0;
        if (!calls && !ok && !fail && !autoSkipUntil && !autoSkipStage && !autoSkipFailures) continue;
        const outCell = {
          calls, ok, fail,
          lastSeen: Number(cell.lastSeen) || 0,
          lastSuccessAt: Number(cell.lastSuccessAt) || 0,
          lastResultOk: cell.lastResultOk !== false,
        };
        if (autoSkipUntil) outCell.autoSkipUntil = autoSkipUntil;
        if (autoSkipStage) outCell.autoSkipStage = autoSkipStage;
        if (autoSkipFailures) outCell.autoSkipFailures = autoSkipFailures;
        const lastFailureKind = normalizeAutoSkipFailureKind(cell.autoSkipLastFailureKind);
        if (lastFailureKind) outCell.autoSkipLastFailureKind = lastFailureKind;
        const lastFailureAt = Number(cell.autoSkipLastFailureAt) || 0;
        if (lastFailureAt) outCell.autoSkipLastFailureAt = lastFailureAt;
        qs[quality] = outCell;
      }
      if (Object.keys(qs).length) routes[platform] = qs;
    }
    return {
      calls: Number(b.calls) || 0,
      ok: Number(b.ok) || 0,
      fail: Number(b.fail) || 0,
      timeouts: Number(b.timeouts) || 0,
      blocked: Number(b.blocked) || 0,
      unattributed: Number(b.unattributed) || 0,
      httpOk: Number(b.httpOk) || 0,
      httpFail: Number(b.httpFail) || 0,
      totalMs: Number(b.totalMs) || 0,
      completed: Number(b.completed) || 0,
      lastMs: Number(b.lastMs) || 0,
      lastStatus: Number(b.lastStatus) || 0,
      lastError: String(b.lastError || '').slice(0, 240),
      lastRequestOk: b.lastRequestOk !== false,
      firstSeen: Number(b.firstSeen) || 0,
      lastSeen: Number(b.lastSeen) || 0,
      lastOkAt: Number(b.lastOkAt) || 0,
      consecutiveFailures: Number(b.consecutiveFailures) || 0,
      musicCandidate: b.musicCandidate === true,
      autoReenabled: b.autoReenabled === true,
      lastAutoReenabledAt: Number(b.lastAutoReenabledAt) || 0,
      autoSkipped: Number(b.autoSkipped) || 0,
      lateCompletions: Number(b.lateCompletions) || 0,
      abandonedFailures: Number(b.abandonedFailures) || 0,
      abandonedByPlatform: normalizeAbandonedByPlatform(b.abandonedByPlatform),
      routes,
    };
  }

  function collectStatsState() {
    const sources = nullDict();
    for (const [source, rt] of runtimes.entries()) {
      if (!source || isForbiddenKey(source) || !rt || !rt.backends) continue;
      const entries = [];
      for (const [key, b] of rt.backends.entries()) {
        if (!key || isForbiddenKey(key) || !shouldPersistBackend(b)) continue;
        entries.push([key, snapshotBackend(b)]);
      }
      entries.sort((a, b) => ((b[1].lastSeen || b[1].lastOkAt || 0) - (a[1].lastSeen || a[1].lastOkAt || 0)) || String(a[0]).localeCompare(String(b[0])));
      const table = nullDict();
      let kept = 0;
      for (const [key, snapshot] of entries) {
        if (kept >= MAX_BACKENDS_PER_SOURCE) break;
        table[key] = snapshot;
        kept++;
      }
      if (kept) sources[source] = table;
    }
    return normalizeStatsState({ version: BACKEND_STATS_VERSION, updatedAt: now(), sources });
  }

  function writeStatsPayload(state) {
    const fp = filesApi();
    const text = JSON.stringify(state, null, 2);
    if (fp) {
      // 优先 tmp+rename 原子替换；宿主 files 若无 rename 则沿用其内部原子 write。
      const rename = typeof fp.rename === 'function' ? fp.rename : (typeof fp.move === 'function' ? fp.move : null);
      if (rename) {
        const tmp = BACKEND_STATS_FILE + '.tmp';
        fp.write(tmp, text);
        rename.call(fp, tmp, BACKEND_STATS_FILE);
      } else {
        fp.write(BACKEND_STATS_FILE, text);
      }
      return;
    }
    if (store && typeof store.set === 'function') {
      store.set('backendStats', state);
      return;
    }
    throw new Error('stats storage unavailable');
  }

  function armStatsRetry() {
    if (persistTimer) return;
    const retryDelay = Math.max(1000, statsDelay);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeStatsNow();
    }, retryDelay);
    if (persistTimer && typeof persistTimer.unref === 'function') persistTimer.unref();
  }

  function writeStatsNow(options = {}) {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const nowAt = now();
    const disk = readStatsFile();
    const tombstones = mergeTombstones(disk.tombstones, null);
    // 合并本 manager 尚未成功落盘的墓碑（写失败重试也保留删除语义，不被旧统计复活）。
    for (const [source, at] of localSourceTombstones.entries()) {
      if (!source || isForbiddenKey(source)) continue;
      tombstones.sources[source] = Math.max(Number(tombstones.sources[source]) || 0, Number(at) || 0);
    }
    for (const [source, table] of localBackendTombstones.entries()) {
      if (!source || isForbiddenKey(source) || !table) continue;
      if (!tombstones.backends[source]) tombstones.backends[source] = nullDict();
      for (const [key, at] of table.entries()) {
        if (!key || isForbiddenKey(key)) continue;
        tombstones.backends[source][key] = Math.max(Number(tombstones.backends[source][key]) || 0, Number(at) || 0);
      }
    }
    const deleteSource = options && typeof options.deleteSource === 'string' ? options.deleteSource.trim() : '';
    const deleteBackend = options && options.deleteBackend && typeof options.deleteBackend === 'object' ? options.deleteBackend : null;
    const replaceAll = Boolean(options && options.replaceAll);

    const localEntries = [];
    for (const [source, rt] of runtimes.entries()) {
      if (!source || isForbiddenKey(source) || !rt || !rt.backends) continue;
      for (const [key, b] of rt.backends.entries()) {
        if (!key || isForbiddenKey(key) || !shouldPersistBackend(b)) continue;
        const rawSnap = snapshotBackend(b);
        const snap = cloneSnapshot(rawSnap);
        const localBackendAt = localBackendTombstones.get(source) ? localBackendTombstones.get(source).get(key) : 0;
        bumpLocalTombstoneActivity(snap, localSourceTombstones.get(source), localBackendAt);
        const base = statsBaseline.get(statsKey(source, key)) || null;
        const changed = !base || stableStringify(rawSnap) !== stableStringify(base);
        localEntries.push({ source, key, snap, rawSnap, base, changed });
      }
    }
    const maxActivityFor = (source, key) => {
      let max = 0;
      const diskTable = disk.sources && disk.sources[source];
      if (diskTable) {
        if (key) {
          if (diskTable[key]) max = Math.max(max, snapshotActivity(diskTable[key]));
        } else {
          for (const snap of Object.values(diskTable)) max = Math.max(max, snapshotActivity(snap));
        }
      }
      for (const entry of localEntries) {
        if (entry.source !== source) continue;
        if (key && entry.key !== key) continue;
        max = Math.max(max, snapshotActivity(entry.snap));
      }
      return max;
    };

    if (replaceAll) {
      let maxActivity = maxActivityFor('', '');
      const sourcesToTombstone = new Set(Object.keys(disk.sources || {}));
      for (const entry of localEntries) sourcesToTombstone.add(entry.source);
      for (const source of sourcesToTombstone) {
        if (!source || isForbiddenKey(source)) continue;
        maxActivity = Math.max(maxActivity, maxActivityFor(source, ''));
      }
      const at = Math.max(nowAt, maxActivity, ...Object.values(tombstones.sources).map((v) => Number(v) || 0).map((v) => v + 1), 1);
      for (const source of sourcesToTombstone) {
        if (!source || isForbiddenKey(source)) continue;
        tombstones.sources[source] = Math.max(Number(tombstones.sources[source]) || 0, at);
        localSourceTombstones.set(source, tombstones.sources[source]);
      }
    } else if (deleteSource) {
      const existingAt = Number(tombstones.sources[deleteSource]) || 0;
      const at = Math.max(nowAt, existingAt + 1, maxActivityFor(deleteSource, ''));
      tombstones.sources[deleteSource] = at;
      localSourceTombstones.set(deleteSource, at);
    } else if (deleteBackend) {
      const source = String(deleteBackend.source || '').trim();
      const key = String(deleteBackend.key || '').trim();
      if (source && key && !isForbiddenKey(source) && !isForbiddenKey(key)) {
        if (!tombstones.backends[source]) tombstones.backends[source] = nullDict();
        const existingAt = Number(tombstones.backends[source][key]) || 0;
        const at = Math.max(nowAt, existingAt + 1, maxActivityFor(source, key));
        tombstones.backends[source][key] = at;
        if (!localBackendTombstones.has(source)) localBackendTombstones.set(source, new Map());
        localBackendTombstones.get(source).set(key, at);
      }
    }

    const mergedSources = nullDict();
    for (const [source, table] of Object.entries(disk.sources || {})) {
      if (isForbiddenKey(source) || !table || typeof table !== 'object') continue;
      for (const [key, snapshot] of Object.entries(table)) {
        if (isForbiddenKey(key) || !snapshot) continue;
        if (isTombstoned(tombstones, source, key, snapshot)) continue;
        if (!mergedSources[source]) mergedSources[source] = nullDict();
        mergedSources[source][key] = cloneSnapshot(snapshot);
      }
    }
    for (const entry of localEntries) {
      if (!entry.changed) continue;
      if (isTombstoned(tombstones, entry.source, entry.key, entry.snap)) continue;
      const existing = mergedSources[entry.source] && mergedSources[entry.source][entry.key]
        ? mergedSources[entry.source][entry.key]
        : null;
      const delta = snapshotCountersDelta(entry.snap, entry.base);
      const next = applyLocalDeltaToDiskEntry(existing, entry.snap, delta);
      if (!next) continue;
      if (!mergedSources[entry.source]) mergedSources[entry.source] = nullDict();
      mergedSources[entry.source][entry.key] = next;
    }

    const merged = normalizeStatsState({
      version: BACKEND_STATS_VERSION,
      updatedAt: nowAt,
      sources: mergedSources,
      tombstones,
    });
    const diskSourcesJson = stableStringify(disk.sources || {});
    const mergedSourcesJson = stableStringify(merged.sources || {});
    const diskTombstonesJson = stableStringify(disk.tombstones || emptyTombstones());
    const mergedTombstonesJson = stableStringify(merged.tombstones || emptyTombstones());
    const hasEntries = Object.keys(merged.sources || {}).length > 0;
    const changed = replaceAll || Boolean(deleteSource) || Boolean(deleteBackend)
      || mergedSourcesJson !== diskSourcesJson || mergedTombstonesJson !== diskTombstonesJson;
    const hasStorage = Boolean(filesApi()) || Boolean(store && typeof store.set === 'function' && typeof store.get === 'function');
    if (!hasStorage) {
      statsDirty = false;
      return merged;
    }
    if (!hasEntries && !changed) {
      statsDirty = false;
      return merged;
    }
    if (!changed) {
      statsDirty = false;
      return merged;
    }
    merged.updatedAt = nowAt;
    try {
      writeStatsPayload(merged);
      statsDirty = false;
      for (const entry of localEntries) {
        statsBaseline.set(statsKey(entry.source, entry.key), cloneSnapshot(entry.rawSnap));
      }
    } catch (_) {
      // 统计落盘失败不得影响请求/播放：保留 dirty（不推进基线）并延后重试。
      statsDirty = true;
      armStatsRetry();
    }
    return merged;
  }

  function schedulePersistStats() {
    statsDirty = true;
    if (statsDelay === 0) {
      writeStatsNow();
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeStatsNow();
    }, statsDelay);
    if (persistTimer && typeof persistTimer.unref === 'function') persistTimer.unref();
  }

  function flushStats() {
    return writeStatsNow();
  }

  function runtimeSource(source) {
    ensureHydrated();
    const name = String(source || '');
    let rt = runtimes.get(name);
    if (!rt) {
      rt = emptySourceRuntime();
      runtimes.set(name, rt);
    }
    return rt;
  }

  function peekRuntime(source) {
    ensureHydrated();
    return runtimes.get(String(source || '')) || null;
  }

  function resolveBackendKey(rt, rawKey) {
    if (rawKey === OVERFLOW_BACKEND_KEY) return rawKey;
    if (rt && rt.backends.has(rawKey)) return rawKey;
    let ordinaryCount = 0;
    if (rt) {
      for (const existing of rt.backends.keys()) {
        if (existing !== OVERFLOW_BACKEND_KEY) ordinaryCount++;
      }
    }
    return ordinaryCount >= MAX_BACKENDS_PER_SOURCE ? OVERFLOW_BACKEND_KEY : rawKey;
  }

  function backendRuntime(rt, rawKey) {
    let key = rawKey;
    let b = rt.backends.get(key);
    if (!b && key !== OVERFLOW_BACKEND_KEY) {
      // 80 个独立后端各自可命中策略；第 81 个起统一归入 overflow 桶（桶不计入 80 上限）
      let ordinaryCount = 0;
      for (const existing of rt.backends.keys()) {
        if (existing !== OVERFLOW_BACKEND_KEY) ordinaryCount++;
      }
      if (ordinaryCount >= MAX_BACKENDS_PER_SOURCE) key = OVERFLOW_BACKEND_KEY;
      b = rt.backends.get(key);
    }
    if (!b) {
      b = emptyRuntime();
      b.key = key;
      rt.backends.set(key, b);
    }
    return b;
  }

  function policyFor(source, key, policies) {
    const state = policies || readPolicies();
    const table = hasOwn(state.sources, source) ? state.sources[source] : null;
    const raw = table && hasOwn(table, key) ? table[key] : null;
    return raw ? normalizePolicy(raw) : basePolicy();
  }

  function entryFor(source, key, runtime, rawPolicy) {
    const rt = runtime || emptyRuntime();
    const pol = normalizePolicy(rawPolicy || {});
    const { host, path } = splitBackendKey(key);
    const current = now();
    let autoSkipUntil = 0;
    let autoSkipStage = 0;
    let autoSkipFailures = 0;
    let autoSkipLastFailureKind = '';
    let autoSkipLastFailureAt = 0;
    let autoSkipProbeActive = false;
    const autoSkipAllowed = pol.autoSkip !== false && Number(pol.autoSkipTtlMs) > 0;
    for (const table of Object.values(rt.routes || {})) {
      for (const cell of Object.values(table || {})) {
        if (!cell || typeof cell !== 'object') continue;
        const until = Number(cell.autoSkipUntil) || 0;
        if (autoSkipAllowed && until > current && until > autoSkipUntil) autoSkipUntil = until;
        const stage = Number(cell.autoSkipStage) || 0;
        if (stage > autoSkipStage) autoSkipStage = stage;
        const failures = Number(cell.autoSkipFailures) || 0;
        if (failures > autoSkipFailures) autoSkipFailures = failures;
        const failedAt = Number(cell.autoSkipLastFailureAt) || 0;
        if (failedAt >= autoSkipLastFailureAt && failedAt > 0) {
          autoSkipLastFailureAt = failedAt;
          autoSkipLastFailureKind = normalizeAutoSkipFailureKind(cell.autoSkipLastFailureKind);
        }
        if (cell.autoSkipProbeActive === true) autoSkipProbeActive = true;
      }
    }
    return {
      key,
      backendKey: key,
      source,
      host,
      path,
      ...pol,
      policy: { ...pol },
      calls: rt.calls,
      ok: rt.ok,
      fail: rt.fail,
      timeouts: rt.timeouts,
      blocked: rt.blocked,
      unattributed: rt.unattributed,
      httpOk: rt.httpOk,
      httpFail: rt.httpFail,
      inFlight: rt.inFlight,
      queued: Array.isArray(rt.queue) ? rt.queue.length : 0,
      cooldownUntil: rt.cooldownUntil || 0,
      coolingDown: Boolean(rt.cooldownUntil && rt.cooldownUntil > current),
      halfOpenInFlight: Boolean(rt.halfOpenInFlight),
      cooldownCount: rt.cooldownCount || 0,
      avgMs: rt.completed ? Math.round((rt.totalMs / rt.completed) * 10) / 10 : 0,
      lastMs: rt.lastMs || 0,
      lastStatus: rt.lastStatus || 0,
      lastError: rt.lastError || '',
      lastRequestOk: rt.lastRequestOk !== false,
      lastOkAt: rt.lastOkAt || 0,
      lastSuccessAt: rt.lastOkAt || 0,
      historical: rt.restored === true && !(Number(rt.liveCalls) > 0),
      restored: rt.restored === true,
      liveCalls: Number(rt.liveCalls) || 0,
      policyUpdatedAt: rawPolicy && Number.isFinite(Number(rawPolicy.updatedAt)) ? Number(rawPolicy.updatedAt) : 0,
      hasPolicy: Boolean(rawPolicy),
      musicCandidate: rt.musicCandidate === true,
      disabledProbeInFlight: Boolean(rt.disabledProbeInFlight),
      lastAutoReenabledAt: rt.lastAutoReenabledAt || 0,
      autoReenabled: Boolean(rt.autoReenabled),
      consecutiveFailures: rt.consecutiveFailures || 0,
      autoSkipped: rt.autoSkipped || 0,
      autoSkipUntil,
      autoSkipping: Boolean(autoSkipUntil > current),
      softQuarantined: Boolean(autoSkipUntil > current),
      autoSkipStage,
      autoSkipFailures,
      autoSkipLastFailureKind,
      autoSkipLastFailureAt,
      autoSkipProbeActive,
      lateCompletions: rt.lateCompletions || 0,
      abandonedFailures: rt.abandonedFailures || 0,
      firstSeen: rt.firstSeen || 0,
      lastSeen: rt.lastSeen || 0,
      routes: cloneRoutes(rt.routes, current),
    };
  }

  function listSource(source) {
    const name = String(source || '');
    const policies = readPolicies();
    const table = hasOwn(policies.sources, name) ? policies.sources[name] : nullDict();
    const rt = peekRuntime(name);
    const keys = new Set();
    if (rt) for (const key of rt.backends.keys()) keys.add(key);
    for (const key of Object.keys(table)) {
      if (!isForbiddenKey(key)) keys.add(key);
    }
    const backends = [...keys].map((key) => {
      const runtime = rt && rt.backends.get(key) || emptyRuntime();
      const rawPolicy = hasOwn(table, key) ? table[key] : null;
      return entryFor(name, key, runtime, rawPolicy);
    });
    backends.sort((a, b) => {
      const pref = (b.preferred ? 1 : 0) - (a.preferred ? 1 : 0);
      if (pref) return pref;
      const pri = (Number(b.priority) || 0) - (Number(a.priority) || 0);
      if (pri) return pri;
      return String(a.key).localeCompare(String(b.key));
    });
    return { name, backends };
  }

  function listAll(sourceNames = []) {
    ensureHydrated();
    const names = new Set();
    for (const name of sourceNames) names.add(String(name));
    for (const name of runtimes.keys()) names.add(name);
    for (const name of Object.keys(readPolicies().sources)) names.add(name);
    return [...names].map((name) => listSource(name));
  }

  function observedBackendCount(source, platform = '') {
    return observedRuntimeBackendCount(peekRuntime(String(source || '')), String(platform || ''));
  }

  function abandonedFailureCount(source, platform = '') {
    const rt = peekRuntime(String(source || ''));
    if (!rt || !rt.backends) return 0;
    let count = 0;
    const platformName = String(platform || '');
    for (const b of rt.backends.values()) {
      if (platformName) {
        count += Number(b.abandonedByPlatform && b.abandonedByPlatform[platformName]) || 0;
      } else {
        count += Number(b.abandonedFailures) || 0;
      }
    }
    return count;
  }

  function setPolicy(source, backendKey, patch = {}, options = {}) {
    ensureHydrated();
    const name = String(source || '').trim();
    const keyInput = String(backendKey || '').trim();
    if (!name) throw new Error('缺少音源名称');
    if (!keyInput) throw new Error('缺少后端 key');
    if (isForbiddenKey(name)) throw new Error('非法音源名称（保留键）');
    if (isForbiddenKey(keyInput)) throw new Error('非法后端 key（保留键）');
    const key = /^https?:\/\//i.test(keyInput) ? normalizeBackendKey('GET', keyInput) : keyInput;
    if (isForbiddenKey(key)) throw new Error('非法后端 key（保留键）');
    const rawPatch = patch && typeof patch === 'object' ? patch : {};
    const resetCooldown = rawPatch.resetCooldown === true || rawPatch.resetCooldown === 'true' || rawPatch.reset === 'cooldown';
    const resetStatsFlag = rawPatch.resetStats === true;
    const remove = rawPatch.remove === true || rawPatch.delete === true;
    const persistent = { ...rawPatch };
    delete persistent.resetCooldown;
    delete persistent.reset;
    delete persistent.resetStats;
    delete persistent.remove;
    delete persistent.delete;
    const disableAutoSkip = persistent.autoSkip === false
      || (Object.prototype.hasOwnProperty.call(persistent, 'autoSkipTtlMs') && Number(persistent.autoSkipTtlMs) === 0);
    if (Object.prototype.hasOwnProperty.call(persistent, 'enabled') && typeof persistent.enabled !== 'boolean') {
      throw new Error('enabled 必须是布尔值（true / false）');
    }
    if (Object.prototype.hasOwnProperty.call(persistent, 'autoSkip') && typeof persistent.autoSkip !== 'boolean') {
      throw new Error('autoSkip 必须是布尔值（true / false）');
    }
    const hasPersistent = Object.keys(persistent).some((k) => (
      k === 'enabled' || k === 'priority' || k === 'preferred' || k === 'tier' ||
      k === 'failureThreshold' || k === 'cooldownMs' || k === 'timeoutMs' ||
      k === 'maxConcurrent' || k === 'minIntervalMs' ||
      k === 'autoSkip' || k === 'autoSkipTtlMs'
    ));
    const state = readPolicies();
    const next = {
      version: BACKENDS_VERSION,
      sources: nullDict(),
    };
    for (const [s, table] of Object.entries(state.sources)) {
      if (isForbiddenKey(s)) continue;
      next.sources[s] = nullDict();
      for (const [k, v] of Object.entries(table)) {
        if (isForbiddenKey(k)) continue;
        next.sources[s][k] = { ...v };
      }
    }
    const table = hasOwn(next.sources, name) ? next.sources[name] : (next.sources[name] = nullDict());
    let changed = false;
    if (remove) {
      if (hasOwn(table, key)) {
        delete table[key];
        changed = true;
      }
      if (!Object.keys(table).length) delete next.sources[name];
    } else if (hasPersistent) {
      const ordinaryPolicies = Object.keys(table).filter((item) => item !== OVERFLOW_BACKEND_KEY).length;
      const existed = hasOwn(table, key);
      if (!existed && key !== OVERFLOW_BACKEND_KEY && ordinaryPolicies >= MAX_BACKENDS_PER_SOURCE) {
        throw new Error('单源后端策略已达上限 ' + MAX_BACKENDS_PER_SOURCE);
      }
      const base = existed ? normalizePolicy(table[key]) : basePolicy();
      const merged = normalizePolicy(persistent, base);
      merged.updatedAt = now();
      table[key] = merged;
      changed = true;
    }
    if (changed) writePolicies(next);
    const rt = peekRuntime(name);
    if (rt) {
      const b = rt.backends.get(key);
      if (b) {
        if (resetStatsFlag) resetRuntimeStats(b);
        if (resetCooldown || remove) {
          b.consecutiveFailures = 0;
          b.cooldownUntil = 0;
          b.halfOpenInFlight = false;
          clearAutoSkip(b);
        } else if ((persistent.enabled === true || disableAutoSkip) && !(options && options.preserveAutoSkip === true)) {
          // 手动启用 / 关闭自动跳过：清除软隔离与退避阶段（下一次请求可立即试探）
          clearAutoSkip(b);
        }
      }
    }
    if (resetStatsFlag) {
      clearBaselineForBackend(name, key);
      writeStatsNow({ deleteBackend: { source: name, key } });
    }
    else if (changed || resetCooldown || remove || disableAutoSkip) schedulePersistStats();
    const listed = listSource(name);
    return listed.backends.find((b) => b.key === key) || null;
  }

  function reenableBackend(source, backendKey, options = {}) {
    const name = String(source || '').trim();
    const keyInput = String(backendKey || '').trim();
    if (!name || !keyInput) throw new Error('缺少音源名称或后端 key');
    const key = /^https?:\/\//i.test(keyInput) ? normalizeBackendKey('GET', keyInput) : keyInput;
    const updated = setPolicy(name, key, { enabled: true }, { preserveAutoSkip: true });
    ensureHydrated();
    const rt = peekRuntime(name);
    const b = rt && rt.backends.get(key);
    if (b) {
      b.consecutiveFailures = 0;
      b.cooldownUntil = 0;
      b.halfOpenInFlight = false;
      b.disabledProbeInFlight = false;
      b.lastRequestOk = true;
      b.lastError = '';
      b.lastAutoReenabledAt = now();
      b.autoReenabled = true;
      const targetPlatform = String(options && (options.platform || options.source) || '').trim();
      const targetQuality = String(options && options.quality || '').trim();
      const cellsToReset = [];
      if (targetPlatform) {
        const table = b.routes && b.routes[targetPlatform];
        if (table && typeof table === 'object') {
          if (targetQuality) {
            if (table[targetQuality] && typeof table[targetQuality] === 'object') cellsToReset.push(table[targetQuality]);
          } else {
            for (const cell of Object.values(table)) cellsToReset.push(cell);
          }
        }
      } else {
        for (const table of Object.values(b.routes || {})) {
          for (const cell of Object.values(table || {})) cellsToReset.push(cell);
        }
      }
      for (const cell of cellsToReset) {
        if (!cell || typeof cell !== 'object') continue;
        resetCellAutoSkip(cell);
        if ((Number(cell.ok) || 0) === 0 && cell.lastResultOk !== true) {
          cell.fail = 0;
          cell.lastResultOk = true;
        }
      }
      schedulePersistStats();
    }
    return updated;
  }

  function resetRuntimeStats(b) {
    if (!b) return;
    b.calls = 0;
    b.ok = 0;
    b.fail = 0;
    b.timeouts = 0;
    b.blocked = 0;
    b.unattributed = 0;
    b.httpOk = 0;
    b.httpFail = 0;
    b.cooldownUntil = 0;
    b.cooldownCount = 0;
    b.halfOpenInFlight = false;
    b.totalMs = 0;
    b.completed = 0;
    b.avgMs = 0;
    b.lastMs = 0;
    b.lastStatus = 0;
    b.lastError = '';
    b.firstSeen = 0;
    b.lastSeen = 0;
    b.restored = false;
    b.liveCalls = 0;
    b.consecutiveFailures = 0;
    b.autoSkipped = 0;
    b.lateCompletions = 0;
    b.abandonedFailures = 0;
    b.abandonedByPlatform = nullDict();
    b.disabledProbeInFlight = false;
    b.lastAutoReenabledAt = 0;
    b.autoReenabled = false;
    b.routes = nullDict();
  }

  function resetStats(source, backendKey) {
    const name = String(source || '').trim();
    if (!name) throw new Error('缺少音源名称');
    ensureHydrated();
    const rt = peekRuntime(name);
    if (backendKey) {
      const key = String(backendKey).trim();
      if (rt && rt.backends.has(key)) resetRuntimeStats(rt.backends.get(key));
      clearBaselineForBackend(name, key);
      writeStatsNow({ deleteBackend: { source: name, key } });
    } else {
      if (rt) {
        for (const b of rt.backends.values()) resetRuntimeStats(b);
        rt.traces = [];
      }
      clearBaselineForSource(name);
      writeStatsNow({ deleteSource: name });
    }
    return listSource(name);
  }

  function resetAllCooldowns(source, backendKey) {
    const name = String(source || '').trim();
    const rt = peekRuntime(name);
    if (!rt) return listSource(name);
    if (backendKey) {
      const b = rt.backends.get(String(backendKey).trim());
      if (b) {
        b.consecutiveFailures = 0;
        b.cooldownUntil = 0;
        b.halfOpenInFlight = false;
        clearAutoSkip(b);
      }
    } else {
      for (const b of rt.backends.values()) {
        b.consecutiveFailures = 0;
        b.cooldownUntil = 0;
        b.halfOpenInFlight = false;
        clearAutoSkip(b);
      }
    }
    schedulePersistStats();
    return listSource(name);
  }

  function allowlistKeySet(keys) {
    const list = Array.isArray(keys) ? keys : (keys === null || keys === undefined ? [] : [keys]);
    const set = new Set();
    for (const item of list) {
      const raw = String(item == null ? '' : item).trim();
      if (!raw) continue;
      const key = /^https?:\/\//i.test(raw) ? normalizeBackendKey('GET', raw) : raw;
      if (!isForbiddenKey(key)) set.add(key);
    }
    return set;
  }

  function allowlistPlatformSet(platforms) {
    const list = Array.isArray(platforms) ? platforms : (platforms === null || platforms === undefined ? [] : [platforms]);
    const set = new Set();
    for (const item of list) {
      const platform = String(item == null ? '' : item).trim().toLowerCase();
      if (platform && !isForbiddenKey(platform)) set.add(platform);
    }
    return set;
  }

  function backendPlatformHint(key) {
    const text = String(key || '').toLowerCase();
    if (!text) return '';
    const hints = [
      ['kw', /(?:^|[^a-z0-9])(?:kuwo|kw)(?:[^a-z0-9]|$)/],
      ['wy', /(?:^|[^a-z0-9])(?:netease|163|wy)(?:[^a-z0-9]|$)/],
      ['tx', /(?:^|[^a-z0-9])(?:qqmusic|tencent|tx)(?:[^a-z0-9]|$)/],
      ['kg', /(?:^|[^a-z0-9])(?:kugou|kg)(?:[^a-z0-9]|$)/],
      ['mg', /(?:^|[^a-z0-9])(?:migu|mg)(?:[^a-z0-9]|$)/],
      ['qs', /(?:^|[^a-z0-9])(?:qishui|soda|qs)(?:[^a-z0-9]|$)/],
    ];
    for (const [platform, re] of hints) {
      if (re.test(text)) return platform;
    }
    return '';
  }

  /** 跨平台兜底阶段：仅放行该 fallback 平台相关且未禁用的后端；未知无足迹后端必须有明确平台归属，默认拦截。 */
  function allowlistFallbackAllows(rt, key, platform, source) {
    const policy = policyFor(source, key, readPolicies());
    if (policy.enabled === false) return false;
    const b = rt && rt.backends ? rt.backends.get(key) : null;
    const statsPlatforms = [];
    if (b && b.routes && typeof b.routes === 'object') {
      for (const [name, table] of Object.entries(b.routes)) {
        if (!table || typeof table !== 'object') continue;
        const hasStats = Object.values(table).some((cell) => cell && typeof cell === 'object' && (
          (Number(cell.calls) || 0) > 0 || (Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0 || (Number(cell.lastSeen) || 0) > 0
        ));
        if (hasStats) statsPlatforms.push(String(name).toLowerCase());
      }
    }
    if (statsPlatforms.length) return statsPlatforms.includes(platform);
    const hint = backendPlatformHint(key);
    return Boolean(hint) && hint === platform;
  }

  function setSourceBackendAllowlist(source, keys, options = {}) {
    const name = String(source || '').trim();
    if (!name) throw new Error('缺少音源名称');
    if (keys === null || keys === undefined) {
      sourceAllowlists.delete(name);
      return null;
    }
    const set = allowlistKeySet(keys);
    sourceAllowlists.set(name, {
      token: 'set-' + (++allowSeq),
      keys: set,
      fallbackPlatforms: allowlistPlatformSet(options && options.fallbackPlatforms),
    });
    return [...set];
  }

  function acquireSourceBackendAllowlist(source, keys, options = {}) {
    const name = String(source || '').trim();
    if (!name) throw new Error('缺少音源名称');
    if (sourceAllowlists.has(name)) {
      const existing = sourceAllowlists.get(name);
      if (!existing || !existing.retiring) {
        const err = new Error('该音源正在使用临时 allowlist，拒绝重叠调用');
        err.code = 'BACKEND_ALLOWLIST_BUSY';
        throw err;
      }
    }
    const set = allowlistKeySet(keys);
    const token = 'acq-' + (++allowSeq);
    sourceAllowlists.set(name, {
      token,
      keys: set,
      fallbackPlatforms: allowlistPlatformSet(options && options.fallbackPlatforms),
    });
    return token;
  }

  function releaseSourceBackendAllowlist(source, token) {
    const name = String(source || '').trim();
    const current = sourceAllowlists.get(name);
    if (!current || !token || current.token !== token) return false;
    sourceAllowlists.delete(name);
    return true;
  }

  /** 标记当前 token 为待释放（调用已返回但底层 handler 仍在收尾）：继续约束旧 handler，但允许下一格申请新 token。 */
  function retireSourceBackendAllowlist(source, token) {
    const name = String(source || '').trim();
    const current = sourceAllowlists.get(name);
    if (!current || !token || current.token !== token) return false;
    current.retiring = true;
    return true;
  }

  function getSourceBackendAllowlist(source) {
    const current = sourceAllowlists.get(String(source || '').trim());
    return current ? [...current.keys] : null;
  }

  function removeSource(source) {
    const name = String(source || '').trim();
    if (!name) return;
    ensureHydrated();
    sourceAllowlists.delete(name);
    clearBaselineForSource(name);
    const rt = runtimes.get(name);
    if (rt) {
      if (rt.timer) clearTimeout(rt.timer);
      for (const b of rt.backends.values()) {
        if (b.timer) clearTimeout(b.timer);
      }
      runtimes.delete(name);
    }
    const state = readPolicies();
    if (hasOwn(state.sources, name)) {
      const next = {
        version: BACKENDS_VERSION,
        sources: nullDict(),
      };
      for (const [s, table] of Object.entries(state.sources)) {
        if (s !== name) next.sources[s] = table;
      }
      writePolicies(next);
    }
    writeStatsNow({ deleteSource: name });
  }

  function clearAll() {
    for (const rt of runtimes.values()) {
      if (rt.timer) clearTimeout(rt.timer);
      for (const b of rt.backends.values()) if (b.timer) clearTimeout(b.timer);
    }
    runtimes.clear();
    sourceAllowlists.clear();
    statsBaseline.clear();
    statsHydrated = true;
    writePolicies(emptyPolicyState());
    writeStatsNow({ replaceAll: true });
  }

  function clearRuntime() {
    for (const rt of runtimes.values()) {
      if (rt.timer) clearTimeout(rt.timer);
      for (const b of rt.backends.values()) if (b.timer) clearTimeout(b.timer);
    }
    runtimes.clear();
    sourceAllowlists.clear();
    statsBaseline.clear();
    statsHydrated = true;
  }

  // ---- trace / 上下文关联 ----

  function currentTrace() {
    return traceStack.length ? traceStack[traceStack.length - 1] : null;
  }

  function withTrace(trace, fn) {
    if (!trace) return fn();
    traceStack.push(trace);
    try { return fn(); } finally { traceStack.pop(); }
  }

  function traceForRequest(source) {
    const name = String(source || '');
    for (let i = traceStack.length - 1; i >= 0; i--) {
      const t = traceStack[i];
      if (t && t.source === name && !t.finalized) return t;
    }
    const rt = peekRuntime(name);
    if (!rt) return null;
    for (let i = rt.activeTraces.length - 1; i >= 0; i--) {
      const t = rt.activeTraces[i];
      if (t && !t.finalized) return t;
    }
    return null;
  }

  function beginTrace({ source, platform, quality, probe, live, prefetch, retryBypass } = {}) {
    const name = String(source || '');
    const rt = runtimeSource(name);
    const trace = {
      id: ++traceSeq,
      source: name,
      platform: String(platform || ''),
      quality: String(quality || '') || 'default',
      startedAt: now(),
      endedAt: 0,
      finalized: false,
      attributed: false,
      winnerBackend: '',
      resultUrl: '',
      probe: probe === true,
      live: live !== false && prefetch !== true,
      prefetch: prefetch === true,
      retryBypass: retryBypass === true,
      requests: [],
      sawRequest: false,
    };
    rt.activeTraces.push(trace);
    if (rt.activeTraces.length > MAX_TRACE_ACTIVE) {
      rt.activeTraces.splice(0, rt.activeTraces.length - MAX_TRACE_ACTIVE);
    }
    return trace;
  }

  function reconcileTraceSoftIsolation(rt, trace, success) {
    if (!rt || !trace || trace.prefetch || trace.abandoned || !trace.platform) return;
    const seen = new Set();
    for (const r of trace.requests || []) {
      if (!r || !r.backendKey || r.blocked || r.notSelected || seen.has(r.backendKey)) continue;
      seen.add(r.backendKey);
      const b = rt.backends.get(r.backendKey);
      if (!b || b.musicCandidate !== true) continue;
      const policy = b.lastPolicy || policyFor(trace.source, r.backendKey);
      if (policy.autoSkip === false || !(Number(policy.autoSkipTtlMs) > 0)) continue;
      const table = b.routes && b.routes[trace.platform];
      const cell = table && table[trace.quality || 'default'];
      if (!cell || (Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) < 1 || cell.lastResultOk === true) continue;
      if ((Number(cell.autoSkipStage) || 0) > 0 || (Number(cell.autoSkipFailures) || 0) > 0) continue;
      const kind = normalizeAutoSkipFailureKind(cell.autoSkipLastFailureKind);
      if (!isConfirmedAutoSkipFailureKind(kind)) continue;
      maybeSoftIsolateFailure(rt, b, cell, policy, trace.platform, kind, now());
    }
  }
  function finishTrace(trace, outcome = {}) {
    if (!trace || trace.finalized) return;
    trace.finalized = true;
    trace.endedAt = now();
    const rt = peekRuntime(trace.source);
    if (rt) {
      const idx = rt.activeTraces.indexOf(trace);
      if (idx >= 0) rt.activeTraces.splice(idx, 1);
    }
    const resultUrl = typeof outcome.url === 'string' ? outcome.url.trim() : '';
    const success = Boolean(outcome.ok && resultUrl) && outcome.abandoned !== true;
    const abandoned = outcome.abandoned === true;
    if (abandoned) trace.abandoned = true;
    const finished = trace.requests.filter((r) => r && r.backendKey && !r.blocked && r.finished);
    const attempted = trace.requests.filter((r) => r && r.backendKey && !r.blocked);
    const byKey = new Map();
    for (const r of finished) {
      if (!byKey.has(r.backendKey)) byKey.set(r.backendKey, []);
      byKey.get(r.backendKey).push(r);
    }
    const byAttemptKey = new Map();
    for (const r of attempted) {
      if (!byAttemptKey.has(r.backendKey)) byAttemptKey.set(r.backendKey, []);
      byAttemptKey.get(r.backendKey).push(r);
    }
    const touch = (key) => {
      const sourceRt = runtimeSource(trace.source);
      return backendRuntime(sourceRt, key);
    };
    if (success) {
      const urlForms = [resultUrl];
      const escaped = resultUrl.replace(/\//g, '\\/');
      if (escaped !== resultUrl) urlForms.push(escaped);
      const decoded = (() => { try { return decodeURIComponent(resultUrl); } catch (_) { return ''; } })();
      if (decoded && decoded !== resultUrl) urlForms.push(decoded);
      const urlNoHash = resultUrl.split('#')[0];
      let winner = null;
      // 1) 响应体里直接出现结果 URL（最常见：接口返回 JSON 里的播放地址）
      for (let i = finished.length - 1; i >= 0 && !winner; i--) {
        const r = finished[i];
        if (!r.ok || !r.body) continue;
        const body = r.body;
        if (urlForms.some((u) => body.includes(u)) || (urlNoHash && body.includes(urlNoHash))) winner = r;
      }
      // 2) 请求 URL 就是结果 URL（直链/重定向）
      if (!winner) {
        for (let i = finished.length - 1; i >= 0; i--) {
          const r = finished[i];
          if (!r.ok) continue;
          const reqUrl = String(r.url || '').split('#')[0];
          if (reqUrl && (reqUrl === resultUrl || reqUrl === urlNoHash || reqUrl.split('?')[0] === urlNoHash.split('?')[0])) {
            winner = r;
            break;
          }
        }
      }
      // 3) 结果 URL 的 host+path 正好对应某个被请求后端
      if (!winner) {
        const keyFromResult = normalizeBackendKey('GET', resultUrl);
        for (let i = finished.length - 1; i >= 0; i--) {
          const r = finished[i];
          if (!r.ok) continue;
          if (r.backendKey === keyFromResult) { winner = r; break; }
        }
      }
      // 4) 兜底：最近一次 HTTP 2xx 请求
      if (!winner) {
        for (let i = finished.length - 1; i >= 0; i--) {
          if (finished[i].ok) { winner = finished[i]; break; }
        }
      }
      trace.resultUrl = resultUrl;
      if (winner) {
        trace.attributed = true;
        trace.winnerBackend = winner.backendKey;
        winner.attributed = true;
        const winnerRt = touch(winner.backendKey);
        winnerRt.musicCandidate = true;
        winnerRt.disabledProbeInFlight = false;
        winnerRt.ok++;
        winnerRt.consecutiveFailures = 0;
        winnerRt.cooldownUntil = 0;
        winnerRt.halfOpenInFlight = false;
        const cell = ensureRoute(winnerRt, trace.platform, trace.quality);
        if (cell) {
          resetCellAutoSkip(cell);
          cell.ok++;
          cell.lastSuccessAt = now();
          cell.lastSeen = now();
          cell.lastResultOk = true;
        }
      }
      for (const [key, recs] of byKey) {
        if (winner && key === winner.backendKey) continue;
        const b = touch(key);
        if (recs.some((r) => r.isProbe)) b.halfOpenInFlight = false;
        for (const r of recs) {
          if (!r || !r.ok) continue;
          if (isDirectMediaRecord(r, trace)) {
            r.mediaSuccess = true;
            b.musicCandidate = true;
            if (trace.platform) {
              const cell = ensureRoute(b, trace.platform, trace.quality);
              if (cell) { resetCellAutoSkip(cell); cell.lastResultOk = true; }
            }
          }
        }
        if (recs.some((r) => r.ok && !r.mediaSuccess)) {
          b.unattributed++;
        }
      }
      for (const [key, recs] of byAttemptKey) {
        if (recs.some((r) => r.autoSkipProbe)) {
          const b = touch(key);
          const cell = trace.platform ? ensureRoute(b, trace.platform, trace.quality) : null;
          if (cell) cell.autoSkipProbeActive = false;
        }
      }
    } else if (!trace.prefetch) {
      const failGroups = abandoned ? byAttemptKey : byKey;
      const reason = (outcome && outcome.error) ? safeErrorMessage(outcome.error) : 'musicUrl unresolved';
      for (const [key, recs] of failGroups) {
        const b = touch(key);
        if (recs.some((r) => r.isProbe)) b.halfOpenInFlight = false;
        const cell = trace.platform ? ensureRoute(b, trace.platform, trace.quality) : null;
        if (cell && recs.some((r) => r.autoSkipProbe)) cell.autoSkipProbeActive = false;
        const hadRealFail = recs.some((r) => r.realFail);
        if (abandoned) {
          // 超时放弃只标记在途记录：不对未完成/在途或已 HTTP 2xx 的后端写 route.fail/noteFailure，
          // 避免把「只是比 caller 超时慢」的健康后端喂进 autoSkip；真实非 2xx/超时失败已由 finishHttp 记录。
          let touched = false;
          for (const r of recs) {
            if (!r.finished) {
              r.abandoned = true;
              touched = true;
            }
            if (r.realFail) touched = true;
          }
          if (touched) {
            b.abandonedFailures = (b.abandonedFailures || 0) + 1;
            if (trace.platform) {
              if (!b.abandonedByPlatform || typeof b.abandonedByPlatform !== 'object') b.abandonedByPlatform = nullDict();
              const platformName = String(trace.platform);
              if (!isForbiddenKey(platformName)) {
                b.abandonedByPlatform[platformName] = (Number(b.abandonedByPlatform[platformName]) || 0) + 1;
              }
            }
          }
        } else {
          const hadOk = recs.some((r) => r.ok);
          if (!hadRealFail && hadOk && b.musicCandidate === true) {
            b.lastRequestOk = false;
            noteFailure(b, reason, b.lastPolicy);
            if (cell) {
              cell.fail++;
              cell.lastResultOk = false;
              cell.autoSkipLastFailureKind = 'no_audio';
              cell.autoSkipLastFailureAt = now();
            }
          } else if (!hadRealFail && hadOk) {
            // HTTP 200 辅助/令牌接口不因其它候选整体失败而被记失败/清 lastRequestOk
            b.unattributed++;
          }
        }
      }
    }
    // 归因结束即释放响应体，历史只保留请求元信息，避免 30×40×64KB 常驻内存
    for (const r of trace.requests) {
      if (r && r.body) r.body = '';
    }
    if (rt) {
      if (!trace.prefetch && !abandoned) reconcileTraceSoftIsolation(rt, trace, success);
      rt.traces.push(trace);
      if (rt.traces.length > MAX_TRACE_HISTORY) rt.traces.splice(0, rt.traces.length - MAX_TRACE_HISTORY);
    }
    schedulePersistStats();
    return trace;
  }

  // ---- 请求入口 ----

  function noteFailure(b, message, policy) {
    const pol = policy || b.lastPolicy || basePolicy();
    b.fail++;
    b.consecutiveFailures = (b.consecutiveFailures || 0) + 1;
    b.lastError = message || 'request failed';
    if (pol.cooldownMs > 0 && b.consecutiveFailures >= Math.max(1, pol.failureThreshold)) {
      b.cooldownUntil = now() + pol.cooldownMs;
      b.cooldownCount = (b.cooldownCount || 0) + 1;
      b.halfOpenInFlight = false;
    }
  }

  /**
   * 处理一次 lx.request 的入口：记录调用、检查策略/冷却、准备 trace 请求记录。
   * 返回 { action:'block'|'run', ... }。
   */
  function beginRequest({ source, method, url, trace: givenTrace, traceRecord } = {}) {
    const name = String(source || '');
    const verb = String(method || 'GET').toUpperCase();
    const rt = runtimeSource(name);
    const rawKey = normalizeBackendKey(verb, url);
    const allowlist = sourceAllowlists.get(name);
    if (allowlist) {
      const resolvedKey = resolveBackendKey(rt, rawKey);
      const allowTrace = givenTrace || traceForRequest(name) || null;
      const tracePlatform = String(allowTrace && allowTrace.platform || '').trim().toLowerCase();
      const fallbackAllowed = !allowlist.keys.has(resolvedKey) && tracePlatform &&
        allowlist.fallbackPlatforms && allowlist.fallbackPlatforms.has(tracePlatform) &&
        allowlistFallbackAllows(rt, resolvedKey, tracePlatform, name);
      if (!allowlist.keys.has(resolvedKey) && !fallbackAllowed) {
        // 本次评测临时 allowlist 未选中的后端：快速失败、不联网、不写任何运行统计/策略/自动跳过
        const trace = givenTrace || traceForRequest(name) || null;
        const nowAt = now();
        const record = {
          backendKey: resolvedKey,
          method: verb,
          url: typeof url === 'string' ? url : String(url == null ? '' : url),
          startedAt: nowAt,
          finishedAt: nowAt,
          durationMs: 0,
          status: 0,
          ok: false,
          realFail: false,
          timeout: false,
          blocked: true,
          notSelected: true,
          finished: true,
          isProbe: false,
          autoSkipProbe: false,
          autoSkipped: false,
          attributed: false,
          error: 'backend not selected',
          contentType: '',
          body: '',
          preview: '',
          previewTruncated: false,
        };
        if (trace) {
          trace.sawRequest = true;
          if (traceRecord !== false) {
            trace.requests.push(record);
            if (trace.requests.length > MAX_TRACE_REQUESTS) trace.requests.splice(0, trace.requests.length - MAX_TRACE_REQUESTS);
          }
        }
        const resp = makeResp(503);
        const err = fastFailError('backend not selected', 'BACKEND_NOT_SELECTED', resolvedKey);
        err.notSelected = true;
        return {
          action: 'block', backendKey: resolvedKey, policy: basePolicy(),
          error: err, resp, record, runtime: null, sourceRuntime: rt,
          trace, routeCell: null, notSelected: true,
        };
      }
    }
    const b = backendRuntime(rt, rawKey);
    const key = b.key || rawKey;
    const policies = readPolicies();
    const policy = policyFor(name, key, policies);
    b.lastPolicy = policy;
    const current = now();
    const trace = givenTrace || traceForRequest(name) || null;
    if (!b.firstSeen) b.firstSeen = current;
    b.lastSeen = current;
    if (b.restored) b.liveCalls = (Number(b.liveCalls) || 0) + 1;
    if (!b.musicCandidate && isMusicCandidateKey(key, url)) b.musicCandidate = true;
    b.calls++;
    schedulePersistStats();
    const record = {
      backendKey: key,
      method: verb,
      url: typeof url === 'string' ? url : String(url == null ? '' : url),
      startedAt: current,
      finishedAt: 0,
      durationMs: 0,
      status: 0,
      ok: false,
      realFail: false,
      timeout: false,
      blocked: false,
      finished: false,
      isProbe: false,
      autoSkipProbe: false,
      autoSkipped: false,
      disabledProbe: false,
      prefetch: false,
      retryBypass: false,
      attributed: false,
      error: '',
      contentType: '',
      body: '',
      preview: '',
      previewTruncated: false,
    };
    if (trace) {
      if (trace.prefetch) record.prefetch = true;
      if (trace.retryBypass) record.retryBypass = true;
    }
    let routeCell = null;
    if (trace) {
      trace.sawRequest = true;
      if (trace.platform) {
        routeCell = ensureRoute(b, trace.platform, trace.quality);
        if (routeCell) { routeCell.calls++; routeCell.lastSeen = current; }
      }
      if (traceRecord !== false) {
        trace.requests.push(record);
        if (trace.requests.length > MAX_TRACE_REQUESTS) trace.requests.splice(0, trace.requests.length - MAX_TRACE_REQUESTS);
      }
    }
    const block = (message, code) => {
      b.blocked++;
      schedulePersistStats();
      record.blocked = true;
      record.finished = true;
      record.finishedAt = now();
      record.error = message;
      record.status = 503;
      const resp = makeResp(503);
      const err = fastFailError(message, code, key);
      return { action: 'block', backendKey: key, policy, error: err, resp, record, runtime: b, sourceRuntime: rt, trace, routeCell };
    };
    const probeContext = Boolean(trace && trace.probe === true);
    let disabledProbe = false;
    if (!policy.enabled) {
      if (!probeContext) return block('backend disabled', 'BACKEND_DISABLED');
      // 检查/评测上下文：允许已禁用后端做一次真实复检探针；未通过验证前不改策略，不进入自动跳过/冷却快失败
      disabledProbe = true;
      record.disabledProbe = true;
      b.disabledProbeInFlight = true;
    }
    let cooldownExpired = false;
    const retryBypass = Boolean(trace && trace.retryBypass === true);
    if (!disabledProbe && !retryBypass) {
      if (b.cooldownUntil && b.cooldownUntil > current) {
        return block('backend cooling down', 'BACKEND_COOLDOWN');
      }
      cooldownExpired = Boolean(b.cooldownUntil && b.cooldownUntil <= current);
      if (cooldownExpired && b.halfOpenInFlight) {
        return block('backend cooling down', 'BACKEND_COOLDOWN');
      }
    }
    // 动态多后端源：某后端在某路由「从未成功且已真实失败」时按路由软隔离（TTL 内快速失败，到期/手动重置允许一次试探）
    const autoSkipEnabled = policy.autoSkip !== false && policy.autoSkipTtlMs > 0;
    const persistedSoftState = Boolean(routeCell && ((Number(routeCell.autoSkipUntil) || 0) > current
      || (Number(routeCell.autoSkipStage) || 0) > 0 || (Number(routeCell.autoSkipFailures) || 0) > 0));
    const lastFailureKind = normalizeAutoSkipFailureKind(routeCell && routeCell.autoSkipLastFailureKind);
    // 旧版统计没有失败分类字段时保留惰性兜底；限流/超时/无音频等非确认失败不得触发软隔离
    const legacyConfirmedFail = Boolean(routeCell && routeCell.lastResultOk !== true
      && (lastFailureKind === '' || isConfirmedAutoSkipFailureKind(lastFailureKind)));
    if (!disabledProbe && !retryBypass && !(trace && trace.prefetch) && autoSkipEnabled && trace && trace.platform && routeCell
      && b.musicCandidate === true
      && observedRuntimeBackendCount(rt, trace.platform) >= 2
      && (Number(routeCell.ok) || 0) === 0 && (Number(routeCell.fail) || 0) >= 1
      && (persistedSoftState || legacyConfirmedFail)) {
      if (routeCell.autoSkipProbeActive) {
        b.autoSkipped++;
        record.autoSkipped = true;
        return block('backend auto skipped', 'BACKEND_AUTO_SKIPPED');
      }
      if (routeCell.autoSkipBypass) {
        routeCell.autoSkipBypass = false;
        routeCell.autoSkipUntil = 0;
        routeCell.autoSkipProbeActive = true;
        record.autoSkipProbe = true;
      } else if ((Number(routeCell.autoSkipUntil) || 0) > current) {
        b.autoSkipped++;
        record.autoSkipped = true;
        return block('backend auto skipped', 'BACKEND_AUTO_SKIPPED');
      } else if ((Number(routeCell.autoSkipUntil) || 0) > 0 && (Number(routeCell.autoSkipUntil) || 0) <= current) {
        routeCell.autoSkipUntil = 0;
        routeCell.autoSkipProbeActive = true;
        record.autoSkipProbe = true;
      } else if ((Number(routeCell.autoSkipStage) || 0) > 0 || (Number(routeCell.autoSkipFailures) || 0) > 0) {
        // 上次探针被放弃/未完成：允许一次新的试探，阶段保留
        routeCell.autoSkipProbeActive = true;
        record.autoSkipProbe = true;
      } else {
        // 兼容旧版统计：已有失败但尚无持久软隔离字段时补写第 1 档
        const nextStage = Math.min(3, Math.max(1, Number(routeCell.autoSkipStage) || 0));
        const ttl = autoSkipTtlForStage(nextStage, policy);
        if (ttl > 0) {
          routeCell.autoSkipStage = nextStage;
          routeCell.autoSkipFailures = Math.max(1, Number(routeCell.autoSkipFailures) || 0);
          routeCell.autoSkipUntil = current + ttl;
          routeCell.autoSkipLastFailureKind = normalizeAutoSkipFailureKind(routeCell.autoSkipLastFailureKind) || 'http';
          routeCell.autoSkipLastFailureAt = routeCell.autoSkipLastFailureAt || current;
        }
        b.autoSkipped++;
        record.autoSkipped = true;
        return block('backend auto skipped', 'BACKEND_AUTO_SKIPPED');
      }
    }
    let isProbe = false;
    if (cooldownExpired) {
      isProbe = true;
      b.halfOpenInFlight = true;
      record.isProbe = true;
    }
    return {
      action: 'run',
      backendKey: key,
      policy,
      record,
      runtime: b,
      sourceRuntime: rt,
      trace,
      routeCell,
      isProbe,
      disabledProbe,
      prefetch: Boolean(trace && trace.prefetch),
      started: false,
    };
  }

  function launch(plan, run) {
    const b = plan.runtime;
    const current = now();
    b.lastStartAt = current;
    plan.started = true;
    plan.startedAt = current;
    try {
      run();
    } catch (err) {
      // fetch 同步抛错也要落统计并释放调度槽（finishHttp 会减 inFlight）
      finishHttp(plan, { error: err, timedOut: httpTimeoutError(err), manual: true });
    }
  }

  function pumpSource(rt) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const b of rt.backends.values()) pumpBackend(b);
    }
  }

  function pumpBackend(b) {
    if (!b.queue || !b.queue.length) return;
    const current = now();
    while (b.queue.length) {
      const next = b.queue[0];
      const pol = next.plan.policy || basePolicy();
      if (pol.maxConcurrent > 0 && b.inFlight >= pol.maxConcurrent) {
        // 等 finishHttp 释放槽位后再 pump
        return;
      }
      if (pol.minIntervalMs > 0 && b.lastStartAt) {
        const wait = b.lastStartAt + pol.minIntervalMs - current;
        if (wait > 0) {
          pumpLater(b, wait);
          return;
        }
      }
      b.queue.shift();
      b.inFlight++;
      launch(next.plan, next.run);
      // 若只有一个槽且刚启动，继续循环会因 inFlight>=maxConcurrent 退出
    }
  }

  function pumpLater(b, wait) {
    if (b.timer) return;
    b.timer = setTimeout(() => {
      b.timer = null;
      pumpBackend(b);
    }, Math.max(1, wait));
  }

  function scheduleRequest(plan, run) {
    if (!plan || plan.action !== 'run') return;
    const b = plan.runtime;
    const pol = plan.policy || basePolicy();
    if (!(pol.maxConcurrent > 0) && !(pol.minIntervalMs > 0)) {
      b.inFlight++;
      launch(plan, run);
      return;
    }
    b.queue.push({ plan, run });
    pumpBackend(b);
  }

  function finishHttp(plan, outcome = {}) {
    if (!plan || plan.action !== 'run') return;
    const b = plan.runtime;
    const record = plan.record;
    const end = now();
    const startedAt = plan.startedAt || record.startedAt || end;
    const duration = Math.max(0, end - startedAt);
    const status = Number(outcome.status) || 0;
    const err = outcome.error || null;
    const timedOut = outcome.timedOut === true || httpTimeoutError(err);
    const ok = !err && status >= 200 && status < 300;
    record.finished = true;
    record.finishedAt = end;
    record.durationMs = duration;
    record.status = status;
    record.ok = ok;
    record.realFail = !ok;
    record.timeout = timedOut;
    record.error = err ? safeErrorMessage(err) : (ok ? '' : `HTTP ${status || 'error'}`);
    record.contentType = String(outcome.contentType || '').slice(0, 120);
    if (outcome.body !== undefined) {
      const text = String(outcome.body == null ? '' : outcome.body);
      record.body = text.length > MAX_RESPONSE_BODY ? text.slice(0, MAX_RESPONSE_BODY) : text;
      record.preview = text.slice(0, MAX_TRACE_PREVIEW_CHARS);
      record.previewTruncated = text.length > MAX_TRACE_PREVIEW_CHARS;
    }
    if (plan.trace && plan.trace.abandoned) {
      // 超时/放弃后迟到的 HTTP 完成：只记 late，不污染 ok/fail/路由/冷却统计
      record.late = true;
      record.realFail = false;
      record.body = '';
      b.lateCompletions = (b.lateCompletions || 0) + 1;
      if (plan.routeCell && record.autoSkipProbe) plan.routeCell.autoSkipProbeActive = false;
      b.inFlight = Math.max(0, b.inFlight - 1);
      pumpBackend(b);
      return;
    }
    if (plan.disabledProbe) { b.disabledProbeInFlight = false; }
    if (plan.routeCell && record.autoSkipProbe) plan.routeCell.autoSkipProbeActive = false;
    b.completed++;
    b.totalMs += duration;
    b.avgMs = Math.round((b.totalMs / b.completed) * 10) / 10;
    b.lastMs = duration;
    b.lastStatus = status;
    b.lastSeen = end;
    const prefetch = plan.prefetch || (plan.trace && plan.trace.prefetch);
    if (ok) {
      b.httpOk++;
      b.lastRequestOk = true;
      b.lastOkAt = end;
      b.consecutiveFailures = 0;
      b.lastError = '';
      if (plan.routeCell) {
        plan.routeCell.lastResultOk = true;
        plan.routeCell.autoSkipProbeActive = false;
      }
      if (plan.isProbe) {
        // 网络试探已完成即释放半开锁；带 trace 时最终归因由 finishTrace 决定，避免 handler 永不 settle 时永久卡死
        b.halfOpenInFlight = false;
        if (!plan.trace) {
          b.consecutiveFailures = 0;
          b.cooldownUntil = 0;
        }
      }
    } else if (prefetch) {
      // 预取失败只记录 HTTP 失败，不污染后端 fail/连续失败/冷却/autoSkip 路由统计
      b.httpFail++;
    } else {
      const failureKind = classifyHttpFailure({ status, err, timedOut, prefetch, disabledProbe: plan.disabledProbe });
      if (failureKind === 'abort') {
        // 用户取消/中止完全不惩罚：不记 fail/route.fail，也不进入软隔离
        record.realFail = false;
        record.aborted = true;
      } else {
        b.httpFail++;
        b.lastRequestOk = false;
        b.autoReenabled = false;
        if (timedOut && failureKind !== 'rate_limit') b.timeouts++;
        noteFailure(b, timedOut ? 'timeout' : (err ? safeErrorMessage(err) : `HTTP ${status || 'error'}`), plan.policy);
        if (plan.trace && plan.trace.platform) {
          const cell = ensureRoute(b, plan.trace.platform, plan.trace.quality);
          if (cell) {
            cell.fail++;
            cell.lastResultOk = false;
            const kind = normalizeAutoSkipFailureKind(failureKind) || 'http';
            cell.autoSkipLastFailureKind = kind;
            cell.autoSkipLastFailureAt = end;
            if (isConfirmedAutoSkipFailureKind(kind)) {
              const rt = plan.sourceRuntime || runtimeSource(plan.trace.source);
              maybeSoftIsolateFailure(rt, b, cell, plan.policy, plan.trace.platform, kind, end);
            }
          }
        }
      }
    }
    b.inFlight = Math.max(0, b.inFlight - 1);
    pumpBackend(b);
    schedulePersistStats();
  }

  function summarizeTrace(trace) {
    if (!trace) return [];
    const platform = String(trace.platform || '');
    const quality = String(trace.quality || 'default');
    const list = Array.isArray(trace.requests) ? trace.requests.slice(-MAX_BACKEND_TRACE_ENTRIES) : [];
    const current = now();
    return list.map((r) => {
      const key = String(r.backendKey || '');
      const { host, path } = splitBackendKey(key);
      let status = 'pending';
      let label = '未完成';
      if (r.notSelected) {
        status = 'not-selected'; label = '未选中';
      } else if (r.blocked) {
        const errText = String(r.error || '');
        if (/auto skipped/i.test(errText)) { status = 'auto-skipped'; label = '自动跳过'; }
        else if (/disabled/i.test(errText)) { status = 'disabled'; label = '已禁用'; }
        else if (/cooling/i.test(errText)) { status = 'cooling'; label = '冷却中'; }
        else { status = 'blocked'; label = '已阻断'; }
      } else if (r.late) {
        status = 'late'; label = '迟到完成';
      } else if (!r.finished) {
        if (trace.abandoned || r.abandoned) { status = 'timeout'; label = '超时放弃'; }
        else { status = 'pending'; label = '未完成'; }
      } else if (r.ok) {
        if (r.attributed) { status = 'ok'; label = '成功'; }
        else if (r.mediaSuccess || isDirectMediaRecord(r, trace)) {
          const resultUrl = trace.resultUrl ? normalizeUrlForCompare(trace.resultUrl) : '';
          const direct = Number(r.status) === 206
            || (resultUrl && normalizeUrlForCompare(r.url) === resultUrl)
            || MEDIA_EXT_RE.test(String(r.url || ''));
          status = 'media-ok'; label = direct ? '直链成功' : '媒体成功';
        } else if (trace.abandoned) { status = 'unattributed'; label = '未产出（已放弃）'; }
        else { status = 'no-result'; label = '无结果/未采用'; }
      } else if (r.timeout) {
        status = 'timeout'; label = '超时';
      } else {
        status = 'failed'; label = '失败';
      }
      const durationMs = r.finished
        ? Math.max(0, Number(r.durationMs) || 0)
        : Math.max(0, current - (Number(r.startedAt) || current));
      const noHttp = Boolean(r.blocked || r.notSelected);
      const responsePreview = String(r.preview || '').slice(0, MAX_TRACE_PREVIEW_CHARS);
      const failureSummary = status === 'ok' || status === 'media-ok' ? '' : summarizeFailureAttempt({
        backendKey: key,
        method: r.method || 'GET',
        status,
        label,
        statusCode: noHttp ? 0 : (Number(r.status) || 0),
        durationMs: Math.round(durationMs),
        phase: r.phase || '',
        error: r.error || '',
        responsePreview,
      });
      return {
        backendKey: key,
        key,
        host,
        path,
        method: r.method || 'GET',
        url: String(r.url || '').slice(0, 512),
        status,
        label,
        statusCode: noHttp ? 0 : (Number(r.status) || 0),
        durationMs: Math.round(durationMs),
        error: String(r.error || '').slice(0, 240),
        responsePreview,
        responseTruncated: Boolean(r.previewTruncated),
        failureSummary,
        route: { platform, quality },
        phase: r.phase || '',
        blocked: Boolean(r.blocked),
        notSelected: Boolean(r.notSelected),
        autoSkipped: Boolean(r.autoSkipped),
        disabledProbe: Boolean(r.disabledProbe),
        prefetch: Boolean(r.prefetch),
        contentType: String(r.contentType || ''),
      };
    });
  }

  return {
    // 查询/管理
    listSource,
    listAll,
    observedBackendCount,
    abandonedFailureCount,
    listSharedBackends(sourceNames = []) {
      return summarizeSharedBackends(listAll(sourceNames));
    },
    summarizeSharedBackends(sourceNames = []) {
      return summarizeSharedBackends(listAll(sourceNames));
    },
    flushStats,
    setPolicy,
    resetStats,
    resetAllCooldowns,
    reenableBackend,
    removeSource,
    clearAll,
    clearRuntime,
    setSourceBackendAllowlist,
    getSourceBackendAllowlist,
    acquireSourceBackendAllowlist,
    releaseSourceBackendAllowlist,
    retireSourceBackendAllowlist,
    // 运行时
    currentTrace,
    withTrace,
    traceForRequest,
    beginTrace,
    finishTrace,
    summarizeTrace,
    beginRequest,
    scheduleRequest,
    finishHttp,
    // 辅助（测试/调试）
    version: BACKENDS_VERSION,
    file: BACKENDS_FILE,
    statsFile: BACKEND_STATS_FILE,
  };
}
