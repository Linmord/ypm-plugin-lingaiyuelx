// 宿主侧跨平台搜索适配器健康/熔断与状态可见性（全 mock，不访问外网、不使用真实 sleep）
// 运行：node --test tests/lx-cross-search-health.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as cross from '../shared/lx-cross-source.js';
import { createSourceManager } from '../console/sources.mjs';

const meta = { title: '陨落', artist: '不是花火呀', duration: 210 };
const goodItems = [{ id: 'K1', title: '陨落', artist: '不是花火呀', duration: 210 }];
const GOOD_URL = 'https://cross-health.test/audio.flac';

let clockNow = Date.now();
let logs = [];

function makeAdapters(spec = {}) {
  const adapters = {};
  for (const platform of cross.CROSS_PLATFORM_PRIORITY) {
    const fn = spec[platform] || (async () => []);
    adapters[platform] = {
      id: platform, label: platform, supportsSearch: true, searchByMeta: fn,
      buildMusicInfo: (candidate, originalMeta = {}) => ({ ...originalMeta, source: platform, songmid: candidate.id, id: candidate.id }),
    };
  }
  return adapters;
}

function searchOnce(adapters, platforms, opts = {}) {
  return cross.searchCrossSourceMatches({
    meta, originalPlatform: 'tx', scriptPlatforms: platforms,
    deadline: Date.now() + 15000, adapters, ...opts,
  });
}

async function tripCooldown(adapters, platform = 'kw', platforms = ['tx', platform]) {
  await searchOnce(adapters, platforms);
  await searchOnce(adapters, platforms);
  assert.equal(cross.crossSearchHealthSnapshot()[platform].coolingDown, true);
}

function makeFiles() {
  const map = new Map();
  return { readText: (name) => map.get(name) ?? '', write: (name, text) => map.set(name, text) };
}

test.beforeEach(() => {
  clockNow = Date.now();
  logs = [];
  cross.resetCrossSearchHealth();
  cross.setCrossSearchHealthClockForTest(() => clockNow);
});

test.afterEach(() => {
  cross.setCrossSearchHealthClockForTest(null);
  cross.resetCrossSearchHealth();
});

test('连续失败达到阈值触发冷却，并记录失败原因/次数/档位', async () => {
  let kwCalls = 0;
  const adapters = makeAdapters({
    kw: async () => { kwCalls += 1; throw new Error('kw 429 rate limited'); },
  });
  const first = await searchOnce(adapters, ['tx', 'kw']);
  assert.equal(kwCalls, 1);
  assert.equal(first.failures[0].reason, 'kw 429 rate limited');
  const snap1 = cross.crossSearchHealthSnapshot();
  assert.equal(snap1.kw.coolingDown, false);
  assert.equal(snap1.kw.consecutiveFailures, 1);
  assert.equal(snap1.kw.failures, 1);
  assert.equal(snap1.kw.lastError, 'kw 429 rate limited');
  assert.ok(snap1.kw.lastFailureAt > 0);

  const second = await searchOnce(adapters, ['tx', 'kw']);
  assert.equal(kwCalls, 2);
  assert.equal(second.failures[0].reason, 'kw 429 rate limited');
  const snap2 = cross.crossSearchHealthSnapshot();
  assert.equal(snap2.kw.coolingDown, true);
  assert.equal(snap2.kw.consecutiveFailures, 2);
  assert.equal(snap2.kw.failures, 2);
  assert.equal(snap2.kw.calls, 2);
  assert.equal(snap2.kw.ok, 0);
  assert.equal(snap2.kw.fail, 2);
  assert.equal(snap2.kw.breakerTier, 1);
  assert.equal(snap2.kw.cooldownUntil, clockNow + cross.CROSS_SEARCH_COOLDOWN_MS);
  assert.equal(snap2.kw.remainingCooldownMs, cross.CROSS_SEARCH_COOLDOWN_MS);
  assert.equal(snap2.kw.lastSuccessAt, 0);
});

test('冷却内跳过不发搜索，候选列表与失败汇总日志正确', async () => {
  let kwCalls = 0;
  let wyCalls = 0;
  const adapters = makeAdapters({
    kw: async () => { kwCalls += 1; throw new Error('kw down'); },
    wy: async () => { wyCalls += 1; return []; },
  });
  await tripCooldown(adapters, 'kw');
  assert.equal(kwCalls, 2);
  clockNow += 60000;

  const search = await searchOnce(adapters, ['tx', 'kw', 'wy']);
  assert.deepEqual(search.platforms, ['wy']);
  assert.deepEqual(search.skipped, [{ platform: 'kw', reason: 'cooldown', remainingMs: cross.CROSS_SEARCH_COOLDOWN_MS - 60000 }]);
  assert.equal(kwCalls, 2, '冷却中不得再调用 kw 搜索适配器');
  assert.equal(wyCalls, 1);
  assert.equal(cross.crossSearchHealthSnapshot().kw.skipped, 1);

  const log = (line) => logs.push(line);
  const result = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw', 'wy'],
    deadline: Date.now() + 15000, adapters, log, tryPlatform: async () => ({ ok: false, reason: 'no url' }),
  });
  assert.equal(kwCalls, 2, 'resolveCrossSourceFallback 冷却中也不得搜 kw');
  assert.equal(wyCalls, 2);
  assert.equal(result.ok, false);
  assert.ok(Array.isArray(result.skippedPlatforms));
  assert.equal(result.skippedPlatforms.find((item) => item.platform === 'kw')?.reason, 'cooldown');
  assert.ok(logs.some((line) => line === '[luoxue] 跨平台兜底：平台搜索冷却中跳过 kw（剩余 240000ms）'), logs.join('\n'));
  assert.ok(logs.some((line) => line.includes('冷却/试探跳过：kw=冷却240000ms')), logs.join('\n'));

  // 全部候选都在冷却时直接跳过，不发任何搜索
  adapters.wy.searchByMeta = async () => { throw new Error('wy 503'); };
  await tripCooldown(adapters, 'wy', ['tx', 'wy']);
  const beforeKw = kwCalls;
  const beforeWy = wyCalls;
  logs = [];
  const allCool = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw', 'wy'],
    deadline: Date.now() + 15000, adapters, log, tryPlatform: async () => { throw new Error('不应取址'); },
  });
  assert.equal(allCool.skipped, true);
  assert.equal(allCool.reason, 'all_candidates_cooling_down');
  assert.equal(allCool.skippedPlatforms.length, 2);
  assert.equal(kwCalls, beforeKw);
  assert.equal(wyCalls, beforeWy);
  assert.equal(logs.filter((line) => line.includes('平台搜索冷却中跳过')).length, 2);
});

test('冷却到期仅允许一次半开试探，同一时间只有一个试探请求', async () => {
  let resolveKw;
  let kwCalls = 0;
  const gate = new Promise((resolve) => { resolveKw = resolve; });
  const failing = makeAdapters({ kw: async () => { throw new Error('kw 429'); } });
  await tripCooldown(failing, 'kw');
  const adapters = makeAdapters({
    kw: async () => { kwCalls += 1; await gate; return goodItems; },
  });
  clockNow += cross.CROSS_SEARCH_COOLDOWN_MS + 1;

  const p1 = searchOnce(adapters, ['tx', 'kw']);
  const p2 = searchOnce(adapters, ['tx', 'kw']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(kwCalls, 1, '半开期间同一平台只放一个试探请求');
  const inFlight = cross.crossSearchHealthSnapshot().kw;
  assert.equal(inFlight.halfOpen, true);
  assert.equal(inFlight.probeInFlight, true);
  assert.equal(inFlight.coolingDown, false);
  assert.equal(inFlight.skipped, 1);

  const second = await p2;
  assert.equal(second.platforms.length, 0);
  assert.deepEqual(second.skipped, [{ platform: 'kw', reason: 'probe_in_flight', remainingMs: 0 }]);

  resolveKw(goodItems);
  const first = await p1;
  assert.equal(first.matches.length, 1);
  assert.equal(first.matches[0].platform, 'kw');
  const recovered = cross.crossSearchHealthSnapshot().kw;
  assert.equal(recovered.halfOpen, false);
  assert.equal(recovered.probeInFlight, false);
  assert.equal(recovered.coolingDown, false);
  assert.equal(recovered.breakerTier, 0);
  assert.equal(recovered.cooldownUntil, 0);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.lastSuccessAt, clockNow);
});

test('半开试探正常返回即恢复（空结果/严格匹配不通过不算故障）', async () => {
  const adapters = makeAdapters({
    kw: async () => { throw new Error('kw 503'); },
  });
  await tripCooldown(adapters, 'kw');
  clockNow += cross.CROSS_SEARCH_COOLDOWN_MS + 1;

  adapters.kw.searchByMeta = async () => [];
  const empty = await searchOnce(adapters, ['tx', 'kw']);
  assert.equal(empty.matches.length, 0);
  assert.equal(empty.failures[0].reason, 'empty');
  const snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.coolingDown, false);
  assert.equal(snap.halfOpen, false);
  assert.equal(snap.probeInFlight, false);
  assert.equal(snap.breakerTier, 0);
  assert.equal(snap.cooldownUntil, 0);
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.failures, 2);
  assert.equal(snap.calls, 3);
  assert.equal(snap.ok, 1);
  assert.equal(snap.fail, 2);
  assert.equal(snap.lastError, '');
  assert.equal(snap.lastSuccessAt, clockNow);
});

test('半开试探失败重新冷却并按档退避（上限封顶）', async () => {
  const adapters = makeAdapters({
    kw: async () => { throw new Error('kw timeout'); },
  });
  await tripCooldown(adapters, 'kw');
  assert.equal(cross.crossSearchHealthSnapshot().kw.breakerTier, 1);

  clockNow += cross.CROSS_SEARCH_COOLDOWN_MS + 1;
  await searchOnce(adapters, ['tx', 'kw']);
  let snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.breakerTier, 2);
  assert.equal(snap.cooldownUntil, clockNow + 2 * cross.CROSS_SEARCH_COOLDOWN_MS);
  assert.equal(snap.coolingDown, true);
  assert.equal(snap.probeInFlight, false);
  assert.equal(snap.halfOpen, false);

  const callsBefore = snap.calls;
  const skipped = await searchOnce(adapters, ['tx', 'kw']);
  assert.equal(skipped.platforms.length, 0);
  assert.equal(skipped.skipped[0].remainingMs, 2 * cross.CROSS_SEARCH_COOLDOWN_MS);
  assert.equal(cross.crossSearchHealthSnapshot().kw.calls, callsBefore);

  clockNow += 2 * cross.CROSS_SEARCH_COOLDOWN_MS + 1;
  await searchOnce(adapters, ['tx', 'kw']);
  snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.breakerTier, 3);
  assert.equal(snap.cooldownUntil, clockNow + 4 * cross.CROSS_SEARCH_COOLDOWN_MS);

  clockNow += 4 * cross.CROSS_SEARCH_COOLDOWN_MS + 1;
  await searchOnce(adapters, ['tx', 'kw']);
  snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.breakerTier, cross.CROSS_SEARCH_MAX_COOLDOWN_TIER);
  assert.equal(snap.cooldownUntil, clockNow + cross.CROSS_SEARCH_MAX_COOLDOWN_MS);
  assert.equal(cross.CROSS_SEARCH_MAX_COOLDOWN_MS, 30 * 60 * 1000);
});

test('空结果/严格匹配不通过/abort 不误熔断，且不消耗半开试探名额', async () => {
  let kwCalls = 0;
  const adapters = makeAdapters({
    kw: async () => {
      kwCalls += 1;
      if (kwCalls <= 2) return [];
      if (kwCalls === 3) return [{ id: 'X', title: '别的歌', artist: '别人', duration: 300 }];
      return [goodItems[0], { ...goodItems[0], id: 'K2' }];
    },
  });
  for (let i = 0; i < 4; i++) await searchOnce(adapters, ['tx', 'kw']);
  let snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.coolingDown, false);
  assert.equal(snap.fail, 0);
  assert.equal(snap.failures, 0);
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.ok, 4);
  assert.equal(snap.calls, 4);

  // 预取消
  const controller = new AbortController();
  controller.abort(new Error('cancel'));
  const preAbort = await searchOnce(adapters, ['tx', 'kw'], { signal: controller.signal });
  assert.equal(preAbort.failures[0].reason, 'aborted');
  assert.equal(kwCalls, 4);

  // 调用方主动 abort（执行中）不计平台故障
  for (let i = 0; i < 3; i++) {
    const caller = new AbortController();
    const abortAdapters = makeAdapters({
      kw: async (_m, opts) => {
        caller.abort(new Error('cancel'));
        if (opts.signal && opts.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        throw Object.assign(new Error('search timeout'), { name: 'AbortError' });
      },
    });
    await searchOnce(abortAdapters, ['tx', 'kw'], { signal: caller.signal });
  }
  snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.coolingDown, false);
  assert.equal(snap.fail, 0);
  assert.equal(snap.failures, 0);
  assert.equal(snap.aborted, 3);
  assert.equal(snap.consecutiveFailures, 0);

  // 半开期间调用方 abort 不消耗试探名额，下一次仍可试探
  let failCalls = 0;
  const failAdapters = makeAdapters({ kw: async () => { failCalls += 1; throw new Error('kw 429'); } });
  await tripCooldown(failAdapters, 'kw');
  assert.equal(failCalls, 2);
  clockNow += cross.CROSS_SEARCH_COOLDOWN_MS + 1;
  const probeCaller = new AbortController();
  const abortDuringProbe = makeAdapters({
    kw: async () => {
      probeCaller.abort(new Error('cancel'));
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  const abortedProbe = await searchOnce(abortDuringProbe, ['tx', 'kw'], { signal: probeCaller.signal });
  assert.equal(abortedProbe.failures[0].reason, 'aborted');
  snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.halfOpen, true);
  assert.equal(snap.probeInFlight, false);
  assert.equal(snap.failures, 2);
  const probeAfterAbort = await searchOnce(failAdapters, ['tx', 'kw']);
  assert.equal(probeAfterAbort.platforms.length, 1, '上次探测 abort 后仍允许一次新的半开试探');
  assert.equal(failCalls, 3);
});

test('各平台健康状态互不影响', async () => {
  let wyCalls = 0;
  const adapters = makeAdapters({
    kw: async () => { throw new Error('kw down'); },
    wy: async () => { wyCalls += 1; return goodItems.map((item) => ({ ...item, id: 'W1' })); },
  });
  await tripCooldown(adapters, 'kw');
  const result = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw', 'wy'],
    deadline: Date.now() + 15000, adapters, log: () => {},
    tryPlatform: async (platform) => ({ ok: true, hit: { url: GOOD_URL, type: 'flac', via: platform } }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'wy');
  assert.equal(wyCalls, 1);
  const snap = cross.crossSearchHealthSnapshot();
  assert.equal(snap.kw.coolingDown, true);
  assert.equal(snap.kw.fail, 2);
  assert.equal(snap.wy.coolingDown, false);
  assert.equal(snap.wy.ok, 1);
  assert.equal(snap.wy.lastSuccessAt, clockNow);
  assert.equal(snap.mg.calls, 0);
});

test('正常跨平台搜索与取址不回归；快照字段完整、只读且可重置', async () => {
  const adapters = makeAdapters({
    kw: async () => goodItems,
    wy: async () => goodItems.map((item) => ({ ...item, id: 'W1' })),
    kg: async () => [{ id: 'G1', title: '陨落 (Live)', artist: '不是花火呀', duration: 210 }],
  });
  const tried = [];
  const result = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw', 'wy', 'kg'],
    deadline: Date.now() + 15000, adapters, log: () => {},
    tryPlatform: async (platform, info) => {
      tried.push([platform, info.songmid]);
      if (platform === 'kw') return { ok: false, reason: 'kw 取址失败' };
      return { ok: true, hit: { url: GOOD_URL, type: 'flac' } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'wy');
  assert.deepEqual(tried, [['kw', 'K1'], ['wy', 'W1']]);
  assert.equal(result.matches.length, 2);
  assert.ok(result.failures.some((item) => item.platform === 'kg' && item.reason === 'no_match'));

  const snap = cross.crossSearchHealthSnapshot();
  assert.deepEqual(Object.keys(snap), cross.CROSS_PLATFORM_PRIORITY);
  for (const platform of cross.CROSS_PLATFORM_PRIORITY) {
    const entry = snap[platform];
    for (const key of [
      'platform', 'failures', 'consecutiveFailures', 'lastError', 'lastFailureAt', 'lastSuccessAt',
      'cooldownUntil', 'coolingDown', 'remainingCooldownMs', 'calls', 'ok', 'fail', 'aborted',
      'skipped', 'breakerTier', 'halfOpen', 'probeInFlight',
    ]) assert.ok(key in entry, platform + '.' + key + ' missing');
  }
  assert.equal(snap.kw.ok, 1);
  assert.equal(snap.wy.ok, 1);
  assert.equal(snap.kg.ok, 1);
  assert.equal(snap.kw.coolingDown, false);

  snap.kw.failures = 999;
  snap.kw.cooldownUntil = 999;
  assert.equal(cross.crossSearchHealthSnapshot().kw.failures, 0);

  cross.resetCrossSearchHealth();
  const clean = cross.crossSearchHealthSnapshot();
  assert.equal(clean.kw.calls, 0);
  assert.equal(clean.kw.cooldownUntil, 0);
  assert.equal(clean.wy.ok, 0);
});

test('console/sources getState 输出 lx.crossSearchAdapters 快照（可 JSON 序列化）', async () => {
  const adapters = makeAdapters({ kw: async () => { throw new Error('kw 500'); } });
  await tripCooldown(adapters, 'kw');
  const manager = createSourceManager({
    getApi: async () => ({ listSources: () => [], listSharedBackends: () => [] }),
    files: makeFiles(),
    log: () => {},
    getSettings: () => ({}),
  });
  const state = await manager.getState();
  assert.deepEqual(state.crossSearchAdapters, cross.crossSearchHealthSnapshot());
  const serialized = JSON.parse(JSON.stringify(state.crossSearchAdapters));
  assert.equal(serialized.kw.coolingDown, true);
  assert.equal(serialized.kw.consecutiveFailures, 2);
  assert.equal(serialized.kw.lastError, 'kw 500');
  assert.equal(serialized.wy.calls, 0);
  assert.equal('platform' in serialized.wy, true);
});
