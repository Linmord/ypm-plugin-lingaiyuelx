// 动态后端批量操作纯逻辑测试：一键禁用只动已调用且 0 成功后端，全部启用恢复，持久化调用与错误处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkBackendAction, validateEvaluationBackends } from '../console/backends.mjs';

function makeApi() {
  const policies = new Map();
  const backends = new Map([
    ['unused', { key: 'unused', calls: 0, ok: 0, fail: 0, enabled: true }],
    ['zero-enabled', { key: 'zero-enabled', calls: 2, ok: 0, fail: 2, enabled: true }],
    ['zero-disabled', { key: 'zero-disabled', calls: 1, ok: 0, fail: 1, enabled: false }],
    ['ok-backend', { key: 'ok-backend', calls: 3, ok: 2, fail: 1, enabled: true }],
    ['mixed-backend', { key: 'mixed-backend', calls: 2, ok: 1, fail: 1, enabled: true }],
    ['disabled-ok', { key: 'disabled-ok', calls: 2, ok: 1, enabled: false }],
    ['disabled-unused', { key: 'disabled-unused', calls: 0, ok: 0, enabled: false }],
    ['token-aux', { key: 'token-aux', calls: 3, ok: 0, fail: 0, enabled: true }],
    ['token-recovered', { key: 'token-recovered', calls: 3, ok: 0, fail: 1, lastStatus: 200, lastRequestOk: true, musicCandidate: false, enabled: true }],
  ]);
  const api = {
    listSourceBackends(name) {
      if (name !== '测试源') return { name, backends: [] };
      return {
        name,
        backends: [...backends.values()].map((b) => {
          const pol = policies.get(b.key) || {};
          return { ...b, enabled: pol.enabled !== undefined ? pol.enabled !== false : b.enabled !== false };
        }),
      };
    },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      assert.equal(name, '测试源');
      const target = backends.get(backendKey);
      if (!target) throw new Error('unknown backend ' + backendKey);
      if (typeof patch.enabled !== 'boolean') throw new Error('enabled must be boolean');
      policies.set(backendKey, { ...(policies.get(backendKey) || {}), ...patch });
    },
    policyOf(key) { return policies.get(key) || null; },
    backendOf(key) {
      const target = backends.get(key);
      if (!target) return null;
      const pol = policies.get(key) || {};
      return { ...target, enabled: pol.enabled !== undefined ? pol.enabled !== false : target.enabled !== false };
    },
  };
  return api;
}

test('bulk disable-zero-ok：只禁用已实际调用且 ok===0 的后端，绝不触碰未调用/已成功后端，并写入策略', () => {
  const api = makeApi();
  const disabled = bulkBackendAction(api, { name: '测试源', action: 'disable-zero-ok' });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.matched, 2, '已调用的 0 成功后端共 2 个（含已禁用的）');
  assert.equal(disabled.changed, 1, '只对当前启用的 0 成功后端执行禁用');
  assert.equal(disabled.skipped, 1);
  assert.deepEqual(disabled.keys, ['zero-enabled'], '返回本次实际禁用的后端 key，供确认框与结果提示展示');
  assert.equal(api.policyOf('token-aux'), null, '纯 HTTP 200 辅助/令牌接口 fail=0 不能被一键禁用');
  assert.equal(api.backendOf('token-aux').enabled, true);
  assert.equal(api.policyOf('token-recovered'), null, '瞬时失败后已恢复 200 的辅助接口不能被一键禁用');
  assert.equal(api.backendOf('token-recovered').enabled, true);
  assert.equal(api.policyOf('zero-enabled').enabled, false);
  assert.equal(api.policyOf('unused'), null, '从未调用的后端绝不能被写策略/禁用');
  assert.equal(api.backendOf('unused').enabled, true);
  assert.equal(api.policyOf('ok-backend'), null, 'ok>0 的后端不能被禁用');
  assert.equal(api.backendOf('ok-backend').enabled, true);
  assert.equal(api.policyOf('mixed-backend'), null, '曾经成功过的后端不能被一键禁用');
  assert.equal(api.policyOf('zero-disabled'), null, '已经禁用的后端无需重复写');
  assert.equal(api.backendOf('zero-disabled').enabled, false);

  // 再次执行不会重复改已禁用项
  const again = bulkBackendAction(api, { name: '测试源', action: 'disable-zero-ok' });
  assert.equal(again.ok, true);
  assert.equal(again.matched, 2);
  assert.equal(again.changed, 0);
});

test('bulk enable-all：恢复该源所有被禁用后端（含零调用与曾成功后端），不触碰原本启用的后端', () => {
  const api = makeApi();
  bulkBackendAction(api, { name: '测试源', action: 'disable-zero-ok' });
  const enabled = bulkBackendAction(api, { name: '测试源', action: 'enable-all' });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.matched, 4, 'zero-enabled + zero-disabled + disabled-ok + disabled-unused');
  assert.equal(enabled.changed, 4);
  for (const key of ['zero-enabled', 'zero-disabled', 'disabled-ok', 'disabled-unused']) {
    assert.equal(api.backendOf(key).enabled, true, key + ' 应恢复启用');
  }
  assert.equal(api.policyOf('unused'), null, '未调用且原本启用的后端不应被写策略');
  assert.equal(api.policyOf('ok-backend'), null);
});

test('bulk 显式 enable/disable 与错误处理：缺少 keys/未知后端/未知 action/部分写入失败', () => {
  const api = makeApi();
  assert.throws(() => bulkBackendAction(api, { name: '测试源', action: 'nope' }), /不支持/);
  assert.throws(() => bulkBackendAction(api, { name: '', action: 'enable-all' }), /缺少音源名称/);
  assert.throws(() => bulkBackendAction(api, { name: '测试源', action: 'disable' }), /缺少 backendKeys/);
  assert.throws(() => bulkBackendAction(api, { name: '测试源', action: 'disable', backendKeys: ['missing'] }), /未找到/);
  const explicit = bulkBackendAction(api, { name: '测试源', action: 'disable', backendKeys: ['unused', 'ok-backend'] });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.changed, 2);
  assert.equal(api.backendOf('unused').enabled, false);
  assert.equal(api.backendOf('ok-backend').enabled, false);
  const restored = bulkBackendAction(api, { name: '测试源', action: 'enable', backendKeys: ['unused'] });
  assert.equal(restored.ok, true);
  assert.equal(restored.changed, 1);
  assert.equal(api.backendOf('unused').enabled, true);

  const flaky = makeApi();
  const originalSet = flaky.setSourceBackendPolicy.bind(flaky);
  let count = 0;
  flaky.setSourceBackendPolicy = (payload) => {
    count++;
    if (payload.backendKey === 'zero-disabled') throw new Error('write fail');
    return originalSet(payload);
  };
  const partial = bulkBackendAction(flaky, { name: '测试源', action: 'enable-all' });
  assert.equal(partial.ok, false);
  assert.ok(partial.errors.some((item) => item.key === 'zero-disabled' && /write fail/.test(item.error)));
  assert.equal(partial.changed, 2);
  assert.ok(count >= 3);
});

test('P1-1：纯 HTTP 200 辅助/令牌接口（calls>0 ok=0 fail=0）不被一键禁用，也不计入 matched', () => {
  const policies = new Map();
  const backends = new Map([
    ['api.example/token', { key: 'api.example/token', calls: 5, ok: 0, fail: 0, enabled: true }],
    ['api.example/audio', { key: 'api.example/audio', calls: 5, ok: 5, fail: 0, enabled: true }],
  ]);
  const api = {
    listSourceBackends(name) {
      return { name, backends: [...backends.values()].map((b) => ({ ...b, enabled: policies.get(b.key)?.enabled ?? b.enabled })) };
    },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      assert.equal(name, '令牌源');
      assert.ok(backends.has(backendKey));
      policies.set(backendKey, { ...(policies.get(backendKey) || {}), ...patch });
    },
  };
  const result = bulkBackendAction(api, { name: '令牌源', action: 'disable-zero-ok' });
  assert.equal(result.ok, true);
  assert.equal(result.matched, 0);
  assert.equal(result.changed, 0);
  assert.deepEqual(result.keys, []);
  assert.equal(policies.size, 0, '只有 200 辅助接口和成功音频源时不应产生任何禁用策略');
});

test('validateEvaluationBackends：校验 backends 映射、拒绝空数组/空 key/未知 key、去重并保持旧请求兼容', () => {
  const api = {
    listSourceBackends(name) {
      if (name === '测试源') return { name, backends: [{ key: 'api.one/a' }, { key: 'api.one/b' }] };
      return { name, backends: [] };
    },
  };
  assert.equal(validateEvaluationBackends(api, undefined), null);
  assert.equal(validateEvaluationBackends(api, null), null);
  assert.deepEqual(validateEvaluationBackends(api, { '测试源': ['api.one/a', 'api.one/b', 'api.one/a'] }), { '测试源': ['api.one/a', 'api.one/b'] });
  assert.throws(() => validateEvaluationBackends(api, []), /backends 必须为/);
  assert.throws(() => validateEvaluationBackends(api, 'x'), /backends 必须为/);
  assert.throws(() => validateEvaluationBackends(api, { '': ['api.one/a'] }), /空音源名/);
  assert.throws(() => validateEvaluationBackends(api, { '测试源': 'api.one/a' }), /必须为后端 key 数组/);
  assert.throws(() => validateEvaluationBackends(api, { '测试源': [] }), /未选择任何后端/);
  assert.throws(() => validateEvaluationBackends(api, { '测试源': [''] }), /空后端 key/);
  assert.throws(() => validateEvaluationBackends(api, { '测试源': ['api.one/unknown'] }), /未找到后端/);
  assert.throws(() => validateEvaluationBackends(api, { '不存在源': ['api.one/a'] }), /未找到后端/);
});

test('全局 bulkAllBackendAction：只禁用各源真正失败的音乐候选后端，跳过 200 辅助/恢复接口/有成功/未调用；支持全局启用', async () => {
  const listed = [
    { name: '源A', backends: [
      { key: 'api.a/token', calls: 2, ok: 0, fail: 0, enabled: true },
      { key: 'api.a/recovered', calls: 3, ok: 0, fail: 1, lastStatus: 200, lastRequestOk: true, musicCandidate: false, enabled: true },
      { key: 'api.a/bad', calls: 2, ok: 0, fail: 2, lastStatus: 500, lastRequestOk: false, musicCandidate: true, enabled: true },
      { key: 'api.a/ok', calls: 2, ok: 2, fail: 0, lastStatus: 200, lastRequestOk: true, musicCandidate: true, enabled: true },
      { key: 'api.a/unused', calls: 0, ok: 0, fail: 0, enabled: true },
      { key: 'api.a/bad-disabled', calls: 1, ok: 0, fail: 1, lastStatus: 0, lastRequestOk: false, musicCandidate: true, enabled: false },
    ] },
    { name: '源B', backends: [
      { key: 'api.b/bad', calls: 4, ok: 0, fail: 4, lastStatus: 502, lastRequestOk: false, musicCandidate: true, enabled: true },
      { key: 'api.b/disabled-ok', calls: 3, ok: 2, fail: 1, lastStatus: 200, lastRequestOk: true, musicCandidate: true, enabled: false },
      { key: 'api.b/aux', calls: 5, ok: 0, fail: 1, lastStatus: 500, lastRequestOk: false, musicCandidate: false, enabled: true },
    ] },
  ];
  const policies = new Map();
  const api = {
    listSourceBackends: () => listed.map((item) => ({
      name: item.name,
      backends: item.backends.map((b) => ({ ...b, enabled: policies.has(item.name + '/' + b.key) ? policies.get(item.name + '/' + b.key).enabled : b.enabled })),
    })),
    setSourceBackendPolicy: ({ name, backendKey, patch }) => {
      const src = listed.find((item) => item.name === name);
      if (!src || !src.backends.some((b) => b.key === backendKey)) throw new Error('unknown backend');
      policies.set(name + '/' + backendKey, { ...(policies.get(name + '/' + backendKey) || {}), ...patch });
    },
  };
  const bulkAllBackendAction = (await import('../console/backends.mjs')).bulkAllBackendAction;
  const res = bulkAllBackendAction(api, { action: 'disable-zero-ok' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, 2, '只应禁用源A/api.a/bad 与源B/api.b/bad');
  assert.equal(res.changedSources, 2);
  assert.equal(res.matchedSources, 2);
  assert.deepEqual(res.keys.sort(), ['源A / api.a/bad', '源B / api.b/bad']);
  assert.equal(policies.get('源A/api.a/bad').enabled, false);
  assert.equal(policies.get('源B/api.b/bad').enabled, false);
  assert.equal(policies.has('源A/api.a/token'), false, '纯 200 辅助接口不禁用');
  assert.equal(policies.has('源A/api.a/recovered'), false, '瞬时失败后恢复 200 不禁用');
  assert.equal(policies.has('源A/api.a/ok'), false, '有成功历史不禁用');
  assert.equal(policies.has('源A/api.a/unused'), false, '从未调用不禁用');
  assert.equal(policies.has('源A/api.a/bad-disabled'), false, '已禁用不重复写');
  assert.equal(policies.has('源B/api.b/aux'), false, 'musicCandidate=false 的辅助接口不禁用');
  assert.equal(policies.has('源B/api.b/disabled-ok'), false, '有成功历史不禁用');

  const enable = bulkAllBackendAction(api, { action: 'enable-all' });
  assert.equal(enable.ok, true);
  assert.equal(enable.changed, 4, '启用所有被禁后端（2 个刚禁用 + bad-disabled + disabled-ok）');
  assert.equal(policies.get('源A/api.a/bad').enabled, true);
  assert.equal(policies.get('源B/api.b/disabled-ok').enabled, true);
  assert.throws(() => bulkAllBackendAction(api, { action: 'nope' }), /不支持/);
});
