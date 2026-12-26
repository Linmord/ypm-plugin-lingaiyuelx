// 洛雪音源同档位质量别名回退测试：flac 失败时自动尝试 flac24bit（及反向），
// 固定无损档不降级；检查/评测路径同样不把实际可用的 flac24bit 源误判为 incapable。
// 全程本地 mock host / fetch，不访问外网。
// 运行：node --test tests/lx-quality-tier-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceManager } from '../console/sources.mjs';

const storage = new Map();
const files = new Map();
const settings = {
  sourceMode: 'manual',
  sourceName: '六源合一',
  quality: 'auto_best',
  noticeMode: 'off',
};
const GOOD_URL = 'https://ws.stream.qqmusic.qq.com/AI00002daKUr0jN5b4.flac?guid=tier-fallback';
let audioSpec = { sampleRate: 44100, bitsPerSample: 24 };
let fetchImpl = async (url) => { throw new Error('未预期的 fetch：' + String(url)); };

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-quality-tier-fallback',
  platform: process.platform,
  t: (message) => String(message),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => fetchImpl(...args);
globalThis.__tierCalls = [];

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const { clearScripts, importScript, getLoadedSources, resolveUrlWithId } = await import('../shared/luoxue.js');

function resetState(overrides = {}) {
  try { clearScripts(); } catch (_) { /* 清理失败不影响后续用例 */ }
  storage.clear();
  files.clear();
  globalThis.__tierCalls = [];
  settings.sourceMode = 'manual';
  settings.sourceName = '六源合一';
  settings.quality = 'auto_best';
  settings.noticeMode = 'off';
  audioSpec = { sampleRate: 44100, bitsPerSample: 24 };
  fetchImpl = async (url) => {
    if (String(url) === GOOD_URL || String(url).includes('cdn.example.test/')) return audioResponse(url);
    throw new Error('未预期的 fetch：' + String(url));
  };
  return overrides;
}

function makeFlacBytes(sampleRate, bits) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0); // fLaC
  bytes[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
  bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const channels = 2;
  const total = sampleRate * 200;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 7) << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | ((Math.floor(total / 4294967296)) & 0x0f);
  const lo = total >>> 0;
  bytes[p + 14] = (lo >>> 24) & 0xff;
  bytes[p + 15] = (lo >>> 16) & 0xff;
  bytes[p + 16] = (lo >>> 8) & 0xff;
  bytes[p + 17] = lo & 0xff;
  return bytes;
}

function audioResponse(url) {
  const bytes = makeFlacBytes(audioSpec.sampleRate, audioSpec.bitsPerSample);
  return {
    ok: true,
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
          async cancel() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

/** 模拟声明 ['128k','320k','flac','flac24bit'] 的多后端源：失败类型抛 chain: all 7 failed。 */
function makeTierSource({
  name = '六源合一',
  qualities = ['128k', '320k', 'flac', 'flac24bit'],
  failTypes = ['flac'],
  goodType = 'flac24bit',
  goodUrl = GOOD_URL,
} = {}) {
  return `/* @name ${name} */
(function () {
  var _lx = globalThis.lx;
  var _qualities = ${JSON.stringify(qualities)};
  var _fail = ${JSON.stringify(failTypes)};
  var _goodType = ${JSON.stringify(goodType)};
  var _goodUrl = ${JSON.stringify(goodUrl)};
  _lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    var type = payload.info && payload.info.type;
    globalThis.__tierCalls.push(type);
    if (_fail.indexOf(type) >= 0 || type !== _goodType) {
      return Promise.reject(new Error('chain: all 7 failed'));
    }
    return Promise.resolve(_goodUrl);
  });
  var _sources = {};
  _sources.tx = { name: 'tx', qualitys: _qualities };
  _lx.send('inited', { status: true, sources: _sources });
})();
`;
}

const musicInfo = {
  id: '00375L600p9sxv',
  name: '像我这样的人 (Live)',
  singer: '毛不易',
  source: 'tx',
  duration: 200,
};

test('自动模式：flac 报 chain: all 7 failed 时回退 flac24bit，成功且按实测 24bit 类型判定', async () => {
  resetState();
  await importScript('六源合一', makeTierSource());
  const hit = await resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'auto_best', mode: 'auto_best', suppressFailureNotice: true,
  });
  assert.ok(hit, '同档位 flac24bit 应命中');
  assert.equal(hit.url, GOOD_URL);
  assert.equal(hit.type, 'flac24bit', '真 24bit FLAC 不应被错标为 128k/320k');
  assert.equal(hit.sampleRate, 44100);
  assert.equal(hit.bitsPerSample, 24);
  assert.deepEqual(globalThis.__tierCalls, ['flac', 'flac24bit'], '无损别名失败后成功，不应降级尝试 320k/128k');
});

test('首选 flac 直接成功时只调用一次，不额外尝试 flac24bit', async () => {
  resetState();
  const url = 'https://cdn.example.test/preferred-flac.flac?u=1';
  audioSpec = { sampleRate: 44100, bitsPerSample: 16 };
  await importScript('六源合一', makeTierSource({ failTypes: [], goodType: 'flac', goodUrl: url }));
  const hit = await resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'auto_best', mode: 'auto_best', suppressFailureNotice: true,
  });
  assert.ok(hit);
  assert.equal(hit.url, url);
  assert.equal(hit.type, 'flac');
  assert.deepEqual(globalThis.__tierCalls, ['flac']);
});

test('固定无损档只尝试同档位别名，不降级 320k/128k，别名全失败返回 null', async () => {
  resetState();
  await importScript('六源合一', makeTierSource({ failTypes: ['flac', 'flac24bit'] }));
  const hit = await resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'lossless', suppressFailureNotice: true,
  });
  assert.equal(hit, null);
  assert.deepEqual(globalThis.__tierCalls, ['flac', 'flac24bit'], '固定无损档不得尝试 320k/128k');
});

test('目标类型为 flac24bit 时先试 flac24bit，失败反向回退 flac，不混入下行档', async () => {
  resetState();
  const url = 'https://cdn.example.test/reverse-flac.flac?u=2';
  audioSpec = { sampleRate: 48000, bitsPerSample: 24 };
  await importScript('六源合一', makeTierSource({ failTypes: ['flac24bit'], goodType: 'flac', goodUrl: url }));
  const hit = await resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'hires', mode: 'hires', suppressFailureNotice: true,
  });
  assert.ok(hit);
  assert.equal(hit.url, url);
  assert.deepEqual(globalThis.__tierCalls, ['flac24bit', 'flac']);
});

test('评测检查路径：flac 失败 flac24bit 成功时不误判 incapable，pickedQuality 记录实际类型', async () => {
  resetState();
  await importScript('六源合一', makeTierSource());
  const [entry] = (await getLoadedSources()).filter((item) => item.name === '六源合一');
  assert.ok(entry, '模拟源应已加载');
  const manager = createSourceManager({
    getApi: async () => ({ listSources: () => [entry], listSourceBackends: () => [] }),
    files: { readText: () => '', write: () => {} },
    log: () => {},
    getSettings: () => ({}),
  });
  const cell = await manager.testCapability(entry, 'tx', 'flac', [{
    title: musicInfo.name,
    info: { ...musicInfo, title: musicInfo.name, artist: musicInfo.singer, interval: 200 },
  }], true);
  assert.deepEqual(globalThis.__tierCalls, ['flac', 'flac24bit']);
  assert.equal(cell.ok, true, '实际可播的 flac24bit 不应判为 incapable');
  assert.equal(cell.state, 'ok');
  assert.equal(cell.pickedQuality, 'flac24bit');
  assert.equal(cell.actualType, 'flac24bit');
  assert.match(cell.actualLabel, /FLAC 24bit\/44\.1kHz/);
});
