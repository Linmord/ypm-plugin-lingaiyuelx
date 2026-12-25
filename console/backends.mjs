// 控制台动态后端批量操作与评测选中校验（纯逻辑，供 server 路由与测试共用）。

import { normalizeBackendKey } from '../shared/lx-backends.js';

export const BACKEND_BULK_ACTIONS = ['disable-zero-ok', 'enable-all', 'enable', 'disable'];
export const CROSS_SOURCE_BULK_ACTIONS = ['enable', 'disable', 'toggle-auto-skip', 'reset-cooldown', 'reset-stats'];
export function normalizeCrossSourceBulkAction(action) {
  const raw = String(action || '').trim().toLowerCase();
  const aliases = {
    'auto-skip': 'toggle-auto-skip',
    'toggle-autoskip': 'toggle-auto-skip',
    'autoskip': 'toggle-auto-skip',
    'resetcooldown': 'reset-cooldown',
    'clear-stats': 'reset-stats',
    'resetstats': 'reset-stats',
  };
  return aliases[raw] || raw;
}

// 最后一次请求是否仍处于失败态：瞬时失败后已恢复 2xx 的后端不再算 0 成功后端（避免误禁辅助/令牌接口）
export function backendLastRequestFailed(b) {
  if (!b) return false;
  if (typeof b.lastRequestOk === 'boolean') return b.lastRequestOk === false;
  const status = Number(b.lastStatus) || 0;
  if (status >= 200 && status < 300) return false;
  return Number(b.fail) > 0;
}

export function isZeroOkFailedBackend(b) {
  return Boolean(b && b.musicCandidate !== false && Number(b.calls) > 0 && Number(b.fail) > 0
    && Number(b.ok) === 0 && backendLastRequestFailed(b));
}

export function bulkAllBackendAction(api, { action } = {}) {
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!['disable-zero-ok', 'enable-all'].includes(cleanAction)) throw new Error('不支持的全局批量操作');
  if (!api || typeof api.listSourceBackends !== 'function' || typeof api.setSourceBackendPolicy !== 'function') {
    throw new Error('当前插件版本不支持动态后端管理');
  }
  const listed = api.listSourceBackends();
  const sources = Array.isArray(listed) ? listed : [];
  const errors = [];
  const changes = [];
  let matched = 0;
  let changed = 0;
  let matchedSources = 0;
  let changedSources = 0;
  for (const item of sources) {
    if (!item || !item.name || !Array.isArray(item.backends)) continue;
    let targets = [];
    if (cleanAction === 'disable-zero-ok') {
      targets = item.backends.filter((b) => isZeroOkFailedBackend(b) && b.enabled !== false);
    } else {
      targets = item.backends.filter((b) => b && b.enabled === false);
    }
    const candidates = cleanAction === 'disable-zero-ok'
      ? item.backends.filter((b) => isZeroOkFailedBackend(b))
      : item.backends.filter((b) => b && b.enabled === false);
    if (candidates.length) matchedSources++;
    matched += candidates.length;
    if (!targets.length) continue;
    let sourceChanged = 0;
    const keys = [];
    for (const target of targets) {
      try {
        api.setSourceBackendPolicy({
          name: item.name,
          backendKey: target.key,
          patch: { enabled: cleanAction !== 'disable-zero-ok' },
        });
        sourceChanged++;
        changed++;
        keys.push(target.key);
      } catch (e) {
        errors.push({ name: item.name, key: target.key, error: e && e.message ? e.message : String(e) });
      }
    }
    if (sourceChanged) {
      changedSources++;
      changes.push({ name: item.name, changed: sourceChanged, keys });
    }
  }
  return {
    ok: errors.length === 0,
    action: cleanAction,
    matched,
    changed,
    skipped: Math.max(0, matched - changed),
    matchedSources,
    changedSources,
    sources: changes,
    keys: changes.flatMap((entry) => entry.keys.map((key) => entry.name + ' / ' + key)),
    errors,
  };
}

export function bulkBackendAction(api, { name, action, backendKeys } = {}) {
  const sourceName = String(name || '').trim();
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!sourceName) throw new Error('缺少音源名称');
  if (!BACKEND_BULK_ACTIONS.includes(cleanAction)) throw new Error('不支持的批量操作');
  if (!api || typeof api.listSourceBackends !== 'function' || typeof api.setSourceBackendPolicy !== 'function') {
    throw new Error('当前插件版本不支持动态后端管理');
  }
  const listed = api.listSourceBackends(sourceName);
  const backends = listed && Array.isArray(listed.backends) ? listed.backends : [];
  let matched = 0;
  let targets = [];
  if (cleanAction === 'disable-zero-ok') {
    // 只针对音乐候选后端中已实际调用、已有真实失败、成功数为 0 且“最后一次请求仍失败”的后端；
    // 纯 200 辅助接口（fail=0）、瞬时失败后恢复 200 的令牌接口以及从未调用后端绝不触碰
    const zeroOkFailed = backends.filter((b) => isZeroOkFailedBackend(b));
    matched = zeroOkFailed.length;
    targets = zeroOkFailed.filter((b) => b.enabled !== false);
  } else if (cleanAction === 'enable-all') {
    const disabled = backends.filter((b) => b && b.enabled === false);
    matched = disabled.length;
    targets = disabled;
  } else {
    const keys = Array.isArray(backendKeys)
      ? backendKeys.map((key) => String(key || '').trim()).filter(Boolean)
      : [];
    if (!keys.length) throw new Error('缺少 backendKeys');
    const wanted = new Set(keys);
    targets = backends.filter((b) => b && wanted.has(b.key));
    matched = targets.length;
    if (!targets.length) throw new Error('未找到指定后端');
  }
  const errors = [];
  let changed = 0;
  for (const target of targets) {
    try {
      const patch = cleanAction === 'disable-zero-ok' || cleanAction === 'disable'
        ? { enabled: false }
        : { enabled: true };
      api.setSourceBackendPolicy({ name: sourceName, backendKey: target.key, patch });
      changed++;
    } catch (e) {
      errors.push({ key: target.key, error: e && e.message ? e.message : String(e) });
    }
  }
  const source = api.listSourceBackends(sourceName);
  return {
    ok: errors.length === 0,
    action: cleanAction,
    matched,
    changed,
    skipped: Math.max(0, matched - changed),
    keys: targets.map((target) => target.key),
    errors,
    source,
  };
}

/**
 * 跨源批量管理：按唯一 backend key 在所有包含该 key 的音源上执行同一操作。
 * 只处理显式传入的 keys，绝不触碰未选中的 key；逐项收集错误并继续。
 */
export function bulkSharedBackendsAction(api, { action, keys, backendKeys } = {}) {
  const cleanAction = normalizeCrossSourceBulkAction(action);
  if (!CROSS_SOURCE_BULK_ACTIONS.includes(cleanAction)) throw new Error('不支持的跨源批量操作');
  if (!api || typeof api.listSourceBackends !== 'function') {
    throw new Error('当前插件版本不支持动态后端管理');
  }
  const rawKeys = keys !== undefined ? keys : backendKeys;
  if (!Array.isArray(rawKeys)) throw new Error('keys 必须为后端 key 数组');
  const cleanKeys = [];
  const wanted = new Set();
  for (const item of rawKeys) {
    const raw = String(item == null ? '' : item).trim();
    if (!raw) throw new Error('keys 包含空后端 key');
    const key = /^https?:\/\//i.test(raw) ? normalizeBackendKey('GET', raw) : raw;
    if (wanted.has(key)) continue;
    wanted.add(key);
    cleanKeys.push(key);
  }
  if (!cleanKeys.length) throw new Error('缺少 keys');
  if (cleanAction !== 'toggle-auto-skip' && typeof api.setSourceBackendPolicy !== 'function'
    && typeof api.resetSourceBackendStats !== 'function' && typeof api.resetSourceBackendCooldown !== 'function') {
    throw new Error('当前插件版本不支持动态后端管理');
  }
  const listed = api.listSourceBackends();
  const sources = Array.isArray(listed) ? listed : [];
  const errors = [];
  const changes = [];
  let matched = 0;
  let changed = 0;
  let matchedSources = 0;
  let changedSources = 0;
  for (const item of sources) {
    if (!item || !item.name || !Array.isArray(item.backends)) continue;
    const targets = item.backends.filter((b) => {
      if (!b) return false;
      const key = String(b.key || b.backendKey || '').trim();
      return key && wanted.has(key);
    });
    if (!targets.length) continue;
    matchedSources++;
    matched += targets.length;
    let sourceChanged = 0;
    const sourceKeys = [];
    for (const target of targets) {
      const key = String(target.key || target.backendKey || '').trim();
      try {
        if (cleanAction === 'enable' || cleanAction === 'disable') {
          if (typeof api.setSourceBackendPolicy !== 'function') throw new Error('当前插件版本不支持动态后端管理');
          api.setSourceBackendPolicy({ name: item.name, backendKey: key, patch: { enabled: cleanAction === 'enable' } });
        } else if (cleanAction === 'toggle-auto-skip') {
          if (typeof api.setSourceBackendPolicy !== 'function') throw new Error('当前插件版本不支持动态后端管理');
          api.setSourceBackendPolicy({ name: item.name, backendKey: key, patch: { autoSkip: target.autoSkip === false } });
        } else if (cleanAction === 'reset-cooldown') {
          if (typeof api.resetSourceBackendCooldown === 'function') {
            api.resetSourceBackendCooldown({ name: item.name, backendKey: key });
          } else if (typeof api.resetSourceBackendStats === 'function') {
            api.resetSourceBackendStats({ name: item.name, backendKey: key, mode: 'cooldown' });
          } else {
            throw new Error('当前插件版本不支持动态后端管理');
          }
        } else if (cleanAction === 'reset-stats') {
          if (typeof api.resetSourceBackendStats !== 'function') throw new Error('当前插件版本不支持动态后端管理');
          api.resetSourceBackendStats({ name: item.name, backendKey: key });
        }
        sourceChanged++;
        changed++;
        sourceKeys.push(key);
      } catch (e) {
        errors.push({ name: item.name, key, error: e && e.message ? e.message : String(e) });
      }
    }
    if (sourceChanged) {
      changedSources++;
      changes.push({ name: item.name, changed: sourceChanged, keys: sourceKeys });
    }
    if (sourceKeys.length < targets.length) {
      // 部分失败时仍保留已成功修改的条目
    }
  }
  return {
    ok: errors.length === 0,
    scope: 'all-sources',
    action: cleanAction,
    matched,
    changed,
    skipped: Math.max(0, matched - changed),
    matchedSources,
    changedSources,
    keys: cleanKeys,
    sources: changes,
    errors,
  };
}

/**
 * 校验 /api/evaluate/start 的可选 backends 选择：
 * { 源名: [backendKey...] }；null/undefined 表示不限定（向后兼容旧请求）。
 * 拒绝非对象/数组、空数组、空 key、未知源/后端 key，返回去重后的干净映射。
 */
export function validateEvaluationBackends(api, rawBackends) {
  if (rawBackends === undefined || rawBackends === null) return null;
  if (typeof rawBackends !== 'object' || Array.isArray(rawBackends)) {
    throw new Error('backends 必须为 { 音源名: [后端key...] } 对象');
  }
  const clean = {};
  for (const [rawName, rawList] of Object.entries(rawBackends)) {
    const name = String(rawName || '').trim();
    if (!name) throw new Error('backends 中包含空音源名');
    if (!Array.isArray(rawList)) throw new Error('音源「' + name + '」的 backends 必须为后端 key 数组');
    if (!rawList.length) throw new Error('音源「' + name + '」未选择任何后端');
    const keys = [];
    const seen = new Set();
    for (const item of rawList) {
      const key = String(item == null ? '' : item).trim();
      if (!key) throw new Error('音源「' + name + '」的 backends 包含空后端 key');
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    if (api && typeof api.listSourceBackends === 'function') {
      const listed = api.listSourceBackends(name);
      const available = new Set((listed && Array.isArray(listed.backends) ? listed.backends : [])
        .map((b) => b && (b.key || b.backendKey))
        .filter(Boolean));
      const unknown = keys.filter((key) => !available.has(key));
      if (unknown.length) {
        throw new Error('音源「' + name + '」未找到后端：' + unknown.slice(0, 3).join('、') + (unknown.length > 3 ? ' 等' : ''));
      }
    }
    clean[name] = keys;
  }
  return Object.keys(clean).length ? clean : null;
}
