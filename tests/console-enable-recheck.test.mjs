// 控制台重新启用等待定向复检的回归测试（不访问外网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceManager } from '../console/sources.mjs';

test('m00915：enableSource 等待定向复检，仍不可用时自动禁用并给出明确反馈', async () => {
  const entry = {
    name: '复检失败模拟源',
    infoName: '复检失败模拟源',
    hash: 'hash-enable-fail',
    sources: ['wy'],
    qualities: { wy: ['128k'] },
    multiBackend: false,
    dynamicMultiBackend: false,
    backendStatus: () => ({ observedCount: 1, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 0, backendCount: 1 }),
    async request() {
      throw new Error('线路失败');
    },
  };
  const api = {
    getLoadedSourcesForHealth: async () => [entry],
    listSources: () => [entry],
    listSourceBackends: () => [],
  };
  const files = new Map();
  const manager = createSourceManager({
    getApi: async () => api,
    files: {
      readText: (name) => files.get(name) || '',
      write: (name, text) => files.set(name, text),
    },
    log: () => {},
    getSettings: () => ({}),
  });
  const result = await manager.enableSource(entry.name);
  assert.equal(result.name, entry.name);
  assert.equal(result.enabled, false);
  assert.equal(result.status, 'unhealthy');
  assert.match(result.message, /复检仍不可用，已自动禁用/);
  assert.ok(result.record, '应已写入复检记录');
  const health = JSON.parse(files.get('luoxue/health.json') || '{}');
  assert.equal(health.sources[entry.name].enabled, false);
  assert.equal(health.sources[entry.name].status, 'unhealthy');
});
