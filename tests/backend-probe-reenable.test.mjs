// 已禁用后端仅在检查/评测上下文放行复检探针；有效音频后自动重新启用并持久化，失败/未选中/超时不误启用。
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
let fetchLog = [];
let fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-probe',
  platform: process.platform,
  t: (m) => String(m),
  setting: () => '',
  storage: {
    get: (k) => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: (k) => storage.delete(k),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (t) => 'md5:' + String(t).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => {
  fetchLog.push(String(args[0]));
  return fetchImpl(...args);
};
const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const { importScript, clearScripts, getLoadedSources, setSourceBackendPolicy, listSourceBackends } = await import('../shared/luoxue.js');
const { createSourceManager, setSourceTimeoutForTest } = await import('../console/sources.mjs');
const { BACKENDS_FILE } = await import('../shared/lx-backends.js');

function enc(text) { return Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(','); }
function lit(text) { return `_d("${enc(text)}")`; }

function makeFlacBytes() {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const sampleRate = 44100, channels = 2, bits = 16, total = sampleRate * 300;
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
  const bytes = makeFlacBytes();
  return {
    status: 200,
    url: String(url),
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/flac';
        if (k === 'content-length') return String(60 * 1024 * 1024);
        return '';
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; },
          async cancel() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

function jsonResponse(status, body) {
  return { status, headers: new Map(), text: async () => JSON.stringify(body) };
}

function makeTwoBackendSource(name, urls, platform = 'tx') {
  const urlList = urls.map((u) => lit(u)).join(', ');
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _urls = [${urlList}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      var idx = 0;
      var next = function (lastErr) {
        if (idx >= _urls.length) { reject(lastErr || new Error('all backends failed')); return; }
        var target = _urls[idx++];
        _lx[${lit('request')}](target, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
          if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
            var parsed = null;
            try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
            if (parsed && parsed.url) { resolve(parsed.url); return; }
          }
          next(err || new Error('backend ' + (resp && resp.statusCode)));
        });
      };
      next(null);
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  return source;
}

test('已禁用后端：正常播放快速失败不发 fetch；检查/评测探针失败保持禁用、有效音频后自动启用并持久化；未选中/超时不误启用', async () => {
  clearScripts();
  storage.clear();
  files.clear();
  fetchLog = [];
  setSourceTimeoutForTest(1500);
  try {
    const name = '禁用复检探针源';
    const a = 'https://api.probe-a.test/music/url';
    const b = 'https://api.probe-b.test/music/url';
    const cdn = 'https://cdn.example.test/probe-a.flac';
    const cdnB = 'https://cdn.example.test/probe-b.flac';
    await importScript(name, makeTwoBackendSource(name, [a, b]));
    let entry = (await getLoadedSources()).find((item) => item.name === name);
    const keyA = 'api.probe-a.test/music/url';
    const keyB = 'api.probe-b.test/music/url';
    const api = {
      getLoadedSourcesForHealth: async () => [entry],
      listSources: () => [entry],
      listSourceBackends: (n) => listSourceBackends(n),
      setSourceBackendPolicy: (args) => setSourceBackendPolicy(args),
    };
    const manager = createSourceManager({
      getApi: async () => api,
      files: {
        readText: (n) => files.get(n) || '',
        write: (n, text) => files.set(n, text),
      },
      log: () => {},
      getSettings: () => ({}),
    });

    // 禁用 A；B 正常返回 url，正常播放时 A 快速失败不应发 fetch，由 B 接管
    setSourceBackendPolicy(name, keyA, { enabled: false });
    assert.equal(listSourceBackends(name).backends.find((x) => x.key === keyA).enabled, false);
    assert.match(files.get(BACKENDS_FILE) || '', /"api\.probe-a\.test\/music\/url"/);
    fetchImpl = async (url) => {
      const target = String(url);
      if (target === b) return jsonResponse(200, { url: cdnB });
      if (target === a) return jsonResponse(200, { url: cdn });
      if (target === cdn || target === cdnB) return audioResponse(target);
      throw new Error('unexpected ' + target);
    };
    fetchLog = [];
    const normalHit = await entry.request('tx', '128k', { songmid: 'normal-1' });
    assert.equal(normalHit.url, cdnB);
    assert.deepEqual(fetchLog, [b], '正常播放禁用后端不应真实 fetch，直接回退到 B');
    assert.equal(listSourceBackends(name).backends.find((x) => x.key === keyA).enabled, false);

    // 检查/评测失败探针：A 被放行真实请求但 500 -> 保持禁用，不自动启用
    setSourceTimeoutForTest(1500);
    fetchImpl = async (url) => {
      const target = String(url);
      if (target === a) return jsonResponse(500, { error: 'probe fail' });
      if (target === b) return jsonResponse(200, { url: cdnB });
      throw new Error('unexpected ' + target);
    };
    fetchLog = [];
    const failedProbe = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: [keyA] });
    assert.equal(failedProbe.ok, false);
    assert.ok(fetchLog.includes(a), '检查/评测上下文应放行禁用后端复检探针');
    assert.ok(!fetchLog.includes(b), '未选中 B 不应 fetch（allowlist）');
    let infoA = listSourceBackends(name).backends.find((x) => x.key === keyA);
    assert.equal(infoA.enabled, false, '探针失败必须保持禁用');
    assert.equal(failedProbe.attempts[0].backends.some((x) => x.backendKey === keyA && x.disabledProbe === true), true);
    assert.deepEqual(failedProbe.autoReenabledBackends, []);

    // 超时探针：A 迟到返回 -> 不误启用
    setSourceTimeoutForTest(30);
    fetchImpl = async (url) => {
      const target = String(url);
      if (target === a) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return jsonResponse(200, { url: cdn });
      }
      if (target === b) return jsonResponse(200, { url: cdnB });
      throw new Error('unexpected ' + target);
    };
    const timeoutProbe = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: [keyA] });
    assert.equal(timeoutProbe.ok, false);
    assert.equal(listSourceBackends(name).backends.find((x) => x.key === keyA).enabled, false, '超时/异常不得自动启用');
    assert.deepEqual(timeoutProbe.autoReenabledBackends, []);
    setSourceTimeoutForTest(1500);

    // 有效探针：A 返回有效 JSON URL 且音频校验通过 -> 自动启用并持久化，后续正常播放可请求 A
    fetchImpl = async (url) => {
      const target = String(url);
      if (target === a) return jsonResponse(200, { url: cdn });
      if (target === b) return jsonResponse(200, { url: cdnB });
      if (target === cdn || target === cdnB) return audioResponse(target);
      throw new Error('unexpected ' + target);
    };
    fetchLog = [];
    const okProbe = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: [keyA] });
    assert.equal(okProbe.ok, true, '禁用后端复检有效音频应成功：' + (okProbe.error || okProbe.reason || ''));
    assert.ok(fetchLog.includes(a));
    assert.ok(fetchLog.includes(cdn), '应经过 probeAudioUrl 音频校验');
    assert.deepEqual(okProbe.autoReenabledBackends, [keyA]);
    const attemptA = okProbe.attempts[0].backends.find((x) => x.backendKey === keyA);
    assert.equal(attemptA.disabledProbe, true);
    assert.equal(attemptA.autoReenabled, true);
    infoA = listSourceBackends(name).backends.find((x) => x.key === keyA);
    assert.equal(infoA.enabled, true, '有效探针通过后应自动启用');
    assert.equal(infoA.autoReenabled, true);
    assert.ok(infoA.lastAutoReenabledAt > 0);
    const persisted = JSON.parse(files.get(BACKENDS_FILE) || '{}');
    assert.equal(persisted.sources[name][keyA].enabled, true, '自动启用必须持久化到 backends.json');
    fetchLog = [];
    const after = await entry.request('tx', '128k', { songmid: 'normal-2' });
    assert.equal(after.url, cdn);
    assert.deepEqual(fetchLog, [a], '自动启用后正常播放可请求该后端');

    // 未选中 disabled 不参与探针、不自动启用
    setSourceBackendPolicy(name, keyA, { enabled: false });
    fetchLog = [];
    const unselected = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: [keyB] });
    assert.equal(unselected.ok, true);
    assert.ok(!fetchLog.includes(a), '未被 allowlist 选中的禁用后端不得发探针请求');
    assert.equal(listSourceBackends(name).backends.find((x) => x.key === keyA).enabled, false, '未选中禁用后端不得自动启用');
    const una = unselected.attempts[0].backends.find((x) => x.backendKey === keyA);
    assert.equal(una.status, 'not-selected');

    // 禁用后直接普通请求只选禁用 A（无允许列表）应快速失败，不发网络
    clearScripts();
    const singleName = '仅禁用后端源';
    const only = 'https://api.probe-only.test/music/url';
    await importScript(singleName, makeTwoBackendSource(singleName, [only]));
    await importScript(singleName, makeTwoBackendSource(singleName, [only]));
    const singleEntry = (await getLoadedSources()).find((item) => item.name === singleName);
    setSourceBackendPolicy(singleName, 'api.probe-only.test/music/url', { enabled: false });
    fetchLog = [];
    await assert.rejects(singleEntry.request('tx', '128k', { songmid: 'only-disabled' }), (err) => err && err.code === 'BACKEND_DISABLED');
    assert.equal(fetchLog.length, 0, '无探针上下文的正常播放遇到禁用后端必须零 fetch');
  } finally {
    setSourceTimeoutForTest();
    try { clearScripts(); } catch (_) {}
  }
});
