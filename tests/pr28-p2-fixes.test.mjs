// PR #28 评审 P2 修复回归（全离线，无网络/无真实数据）
// 运行：node --test tests/pr28-p2-fixes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createBackendManager, BACKEND_STATS_FILE, AUTO_SKIP_CAP_TTL_MS,
} from '../shared/lx-backends.js';
import { scoreCrossSourceCandidate, scoreOfficialCandidate } from '../shared/official-match.js';
import * as cross from '../shared/lx-cross-source.js';
import { bulkSharedBackendsAction, validateEvaluationBackends } from '../console/backends.mjs';
import { readPluginSettingDefaults, DEFAULT_PLUGIN_SETTINGS } from '../console/settings-defaults.mjs';

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    readText(name) { return map.has(name) ? map.get(name) : ''; },
    write(name, text) { map.set(name, String(text)); },
  };
}
function makeClock(start = 1_000_000) { return { value: start }; }
function makeManager(files, clock, extra = {}) {
  return createBackendManager({ files, now: () => clock.value, persistDebounceMs: 60000, ...extra });
}
function backendOf(listed, key) {
  return listed.backends.find((b) => b.key === key || b.backendKey === key);
}
function runTrace(manager, { source, platform = 'tx', quality = 'flac', steps, resultUrl, abandoned = false }) {
  const trace = manager.beginTrace({ source, platform, quality });
  for (const step of steps) {
    const plan = manager.beginRequest({ source, method: 'GET', url: step.url, trace });
    if (plan.action === 'run') {
      manager.scheduleRequest(plan, () => {
        if (step.error) manager.finishHttp(plan, { status: 0, error: step.error, timedOut: step.timedOut === true });
        else manager.finishHttp(plan, {
          status: step.status === undefined ? 200 : step.status,
          body: step.body === undefined ? '' : step.body,
          contentType: 'application/json',
        });
      });
    }
  }
  if (abandoned) manager.finishTrace(trace, { ok: false, error: new Error('abandoned'), abandoned: true });
  else if (resultUrl) manager.finishTrace(trace, { ok: true, url: resultUrl });
  else manager.finishTrace(trace, { ok: false, error: new Error('failed') });
  return trace;
}

const BAD = 'https://api.pr28-bad.test/music/url';
const BAD_KEY = 'api.pr28-bad.test/music/url';
const GOOD = 'https://api.pr28-good.test/music/url';
const CDN = 'https://cdn.pr28.test/audio.flac';

test('P2 official-match：DJ版/DJ/DJ混音统一归类匹配', () => {
  const base = { id: '1', title: '歌曲 (DJ版)', artist: '歌手A', duration: 210 };
  for (const title of ['歌曲 (DJ)', '歌曲 - DJ', '歌曲 (DJ混音)', '歌曲 DJ版']) {
    const score = scoreCrossSourceCandidate(
      { title: '歌曲 (DJ版)', artist: '歌手A', duration: 210 },
      { id: '2', title, artist: '歌手A', duration: 210 },
    );
    assert.ok(score >= 130, 'DJ 版本应当匹配：' + title + ' score=' + score);
  }
  assert.equal(scoreCrossSourceCandidate(
    { title: '歌曲 (DJ版)', artist: '歌手A', duration: 210 },
    { id: '3', title: '歌曲', artist: '歌手A', duration: 210 },
  ), -1, 'DJ 版不应匹配原版');
  assert.ok(base);
});

test('P2 official-match：CJK 艺人禁止子串误配，保留精确/别名', () => {
  for (const [a, b] of [['张杰', '张杰伦'], ['张杰', '小张杰'], ['周深', '周深深']]) {
    assert.equal(scoreCrossSourceCandidate(
      { title: '同名歌', artist: a, duration: 200 },
      { id: '1', title: '同名歌', artist: b, duration: 200 },
    ), -1, a + ' 不应子串误配 ' + b);
  }
  const exact = scoreCrossSourceCandidate(
    { title: '同名歌', artist: '张杰', duration: 200 },
    { id: '2', title: '同名歌', artist: '张杰', duration: 200 },
  );
  assert.ok(exact >= 130);
  const alias = scoreCrossSourceCandidate(
    { title: '同名歌', artist: '张杰 (Jason Zhang)', duration: 200 },
    { id: '3', title: '同名歌', artist: '张杰', duration: 200 },
  );
  assert.ok(alias >= 130, '括号别名中的主名精确命中应保留');
});

test('P2 时长取首个正有限值：duration:0 不遮蔽 interval', () => {
  const cand = { id: '1', title: '陨落', artist: '不是花火呀', duration: 0, interval: 210 };
  const score = scoreCrossSourceCandidate({ title: '陨落', artist: '不是花火呀', duration: 0, interval: 210 }, cand);
  assert.ok(score >= 130, 'duration=0 应回退 interval，实际 score=' + score);
  const picked = cross.pickUniqueStrictMatch(
    { title: '陨落', artist: '不是花火呀', duration: 0, interval: 210 },
    [cand],
  );
  assert.equal(picked.ok, true);
  assert.ok(picked.durationDiff <= 3);
  const official = scoreOfficialCandidate(
    { title: '陨落', artist: '不是花火呀', duration: 0, interval: 210 },
    { id: '9', name: '陨落', artists: [{ name: '不是花火呀' }], duration: 210000 },
  );
  assert.ok(official >= 80);
});

test('P2 fallback allowlist：未知无足迹后端默认拦截，明确平台归属才放行', () => {
  const files = makeFiles();
  const clock = makeClock(1000);
  const m = makeManager(files, clock);
  m.setSourceBackendAllowlist('allow源', ['api.selected.test/music/url'], { fallbackPlatforms: ['kw'] });
  const trace = m.beginTrace({ source: 'allow源', platform: 'kw', quality: 'flac' });
  const unknownPlan = m.beginRequest({
    source: 'allow源', method: 'GET', url: 'https://api.unknown.test/opaque/endpoint', trace,
  });
  assert.equal(unknownPlan.action, 'block', '未知无足迹后端不得被 fallback allowlist 默认放行');
  assert.equal(unknownPlan.error.code, 'BACKEND_NOT_SELECTED');
  assert.equal(unknownPlan.notSelected, true);

  const kwPlan = m.beginRequest({
    source: 'allow源', method: 'GET', url: 'https://mobi.kuwo.cn/mobi.s?f=kuwo', trace,
  });
  assert.equal(kwPlan.action, 'run', '明确 kw 平台归属且已启用后端应放行兜底');
  m.finishTrace(trace, { ok: false, error: new Error('test end') });
});

test('P2 filterCrossSearchCandidates 纯只读：不提前占用半开试探/不残留状态', async () => {
  cross.resetCrossSearchHealth();
  const clock = { now: 1000 };
  cross.setCrossSearchHealthClockForTest(() => clock.now);
  try {
    const failing = {
      ...cross.DEFAULT_ADAPTERS,
      kw: { id: 'kw', label: 'kw', supportsSearch: true, searchByMeta: async () => { throw new Error('kw down'); } },
    };
    const meta = { title: '陨落', artist: '不是花火呀', duration: 210 };
    await cross.searchCrossSourceMatches({ meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 5000, adapters: failing });
    await cross.searchCrossSourceMatches({ meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 5000, adapters: failing });
    assert.equal(cross.crossSearchHealthSnapshot().kw.coolingDown, true);
    clock.now += cross.CROSS_SEARCH_COOLDOWN_MS + 1;
    const before = cross.crossSearchHealthSnapshot().kw;
    const filtered = cross.filterCrossSearchCandidates(['kw'], clock.now);
    assert.deepEqual(filtered.candidates, ['kw']);
    const after = cross.crossSearchHealthSnapshot().kw;
    assert.equal(after.calls, before.calls, '只读过滤不得增加 calls/占用试探');
    assert.equal(after.probeInFlight, false);
    assert.equal(after.skipped, before.skipped);
    // 显式 claim 后仍可正常半开试探并恢复
    const ok = {
      ...cross.DEFAULT_ADAPTERS,
      kw: { id: 'kw', label: 'kw', supportsSearch: true, searchByMeta: async () => [{ id: '285030', title: '陨落', artist: '不是花火呀', duration: 210 }] },
    };
    const res = await cross.searchCrossSourceMatches({ meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 5000, adapters: ok });
    assert.equal(res.matches.length, 1);
    assert.equal(cross.crossSearchHealthSnapshot().kw.calls, before.calls + 1);
  } finally {
    cross.setCrossSearchHealthClockForTest(null);
    cross.resetCrossSearchHealth();
  }
});

test('P2 autoSkip TTL：policy=24h 时第 2 档也按 60 分钟封顶且阶梯单调不缩短', () => {
  const files = makeFiles();
  const clock = makeClock(2_000_000);
  const source = 'TTL封顶源';
  const m = makeManager(files, clock);
  m.setPolicy(source, BAD_KEY, { autoSkip: true, autoSkipTtlMs: 24 * 60 * 60 * 1000 });
  runTrace(m, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  let cell = backendOf(m.listSource(source), BAD_KEY).routes.tx.flac;
  assert.equal(cell.autoSkipStage, 1);
  const stage1Ttl = cell.autoSkipUntil - clock.value;
  assert.equal(stage1Ttl, 60 * 1000, '第 1 档仍 min(24h, 60s)=60s');

  clock.value = cell.autoSkipUntil;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'stage2' }] });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx.flac;
  assert.equal(cell.autoSkipStage, 2);
  const stage2Ttl = cell.autoSkipUntil - clock.value;
  assert.equal(stage2Ttl, AUTO_SKIP_CAP_TTL_MS, '第 2 档不得超过 60m 封顶（不能写 24h）');

  clock.value = cell.autoSkipUntil;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'stage3' }] });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx.flac;
  assert.equal(cell.autoSkipStage, 3);
  const stage3Ttl = cell.autoSkipUntil - clock.value;
  assert.equal(stage3Ttl, AUTO_SKIP_CAP_TTL_MS);
  assert.ok(stage3Ttl >= stage2Ttl, '第 3 档不得比第 2 档反向缩短');
});

test('P2 reenableBackend 只清目标平台/质量路由，不清其它平台隔离', () => {
  const files = makeFiles();
  const clock = makeClock(3_000_000);
  const source = 'reenable作用域源';
  const m = makeManager(files, clock);
  runTrace(m, {
    source, platform: 'tx', quality: 'flac',
    steps: [
      { url: BAD, status: 500, body: 'bad tx' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  runTrace(m, {
    source, platform: 'wy', quality: 'flac',
    steps: [
      { url: BAD, status: 500, body: 'bad wy' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  let before = backendOf(m.listSource(source), BAD_KEY);
  assert.ok(before.routes.tx.flac.fail >= 1 && before.routes.wy.flac.fail >= 1);
  assert.ok(before.routes.tx.flac.autoSkipStage >= 1 && before.routes.wy.flac.autoSkipStage >= 1);

  m.reenableBackend(source, BAD_KEY, { platform: 'tx', quality: 'flac' });
  const after = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(after.routes.tx.flac.fail, 0, '目标平台·质量失败应清零');
  assert.equal(after.routes.tx.flac.autoSkipStage, 0, '目标平台·质量软隔离应清除');
  assert.ok(after.routes.wy.flac.fail >= 1, '其它平台失败不得被误清');
  assert.ok(after.routes.wy.flac.autoSkipStage >= 1, '其它平台软隔离不得被误清');
});

test('P2 abandonedByPlatform 持久化并重启恢复，按平台计数不丢', () => {
  const files = makeFiles();
  const clock = makeClock(4_000_000);
  const source = 'abandoned平台源';
  const m = makeManager(files, clock);
  const trace = m.beginTrace({ source, platform: 'tx', quality: 'flac' });
  const plan = m.beginRequest({ source, method: 'GET', url: BAD, trace });
  assert.equal(plan.action, 'run');
  m.scheduleRequest(plan, () => { /* 永不完成，等待 abandoned */ });
  m.finishTrace(trace, { ok: false, error: new Error('request abandoned'), abandoned: true });
  assert.equal(m.abandonedFailureCount(source, 'tx'), 1);
  m.flushStats();
  const saved = JSON.parse(files.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[source][BAD_KEY].abandonedByPlatform.tx, 1, '统计文件应持久化 abandonedByPlatform');

  const m2 = makeManager(files, clock);
  assert.equal(m2.abandonedFailureCount(source, 'tx'), 1, '重启后按平台 abandoned 计数应恢复');
  assert.equal(m2.abandonedFailureCount(source, 'wy'), 0);
});

test('P2 validateEvaluationBackends 原型安全 + 跨源 toggle-auto-skip 收敛目标值', () => {
  const api = {
    listSourceBackends(name) {
      return { name, backends: [{ key: 'api.k/music/url' }] };
    },
  };
  const protoPayload = JSON.parse('{"__proto__":["api.k/music/url"]}');
  assert.throws(() => validateEvaluationBackends(api, protoPayload), /非法音源名/);
  assert.throws(() => validateEvaluationBackends(api, { '源': ['__proto__'] }), /非法后端 key/);
  assert.throws(() => validateEvaluationBackends(api, { constructor: ['api.k/music/url'] }), /非法音源名/);
  assert.throws(() => validateEvaluationBackends(api, { prototype: ['api.k/music/url'] }), /非法音源名/);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(validateEvaluationBackends(api, { '合法源': ['api.k/music/url', 'api.k/music/url'] }), { '合法源': ['api.k/music/url'] });

  const sources = [
    { name: '源A', backends: [{ key: 'api.k/music/url', enabled: true, autoSkip: false }] },
    { name: '源B', backends: [{ key: 'api.k/music/url', enabled: true, autoSkip: false }] },
  ];
  const calls = [];
  const batchApi = {
    listSourceBackends() { return sources; },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      calls.push({ name, backendKey, patch });
      const src = sources.find((s) => s.name === name);
      const backend = src && src.backends.find((b) => b.key === backendKey);
      if (backend) Object.assign(backend, patch);
    },
  };
  bulkSharedBackendsAction(batchApi, { action: 'toggle-auto-skip', keys: ['api.k/music/url'] });
  assert.deepEqual(calls.map((c) => c.patch.autoSkip), [true, true], '全部关闭时应统一开启');
  calls.length = 0;
  // 混合状态：一个开启一个关闭 => 统一关闭收敛
  sources[0].backends[0].autoSkip = true;
  sources[1].backends[0].autoSkip = false;
  bulkSharedBackendsAction(batchApi, { action: 'toggle-auto-skip', keys: ['api.k/music/url'] });
  assert.deepEqual(calls.map((c) => c.patch.autoSkip), [false, false], '混合状态必须收敛到同一目标值');
});

test('P2 plugin.json 读取失败返回完整默认设置对象', () => {
  const missing = path.join(tmpdir(), 'pr28-missing-plugin-' + Date.now());
  const fallback = readPluginSettingDefaults(missing);
  for (const key of Object.keys(DEFAULT_PLUGIN_SETTINGS)) {
    assert.ok(Object.prototype.hasOwnProperty.call(fallback, key), '缺少默认设置 ' + key);
  }
  assert.equal(fallback.sourceMode, 'auto');
  assert.equal(fallback.quality, 'auto_best');
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.noticeMode, 'unique');
  assert.equal(fallback.hideLyricTranslation, false);

  const dir = mkdtempSync(path.join(tmpdir(), 'pr28-plugin-'));
  try {
    writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
      settings: [{ key: 'quality', default: 'flac' }, { key: 'sourceMode', default: 'manual' }, { key: 'customNew', default: 42 }],
    }));
    const partial = readPluginSettingDefaults(dir);
    assert.equal(partial.quality, 'flac');
    assert.equal(partial.sourceMode, 'manual');
    assert.equal(partial.customNew, 42);
    assert.equal(partial.fallback, true, 'plugin.json 缺项仍保留其它默认设置');
    assert.equal(partial.noticeMode, 'unique');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
