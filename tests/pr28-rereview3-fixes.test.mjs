// PR #28 第三次复审修复回归（全离线 mock，不访问真实网络）
// 运行：node --test tests/pr28-rereview3-fixes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
const settings = {
  officialBridge: 'off',
  quality: 'auto_best',
  sourceMode: 'manual',
  sourceName: '',
  noticeMode: 'off',
};
const fetchLog = [];
const GOOD_URL = 'https://cdn.pr28-r3.test/audio.flac';
const OLD_URL = 'https://api.pr28-r3.test/old';
const SECOND_URL = 'https://api.pr28-r3.test/second';
const FIRE_URL = 'https://api.pr28-r3.test/fire';
const NESTED_URL = 'https://api.pr28-r3.test/nested';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r3',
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
    write: (name, text) => files.set(name, String(text)),
  },
  crypto: { md5: (text) => 'md5:' + String(text).length, aesEcbEncrypt: () => '00' },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonRes(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { forEach() {}, get() { return 'application/json'; } },
    async text() { return text; },
    async arrayBuffer() { return new TextEncoder().encode(text).buffer; },
  };
}

function makeFlacBytes(sampleRate = 44100, bits = 16, seconds = 210) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const total = sampleRate * seconds;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (1 << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | 0;
  bytes[p + 14] = (total >>> 24) & 0xff; bytes[p + 15] = (total >>> 16) & 0xff;
  bytes[p + 16] = (total >>> 8) & 0xff; bytes[p + 17] = total & 0xff;
  return bytes;
}

function audioRes(status = 206, seconds = 210) {
  const bytes = makeFlacBytes(44100, 16, seconds);
  return {
    ok: true,
    status,
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/flac';
        if (k === 'content-range') return 'bytes 0-63/' + (60 * 1024 * 1024);
        if (k === 'content-length') return String(bytes.length);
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

globalThis.fetch = async (url, init = {}) => {
  const text = String(url);
  fetchLog.push(text);
  if (text.startsWith(GOOD_URL)) return audioRes(206, 210);
  return fetchImpl(text, init);
};

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const luoxue = await import('../shared/luoxue.js');
const { createBackendManager, BACKEND_STATS_FILE } = await import('../shared/lx-backends.js');
const { getAsyncLocalStorage, setAsyncLocalStorageForTest } = await import('../shared/async-context.js');
const { SEARCHERS } = await import('../shared/searchid.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  settings.sourceMode = 'manual';
  settings.sourceName = '';
  globalThis.__r3Phase = '';
  globalThis.__r3LateResult = null;
  globalThis.__r3SecondResult = null;
  globalThis.__r3Nested = null;
  globalThis.__r3ReleaseOld = null;
  globalThis.__r3Obs = { releaseOld: null };
  globalThis.__r3ReleaseFire = null;
  fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);
}

async function importSource(name, source) {
  settings.sourceName = name;
  const previous = globalThis.host.__console;
  globalThis.host.__console = true;
  try {
    await luoxue.importScript(name, source);
  } finally {
    globalThis.host.__console = previous;
  }
}

function makeFilesMap(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    readText: (name) => map.has(name) ? map.get(name) : '',
    write: (name, text) => map.set(name, String(text)),
  };
}

function backendOf(listed, key) {
  return listed.backends.find((b) => b.key === key || b.backendKey === key);
}

function simulateSuccess(manager, { source, platform = 'tx', quality = 'flac', url, resultUrl, clock }) {
  const trace = manager.beginTrace({ source, platform, quality });
  const plan = manager.beginRequest({ source, method: 'GET', url, trace });
  assert.equal(plan.action, 'run');
  manager.scheduleRequest(plan, () => {
    manager.finishHttp(plan, { status: 200, body: JSON.stringify({ url: resultUrl }), contentType: 'application/json' });
  });
  manager.finishTrace(trace, { ok: true, url: resultUrl });
  if (clock) clock.value += 1;
}

test('P1-1 无 ALS：旧 job 永不 settle 时，新 job await/Promise.resolve.then/setTimeout 后请求正常放行；旧 handler await 后请求被拒', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R3 P1-1 永不 settle 旧源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  function requestCall(url, tag, resolve) {
    lx.request(url, { method: 'GET', timeout: 1000 }, function (err) {
      globalThis[tag] = { code: err ? (err.code || err.name || '') : '', message: err ? (err.message || '') : '' };
      resolve(${JSON.stringify(GOOD_URL)});
    });
  }
  lx.on('request', async function (payload) {
    if (payload.action !== 'musicUrl') throw new Error('unsupported');
    var phase = globalThis.__r3Phase;
    if (phase === 'old') {
      await new Promise(function (resolve) { globalThis.__r3Obs.releaseOld = resolve; });
      return await new Promise(function (resolve) { requestCall(${JSON.stringify(OLD_URL)}, '__r3LateResult', resolve); });
    }
    await Promise.resolve();
    await new Promise(function (resolve) { setTimeout(resolve, 10); });
    return await new Promise(function (resolve) { requestCall(${JSON.stringify(SECOND_URL)}, '__r3SecondResult', resolve); });
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  fetchImpl = async (url) => {
    if (url === OLD_URL || url === SECOND_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    globalThis.host.__console = true;
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const info = {
      name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
      duration: 210, interval: 210, songmid: '001R3', id: '001R3', source: 'tx',
    };
    const token1 = entry.acquireBackendAllowlist([OLD_URL]);
    globalThis.__r3Phase = 'old';
    const c1 = new AbortController();
    const firstPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal,
      abandonRequestsOnAbort: true,
      crossPlatformFallback: true,
      nativeDeadline: Date.now() + 5000,
      overallDeadline: Date.now() + 8000,
      deadline: Date.now() + 5000,
    }).catch((e) => e);
    await sleep(20);
    c1.abort(new Error('格1超时'));
    await firstPromise;
    entry.retireBackendAllowlist(token1);

    // 旧 handler 一直 pending（未 release），新 job 仍应正常完成
    const token2 = entry.acquireBackendAllowlist([SECOND_URL]);
    globalThis.__r3Phase = 'new';
    const secondHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(secondHit.url, GOOD_URL, '旧 job 永不 settle 时新 job 应正常取址');
    assert.equal(globalThis.__r3SecondResult.code, '', '新 job await/Promise.then/setTimeout 后 lx.request 应放行：' + JSON.stringify(globalThis.__r3SecondResult));
    assert.ok(fetchLog.includes(SECOND_URL), '新 job 请求应真实发出');
    entry.releaseBackendAllowlist(token2);

    // 释放旧 handler：其 await 续体中的 lx.request 必须被旧 job abandoned 状态拒绝
    globalThis.__r3Obs.releaseOld();
    const waitStart = Date.now();
    while (!globalThis.__r3LateResult && Date.now() - waitStart < 800) await sleep(10);
    assert.ok(globalThis.__r3LateResult, '旧 handler 迟到请求应被处理');
    assert.equal(globalThis.__r3LateResult.code, 'REQUEST_ABANDONED', '旧 handler await 后续体请求应被拒绝：' + JSON.stringify(globalThis.__r3LateResult));
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, '旧 handler 请求不得真实发出');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-1 无 ALS：旧 handler fire-and-forget 回调绑定回旧 job，不落新 job trace/网络', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R3 P1-1 回调绑定源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function (payload) {
    if (payload.action !== 'musicUrl') throw new Error('unsupported');
    var phase = globalThis.__r3Phase;
    if (phase === 'old') {
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(FIRE_URL)}, { method: 'GET', timeout: 1500 }, function () {
          lx.request(${JSON.stringify(NESTED_URL)}, { method: 'GET', timeout: 1000 }, function (err2) {
            globalThis.__r3Nested = { code: err2 ? (err2.code || err2.name || '') : '', message: err2 ? (err2.message || '') : '' };
            resolve(${JSON.stringify(GOOD_URL)});
          });
        });
      });
    }
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(SECOND_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r3SecondResult = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  fetchImpl = async (url) => {
    if (url === FIRE_URL) {
      return await new Promise((resolve) => {
        globalThis.__r3ReleaseFire = () => resolve(jsonRes({ ok: true }));
      });
    }
    if (url === SECOND_URL || url === NESTED_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    globalThis.host.__console = true;
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const info = {
      name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
      duration: 210, interval: 210, songmid: '001R3B', id: '001R3B', source: 'tx',
    };
    const token1 = entry.acquireBackendAllowlist([FIRE_URL]);
    globalThis.__r3Phase = 'old';
    const c1 = new AbortController();
    const firstPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal,
      abandonRequestsOnAbort: true,
      crossPlatformFallback: true,
      nativeDeadline: Date.now() + 5000,
      overallDeadline: Date.now() + 8000,
      deadline: Date.now() + 5000,
    }).catch((e) => e);
    const waitFire = Date.now();
    while (!fetchLog.includes(FIRE_URL) && Date.now() - waitFire < 800) await sleep(10);
    assert.ok(fetchLog.includes(FIRE_URL), '旧 handler 的在途请求应已发起');
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await firstPromise;
    entry.retireBackendAllowlist(token1);

    // 新 job 已开始并完成，旧 job 的 fire-and-forget 回调随后触发
    const token2 = entry.acquireBackendAllowlist([SECOND_URL]);
    globalThis.__r3Phase = 'new';
    const secondHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(secondHit.url, GOOD_URL);
    entry.releaseBackendAllowlist(token2);

    globalThis.__r3ReleaseFire();
    const waitNested = Date.now();
    while (!globalThis.__r3Nested && Date.now() - waitNested < 800) await sleep(10);
    assert.ok(globalThis.__r3Nested, '旧请求回调应执行');
    assert.equal(globalThis.__r3Nested.code, 'REQUEST_ABANDONED', '旧请求回调内嵌 lx.request 应绑定旧 abandoned job 被拒：' + JSON.stringify(globalThis.__r3Nested));
    assert.equal(fetchLog.filter((u) => u === NESTED_URL).length, 0, '旧回调内嵌请求不得真实发出/落新 trace');
    assert.equal(globalThis.__r3SecondResult.code, '', '新 job 结果不应被旧回调污染');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-1 写盘失败重试保留墓碑：resetStats 失败→flush 重试→旧 manager flush 不复活', () => {
  resetAll();
  const filesApi = makeFilesMap();
  let failWrites = false;
  filesApi.write = (name, text) => {
    if (failWrites && name.includes('backend-stats')) throw new Error('disk full');
    filesApi.map.set(name, String(text));
  };
  const clock = { value: 9000 };
  const source = 'R3 失败墓碑重置源';
  const key = 'api.r3-reset-fail.test/music/url';
  const url = 'https://' + key;
  const resultUrl = 'https://cdn.pr28-r3.test/f.flac';
  const seed = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  simulateSuccess(seed, { source, url, resultUrl, clock });
  seed.flushStats();
  const oldManager = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  assert.equal(backendOf(oldManager.listSource(source), key).calls, 1);

  failWrites = true;
  const resetter = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  resetter.resetStats(source, key);
  // 写失败后磁盘仍是旧数据
  assert.ok(JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source][key], '写失败时磁盘应保留旧统计');

  failWrites = false;
  resetter.flushStats();
  const afterRetry = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal((afterRetry.sources[source] || {})[key], undefined, '重试应携带本地墓碑删除旧条目');
  assert.ok(afterRetry.tombstones && afterRetry.tombstones.backends[source][key] > 0, '墓碑应已持久化');

  oldManager.flushStats();
  const afterOld = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal((afterOld.sources[source] || {})[key], undefined, '另一旧 manager flush 不得复活旧统计');
  const fresh = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  assert.equal(backendOf(fresh.listSource(source), key), undefined);
});

test('P2-1 写盘失败重试保留墓碑：removeSource / clearAll 失败重试同样不复活', () => {
  resetAll();
  const filesApi = makeFilesMap();
  let failWrites = false;
  filesApi.write = (name, text) => {
    if (failWrites && name.includes('backend-stats')) throw new Error('disk full');
    filesApi.map.set(name, String(text));
  };
  const clock = { value: 9500 };
  const keepSource = 'R3 保留源';
  const dropSource = 'R3 删除源';
  const keepKey = 'api.r3-keep.test/music/url';
  const dropKey = 'api.r3-drop.test/music/url';
  const seed = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  simulateSuccess(seed, { source: keepSource, url: 'https://' + keepKey, resultUrl: 'https://cdn.pr28-r3.test/k.flac', clock });
  simulateSuccess(seed, { source: dropSource, url: 'https://' + dropKey, resultUrl: 'https://cdn.pr28-r3.test/d.flac', clock });
  seed.flushStats();
  const oldManager = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  assert.equal(oldManager.listAll().length, 2);

  failWrites = true;
  const remover = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  remover.removeSource(dropSource);
  assert.ok(JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[dropSource], 'removeSource 写失败时旧数据仍在');
  failWrites = false;
  remover.flushStats();
  let saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[dropSource], undefined, 'removeSource 重试应持久化墓碑并删除源');
  assert.ok(saved.sources[keepSource][keepKey], '其它源保留');
  oldManager.flushStats();
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[dropSource], undefined, '旧 manager flush 不复活被 remove 的源');

  // clearAll 写失败重试
  failWrites = true;
  const clearer = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  clearer.clearAll();
  failWrites = false;
  clearer.flushStats();
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.deepEqual(Object.keys(saved.sources || {}), [], 'clearAll 重试应清空全部源');
  oldManager.flushStats();
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.deepEqual(Object.keys(saved.sources || {}), [], 'clearAll 后旧 manager flush 不复活');
});

test('P2-2 searchid 无 AbortSignal.any 时 fallback 监听器在 settle/abort 后清理', async () => {
  resetAll();
  function makeFakeSignal() {
    const listeners = new Set();
    const signal = {
      aborted: false,
      reason: undefined,
      addEventListener(type, fn) { if (type === 'abort') listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'abort') listeners.delete(fn); },
      activeListeners() { return listeners.size; },
      abort(reason) {
        if (signal.aborted) return;
        signal.aborted = true;
        signal.reason = reason;
        for (const fn of [...listeners]) { try { fn({ type: 'abort', target: signal }); } catch (_) { /* ignore */ } }
        listeners.clear();
      },
    };
    return signal;
  }
  const anyDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  const timeoutDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  const timeoutSignals = [];
  try {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    Object.defineProperty(AbortSignal, 'timeout', {
      value: () => { const s = makeFakeSignal(); timeoutSignals.push(s); return s; },
      configurable: true,
      writable: true,
    });
    fetchImpl = async () => jsonRes({ abslist: [{ MUSICRID: 'MUSIC_1', SONGNAME: '歌', ARTIST: '手', DURATION: '200' }] });
    const caller = makeFakeSignal();
    for (let i = 0; i < 5; i++) {
      const items = await SEARCHERS.kw('歌', '手', { signal: caller });
      assert.equal(items.length, 1);
      assert.equal(caller.activeListeners(), 0, '每次搜索结束后 caller signal 监听器应清理');
      assert.equal(timeoutSignals[timeoutSignals.length - 1].activeListeners(), 0, 'timeout signal 监听器应清理');
    }
    // 已 abort caller：仍不泄漏 timeout listener
    const aborted = makeFakeSignal();
    aborted.abort(new Error('pre'));
    await SEARCHERS.kw('歌', '手', { signal: aborted });
    assert.equal(aborted.activeListeners(), 0);
    assert.equal(timeoutSignals[timeoutSignals.length - 1].activeListeners(), 0);
    // 执行中 caller abort：fetch 失败后 finally 仍清理
    const during = makeFakeSignal();
    let fetchHook = true;
    fetchImpl = async (_url, init) => {
      if (fetchHook) {
        fetchHook = false;
        during.abort(new Error('during'));
      }
      return jsonRes({ abslist: [] });
    };
    await SEARCHERS.kw('歌', '手', { signal: during });
    assert.equal(during.activeListeners(), 0);
    assert.equal(timeoutSignals[timeoutSignals.length - 1].activeListeners(), 0);
  } finally {
    if (anyDesc) Object.defineProperty(AbortSignal, 'any', anyDesc);
    else delete AbortSignal.any;
    if (timeoutDesc) Object.defineProperty(AbortSignal, 'timeout', timeoutDesc);
    else delete AbortSignal.timeout;
  }
});

test('P2-3 无全局 AbortController 时共享 flight 仍有调用方取消语义（A 取消不影响 B；全取消中止底层）', { timeout: 8000 }, async () => {
  resetAll();
  const name = 'R3 无 AbortController 源';
  const RealAbortController = globalThis.AbortController;
  const c1 = new RealAbortController();
  const c3 = new RealAbortController();
  const c4 = new RealAbortController();
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    globalThis.__r3HandlerCalls = (globalThis.__r3HandlerCalls || 0) + 1;
    if (globalThis.__r3ProbeAbort) {
      setTimeout(function () {
        lx.request('https://api.pr28-r3.test/abort-marker', { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r3Marker = { code: err ? (err.code || err.name || '') : '' };
        });
      }, 60);
    }
    return new Promise(function (resolve) { setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 90); });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  globalThis.host.__console = false;
  const info = {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: '001R3C', id: '001R3C', source: 'tx',
  };
  const info2 = { ...info, songmid: '001R3D', id: '001R3D' };
  try {
    globalThis.AbortController = undefined;
    globalThis.__r3HandlerCalls = 0;
    globalThis.__r3ProbeAbort = false;
    const aPromise = luoxue.resolveUrlWithId({
      musicInfo: info, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: c1.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    const bPromise = luoxue.resolveUrlWithId({
      musicInfo: info, source: 'tx', quality: 'flac', mode: 'auto_best',
      deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    await sleep(20);
    c1.abort(new Error('A cancel'));
    assert.equal(await aPromise, null, 'A 取消应返回 null');
    const bHit = await bPromise;
    assert.ok(bHit && bHit.url === GOOD_URL, '无 AbortController 时 B 仍应拿到共享成功结果');
    assert.equal(globalThis.__r3HandlerCalls, 1, '共享 flight 只执行一次底层');

    await sleep(20);
    globalThis.__r3HandlerCalls = 0;
    globalThis.__r3ProbeAbort = true;
    globalThis.__r3Marker = null;
    fetchLog.length = 0;
    const p3 = luoxue.resolveUrlWithId({
      musicInfo: info2, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: c3.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    const p4 = luoxue.resolveUrlWithId({
      musicInfo: info2, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: c4.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    await sleep(20);
    c3.abort(new Error('C3 cancel'));
    assert.equal(await p3, null);
    const abortAt = Date.now();
    c4.abort(new Error('C4 cancel'));
    assert.equal(await p4, null);
    assert.ok(Date.now() - abortAt < 60, '全部取消应快速中止底层，不等 handler 90ms 自然完成');
    await sleep(90);
    assert.equal(globalThis.__r3Marker && globalThis.__r3Marker.code, 'REQUEST_ABANDONED', '全部取消后旧 handler 迟到 lx.request 应被拒绝');
    assert.equal(fetchLog.some((u) => u.includes('abort-marker')), false, '取消后不得发出真实网络请求');
  } finally {
    globalThis.AbortController = RealAbortController;
    globalThis.host.__console = true;
  }
});
