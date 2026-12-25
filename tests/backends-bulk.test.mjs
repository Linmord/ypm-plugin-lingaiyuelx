// 动态后端批量操作纯逻辑测试：一键禁用只动已调用且 0 成功后端，全部启用恢复，持久化调用与错误处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkBackendAction } from '../console/backends.mjs';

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
