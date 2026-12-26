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
  // 跨源同名后端切换自动跳过需收敛到同一目标值：只要还有任一条目开启自动跳过（含混合状态），统一关闭；全关闭时统一开启。
  const targetAutoSkipByKey = new Map();
  if (cleanAction === 'toggle-auto-skip') {
    for (const item of sources) {
      if (!item || !item.name || !Array.isArray(item.backends)) continue;
      for (const backend of item.backends) {
        if (!backend) continue;
        const key = String(backend.key || backend.backendKey || '').trim();
        if (!key || !wanted.has(key)) continue;
        const current = targetAutoSkipByKey.has(key) ? targetAutoSkipByKey.get(key) : { anyEnabled: false };
        if (backend.autoSkip !== false) current.anyEnabled = true;
        targetAutoSkipByKey.set(key, current);
      }
    }
  }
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
          const state = targetAutoSkipByKey.get(key) || { anyEnabled: target.autoSkip !== false };
          const nextAutoSkip = !state.anyEnabled;
          api.setSourceBackendPolicy({ name: item.name, backendKey: key, patch: { autoSkip: nextAutoSkip } });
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
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const clean = Object.create(null);
  for (const [rawName, rawList] of Object.entries(rawBackends)) {
    const name = String(rawName || '').trim();
    if (!name) throw new Error('backends 中包含空音源名');
    if (forbidden.has(name)) throw new Error('backends 中包含非法音源名：' + name);
    if (!Array.isArray(rawList)) throw new Error('音源「' + name + '」的 backends 必须为后端 key 数组');
    if (!rawList.length) throw new Error('音源「' + name + '」未选择任何后端');
    const keys = [];
    const seen = new Set();
    for (const item of rawList) {
      const key = String(item == null ? '' : item).trim();
      if (!key) throw new Error('音源「' + name + '」的 backends 包含空后端 key');
      if (forbidden.has(key)) throw new Error('音源「' + name + '」的 backends 包含非法后端 key：' + key);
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
  const names = Object.keys(clean);
  if (!names.length) return null;
  const result = {};
  for (const name of names) result[name] = clean[name];
  return result;
}


function backendRouteHasPlatform(backend, platform) {
  const table = backend && backend.routes && backend.routes[platform];
  if (!table || typeof table !== 'object') return false;
  for (const cell of Object.values(table)) {
    if (!cell || typeof cell !== 'object') continue;
    if ((Number(cell.calls) || 0) > 0 || (Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0) return true;
  }
  return false;
}

function evaluationCellPassed(cell) {
  if (!cell || typeof cell !== 'object') return false;
  if (cell.ok === true) return true;
  const state = String(cell.state || '').trim().toLowerCase();
  const status = String(cell.status || '').trim().toLowerCase();
  return state === 'ok' || state === 'media-ok' || status === 'ok' || status === 'media-ok';
}

function collectCellAttempts(cell) {
  const entries = [];
  const attempts = Array.isArray(cell && cell.attempts) ? cell.attempts : [];
  for (const attempt of attempts) {
    const backends = Array.isArray(attempt && attempt.backends) ? attempt.backends : [];
    for (const item of backends) {
      if (item && typeof item === 'object') entries.push(item);
    }
  }
  if (!entries.length && Array.isArray(cell && cell.backendTrace)) {
    for (const item of cell.backendTrace) {
      if (item && typeof item === 'object') entries.push(item);
    }
  }
  return entries;
}

/**
 * 应用评测结果：仅保留本次评测成功的当前平台后端，禁用当前平台范围内未成功的后端。
 * - 成功仅来自已达标 cell（ok===true 或 state/status 为 ok/media-ok）中 attempts[].backends / backendTrace 的 ok/media-ok 归因；
 * - 禁用范围仅限当前平台相关后端：本次选中/尝试的 keys + 当前平台 routes[platform] 有记录的后端；
 * - 无成功或无归因的音源默认跳过（skippedNoSuccess / skippedNoAttribution），不修改其策略；
 * - 成功后端重新启用并清理冷却/自动跳过/失败状态；已禁用且未成功的保持禁用；多次调用幂等。
 */
export function applyEvaluationResultAction(api, { job, platform, sourceName } = {}) {
  if (!api || typeof api.listSourceBackends !== 'function' || typeof api.setSourceBackendPolicy !== 'function') {
    throw new Error('当前插件版本不支持动态后端管理');
  }
  if (!job || typeof job !== 'object' || !job.id) throw new Error('缺少评测任务');
  const status = String(job.status || '').trim().toLowerCase();
  if (status === 'running') throw new Error('评测仍在运行，请等待完成或停止后再应用结果');
  if (!['done', 'cancelled'].includes(status)) {
    throw new Error('仅支持已完成或已停止的评测任务（当前状态：' + (status || '未知') + '）');
  }
  const platformName = String(platform || job.platform || '').trim();
  if (!platformName) throw new Error('缺少评测平台');
  if (job.platform && platformName !== String(job.platform)) {
    throw new Error('评测平台与任务平台不一致');
  }
  const results = Array.isArray(job.results) ? job.results : [];
  const wantedName = String(sourceName || '').trim();
  const targetItems = wantedName
    ? results.filter((item) => item && item.name === wantedName)
    : results;
  if (wantedName && !targetItems.length) throw new Error('评测结果中未找到音源「' + wantedName + '」');
  if (!targetItems.length) throw new Error('评测任务没有可应用的结果');

  const errors = [];
  const enabledKeys = [];
  const disabledKeys = [];
  const skippedNoSuccess = [];
  const skippedNoAttribution = [];
  const untouchedKeys = [];
  const changes = [];
  let enabled = 0;
  let disabled = 0;
  let enabledChanged = 0;
  let disabledChanged = 0;
  let untouched = 0;

  for (const item of targetItems) {
    if (!item || !item.name) continue;
    const name = String(item.name);
    const listed = api.listSourceBackends(name);
    const available = listed && Array.isArray(listed.backends) ? listed.backends : [];
    if (!available.length) {
      skippedNoAttribution.push(name);
      continue;
    }
    const availableByKey = new Map();
    for (const backend of available) {
      const key = String(backend && (backend.key || backend.backendKey) || '').trim();
      if (key) availableByKey.set(key, backend);
    }
    const selectedKeys = new Set(
      (Array.isArray(item.selectedBackends) ? item.selectedBackends : [])
        .map((key) => String(key == null ? '' : key).trim()).filter(Boolean),
    );
    const attemptedKeys = new Set();
    const successKeys = new Set();
    let okCells = 0;
    const cells = Array.isArray(item.cells)
      ? item.cells
      : (item.cells && typeof item.cells === 'object' ? Object.values(item.cells) : []);
    for (const cell of cells) {
      if (!cell || typeof cell !== 'object') continue;
      const attempts = collectCellAttempts(cell);
      for (const entry of attempts) {
        const key = String(entry.backendKey || entry.key || '').trim();
        if (key) attemptedKeys.add(key);
      }
      if (!evaluationCellPassed(cell)) continue;
      okCells++;
      for (const entry of attempts) {
        const entryStatus = String(entry.status || '').trim().toLowerCase();
        if (entryStatus !== 'ok' && entryStatus !== 'media-ok') continue;
        const key = String(entry.backendKey || entry.key || '').trim();
        if (key) successKeys.add(key);
      }
    }

    const scopeKeys = new Set();
    for (const [key, backend] of availableByKey) {
      if (selectedKeys.has(key) || attemptedKeys.has(key) || backendRouteHasPlatform(backend, platformName)) {
        scopeKeys.add(key);
      }
    }
    const validSuccess = [...successKeys].filter((key) => availableByKey.has(key));
    if (!validSuccess.length) {
      if (okCells > 0) skippedNoAttribution.push(name);
      else skippedNoSuccess.push(name);
      continue;
    }
    for (const key of validSuccess) scopeKeys.add(key);

    const successSet = new Set(validSuccess);
    const untouchedForSource = [];
    for (const key of availableByKey.keys()) {
      if (!scopeKeys.has(key)) {
        untouched++;
        untouchedKeys.push(name + ' / ' + key);
        untouchedForSource.push(key);
      }
    }

    const sourceEnabled = [];
    const sourceDisabled = [];
    for (const key of validSuccess) {
      const backend = availableByKey.get(key);
      const needsFix = backend.enabled === false
        || backend.coolingDown === true
        || backend.autoSkipping === true
        || backend.softQuarantined === true
        || Number(backend.autoSkipStage) > 0
        || Number(backend.consecutiveFailures) > 0
        || Number(backend.autoSkipped) > 0
        || backend.lastRequestOk === false;
      try {
        if (needsFix) {
          if (typeof api.reenableSourceBackendAfterProbe === 'function') {
            api.reenableSourceBackendAfterProbe({ name, backendKey: key, platform: platformName });
          } else {
            api.setSourceBackendPolicy({ name, backendKey: key, patch: { enabled: true, resetCooldown: true } });
            if (typeof api.resetSourceBackendCooldown === 'function') {
              api.resetSourceBackendCooldown({ name, backendKey: key });
            }
          }
          enabledChanged++;
        }
        enabled++;
        sourceEnabled.push(key);
        enabledKeys.push(name + ' / ' + key);
      } catch (e) {
        errors.push({ name, key, error: e && e.message ? e.message : String(e) });
      }
    }

    for (const [key, backend] of availableByKey) {
      if (!scopeKeys.has(key) || successSet.has(key)) continue;
      try {
        if (backend.enabled !== false) {
          api.setSourceBackendPolicy({ name, backendKey: key, patch: { enabled: false } });
          disabledChanged++;
        }
        disabled++;
        sourceDisabled.push(key);
        disabledKeys.push(name + ' / ' + key);
      } catch (e) {
        errors.push({ name, key, error: e && e.message ? e.message : String(e) });
      }
    }

    changes.push({
      name,
      enabled: sourceEnabled,
      disabled: sourceDisabled,
      untouched: untouchedForSource,
    });
  }

  const skipped = skippedNoSuccess.length + skippedNoAttribution.length;
  return {
    ok: errors.length === 0,
    jobId: job.id,
    platform: platformName,
    status,
    enabled,
    disabled,
    enabledChanged,
    disabledChanged,
    skipped,
    skippedNoSuccess,
    skippedNoAttribution,
    untouched,
    enabledKeys,
    disabledKeys,
    untouchedKeys,
    sources: changes,
    errors,
  };
}
