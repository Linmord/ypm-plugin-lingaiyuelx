// 后端持久统计 + 跨源归纳去重 + 一键选取/跨源批量 回归测试（全部本地 mock，不访问外网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createBackendManager, summarizeSharedBackends, BACKEND_STATS_FILE, BACKEND_STATS_VERSION,
  BACKENDS_FILE, MAX_BACKENDS_PER_SOURCE,
} from '../shared/lx-backends.js';
import { bulkSharedBackendsAction } from '../console/backends.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    readText(name) { return map.has(name) ? map.get(name) : ''; },
    write(name, text) { map.set(name, String(text)); },
  };
}

function makeClock(start = 1000) {
  const clock = { value: start };
  return clock;
}

function makeManager(files, clock, extra = {}) {
  return createBackendManager({
    files,
    now: () => clock.value,
    persistDebounceMs: 0,
    ...extra,
  });
}

function simulateSuccess(manager, { source, platform = 'tx', quality = 'flac', url, resultUrl }) {
  const trace = manager.beginTrace({ source, platform, quality });
  const plan = manager.beginRequest({ source, method: 'GET', url, trace });
  assert.equal(plan.action, 'run');
  manager.scheduleRequest(plan, () => {
    manager.finishHttp(plan, { status: 200, body: JSON.stringify({ url: resultUrl }), contentType: 'application/json' });
  });
  manager.finishTrace(trace, { ok: true, url: resultUrl });
  return trace;
}

function simulateFailure(manager, { source, platform = 'tx', quality = 'flac', url, status = 500 }) {
  const trace = manager.beginTrace({ source, platform, quality });
  const plan = manager.beginRequest({ source, method: 'GET', url, trace });
  assert.equal(plan.action, 'run');
  manager.scheduleRequest(plan, () => {
    manager.finishHttp(plan, { status, body: 'upstream error', contentType: 'text/plain' });
  });
  manager.finishTrace(trace, { ok: false, error: 'HTTP ' + status });
  return trace;
}

function backendOf(listed, key) {
  return listed.backends.find((b) => b.key === key || b.backendKey === key);
}

test('统计持久化：ok/fail/routes 落盘，重启恢复历史后端与策略并列，reset/删除清理', () => {
  const files = makeFiles();
  const clock = makeClock(1000);
  const okKey = 'api.persist.test/music/url';
  const failKey = 'api.broken.test/music/url';
  const okUrl = 'https://api.persist.test/music/url?song=1';
  const failUrl = 'https://api.broken.test/music/url?song=1';
  const resultUrl = 'https://cdn.example.test/audio/1.mp3';

  const m1 = makeManager(files, clock);
  simulateSuccess(m1, { source: '持久源', platform: 'tx', quality: 'flac', url: okUrl, resultUrl });
  clock.value = 2000;
  simulateFailure(m1, { source: '持久源', platform: 'tx', quality: '320k', url: failUrl, status: 502 });
  clock.value = 3000;
  m1.setPolicy('持久源', failKey, { enabled: false });
  m1.setPolicy('持久源', 'api.policyonly.test/music/url', { enabled: false });
  m1.flushStats();

  assert.ok(files.map.has(BACKEND_STATS_FILE), '统计应写入独立持久化文件');
  const saved = JSON.parse(files.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.version, BACKEND_STATS_VERSION);
  assert.ok(saved.sources['持久源'][okKey]);
  assert.equal(saved.sources['持久源'][okKey].ok, 1);
  assert.equal(saved.sources['持久源'][okKey].calls, 1);
  assert.equal(saved.sources['持久源'][okKey].routes.tx.flac.ok, 1);
  assert.equal(saved.sources['持久源'][failKey].fail, 1);
  assert.equal(saved.sources['持久源'][failKey].routes.tx['320k'].fail, 1);
  assert.equal(saved.sources['持久源'][okKey].autoSkipUntil, undefined, '不应持久化瞬时自动跳过时间');

  // 模拟进程重启：新 manager 读取同一文件，历史统计恢复为 runtime
  const m2 = makeManager(files, clock);
  const listed = m2.listSource('持久源');
  const okBackend = backendOf(listed, okKey);
  const failBackend = backendOf(listed, failKey);
  const policyOnly = backendOf(listed, 'api.policyonly.test/music/url');
  assert.ok(okBackend, '重启后应列出历史成功后端');
  assert.equal(okBackend.calls, 1);
  assert.equal(okBackend.ok, 1);
  assert.equal(okBackend.fail, 0);
  assert.equal(okBackend.enabled, true);
  assert.equal(okBackend.historical, true);
  assert.equal(okBackend.restored, true);
  assert.equal(okBackend.lastSuccessAt, 1000, 'lastSuccessAt 应保留历史成功时间');
  assert.equal(okBackend.routes.tx.flac.ok, 1);
  assert.equal(okBackend.routes.tx.flac.calls, 1);
  assert.ok(failBackend, '重启后应列出持久策略后端');
  assert.equal(failBackend.enabled, false);
  assert.equal(failBackend.fail, 1);
  assert.equal(failBackend.historical, true);
  assert.equal(policyOnly.enabled, false, '仅策略无统计的后端也应列出');
  assert.equal(policyOnly.calls, 0);
  assert.equal(policyOnly.historical, false);
  assert.equal(m2.observedBackendCount('持久源', 'tx'), 2, '恢复的历史成功/失败路由应计入动态后端观察数');

  // 历史后端再次真实调用后不再标记 historical
  clock.value = 4000;
  simulateSuccess(m2, { source: '持久源', platform: 'tx', quality: 'flac', url: okUrl, resultUrl });
  const afterLive = backendOf(m2.listSource('持久源'), okKey);
  assert.equal(afterLive.historical, false);
  assert.equal(afterLive.restored, true);
  assert.equal(afterLive.calls, 2);
  assert.equal(afterLive.ok, 2);

  // resetStats 清理持久统计：重新初始化后不再出现（无策略时）
  m2.resetStats('持久源', okKey);
  const m3 = makeManager(files, clock);
  assert.equal(backendOf(m3.listSource('持久源'), okKey), undefined, '清统计应清除持久统计条目');

  // removeSource 清理该源持久统计与策略
  m3.removeSource('持久源');
  const savedAfterRemove = JSON.parse(files.map.get(BACKEND_STATS_FILE));
  assert.equal(savedAfterRemove.sources['持久源'], undefined);
  assert.equal(JSON.parse(files.map.get(BACKENDS_FILE)).sources['持久源'], undefined);

  // 重启后直接删除一个源，不应丢失其它源尚未加载的历史统计；listAll 应包含纯历史源
  const files2 = makeFiles();
  const clock2 = makeClock(7000);
  const mKeepSeed = makeManager(files2, clock2);
  simulateSuccess(mKeepSeed, {
    source: '保留源', platform: 'tx', quality: 'flac',
    url: 'https://api.keep.test/music/url', resultUrl: 'https://cdn.example.test/keep.mp3',
  });
  simulateSuccess(mKeepSeed, {
    source: '待删源', platform: 'tx', quality: 'flac',
    url: 'https://api.drop.test/music/url', resultUrl: 'https://cdn.example.test/drop.mp3',
  });
  mKeepSeed.flushStats();
  const mDelete = makeManager(files2, clock2);
  const allNames = mDelete.listAll().map((item) => item.name).sort();
  assert.deepEqual(allNames, ['保留源', '待删源']);
  const mDelete2 = makeManager(files2, clock2);
  mDelete2.removeSource('待删源');
  const mCheck = makeManager(files2, clock2);
  assert.equal(backendOf(mCheck.listSource('保留源'), 'api.keep.test/music/url').ok, 1, '删除其它源不应清掉历史统计');
  assert.equal(mCheck.listSource('待删源').backends.length, 0);
});

test('统计持久化：debounce 写盘、异常/损坏文件安全降级与每源 80 上限', async () => {
  const files = makeFiles();
  const clock = makeClock(100);
  const m1 = makeManager(files, clock, { persistDebounceMs: 30 });
  simulateSuccess(m1, {
    source: '延迟源', platform: 'tx', quality: '128k',
    url: 'https://api.debounce.test/music/url', resultUrl: 'https://cdn.example.test/a.mp3',
  });
  assert.equal(files.map.has(BACKEND_STATS_FILE), false, 'debounce 期间不应立即写盘');
  m1.flushStats();
  assert.equal(files.map.has(BACKEND_STATS_FILE), true, 'flush 后应落盘');

  // 损坏 JSON：安全降级为空统计，不抛错
  files.map.set(BACKEND_STATS_FILE, '{bad json');
  const broken = makeManager(files, clock);
  assert.deepEqual(broken.listSource('任意源').backends, []);

  // 版本不匹配/非法结构：安全降级
  files.map.set(BACKEND_STATS_FILE, JSON.stringify({ version: 999, sources: { 源: { 'api.x/music/url': { calls: 5, ok: 5 } } } }));
  const wrongVersion = makeManager(files, clock);
  assert.deepEqual(wrongVersion.listSource('源').backends, []);

  // 每源 80 上限：超出时按 lastSeen 最新保留 80 条，截断更旧数据
  const many = {};
  for (let i = 0; i < 95; i++) {
    many['api.cap.test/music/' + i] = {
      calls: 1, ok: 1, fail: 0, lastSeen: 1000 + i, lastOkAt: 1000 + i,
      musicCandidate: true,
      routes: { tx: { flac: { calls: 1, ok: 1, fail: 0, lastSeen: 1000 + i, lastSuccessAt: 1000 + i } } },
    };
  }
  files.map.set(BACKEND_STATS_FILE, JSON.stringify({ version: BACKEND_STATS_VERSION, updatedAt: 2000, sources: { 上限源: many } }));
  const capped = makeManager(files, clock);
  const cappedList = capped.listSource('上限源');
  assert.equal(cappedList.backends.length, MAX_BACKENDS_PER_SOURCE);
  assert.equal(backendOf(cappedList, 'api.cap.test/music/0'), undefined, '最旧数据应被截断');
  assert.ok(backendOf(cappedList, 'api.cap.test/music/94'), '最新数据应保留');

  // 负数/脏数据被钳制，不产生负统计
  files.map.set(BACKEND_STATS_FILE, JSON.stringify({
    version: BACKEND_STATS_VERSION,
    sources: { 脏源: { 'api.dirty.test/music/url': { calls: -5, ok: 'x', fail: 2, routes: { tx: { flac: { calls: -1, ok: -2, fail: 1 } } } } } },
  }));
  const dirty = makeManager(files, clock);
  const dirtyBackend = backendOf(dirty.listSource('脏源'), 'api.dirty.test/music/url');
  assert.ok(dirtyBackend);
  assert.equal(dirtyBackend.calls, 0);
  assert.equal(dirtyBackend.ok, 0);
  assert.equal(dirtyBackend.fail, 2);
  assert.equal(dirtyBackend.routes.tx.flac.calls, 0);
  assert.equal(dirtyBackend.routes.tx.flac.ok, 0);
});

test('拾光场景回归：重启后列表同时包含持久 disabled 策略与历史成功后端，不再显示为“只有已禁用”', () => {
  const files = makeFiles();
  const clock = makeClock(5000);
  const source = '拾光音源';
  const disabledKey = 'c.wwwweb.top/music/url';
  const successKeys = [
    'api.vkeys.cn/music/tencent/song/link',
    'api.vkeys.cn/music/netease/song',
    'api.qijieya.cn/meting',
  ];
  const m1 = makeManager(files, clock);
  for (let i = 0; i < successKeys.length; i++) {
    const key = successKeys[i];
    const platform = key.includes('netease') ? 'wy' : 'tx';
    simulateSuccess(m1, {
      source, platform, quality: platform === 'tx' ? 'flac' : '320k',
      url: 'https://' + key + '?id=' + (i + 1),
      resultUrl: 'https://cdn.example.test/shiguang/' + i + '.mp3',
    });
    clock.value += 10;
  }
  // 早先失败后被持久禁用的策略，从未有调用统计
  m1.setPolicy(source, disabledKey, { enabled: false });
  m1.flushStats();

  const m2 = makeManager(files, clock);
  const listed = m2.listSource(source);
  const disabled = backendOf(listed, disabledKey);
  assert.ok(disabled);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.calls, 0);
  assert.equal(disabled.ok, 0);
  assert.equal(disabled.hasPolicy, true);
  assert.ok(disabled.policyUpdatedAt > 0, '禁用策略应带更新时间/说明');

  const historicalSuccess = listed.backends.filter((b) => b.historical && b.ok > 0 && b.enabled !== false);
  assert.equal(historicalSuccess.length, successKeys.length, '历史成功后端应全部可见且保持启用');
  for (const key of successKeys) {
    const backend = backendOf(listed, key);
    assert.ok(backend, '缺少历史成功后端：' + key);
    assert.ok(backend.ok > 0);
    assert.ok(backend.routes && Object.keys(backend.routes).length > 0);
    assert.equal(backend.historical, true);
  }
  assert.ok(listed.backends.length >= successKeys.length + 1, '列表不能只剩两条已禁用策略');
  assert.ok(m2.observedBackendCount(source, 'tx') >= 2, '健康检查通过时动态多后端计数不应退化为 0');
  // 历史成功后端存在且启用，与“健康检查全绿”一致，不会出现全禁用的矛盾展示
  assert.ok(listed.backends.some((b) => b.enabled !== false && b.ok > 0));
});

test('跨源归纳去重：唯一 key 聚合 sources/统计/routes/混合状态；同域不同路径不合并；纯策略也合并', () => {
  const files = makeFiles();
  const clock = makeClock(100);
  const sharedKey = 'api.shared.test/music/url';
  const otherPathKey = 'api.shared.test/music/other';
  const policyKey = 'api.policy-only.test/music/url';
  const m = makeManager(files, clock);
  simulateSuccess(m, {
    source: '源A', platform: 'tx', quality: 'flac',
    url: 'https://' + sharedKey + '?a=1', resultUrl: 'https://cdn.example.test/a.mp3',
  });
  clock.value += 10;
  simulateSuccess(m, {
    source: '源B', platform: 'tx', quality: 'flac',
    url: 'https://' + sharedKey + '?b=1', resultUrl: 'https://cdn.example.test/b1.mp3',
  });
  clock.value += 10;
  simulateSuccess(m, {
    source: '源B', platform: 'tx', quality: '320k',
    url: 'https://' + sharedKey + '?b=2', resultUrl: 'https://cdn.example.test/b2.mp3',
  });
  simulateSuccess(m, {
    source: '源A', platform: 'tx', quality: 'flac',
    url: 'https://' + otherPathKey + '?a=1', resultUrl: 'https://cdn.example.test/other.mp3',
  });
  // 源A禁用共享 key；源C仅有同 key 的禁用策略（无统计）；源B保持启用 => 混合
  m.setPolicy('源A', sharedKey, { enabled: false });
  m.setPolicy('源C', sharedKey, { enabled: false });
  // 两个源都只有策略没有统计，同样合并
  m.setPolicy('源A', policyKey, { enabled: false });
  m.setPolicy('源B', policyKey, { enabled: true });

  const shared = m.listSharedBackends();
  const item = shared.find((entry) => entry.key === sharedKey);
  assert.ok(item);
  assert.equal(item.key, sharedKey);
  assert.equal(item.host, 'api.shared.test');
  assert.equal(item.path, '/music/url');
  assert.equal(item.sourceCount, 3);
  assert.equal(item.shared, true);
  assert.deepEqual(item.sources.map((s) => s.name).sort(), ['源A', '源B', '源C']);
  assert.equal(item.calls, 3);
  assert.equal(item.ok, 3);
  assert.equal(item.fail, 0);
  assert.equal(item.hasSuccess, true);
  assert.equal(item.mixed, true);
  assert.equal(item.enabledEverywhere, false);
  assert.equal(item.disabledEverywhere, false);
  assert.equal(item.routes.tx.flac.ok, 2, '跨源同档位 ok 应合并');
  assert.equal(item.routes.tx.flac.calls, 2);
  assert.equal(item.routes.tx.flac.success, true);
  assert.equal(item.routes.tx['320k'].ok, 1);
  const srcA = item.sources.find((s) => s.name === '源A');
  const srcB = item.sources.find((s) => s.name === '源B');
  const srcC = item.sources.find((s) => s.name === '源C');
  assert.equal(srcA.enabled, false);
  assert.equal(srcB.enabled, true);
  assert.equal(srcC.enabled, false);
  assert.equal(srcC.calls, 0);
  assert.equal(srcA.ok, 1);
  assert.equal(srcB.ok, 2);

  const otherPath = shared.find((entry) => entry.key === otherPathKey);
  assert.ok(otherPath, '同域不同路径应独立成条');
  assert.equal(otherPath.sourceCount, 1);
  assert.equal(otherPath.ok, 1);
  assert.notEqual(otherPath.key, sharedKey);

  const policyOnly = shared.find((entry) => entry.key === policyKey);
  assert.ok(policyOnly, '只共享策略无统计的 key 也应合并');
  assert.equal(policyOnly.sourceCount, 2);
  assert.equal(policyOnly.ok, 0);
  assert.equal(policyOnly.hasSuccess, false);
  assert.equal(policyOnly.mixed, true);
  assert.equal(policyOnly.calls, 0);

  // 排序：有成功（且共享更广/成功更多）靠前，0 成功靠后
  const keys = shared.map((entry) => entry.key);
  assert.equal(keys[0], sharedKey);
  assert.ok(keys.indexOf(otherPathKey) < keys.indexOf(policyKey), '有成功应排在 0 成功之前');

  // 纯函数与 manager 结果一致
  const pure = summarizeSharedBackends(m.listAll());
  assert.deepEqual(pure.map((entry) => entry.key), keys);
  assert.equal(pure.find((entry) => entry.key === sharedKey).ok, 3);
});

test('跨源批量管理：按 keys 启用/禁用/自动跳过/重置冷却/清统计，不影响未选 key，校验参数与错误', () => {
  const sources = [
    {
      name: '批量源A',
      backends: [
        { key: 'api.shared.test/music/url', enabled: true, autoSkip: true },
        { key: 'api.shared.test/music/keep', enabled: true, autoSkip: true },
      ],
    },
    {
      name: '批量源B',
      backends: [
        { key: 'api.shared.test/music/url', enabled: true, autoSkip: false },
        { key: 'api.other.test/music/url', enabled: true, autoSkip: true },
      ],
    },
  ];
  const calls = [];
  const policies = new Map();
  const resetCalls = [];
  const api = {
    listSourceBackends() { return sources; },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      calls.push({ name, backendKey, patch });
      policies.set(name + '|' + backendKey, patch);
      const src = sources.find((s) => s.name === name);
      const backend = src && src.backends.find((b) => b.key === backendKey);
      if (backend) Object.assign(backend, patch);
      return { key: backendKey, ...patch };
    },
    resetSourceBackendCooldown({ name, backendKey }) { resetCalls.push(['cooldown', name, backendKey]); },
    resetSourceBackendStats({ name, backendKey, mode }) { resetCalls.push([mode || 'stats', name, backendKey]); },
  };
  const key = 'api.shared.test/music/url';

  const disabled = bulkSharedBackendsAction(api, { action: 'disable', keys: [key, key] });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.scope, 'all-sources');
  assert.equal(disabled.matched, 2);
  assert.equal(disabled.changed, 2);
  assert.equal(disabled.matchedSources, 2);
  assert.equal(disabled.changedSources, 2);
  assert.deepEqual(disabled.keys, [key]);
  assert.deepEqual(calls.map((c) => [c.name, c.backendKey, c.patch.enabled]), [
    ['批量源A', key, false],
    ['批量源B', key, false],
  ]);
  assert.ok(!calls.some((c) => c.backendKey !== key), '不能波及未选中的 key');

  calls.length = 0;
  const enabled = bulkSharedBackendsAction(api, { action: 'enable', backendKeys: [key] });
  assert.equal(enabled.changed, 2);
  assert.deepEqual(calls.map((c) => c.patch.enabled), [true, true]);

  calls.length = 0;
  const toggled = bulkSharedBackendsAction(api, { action: 'toggle-auto-skip', keys: [key] });
  assert.equal(toggled.changed, 2);
  // 混合状态（A 开启 / B 关闭）跨源切换必须收敛到同一目标值：统一关闭自动跳过。
  assert.deepEqual(calls.map((c) => [c.name, c.patch.autoSkip]), [['批量源A', false], ['批量源B', false]]);

  const cooldown = bulkSharedBackendsAction(api, { action: 'reset-cooldown', keys: [key] });
  assert.equal(cooldown.changed, 2);
  assert.deepEqual(resetCalls.filter((r) => r[0] === 'cooldown').map((r) => r[1]), ['批量源A', '批量源B']);

  const stats = bulkSharedBackendsAction(api, { action: 'reset-stats', keys: [key] });
  assert.equal(stats.changed, 2);
  assert.equal(resetCalls.filter((r) => r[0] === 'stats').length, 2);

  // 参数校验与部分失败
  assert.throws(() => bulkSharedBackendsAction(api, { action: 'nope', keys: [key] }), /不支持/);
  assert.throws(() => bulkSharedBackendsAction(api, { action: 'disable', keys: 'x' }), /keys 必须/);
  assert.throws(() => bulkSharedBackendsAction(api, { action: 'disable', keys: [] }), /缺少 keys/);
  assert.throws(() => bulkSharedBackendsAction(api, { action: 'disable', keys: [''] }), /空后端/);

  const partialCalls = [];
  const partialApi = {
    listSourceBackends() { return sources; },
    setSourceBackendPolicy(args) {
      if (args.name === '批量源B') throw new Error('write failed');
      partialCalls.push(args);
    },
  };
  const partial = bulkSharedBackendsAction(partialApi, { action: 'enable', keys: [key] });
  assert.equal(partial.ok, false);
  assert.equal(partial.changed, 1);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0].name, '批量源B');
  assert.match(partial.errors[0].error, /write failed/);
});

function extractUiApi() {
  const start = html.indexOf('function evalSourceEntries');
  const end = html.indexOf('function renderEvalPlatform', start);
  assert.ok(start > 0 && end > start, '应能提取评测选择函数');
  const filterStart = html.indexOf('function evalBackendMatchesFilter');
  const filterEnd = html.indexOf('function applyEvalBackendFilter', filterStart);
  assert.ok(filterStart > 0 && filterEnd > filterStart);
  const code = html.slice(start, end) + '\n' + html.slice(filterStart, filterEnd) + `
return {
  evalSourceEntries, evalSelectionKey, evalEnsureBackendSelection, evalBackendPlatformSuccessKeys,
  evalApplySharedKeys: applySharedKeysToEval, evalBackendMatchesFilter,
};`;
  const lxBackendObserved = (b) => {
    const routes = (b && b.routes) || {};
    for (const table of Object.values(routes)) {
      for (const cell of Object.values(table || {})) {
        if (cell && ((Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0)) return true;
      }
    }
    return false;
  };
  return (state, lastLx) => new Function(
    'evalState', 'lxBackendObserved', 'lastLx', '$', 'renderEvalSources', 'renderEvalControls', code,
  )(state, lxBackendObserved, lastLx, () => null, () => {}, () => {});
}

test('一键选取用于评测：唯一 key 应用到所有共享源、未命中源保持不变、平台切换隔离且跨源成功语义一致', () => {
  const sharedKey = 'api.shared.test/music/url';
  const s1 = {
    name: '共享源1', sources: ['tx', 'wy'], dynamicMultiBackend: true, health: { status: 'healthy' },
    backends: [
      { key: sharedKey, enabled: true, routes: {} },
      { key: 'api.only1.test/music/url', enabled: true, routes: {} },
    ],
  };
  const s2 = {
    name: '共享源2', sources: ['tx'], dynamicMultiBackend: true, health: { status: 'healthy' },
    backends: [
      { key: sharedKey, enabled: true, routes: {} },
      { key: 'api.only2.test/music/url', enabled: true, routes: {} },
    ],
  };
  const s3 = {
    name: '无关源', sources: ['tx'], dynamicMultiBackend: true, health: { status: 'healthy' },
    backends: [
      { key: 'api.other.test/music/url', enabled: true, routes: {} },
      { key: 'api.other.test/music/url2', enabled: true, routes: {} },
    ],
  };
  const state = { platform: 'tx', backendSelections: {} };
  const lastLx = { scripts: [s1, s2, s3], sharedBackends: [] };
  const api = extractUiApi()(state, lastLx);

  const result = api.evalApplySharedKeys([sharedKey]);
  assert.equal(result.platform, 'tx');
  assert.equal(result.appliedSources, 2);
  assert.equal(result.skippedSources, 1);
  assert.deepEqual(result.selectedKeys, [sharedKey]);
  const sel1 = state.backendSelections['tx:共享源1'];
  const sel2 = state.backendSelections['tx:共享源2'];
  const sel3 = state.backendSelections['tx:无关源'];
  assert.deepEqual([...sel1.selected], [sharedKey]);
  assert.deepEqual([...sel2.selected], [sharedKey]);
  assert.equal(sel3.selected.size, 2, '不含该 key 的源应保持原选择（默认全选）');

  // 平台切换：wy 应用不影响已保存的 tx 选择，且按平台隔离创建 wy:共享源1
  state.platform = 'wy';
  const wyResult = api.evalApplySharedKeys([sharedKey]);
  assert.equal(wyResult.platform, 'wy');
  assert.equal(wyResult.appliedSources, 1);
  assert.deepEqual([...state.backendSelections['wy:共享源1'].selected], [sharedKey]);
  assert.deepEqual([...state.backendSelections['tx:共享源1'].selected], [sharedKey], 'tx 选择应保留');
  assert.deepEqual([...state.backendSelections['tx:共享源2'].selected], [sharedKey], 'tx 选择应保留');

  // 跨源同 key 聚合成功：源内当前平台无成功记录，但共享 key 在其它源当前平台成功过 => 只选有成功包含它
  const sharedOkKey = 'api.cross-success.test/music/url';
  const s4 = {
    name: '聚合成功源', sources: ['tx'], dynamicMultiBackend: true,
    backends: [
      { key: sharedOkKey, enabled: true, routes: {} },
      { key: 'api.cross-fail.test/music/url', enabled: true, routes: {} },
    ],
  };
  const state2 = { platform: 'tx', backendSelections: {} };
  const lastLx2 = {
    scripts: [s4],
    sharedBackends: [{
      key: sharedOkKey,
      routes: { tx: { flac: { calls: 2, ok: 2, fail: 0 } }, wy: { flac: { calls: 1, ok: 1, fail: 0 } } },
    }],
  };
  const api2 = extractUiApi()(state2, lastLx2);
  assert.deepEqual(api2.evalBackendPlatformSuccessKeys(s4, 'tx'), [sharedOkKey]);
  assert.equal(api2.evalBackendMatchesFilter(s4.backends[0], { filter: 'success', query: '' }), true);
  assert.equal(api2.evalBackendMatchesFilter(s4.backends[1], { filter: 'success', query: '' }), false);
  // wy 聚合成功不影响 tx 过滤（平台隔离）
  const stateWy = { platform: 'wy', backendSelections: {} };
  const apiWy = extractUiApi()(stateWy, lastLx2);
  const s4Wy = { ...s4, sources: ['wy'] };
  assert.deepEqual(apiWy.evalBackendPlatformSuccessKeys(s4Wy, 'wy'), [sharedOkKey]);
});

test('UI 源码断言：成功后端汇总去重面板、复选框、一键评测与跨源批量入口', () => {
  assert.match(html, /成功后端汇总（去重）/);
  assert.match(html, /data-act="lx-shared-select-success"/);
  assert.match(html, /data-act="lx-shared-select-enabled"/);
  assert.match(html, /data-act="lx-shared-select-none"/);
  assert.match(html, /data-act="lx-shared-filter-success"/);
  assert.match(html, /data-act="lx-shared-apply-eval"/);
  assert.match(html, /data-act="lx-shared-bulk"/);
  assert.match(html, /data-shared-key/);
  assert.match(html, /scope: 'all-sources'/);
  assert.match(html, /跨源批量启用/);
  assert.match(html, /切换自动跳过/);
  assert.match(html, /重置冷却/);
  assert.match(html, /清统计/);
  assert.match(html, /applySharedKeysToEval\(keys\)/);
  assert.match(html, /历史记录 · 未复测/);
  assert.match(html, /只选当前平台（' \+ esc\(evalState\.platform\) \+ '）route 统计中成功过的已启用后端（含跨源同 key 聚合成功）/);
});
