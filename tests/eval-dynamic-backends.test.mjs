// 动态多后端源评测/检查适配测试：首次取址超时 → 等 pending 收尾后再判断 observed/abandoned
// → 自动跳过坏后端重试一次 → cell/routeTable ok；同时覆盖 allowlist 应用/恢复与重试预算封顶。
// 全程本地 mock request + mock fetch 音频字节，不访问外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSourceManager,
  buildRouteTable,
  setSourceTimeoutForTest,
  setRetryBudgetForTest,
} from '../console/sources.mjs';

function makeFlacBytes() {
  const sampleRate = 44100;
  const channels = 2;
  const bitsPerSample = 16;
  const totalSamples = sampleRate * 300;
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0); // fLaC
  bytes[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
  bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 7) << 1) | (((bitsPerSample - 1) >> 4) & 1);
  bytes[p + 13] = (((bitsPerSample - 1) & 0x0f) << 4) | ((Math.floor(totalSamples / 4294967296)) & 0x0f);
  const lo = totalSamples >>> 0;
  bytes[p + 14] = (lo >>> 24) & 0xff;
  bytes[p + 15] = (lo >>> 16) & 0xff;
  bytes[p + 16] = (lo >>> 8) & 0xff;
  bytes[p + 17] = lo & 0xff;
  return bytes;
}

function audioFetch(url) {
  const bytes = makeFlacBytes();
  return {
    status: 200,
    url: String(url),
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'content-type') return 'audio/flac';
        if (key === 'content-length') return String(60 * 1024 * 1024);
        return '';
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          async cancel() { /* done */ },
        };
      },
      async cancel() { /* done */ },
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

function makeManager(entry) {
  return createSourceManager({
    getApi: async () => ({ listSources: () => [entry], listSourceBackends: () => [] }),
    files: { readText: () => '', write: () => {} },
    log: () => {},
    getSettings: () => ({}),
  });
}

test('动态多后端首次超时：等 pending 收尾观察 1→2 后重试一次成功，允许列表应用并恢复、记录 retried', async () => {
  const originalFetch = globalThis.fetch;
  const allowLog = [];
  const events = [];
  let callNo = 0;
  let active = 0;
  let maxActive = 0;
  let fakeObserved = 1;
  let fakeAbandoned = 0;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(35);
  setRetryBudgetForTest(4000);
  try {
    const entry = {
      name: '动态多后端模拟源',
      infoName: '动态多后端模拟源',
      hash: 'hash-dyn-eval',
      sources: ['wy'],
      qualities: { wy: ['128k', '320k', 'flac'] },
      multiBackend: true,
      dynamicMultiBackend: true,
      dynamicBackendCount: 1,
      backendStatus: () => ({
        observedCount: fakeObserved,
        totalCount: 2,
        dynamicMultiBackend: fakeObserved >= 2,
        abandonedFailures: fakeAbandoned,
        backendCount: Math.max(fakeObserved, 2),
      }),
      setBackendAllowlist(keys) { allowLog.push(['set', [...keys]]); },
      clearBackendAllowlist() { allowLog.push(['clear']); },
      async request(source, quality, info, options) {
        callNo++;
        const mine = callNo;
        events.push('request' + mine);
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (mine === 1) {
            // 模拟真实混淆源：首次请求超时后串行脚本仍继续尝试并汇聚出第二个后端
            await new Promise((resolve) => setTimeout(resolve, 70));
            fakeObserved = 2;
            events.push('observed2');
            return { url: 'https://cdn.example.test/late-first.flac', type: quality };
          }
          return { url: 'https://cdn.example.test/good-second.flac', type: quality };
        } finally {
          active--;
        }
      },
    };
    const manager = makeManager(entry);
    const started = Date.now();
    const cell = await manager.testCapability(entry, 'wy', 'flac', null, true, { backends: ['api.sel.good'] });
    const elapsed = Date.now() - started;

    assert.equal(callNo, 2, '首次超时后应仅重试一次');
    assert.equal(maxActive, 1, '重试应等待上一请求收尾，避免重叠');
    assert.deepEqual(events, ['request1', 'observed2', 'request2'], '先等待 pending 收尾观察 1→2，再发起重试');
    assert.ok(elapsed < 1000, '重试总耗时应受预算约束，实际 ' + elapsed + 'ms');
    assert.deepEqual(allowLog, [['set', ['api.sel.good']], ['clear']], '每次 testCapability 必须应用并恢复临时 allowlist');

    assert.equal(cell.ok, true);
    assert.equal(cell.state, 'ok');
    assert.equal(cell.retried, true);
    assert.equal(cell.retryReason, 'timeout_auto_skip_retry');
    assert.equal(cell.attempts[0].retried, true);
    assert.equal(cell.backendSelectionLimited, true);
    assert.equal(cell.selectedBackendCount, 1);
    assert.equal(cell.testMode, 'manual');

    const record = {
      hash: entry.hash,
      status: 'healthy',
      enabled: true,
      checkedAt: cell.checkedAt,
      routes: { wy: { qualities: { flac: cell } } },
    };
    const routeTable = buildRouteTable({ [entry.name]: record }, [{
      name: entry.name,
      hash: entry.hash,
      multiBackend: true,
      sources: ['wy'],
    }]);
    const rows = routeTable.wy.flac;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, entry.name);
    assert.equal(rows[0].state, 'ok');
    assert.equal(rows[0].multiBackend, true);
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
    globalThis.fetch = originalFetch;
  }
});

test('重试总预算封顶：pending 长期不收尾时在预算内结束、不重试且不超时失控', async () => {
  const originalFetch = globalThis.fetch;
  const allowLog = [];
  let callNo = 0;
  let fakeObserved = 1;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(30);
  setRetryBudgetForTest(70);
  try {
    const entry = {
      name: '预算封顶模拟源',
      hash: 'hash-budget',
      sources: ['wy'],
      qualities: { wy: ['flac'] },
      backendStatus: () => ({ observedCount: fakeObserved, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 0, backendCount: 1 }),
      setBackendAllowlist(keys) { allowLog.push(['set', [...keys]]); },
      clearBackendAllowlist() { allowLog.push(['clear']); },
      async request() {
        callNo++;
        await new Promise((resolve) => setTimeout(resolve, 220));
        fakeObserved = 2;
        return { url: 'https://cdn.example.test/too-late.flac', type: 'flac' };
      },
    };
    const manager = makeManager(entry);
    const started = Date.now();
    const cell = await manager.testCapability(entry, 'wy', 'flac', null, true, { backends: ['api.sel.only'] });
    const elapsed = Date.now() - started;
    assert.equal(callNo, 1, '超出重试预算不应再次调用源');
    assert.ok(elapsed < 190, '总耗时应被首次超时 + 重试预算封顶，实际 ' + elapsed + 'ms');
    assert.equal(cell.ok, false);
    assert.equal(cell.state, 'timeout');
    assert.notEqual(cell.retried, true);
    assert.deepEqual(allowLog, [['set', ['api.sel.only']], ['clear']]);
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
    globalThis.fetch = originalFetch;
  }
});

test('P1-2：observed 仍为 1 但已有 abandonedFailures>0 时也允许重试一次', async () => {
  const originalFetch = globalThis.fetch;
  let callNo = 0;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(30);
  setRetryBudgetForTest(300);
  try {
    const entry = {
      name: 'abandoned条件重试源',
      hash: 'hash-abandoned-retry',
      sources: ['wy'],
      qualities: { wy: ['flac'] },
      backendStatus: () => ({ observedCount: 1, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 1, backendCount: 1 }),
      setBackendAllowlist() {},
      clearBackendAllowlist() {},
      async request(source, quality) {
        callNo++;
        if (callNo === 1) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { url: 'https://cdn.example.test/late-abandoned.flac', type: quality };
        }
        return { url: 'https://cdn.example.test/abandoned-retry-ok.flac', type: quality };
      },
    };
    const manager = makeManager(entry);
    const cell = await manager.testCapability(entry, 'wy', 'flac', null, true, { backends: ['api.sel.one'] });
    assert.equal(callNo, 2, 'abandonedFailures>0 时应重试一次');
    assert.equal(cell.ok, true);
    assert.equal(cell.retried, true);
    assert.equal(cell.backendSelectionLimited, true);
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
    globalThis.fetch = originalFetch;
  }
});

test('allowlist 在失败路径也会恢复；不带 backends 的旧评测请求保持向后兼容（不调用 allowlist）', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(200);
  try {
    const allowLog = [];
    const failEntry = {
      name: '失败路径源',
      hash: 'hash-fail',
      sources: ['wy'],
      qualities: { wy: ['flac'] },
      backendStatus: () => ({ observedCount: 2, totalCount: 2, dynamicMultiBackend: true, abandonedFailures: 0, backendCount: 2 }),
      setBackendAllowlist(keys) { allowLog.push(['set', [...keys]]); },
      clearBackendAllowlist() { allowLog.push(['clear']); },
      async request() { throw new Error('boom'); },
    };
    const manager = makeManager(failEntry);
    const failed = await manager.testCapability(failEntry, 'wy', 'flac', null, true, { backends: ['api.fail.one'] });
    assert.equal(failed.ok, false);
    assert.equal(failed.backendSelectionLimited, true);
    assert.equal(failed.selectedBackendCount, 1);
    assert.deepEqual(allowLog, [['set', ['api.fail.one']], ['clear']], '异常失败路径也必须清除 allowlist');

    let oldRequestCount = 0;
    const oldAllowLog = [];
    const oldEntry = {
      name: '旧评测无backends源',
      hash: 'hash-old',
      sources: ['wy'],
      qualities: { wy: ['flac'] },
      multiBackend: true,
      dynamicMultiBackend: true,
      backendStatus: () => ({ observedCount: 2, totalCount: 2, dynamicMultiBackend: true, abandonedFailures: 0, backendCount: 2 }),
      setBackendAllowlist(keys) { oldAllowLog.push(['set', [...keys]]); },
      clearBackendAllowlist() { oldAllowLog.push(['clear']); },
      async request(source, quality) {
        oldRequestCount++;
        return { url: 'https://cdn.example.test/old-compat.flac', type: quality };
      },
    };
    const oldManager = makeManager(oldEntry);
    const oldCell = await oldManager.testCapability(oldEntry, 'wy', 'flac', null, true);
    assert.equal(oldCell.ok, true);
    assert.equal(oldRequestCount, 1);
    assert.notEqual(oldCell.backendSelectionLimited, true);
    assert.deepEqual(oldAllowLog, [], '未传 backends 时不应启用 allowlist');
  } finally {
    setSourceTimeoutForTest();
    globalThis.fetch = originalFetch;
  }
});

test('startEvaluation：透传 backends 选中集合到临时 allowlist（任务结果带 selectedBackends），不带 backends 保持兼容', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(200);
  const filesMap = new Map();
  const files = { readText: (name) => filesMap.get(name) || '', write: (name, text) => filesMap.set(name, text) };
  const allowLog = [];
  const entry = {
    name: '评测选中集合源',
    infoName: '评测选中集合源',
    hash: 'hash-eval-selection',
    sources: ['wy'],
    qualities: { wy: ['128k', '320k', 'flac'] },
    multiBackend: true,
    dynamicMultiBackend: true,
    dynamicBackendCount: 2,
    backendStatus: () => ({ observedCount: 2, totalCount: 2, dynamicMultiBackend: true, abandonedFailures: 0, backendCount: 2 }),
    setBackendAllowlist(keys) { allowLog.push(['set', [...keys]]); },
    clearBackendAllowlist() { allowLog.push(['clear']); },
    async request(source, quality) {
      return { url: 'https://cdn.example.test/eval-selection.flac', type: quality };
    },
  };
  const api = {
    getLoadedSourcesForHealth: async () => [entry],
    listSources: () => [entry],
    listSourceBackends: () => [],
  };
  const manager = createSourceManager({
    getApi: async () => api,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const waitDone = async (id) => {
    for (let i = 0; i < 100; i++) {
      const job = manager.getEvaluation(id);
      if (job && job.status !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('evaluation did not finish');
  };
  try {
    const track = {
      key: 'eval-sel-track',
      platform: 'wy',
      title: '测试曲',
      artist: '测试',
      durationSec: 240,
      musicInfo: { id: 't1', name: '测试曲', artist: '测试', duration: 240, source: 'wy' },
    };
    const started = await manager.startEvaluation({
      track,
      platform: 'wy',
      qualities: ['flac'],
      sources: [entry.name],
      backends: { [entry.name]: ['api.sel.backend'] },
    });
    assert.equal(started.started, true);
    assert.deepEqual(started.job.results[0].selectedBackends, ['api.sel.backend']);
    assert.equal(started.job.results[0].selectionLimited, true);
    assert.equal(started.job.results[0].selectedBackendCount, 1);
    const done = await waitDone(started.job.id);
    assert.equal(done.status, 'done');
    const cell = done.results[0].cells.flac;
    assert.equal(cell.ok, true);
    assert.equal(cell.backendSelectionLimited, true);
    assert.equal(cell.selectedBackendCount, 1);
    assert.deepEqual(allowLog, [['set', ['api.sel.backend']], ['clear']]);
    const health = JSON.parse(filesMap.get('luoxue/health.json'));
    assert.equal(health.sources[entry.name].routes.wy.qualities.flac.ok, true);
    assert.equal(health.routeTable.wy.flac[0].name, entry.name);

    // 旧请求不带 backends：results 无 selectionLimited，不调用 allowlist
    allowLog.length = 0;
    const oldStarted = await manager.startEvaluation({
      track,
      platform: 'wy',
      qualities: ['flac'],
      sources: [entry.name],
    });
    assert.equal(oldStarted.started, true);
    assert.equal(oldStarted.job.results[0].selectionLimited, false);
    assert.equal(oldStarted.job.results[0].selectedBackends, null);
    const oldDone = await waitDone(oldStarted.job.id);
    assert.equal(oldDone.status, 'done');
    assert.equal(oldDone.results[0].cells.flac.ok, true);
    assert.deepEqual(allowLog, [], '不带 backends 的旧评测请求不应启用 allowlist');
  } finally {
    setSourceTimeoutForTest();
    globalThis.fetch = originalFetch;
  }
});
