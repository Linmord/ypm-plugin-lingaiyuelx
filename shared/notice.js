// 命中提示规则：官方音源与洛雪回落共用同一套弹窗、去重与补发状态。
const DEFAULT_NOTICE_MODE = 'unique';

const PENDING_TTL_MS = 15 * 60 * 1000;
const MEMORY_TTL_MS = 2 * 60 * 60 * 1000;
const START_DEDUPE_MS = 1500;
const LIVE_ACK_TTL_MS = 5000;
const PENDING_LIMIT = 32;
const MEMORY_LIMIT = 64;
const SEEN_LIMIT = 512;
const NOTICE_FILE = 'notice-memory.json';

const pendingNotices = new Map();
const noticeMemories = new Map();
const seenTracks = new Map();
let memoriesLoaded = false;

function normalizeNoticeMode(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (key === 'every' || key === '每次播放') return 'every';
  if (key === 'unique' || key === '非重复播放' || key === '首次播放') return 'unique';
  if (key === 'off' || key === '不提示') return 'off';
  return '';
}

export function currentNoticeMode() {
  try {
    if (typeof host !== 'undefined' && host && typeof host.setting === 'function') {
      return normalizeNoticeMode(host.setting('noticeMode')) || DEFAULT_NOTICE_MODE;
    }
  } catch (_) { /* 读不到设置时用默认规则 */ }
  return DEFAULT_NOTICE_MODE;
}

function splitNoticeId(value) {
  const at = value.indexOf(':');
  if (at <= 0) return { provider: '', id: value };
  const provider = value.slice(0, at);
  if (provider !== 'netease' && provider !== 'qq') return { provider: '', id: value };
  return { provider, id: value.slice(at + 1) };
}

export function sameNoticeTrack(a, b) {
  if (a == null || b == null) return false;
  const sa = String(a).trim();
  const sb = String(b).trim();
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const da = splitNoticeId(sa);
  const db = splitNoticeId(sb);
  if (da.provider && db.provider && da.provider !== db.provider) return false;
  return da.id === db.id;
}

function findEntryKey(map, trackId) {
  const key = String(trackId ?? '').trim();
  if (!key) return '';
  if (map.has(key)) return key;
  for (const candidate of map.keys()) {
    if (sameNoticeTrack(candidate, key)) return candidate;
  }
  return '';
}

function trimLimit(map, limit) {
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pruneNotices(now = Date.now()) {
  for (const [key, item] of pendingNotices) {
    if (!item || now - item.at > PENDING_TTL_MS) pendingNotices.delete(key);
  }
  trimLimit(pendingNotices, PENDING_LIMIT);
  for (const [key, item] of noticeMemories) {
    if (!item || now - item.at > MEMORY_TTL_MS) noticeMemories.delete(key);
  }
  trimLimit(noticeMemories, MEMORY_LIMIT);
  trimLimit(seenTracks, SEEN_LIMIT);
}

function filesApi() {
  return typeof host !== 'undefined' && host && host.files &&
    typeof host.files.readText === 'function' && typeof host.files.write === 'function'
    ? host.files : null;
}

function loadNoticeMemories() {
  if (memoriesLoaded) return;
  memoriesLoaded = true;
  try {
    const files = filesApi();
    if (!files) return;
    const text = files.readText(NOTICE_FILE);
    if (!text) return;
    const saved = JSON.parse(text);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const now = Date.now();
    for (const [key, item] of Object.entries(saved)) {
      if (!key || !item || !item.text) continue;
      const at = Number(item.at) || now;
      if (now - at > MEMORY_TTL_MS) continue;
      noticeMemories.set(key, {
        kind: item.kind === 'luoxue' ? 'luoxue' : 'official',
        text: String(item.text),
        at,
        liveAckAt: 0,
        startAt: Number(item.startAt) || 0,
      });
    }
    trimLimit(noticeMemories, MEMORY_LIMIT);
  } catch (_) { /* 提示记忆读取失败不影响播放 */ }
}

function persistNoticeMemories() {
  try {
    const files = filesApi();
    if (!files) return;
    const saved = {};
    for (const [key, item] of noticeMemories) {
      if (!item || !item.text) continue;
      saved[key] = { kind: item.kind, text: item.text, at: item.at, startAt: item.startAt || 0 };
    }
    files.write(NOTICE_FILE, JSON.stringify(saved));
  } catch (_) { /* 提示记忆写入失败不影响播放 */ }
}

function toastText(text) {
  try {
    if (typeof host === 'undefined' || !host || !host.ui || typeof host.ui.toast !== 'function') return false;
    host.ui.toast(text);
    return true;
  } catch (_) {
    return false;
  }
}

export function noticeSeen(trackId) {
  return Boolean(findEntryKey(seenTracks, trackId));
}

function rememberNoticeSeen(trackId) {
  const key = String(trackId ?? '').trim();
  if (!key) return;
  const existing = findEntryKey(seenTracks, key);
  if (existing) seenTracks.delete(existing);
  seenTracks.set(existing || key, Date.now());
  trimLimit(seenTracks, SEEN_LIMIT);
}

export function hasPendingNotice(trackId) {
  pruneNotices();
  return Boolean(findEntryKey(pendingNotices, trackId));
}

export function clearPendingNotice(trackId) {
  const key = findEntryKey(pendingNotices, trackId);
  if (key) pendingNotices.delete(key);
}

function rememberNotice(trackId, kind, text, options = {}) {
  const key = String(trackId ?? '').trim();
  if (!key || !text) return;
  const now = options.now || Date.now();
  const memKey = findEntryKey(noticeMemories, key) || key;
  const prev = noticeMemories.get(memKey);
  noticeMemories.delete(memKey);
  noticeMemories.set(memKey, {
    kind,
    text,
    at: now,
    liveAckAt: options.liveAck ? now : 0,
    startAt: Object.prototype.hasOwnProperty.call(options, 'startAt') ? options.startAt : (prev?.startAt || 0),
  });
  persistNoticeMemories();
}

/** 预取命中：暂存到歌曲真正开播时再提示。 */
export function deferNotice(trackId, kind, text) {
  const key = String(trackId ?? '').trim();
  const message = String(text ?? '').trim();
  if (!key || !message) return false;
  const mode = currentNoticeMode();
  if (mode === 'off') return false;
  if (mode === 'unique' && noticeSeen(key)) return false;
  const now = Date.now();
  pruneNotices(now);
  clearPendingNotice(key);
  pendingNotices.set(key, { kind, text: message, at: now });
  rememberNotice(key, kind, message, { now });
  pruneNotices(now);
  return true;
}

/** 当前就在播放目标歌曲：立即提示。 */
export function showLiveNotice(trackId, kind, text) {
  const key = String(trackId ?? '').trim();
  const message = String(text ?? '').trim();
  if (!key || !message) return false;
  const mode = currentNoticeMode();
  if (mode === 'off') return false;
  if (mode === 'unique' && noticeSeen(key)) return false;
  const now = Date.now();
  pruneNotices(now);
  const memKey = findEntryKey(noticeMemories, key);
  const prev = memKey ? noticeMemories.get(memKey) : null;
  if (prev && prev.liveAckAt && now - prev.liveAckAt <= LIVE_ACK_TTL_MS) return false;
  if (prev && prev.startAt && now - prev.startAt < START_DEDUPE_MS) return false;
  clearPendingNotice(key);
  if (!toastText(message)) return false;
  rememberNotice(key, kind, message, { now, liveAck: true });
  rememberNoticeSeen(key);
  pruneNotices(now);
  return true;
}

/** 歌曲真正开播：补发预取提示；unique 只提示一次，every 允许重播再提示。 */
export function consumeNoticeStart(trackId) {
  const key = String(trackId ?? '').trim();
  if (!key) return null;
  const mode = currentNoticeMode();
  const now = Date.now();
  pruneNotices(now);
  if (mode === 'off') {
    clearPendingNotice(key);
    const staleKey = findEntryKey(noticeMemories, key);
    if (staleKey) {
      noticeMemories.delete(staleKey);
      persistNoticeMemories();
    }
    return null;
  }
  const memKey = findEntryKey(noticeMemories, key);
  const mem = memKey ? noticeMemories.get(memKey) : null;
  if (mem && mem.liveAckAt) {
    if (now - mem.liveAckAt <= LIVE_ACK_TTL_MS) {
      mem.liveAckAt = 0;
      mem.startAt = now;
      persistNoticeMemories();
      return { shown: false, ack: true, kind: mem.kind, text: mem.text, trackId: key, storedKey: memKey };
    }
    mem.liveAckAt = 0;
  }
  const pendingKey = findEntryKey(pendingNotices, key);
  if (pendingKey) {
    const item = pendingNotices.get(pendingKey);
    pendingNotices.delete(pendingKey);
    if (item && item.text && now - item.at <= PENDING_TTL_MS) {
      if (mode === 'unique' && (noticeSeen(pendingKey) || noticeSeen(key))) return null;
      if (mem && mem.startAt && now - mem.startAt < START_DEDUPE_MS) return null;
      if (!toastText(item.text)) return null;
      rememberNotice(pendingKey, item.kind, item.text, { now, startAt: now });
      rememberNoticeSeen(pendingKey);
      pruneNotices(now);
      return {
        shown: true, kind: item.kind, text: item.text, trackId: key,
        storedKey: pendingKey, source: 'pending',
      };
    }
  }
  if (!mem || !mem.text || now - mem.at > MEMORY_TTL_MS) return null;
  if (mode === 'unique') {
    if (noticeSeen(memKey || key) || noticeSeen(key)) return null;
  } else if (mem.startAt && now - mem.startAt < START_DEDUPE_MS) {
    return null;
  }
  if (!toastText(mem.text)) return null;
  rememberNotice(memKey || key, mem.kind, mem.text, { now, startAt: now });
  rememberNoticeSeen(memKey || key);
  pruneNotices(now);
  return {
    shown: true, kind: mem.kind, text: mem.text, trackId: key,
    storedKey: memKey || key, source: 'memory',
  };
}

loadNoticeMemories();
