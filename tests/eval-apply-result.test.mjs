// 「应用评测结果：仅保留成功后端」纯函数行为 + 服务端路由/前端 UI 源码断言。
// 覆盖：成功后端启用并清状态、当前平台范围内未成功后端禁用、无成功源默认跳过、
// 无归因/旧数据安全跳过、跨平台后端不被误伤、cancelled 部分结果可用、幂等与参数校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { applyEvaluationResultAction } from '../console/backends.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
const server = readFileSync(path.join(root, 'console', 'server.mjs'), 'utf8');

function makeApi(initial) {
  const sources = {};
  for (const [name, list] of Object.entries(initial)) {
    sources[name] = list.map((b) => ({ ...b, routes: JSON.parse(JSON.stringify(b.routes || {})) }));
  }
  const calls = [];
  return {
    calls,
    sources,
    listSourceBackends(name) {
      const list = sources[name] || [];
      return { name, backends: list.map((b) => ({ ...b })) };
    },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      calls.push({ op: 'setPolicy', name, backendKey, patch: { ...patch } });
      const backend = (sources[name] || []).find((b) => b.key === backendKey);
      if (!backend) throw new Error('未找到后端 ' + backendKey);
      if (patch.enabled !== undefined) backend.enabled = patch.enabled;
      if (patch.resetCooldown) {
        backend.coolingDown = false;
        backend.autoSkipping = false;
        backend.consecutiveFailures = 0;
        backend.autoSkipped = 0;
      }
      return backend;
    },
    reenableSourceBackendAfterProbe({ name, backendKey }) {
      calls.push({ op: 'reenable', name, backendKey });
      const backend = (sources[name] || []).find((b) => b.key === backendKey);
      if (!backend) throw new Error('未找到后端 ' + backendKey);
      backend.enabled = true;
      backend.coolingDown = false;
      backend.autoSkipping = false;
      backend.consecutiveFailures = 0;
      backend.autoSkipped = 0;
      backend.lastRequestOk = true;
      return backend;
    },
    resetSourceBackendCooldown({ name, backendKey }) {
      calls.push({ op: 'resetCooldown', name, backendKey });
    },
  };
}

const route = (platform, ok, fail) => ({ [platform]: { flac: { calls: ok + fail, ok, fail } } });

function sampleJob(overrides = {}) {
  return {
    id: 'job-1',
    platform: 'tx',
    status: 'done',
    results: [
      {
        name: '源A',
        selectedBackends: ['key-good', 'key-fail'],
        cells: {
          flac: {
            ok: true,
            state: 'ok',
            attempts: [{ backends: [
              { key: 'key-fail', status: 'failed' },
              { key: 'key-good', status: 'ok' },
            ] }],
          },
          '320k': {
            ok: false,
            state: 'failed',
            attempts: [{ backends: [
              { key: 'key-fail', status: 'failed' },
              { key: 'key-trap', status: 'ok' }, // cell 未达标，即使 attempt 曾 ok 也不算成功
            ] }],
          },
        },
      },
      {
        name: '源B',
        selectedBackends: ['b-key'],
        cells: {
          flac: {
            ok: false,
            state: 'failed',
            attempts: [{ backends: [{ key: 'b-key', status: 'failed' }] }],
          },
        },
      },
    ],
    ...overrides,
  };
}

test('应用评测结果：成功 key 启用并清状态，当前平台未成功后端禁用，无成功源默认跳过，其它平台/未测后端不改动', () => {
  const api = makeApi({
    '源A': [
      {
        key: 'key-good', enabled: false, coolingDown: true, autoSkipping: true,
        consecutiveFailures: 4, autoSkipped: 2, lastRequestOk: false, routes: route('tx', 1, 0),
      },
      { key: 'key-fail', enabled: true, routes: route('tx', 0, 2) },
      { key: 'key-trap', enabled: true, routes: route('tx', 0, 1) },
      { key: 'key-wy-only', enabled: true, routes: route('wy', 3, 0) },
      { key: 'key-unknown', enabled: true, routes: {} },
    ],
    '源B': [
      { key: 'b-key', enabled: true, routes: route('tx', 0, 1) },
      { key: 'b-wy-only', enabled: true, routes: route('wy', 2, 0) },
    ],
  });
  const job = sampleJob();
  const res = applyEvaluationResultAction(api, { job, platform: 'tx' });

  assert.equal(res.ok, true);
  assert.equal(res.jobId, 'job-1');
  assert.equal(res.platform, 'tx');
  assert.equal(res.enabled, 1);
  assert.equal(res.disabled, 2);
  assert.deepEqual(res.enabledKeys, ['源A / key-good']);
  assert.deepEqual(res.disabledKeys.sort(), ['源A / key-fail', '源A / key-trap']);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.skippedNoSuccess, ['源B']);
  assert.deepEqual(res.skippedNoAttribution, []);
  assert.equal(res.untouched, 2, '已处理源中的其它平台/未知后端不改动');
  assert.ok(res.untouchedKeys.includes('源A / key-wy-only'));
  assert.ok(res.untouchedKeys.includes('源A / key-unknown'));

  const byKey = (name, key) => api.sources[name].find((b) => b.key === key);
  const good = byKey('源A', 'key-good');
  assert.equal(good.enabled, true, '成功后端应启用');
  assert.equal(good.coolingDown, false, '成功后端应清冷却');
  assert.equal(good.autoSkipping, false, '成功后端应清自动跳过');
  assert.equal(good.consecutiveFailures, 0);
  assert.equal(good.autoSkipped, 0);
  assert.equal(good.lastRequestOk, true);
  assert.equal(byKey('源A', 'key-fail').enabled, false, '当前平台未成功后端应禁用');
  assert.equal(byKey('源A', 'key-trap').enabled, false, '未达标 cell 中的 attempt 不应被当成成功');
  assert.equal(byKey('源A', 'key-wy-only').enabled, true, '仅其它平台有记录且未评测的后端不能禁用');
  assert.equal(byKey('源A', 'key-unknown').enabled, true, '未知/未测后端不能禁用');
  assert.equal(byKey('源B', 'b-key').enabled, true, '无成功源默认跳过，不弄坏');
  assert.equal(byKey('源B', 'b-wy-only').enabled, true);
  assert.ok(api.calls.some((c) => c.op === 'reenable' && c.backendKey === 'key-good'));
  assert.ok(api.calls.some((c) => c.op === 'setPolicy' && c.backendKey === 'key-fail' && c.patch.enabled === false));

  // 幂等：第二次应用不再改动状态，也不产生新的写操作
  const callsBefore = api.calls.length;
  const again = applyEvaluationResultAction(api, { job, platform: 'tx' });
  assert.equal(again.ok, true);
  assert.equal(again.enabled, res.enabled);
  assert.equal(again.disabled, res.disabled);
  assert.equal(again.skipped, res.skipped);
  assert.equal(again.enabledChanged, 0, '已启用且状态干净时不再重复写');
  assert.equal(again.disabledChanged, 0, '已禁用后端不再重复写');
  assert.equal(api.calls.length, callsBefore, '幂等调用不应产生额外写操作');
  assert.equal(byKey('源A', 'key-good').enabled, true);
  assert.equal(byKey('源A', 'key-fail').enabled, false);
});

test('应用评测结果：cancelled 部分结果可用、单源应用只影响指定源、无归因/旧数据安全跳过', () => {
  const api = makeApi({
    '源A': [
      { key: 'a-ok', enabled: false, routes: route('tx', 1, 0) },
      { key: 'a-fail', enabled: true, routes: route('tx', 0, 1) },
    ],
    '源B': [
      { key: 'b-ok', enabled: false, routes: route('tx', 1, 0) },
      { key: 'b-fail', enabled: true, routes: route('tx', 0, 1) },
    ],
    '旧数据源': [
      { key: 'old-key', enabled: true, routes: route('tx', 0, 1) },
    ],
    '空归因源': [
      { key: 'empty-key', enabled: true, routes: route('tx', 0, 1) },
    ],
  });
  const job = {
    id: 'job-partial',
    platform: 'tx',
    status: 'cancelled',
    results: [
      {
        name: '源A', selectedBackends: ['a-ok', 'a-fail'],
        cells: { flac: { ok: true, attempts: [{ backends: [{ key: 'a-ok', status: 'media-ok' }, { key: 'a-fail', status: 'failed' }] }] } },
      },
      {
        name: '源B', selectedBackends: ['b-ok', 'b-fail'],
        cells: { flac: { ok: true, attempts: [{ backends: [{ key: 'b-ok', status: 'ok' }, { key: 'b-fail', status: 'failed' }] }] } },
      },
      {
        name: '旧数据源', selectedBackends: ['old-key'],
        cells: { flac: { ok: true } }, // 旧数据无 attempts/backendTrace，不能乱判成功
      },
      {
        name: '空归因源',
        cells: { flac: { ok: true, state: 'ok', attempts: [] } },
      },
    ],
  };

  // 单源应用：只改源A
  const single = applyEvaluationResultAction(api, { job, platform: 'tx', sourceName: '源A' });
  assert.equal(single.enabled, 1);
  assert.equal(single.disabled, 1);
  assert.equal(single.skipped, 0);
  assert.equal(api.sources['源A'].find((b) => b.key === 'a-ok').enabled, true);
  assert.equal(api.sources['源A'].find((b) => b.key === 'a-fail').enabled, false);
  assert.equal(api.sources['源B'].find((b) => b.key === 'b-ok').enabled, false, '单源应用不应影响其它源');
  assert.equal(api.sources['源B'].find((b) => b.key === 'b-fail').enabled, true);

  // 全量应用：源B 正常应用；旧数据源/空归因源安全跳过且不改策略
  const all = applyEvaluationResultAction(api, { job, platform: 'tx' });
  assert.equal(all.enabled, 2);
  assert.equal(all.disabled, 2);
  assert.equal(all.skipped, 2);
  assert.deepEqual(all.skippedNoAttribution.sort(), ['旧数据源', '空归因源'].sort());
  assert.deepEqual(all.skippedNoSuccess, []);
  assert.equal(api.sources['旧数据源'][0].enabled, true, '无归因旧数据不能乱禁用');
  assert.equal(api.sources['空归因源'][0].enabled, true);
  assert.equal(api.sources['源B'].find((b) => b.key === 'b-ok').enabled, true);
  assert.equal(api.sources['源B'].find((b) => b.key === 'b-fail').enabled, false);
});

test('应用评测结果：参数校验/运行中拒绝/平台不一致拒绝/无 API 拒绝', () => {
  const api = makeApi({ '源A': [{ key: 'a', enabled: true, routes: {} }] });
  const job = sampleJob();
  assert.throws(() => applyEvaluationResultAction(null, { job, platform: 'tx' }), /不支持动态后端管理/);
  assert.throws(() => applyEvaluationResultAction({ listSourceBackends() {} }, { job, platform: 'tx' }), /不支持动态后端管理/);
  assert.throws(() => applyEvaluationResultAction(api, {}), /缺少评测任务/);
  assert.throws(() => applyEvaluationResultAction(api, { job: { ...job, status: 'running' }, platform: 'tx' }), /评测仍在运行/);
  assert.throws(() => applyEvaluationResultAction(api, { job: { ...job, status: 'error' }, platform: 'tx' }), /仅支持已完成或已停止/);
  assert.throws(() => applyEvaluationResultAction(api, { job, platform: 'wy' }), /评测平台与任务平台不一致/);
  assert.throws(() => applyEvaluationResultAction(api, { job, platform: 'tx', sourceName: '不存在' }), /未找到音源/);
  assert.throws(() => applyEvaluationResultAction(api, { job: { ...job, results: [] }, platform: 'tx' }), /没有可应用的结果/);
});

test('UI/路由源码断言：应用评测结果入口、确认文案、esc 与并发/状态保护', () => {
  assert.match(html, /应用评测结果：仅保留成功后端/);
  assert.match(html, /data-act="eval-apply-result"/);
  assert.match(html, /仅保留成功后端/);
  assert.match(html, /function evalJobCellPassed\(/);
  assert.match(html, /function evalJobSourceSuccessInfo\(/);
  assert.match(html, /function evalApplyResultConfirmText\(/);
  assert.match(html, /function evalApplyResultSummaryToast\(/);
  assert.match(html, /\/api\/evaluate\/apply-result/);
  assert.match(html, /data-source="' \+ esc\(item\.name\) \+ '"/);
  assert.match(html, /无成功后端\/无归因（保持原策略）/);
  assert.match(html, /其它平台\/未评测后端不改动/);
  assert.match(html, /跳过 ' \+ skipped \+ ' 个源/);
  assert.match(html, /个其它平台\/未测后端未改动/);

  assert.match(server, /applyEvaluationResultAction/);
  assert.match(server, /\/api\/evaluate\/apply-result/);
  assert.match(server, /sourceManager\.getEvaluation\(id\)/);
  assert.match(server, /evaluationApplyInFlight/);
  assert.match(server, /已有应用评测结果操作正在进行/);
  assert.match(server, /缺少评测任务 ID/);
  assert.match(server, /评测任务不存在/);
});
