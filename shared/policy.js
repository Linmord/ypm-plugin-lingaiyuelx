// 「灰歌是否可播」由回落开关决定：开了回落就不该在列表层把歌标成不可播，
// 否则用户点不动，永远走不到 stream() 的回落链。
// 宿主设置改动后立即生效，所以每次读，不缓存。
export function booleanSettingEnabled(raw, defaultValue = true) {
  if (raw === undefined || raw === null) return defaultValue;
  if (raw === false || raw === 0) return false;
  // 宿主 boolean 设置的关闭值是空字符串 ""，不能只拦 "false" / "0"。
  return !['', '0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function fallbackEnabled() {
  if (typeof host === 'undefined' || typeof host.setting !== 'function') return true;
  return booleanSettingEnabled(host.setting('fallback'));
}

/** 官方判定不可播、但回落可能救回来时，保留可点击状态 */
export function playable(officialUnavailable) {
  return officialUnavailable ? !fallbackEnabled() : false;
}
