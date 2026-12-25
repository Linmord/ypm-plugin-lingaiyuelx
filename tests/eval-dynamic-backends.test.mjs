// 动态多后端源评测/检查适配测试：首次取址超时 → 等 pending 收尾 → 自动跳过坏后端重试一次 → cell/routeTable ok。
// 全程本地 mock request + mock fetch 音频字节，不访问外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceManager, buildRouteTable, setSourceTimeoutForTest } from '../console/sources.mjs';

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

test('动态多后端源首次取址超时：等待 pending 收尾、重试一次成功并写入 cell/routeTable，标记 retried', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let callNo = 0;
  let active = 0;
  let maxActive = 0;
  let firstSettledAt = 0;
  let secondStartedAt = 0;
  globalThis.fetch = async (url) => audioFetch(url);
  setSourceTimeoutForTest(35);
  try {
    const entry = {
      name: '动态多后端模拟源',
      infoName: '动态多后端模拟源',
      hash: 'hash-dyn-eval',
      sources: ['wy'],
      qualities: { wy: ['128k', '320k', 'flac'] },
      multiBackend: true,
      dynamicMultiBackend: true,
      dynamicBackendCount: 2,
      backendStatus: () => ({ observedCount: 2, totalCount: 2, dynamicMultiBackend: true, backendCount: 2 }),
      async request(source, quality, info, options) {
        callNo++;
        const mine = callNo;
        calls.push({ source, quality, hasSignal: Boolean(options && options.signal), at: Date.now() });
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (mine === 1) {
            // 模拟真实混淆源：超时后底层请求仍在继续，之后才 settle（忽略 abort 的迟到完成）
            await new Promise((resolve) => setTimeout(resolve, 70));
            firstSettledAt = Date.now();
            return { url: 'https://cdn.example.test/late-first.flac', type: quality };
          }
          secondStartedAt = Date.now();
          return { url: 'https://cdn.example.test/good-second.flac', type: quality };
        } finally {
          active--;
        }
      },
    };
    const manager = createSourceManager({
      getApi: async () => ({ listSources: () => [entry], listSourceBackends: () => [] }),
      files: { readText: () => '', write: () => {} },
      log: () => {},
      getSettings: () => ({}),
    });
    const cell = await manager.testCapability(entry, 'wy', 'flac', null, true);
    assert.equal(callNo, 2, '首次超时后应仅重试一次');
    assert.equal(maxActive, 1, '重试应等待上一请求收尾，避免重叠');
    assert.ok(secondStartedAt >= firstSettledAt, '第二次请求应在第一次 pending 结束后才开始');
    assert.equal(calls[0].hasSignal, true, '宿主 request 应传入 AbortSignal 供超时放弃 trace');
    assert.equal(calls[1].hasSignal, true);

    assert.equal(cell.ok, true);
    assert.equal(cell.state, 'ok');
    assert.equal(cell.retried, true);
    assert.equal(cell.retryReason, 'timeout_auto_skip_retry');
    assert.equal(cell.attempts[0].retried, true);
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
    globalThis.fetch = originalFetch;
  }
});
