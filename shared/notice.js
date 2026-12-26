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

function noticeNow() {
  try {
    const value = Number(noticeWatchOptions.now());
    if (Number.isFinite(value)) return value;
  } catch (_) { /* fall back */ }
  return Date.now();
}

function pruneNotices(now = noticeNow()) {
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
  const now = options.now || noticeNow();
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
  if (currentNoticeMode() !== 'off') ensureNoticeWatch();
}

/** 预取命中：暂存到歌曲真正开播时再提示。 */
export function deferNotice(trackId, kind, text) {
  const key = String(trackId ?? '').trim();
  const message = String(text ?? '').trim();
  if (!key || !message) return false;
  const mode = currentNoticeMode();
  if (mode === 'off') return false;
  if (mode === 'unique' && noticeSeen(key)) return false;
  const now = noticeNow();
  pruneNotices(now);
  clearPendingNotice(key);
  pendingNotices.set(key, { kind, text: message, at: now });
  rememberNotice(key, kind, message, { now });
  pruneNotices(now);
  ensureNoticeWatch();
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
  const now = noticeNow();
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
  const now = noticeNow();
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

// ---------- 开播观察器：宿主不回调 playback/nowPlaying 时兜底所有开播（pending + memory） ----------
// 只要 noticeMode !== off 且仍有 pending 或 notice memory 就低频轮询 host.player.current()；
// 通过 trackId 切换、停止后重播/进度回零识别「新开播」，同曲暂停恢复不重复触发。
// 宿主 playback 事件与 live stream 成功仍走原路径，consumeNoticeStart 的 liveAck/startAt/noticeSeen 去重避免重复 toast。
const NOTICE_WATCH_INTERVAL_MS = 250;
const defaultNoticeWatchOptions = {
  intervalMs: NOTICE_WATCH_INTERVAL_MS,
  now: () => Date.now(),
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (id) => clearTimeout(id),
};
const noticeWatchOptions = { ...defaultNoticeWatchOptions };
let noticeStartHandler = null;
let noticeWatchTimer = null;
let noticeWatchScheduled = false;
let noticeWatchRunning = false;
let noticeWatchEpoch = 0;
let noticeWatchRestartPending = false;
const noticeWatchState = {
  activeTrackId: '',
  lastTrackId: '',
  lastPosition: null,
  observedStopped: false,
};

function resetNoticeWatchObservation() {
  noticeWatchState.activeTrackId = '';
  noticeWatchState.lastTrackId = '';
  noticeWatchState.lastPosition = null;
  noticeWatchState.observedStopped = false;
}

/** 测试/诊断可注入轮询间隔、时钟与定时器；传 null 恢复默认。 */
export function configureNoticeWatch(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'intervalMs')) {
    const value = Number(options.intervalMs);
    if (Number.isFinite(value) && value > 0) noticeWatchOptions.intervalMs = Math.max(1, Math.min(value, 60000));
  }
  if (Object.prototype.hasOwnProperty.call(options, 'now')) {
    noticeWatchOptions.now = options.now === null ? defaultNoticeWatchOptions.now
      : (typeof options.now === 'function' ? options.now : noticeWatchOptions.now);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'setTimeout')) {
    noticeWatchOptions.schedule = options.setTimeout === null ? defaultNoticeWatchOptions.schedule
      : (typeof options.setTimeout === 'function' ? options.setTimeout : noticeWatchOptions.schedule);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'clearTimeout')) {
    noticeWatchOptions.cancel = options.clearTimeout === null ? defaultNoticeWatchOptions.cancel
      : (typeof options.clearTimeout === 'function' ? options.clearTimeout : noticeWatchOptions.cancel);
  }
  stopNoticeWatch();
  ensureNoticeWatch();
}

/** 注册开播消费回调（index.js 注册 handleTrackStart）；注册时按当前 pending/memory 启动观察。 */
export function setNoticeStartHandler(handler) {
  noticeStartHandler = typeof handler === 'function' ? handler : null;
  if (noticeStartHandler) {
    resetNoticeWatchObservation();
    ensureNoticeWatch();
  } else {
    stopNoticeWatch();
  }
}

export function hasAnyPendingNotice() {
  pruneNotices(noticeNow());
  return pendingNotices.size > 0;
}

function cancelNoticeWatchTimer() {
  if (noticeWatchScheduled) {
    try { noticeWatchOptions.cancel(noticeWatchTimer); } catch (_) { /* 清理定时器失败不影响播放 */ }
  }
  noticeWatchScheduled = false;
  noticeWatchTimer = null;
}

export function stopNoticeWatch() {
  noticeWatchEpoch += 1;
  noticeWatchRestartPending = false;
  cancelNoticeWatchTimer();
  resetNoticeWatchObservation();
}

function hasNoticeWatchWork(now = noticeNow()) {
  pruneNotices(now);
  return pendingNotices.size > 0 || noticeMemories.size > 0;
}

function ensureNoticeWatch() {
  if (noticeWatchScheduled) return;
  if (noticeWatchRunning) {
    noticeWatchRestartPending = true;
    return;
  }
  if (!noticeStartHandler) return;
  try {
    if (currentNoticeMode() === 'off') return;
    if (!hasNoticeWatchWork()) return;
    const timer = noticeWatchOptions.schedule(() => {
      noticeWatchScheduled = false;
      noticeWatchTimer = null;
      noticeWatchTick();
    }, noticeWatchOptions.intervalMs);
    noticeWatchTimer = timer;
    noticeWatchScheduled = true;
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch (_) {
    noticeWatchScheduled = false;
    noticeWatchTimer = null;
  }
}

function noticeSnapshotStopped(state) {
  if (!state || typeof state !== 'object') return true;
  if (state.playing === false || state.playing === 0) return true;
  if (state.paused === true || state.stopped === true) return true;
  const status = String(state.status || state.state || '').trim().toLowerCase();
  return status === 'stopped' || status === 'paused' || status === 'idle';
}

function noticeSnapshotTrackId(state) {
  if (!state || typeof state !== 'object') return '';
  if (state.track && typeof state.track === 'object' && state.track.id != null) return String(state.track.id);
  if (typeof state.track === 'string' && state.track) return state.track;
  if (state.trackId != null) return String(state.trackId);
  return '';
}

function noticeSnapshotPosition(state) {
  if (!state || typeof state !== 'object') return null;
  const candidates = [
    state.position, state.currentTime, state.progress, state.time,
    state.played, state.playPosition, state.positionMs,
    state.track && typeof state.track === 'object' ? state.track.position : undefined,
  ];
  for (const value of candidates) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function isBackwardReset(previous, next) {
  if (!Number.isFinite(previous) || !Number.isFinite(next)) return false;
  if (previous <= 0.2) return false;
  return next <= Math.max(1, previous * 0.05);
}

async function noticeWatchTick() {
  if (noticeWatchRunning) return;
  noticeWatchRunning = true;
  const epoch = noticeWatchEpoch;
  try {
    if (currentNoticeMode() === 'off') return;
    const now = noticeNow();
    pruneNotices(now);
    const handler = noticeStartHandler;
    if (!handler || !hasNoticeWatchWork(now)) return;
    let state = null;
    try {
      if (typeof host === 'undefined' || !host || !host.player || typeof host.player.current !== 'function') return;
      state = await host.player.current();
    } catch (_) {
      return; // 读不到当前曲/权限缺失时静默，等待下一次轮询
    }
    if (epoch !== noticeWatchEpoch) return;
    const trackId = noticeSnapshotTrackId(state);
    const stopped = noticeSnapshotStopped(state);
    const position = noticeSnapshotPosition(state);
    const st = noticeWatchState;
    if (stopped) {
      st.observedStopped = true;
      if (trackId) {
        st.lastTrackId = trackId;
        if (position != null) st.lastPosition = position;
      }
      return;
    }
    if (!trackId) return;
    const sameActive = Boolean(st.activeTrackId) && sameNoticeTrack(st.activeTrackId, trackId);
    const backtracked = sameActive && isBackwardReset(st.lastPosition, position);
    const isNewStart = !sameActive || backtracked;
    const hasPending = Boolean(findEntryKey(pendingNotices, trackId));
    if (isNewStart) {
      st.activeTrackId = trackId;
      st.lastTrackId = trackId;
      st.lastPosition = position != null ? position : null;
      st.observedStopped = false;
      try { handler(trackId); } catch (_) { /* 提示失败不影响播放 */ }
      return;
    }
    if (position != null) st.lastPosition = position;
    st.observedStopped = false;
    if (hasPending) {
      try { handler(trackId); } catch (_) { /* 提示失败不影响播放 */ }
    }
  } catch (_) {
    /* 定时器/宿主异常不影响播放 */
  } finally {
    noticeWatchRunning = false;
    try {
      if (noticeWatchRestartPending) {
        noticeWatchRestartPending = false;
        ensureNoticeWatch();
      } else if (epoch !== noticeWatchEpoch) {
        cancelNoticeWatchTimer();
      } else if (currentNoticeMode() !== 'off' && hasNoticeWatchWork()) {
        ensureNoticeWatch();
      } else {
        cancelNoticeWatchTimer();
      }
    } catch (_) { cancelNoticeWatchTimer(); }
  }
}

loadNoticeMemories();
