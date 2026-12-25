// 回归：getState() 必须在本函数作用域内构建 backendMap，不能因动态后端附件抛 ReferenceError 导致音源列表变空。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceManager } from '../console/sources.mjs';

function makeFiles() {
  const map = new Map();
  return {
    map,
    readText: (name) => map.get(name) ?? '',
    write: (name, text) => map.set(name, text),
  };
}

function makeScript(name, index = 0) {
  return {
    name,
    infoName: name,
    hash: 'hash-' + index,
    sources: ['tx', 'wy'],
    qualities: { tx: ['128k', '320k'], wy: ['128k', '320k'] },
    multiBackend: false,
    backendCount: 0,
    backendGroups: 0,
    importedAt: 1000 + index,
  };
}

test('console/sources getState：scripts 非空且正确附加动态后端，无 ReferenceError', async () => {
  const files = makeFiles();
  const scripts = [makeScript('音源A', 0), makeScript('音源B', 1), makeScript('音源C', 2)];
  const backendA = {
    key: 'api.a.test/music/url',
    backendKey: 'api.a.test/music/url',
    enabled: true,
    calls: 3,
    ok: 2,
    fail: 1,
  };
  const api = {
    listSources: () => scripts,
    listSourceBackends: () => [
      { name: '音源A', backends: [backendA] },
      { name: '音源B', backends: [] },
    ],
  };
  const manager = createSourceManager({
    getApi: async () => api,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const state = await manager.getState();
  assert.ok(Array.isArray(state.scripts));
  assert.equal(state.scripts.length, 3);
  assert.equal(state.summary.total, 3);
  const a = state.scripts.find((item) => item.name === '音源A');
  assert.ok(a);
  assert.equal(a.backends.length, 1);
  assert.equal(a.backends[0].key, 'api.a.test/music/url');
  assert.equal(a.backends[0].ok, 2);
  const b = state.scripts.find((item) => item.name === '音源B');
  assert.deepEqual(b.backends, []);
  const c = state.scripts.find((item) => item.name === '音源C');
  assert.deepEqual(c.backends, []);
});

test('console/sources getState：旧插件无 listSourceBackends 或调用抛错时安全降级为空数组', async () => {
  const files = makeFiles();
  const scripts = [makeScript('旧插件音源', 0)];
  const oldApi = { listSources: () => scripts };
  const managerOld = createSourceManager({
    getApi: async () => oldApi,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const oldState = await managerOld.getState();
  assert.equal(oldState.scripts.length, 1);
  assert.equal(oldState.scripts[0].name, '旧插件音源');
  assert.deepEqual(oldState.scripts[0].backends, []);

  const throwingApi = {
    listSources: () => scripts,
    listSourceBackends: () => { throw new Error('list backends failed'); },
  };
  const managerThrow = createSourceManager({
    getApi: async () => throwingApi,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const throwState = await managerThrow.getState();
  assert.equal(throwState.scripts.length, 1);
  assert.equal(throwState.scripts[0].name, '旧插件音源');
  assert.deepEqual(throwState.scripts[0].backends, []);
});

test('getState：动态发现 ≥2 后端视为多后端，路由表排序排到单后端之后并输出动态标签字段', async () => {
  const files = makeFiles();
  const checkedAt = Date.now();
  const scripts = [makeScript('动态多后端源', 0), makeScript('单后端源', 1)];
  files.write('luoxue/health.json', JSON.stringify({
    version: 3,
    updatedAt: checkedAt,
    sources: {
      '动态多后端源': {
        hash: 'hash-0', status: 'healthy', enabled: true, checkedAt,
        routes: { wy: { qualities: { flac: { ok: true, state: 'ok', actualType: 'flac', actualLabel: 'FLAC 16bit', elapsedMs: 100, checkedAt, testSong: '样曲' } } } },
      },
      '单后端源': {
        hash: 'hash-1', status: 'healthy', enabled: true, checkedAt,
        routes: { wy: { qualities: { flac: { ok: true, state: 'ok', actualType: 'flac', actualLabel: 'FLAC 16bit', elapsedMs: 2000, checkedAt, testSong: '样曲' } } } },
      },
    },
  }));
  const api = {
    listSources: () => scripts,
    listSourceBackends: () => [
      {
        name: '动态多后端源',
        backends: [
          { key: 'api.one.test/x', calls: 2, ok: 1, firstSeen: checkedAt, lastSeen: checkedAt },
          { key: 'api.two.test/y', calls: 2, ok: 1, firstSeen: checkedAt, lastSeen: checkedAt },
        ],
      },
      { name: '单后端源', backends: [{ key: 'api.single.test/z', calls: 2, ok: 2, firstSeen: checkedAt, lastSeen: checkedAt }] },
    ],
  };
  const manager = createSourceManager({
    getApi: async () => api,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const state = await manager.getState();
  const dyn = state.scripts.find((item) => item.name === '动态多后端源');
  const single = state.scripts.find((item) => item.name === '单后端源');
  assert.equal(dyn.dynamicMultiBackend, true);
  assert.equal(dyn.multiBackend, true);
  assert.equal(dyn.dynamicBackendCount, 2);
  assert.equal(dyn.backends.length, 2);
  assert.equal(single.dynamicMultiBackend, false);
  assert.equal(single.multiBackend, false);
  assert.equal(single.dynamicBackendCount, 1);

  const rows = state.health.routeTable.wy.flac;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, '单后端源', '单后端源应排在动态多后端源之前（即使耗时更长、分数更低）');
  assert.equal(rows[0].multiBackend, false);
  assert.equal(rows[1].name, '动态多后端源');
  assert.equal(rows[1].multiBackend, true);
});
