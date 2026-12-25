// 控制台动态后端批量操作（纯逻辑，供 server 路由与测试共用）。

export const BACKEND_BULK_ACTIONS = ['disable-zero-ok', 'enable-all', 'enable', 'disable'];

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
    // 只针对已实际调用且成功数为 0 的后端；绝不触碰从未调用过的后端
    const zeroOk = backends.filter((b) => b && Number(b.calls) > 0 && Number(b.ok) === 0);
    matched = zeroOk.length;
    targets = zeroOk.filter((b) => b.enabled !== false);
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
    errors,
    source,
  };
}
