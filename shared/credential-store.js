// 凭据存储：登录态放在 host.files 的 credentials.json 里，由两个进程（播放器 QuickJS 与
// Node 控制台）每次操作都重读磁盘合并，不走 host.storage。
// 原因：宿主的 storage 只在首次访问时读入内存，之后每次 set 都整表回写文件——播放器内存里
// 还留着登录前的旧表，控制台登录后播放器任何一次写入都会把刚落盘的凭据整表覆盖掉（两个平台
// 一起报未登录）。files 每次读盘、读改写在同一同步段完成，不存在旧内存表回写问题。
// 旧存储里的凭据键只在凭据文件不存在时一次性迁入，文件一旦存在（哪怕为空）就不再回读旧键，
// 避免退出登录后又从旧存储里复活。无 host.files 的老宿主回落 host.storage 旧行为。
const FILE = 'credentials.json';
const LEGACY_KEYS = [
  'p:core:accounts:qq', 'p:core:active:qq',
  'p:core:accounts:netease', 'p:core:active:netease',
  'p:qq:session', 'p:qq:account', 'p:qq:sessionEpoch',
  'p:netease:cookies', 'p:netease:account', 'p:netease:sessionEpoch',
];

let cache = null;
let cacheText = null;
let seeded = false;

function filesApi() {
  return typeof host !== 'undefined' && host.files &&
    typeof host.files.readText === 'function' && typeof host.files.write === 'function'
    ? host.files : null;
}

function legacyGet(key) {
  try {
    return typeof host !== 'undefined' && host.storage ? host.storage.get(key) : undefined;
  } catch (_) {
    return undefined;
  }
}

function persist() {
  const files = filesApi();
  if (!files || !cache) return;
  const text = JSON.stringify(cache);
  try {
    files.write(FILE, text);
    cacheText = text;
  } catch (_) { /* 写失败时内存值仍保留在本次调用内，下次操作会重试落盘 */ }
}

function load() {
  const files = filesApi();
  if (!files) {
    cache = {};
    for (const key of LEGACY_KEYS) {
      const value = legacyGet(key);
      if (value !== undefined) cache[key] = value;
    }
    return cache;
  }
  let text = null;
  try {
    text = files.readText(FILE);
  } catch (_) {
    text = null;
  }
  if (typeof text === 'string' && text.trim()) {
    if (text === cacheText && cache) return cache;
    try {
      const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        cache = parsed;
        cacheText = text;
        seeded = true;
        return cache;
      }
    } catch (_) { /* 文件损坏时按缺失处理，走迁入逻辑 */ }
  }
  if (cache && text === cacheText) return cache;
  cache = {};
  cacheText = typeof text === 'string' ? text : null;
  if (!seeded) {
    seeded = true;
    let any = false;
    for (const key of LEGACY_KEYS) {
      const value = legacyGet(key);
      if (value !== undefined) {
        cache[key] = value;
        any = true;
      }
    }
    if (any) persist();
  }
  return cache;
}

export function credGet(key) {
  return load()[key];
}

export function credSet(key, value) {
  if (!filesApi()) {
    try {
      if (value === undefined) host.storage.remove(key);
      else host.storage.set(key, value);
    } catch (_) { /* 老宿主无存储时按未登录处理 */ }
    return;
  }
  const store = load();
  if (value === undefined) delete store[key];
  else store[key] = value;
  persist();
}

export function credRemove(key) {
  credSet(key, undefined);
}
