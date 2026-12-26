// PR #28 第四次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖无 ALS 下旧 handler timer/await 与原生 async helper 链隔离、多源并发、原生 Promise 语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';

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
const GOOD_URL = 'https://cdn.pr28-r4.test/audio.flac';
const OLD_URL = 'https://api.pr28-r4.test/old';
const NEW_URL = 'https://api.pr28-r4.test/new';
const A_OLD_URL = 'https://api.pr28-r4.test/a-old';
const A_NEW_URL = 'https://api.pr28-r4.test/a-new';
const B_NEW_URL = 'https://api.pr28-r4.test/b-new';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r4',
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
const { getAsyncLocalStorage, setAsyncLocalStorageForTest } = await import('../shared/async-context.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  settings.sourceMode = 'manual';
  settings.sourceName = '';
  globalThis.__r4Phase = '';
  globalThis.__r4OldResult = null;
  globalThis.__r4NewResult = null;
  globalThis.__r4AOld = false;
  globalThis.__r4AOldResult = null;
  globalThis.__r4ANewResult = null;
  globalThis.__r4BNewResult = null;
  globalThis.__r4ReleaseOld = null;
  globalThis.__r4Obs = { releaseOld: null };
  globalThis.__r4Compat = null;
  fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);
}

async function importSource(name, source) {
  settings.sourceName = name;
  globalThis.host.__console = true;
  await luoxue.importScript(name, source);
}

async function waitFor(fn, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await sleep(10);
  }
  return Boolean(fn());
}

function makeInfo(id) {
  return {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: id, id, source: 'tx',
  };
}

test('P1-1 探针A：旧 handler timer→await 后 lx.request 被拒且不发 fetch；新 job active 期间 await/Promise.then/setTimeout 请求正常', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R4 探针A timer await 隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function (payload) {
    if (payload.action !== 'musicUrl') throw new Error('unsupported');
    if (globalThis.__r4Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r4OldResult = { code: err ? (err.code || err.name || '') : '' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    Promise.resolve().then(function () {});
    await Promise.resolve();
    await new Promise(function (resolve) { setTimeout(resolve, 15); });
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r4NewResult = { code: err ? (err.code || err.name || '') : '' };
        // 新 job 保持 active 一段时间，覆盖旧 handler 40ms 定时器触发的窗口
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => {
    if (url === OLD_URL || url === NEW_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    globalThis.host.__console = false;
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const info = makeInfo('R4A');
    const token1 = entry.acquireBackendAllowlist([OLD_URL]);
    globalThis.__r4Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    entry.retireBackendAllowlist(token1);

    const token2 = entry.acquireBackendAllowlist([NEW_URL]);
    globalThis.__r4Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL, '新 job 应正常完成');
    assert.equal(globalThis.__r4NewResult.code, '', '新 job 经 Promise.resolve.then/await/setTimeout 后请求应放行');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, '新 job 请求应真实发出');
    entry.releaseBackendAllowlist(token2);

    assert.ok(await waitFor(() => globalThis.__r4OldResult), '旧 handler 定时器续体应执行到拒绝回调');
    assert.equal(globalThis.__r4OldResult.code, 'REQUEST_ABANDONED', '旧 handler timer→await 后 lx.request 必须被拒');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, '旧 handler 迟到请求不得真实发出');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-1 探针B：旧 handler 原生 async helper 链后 lx.request 被拒（新 job 完成 active 清空后释放）；新 job 正常', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R4 探针B async helper 隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  async function helperA() { await Promise.resolve(); return 1; }
  async function helperB() { await Promise.resolve(); return 2; }
  lx.on('request', async function (payload) {
    if (payload.action !== 'musicUrl') throw new Error('unsupported');
    if (globalThis.__r4Phase === 'old') {
      await new Promise(function (resolve) { globalThis.__r4Obs.releaseOld = resolve; });
      await helperA();
      await helperB();
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r4OldResult = { code: err ? (err.code || err.name || '') : '' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r4NewResult = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => {
    if (url === OLD_URL || url === NEW_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    globalThis.host.__console = false;
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const info = makeInfo('R4B');
    const token1 = entry.acquireBackendAllowlist([OLD_URL]);
    globalThis.__r4Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    entry.retireBackendAllowlist(token1);

    const token2 = entry.acquireBackendAllowlist([NEW_URL]);
    globalThis.__r4Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL, '新 job 应正常完成');
    assert.equal(globalThis.__r4NewResult.code, '');
    entry.releaseBackendAllowlist(token2);
    await sleep(30); // 新 job 完成、active 清空后再释放旧 handler

    globalThis.__r4Obs.releaseOld();
    assert.ok(await waitFor(() => globalThis.__r4OldResult), '旧 handler 原生 async helper 链后应到达请求拒绝回调');
    assert.equal(globalThis.__r4OldResult.code, 'REQUEST_ABANDONED', '旧 handler 经原生 async helper 链后请求必须被拒');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, '旧 handler 迟到请求不得真实发出');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, '新 job 请求不受影响');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-2 多 host/多源并发：旧源退役与新源重建互不串台，异步请求各自归因放行', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const nameA = 'R4 多源并发 A';
  const nameB = 'R4 多源并发 B';
  const scriptA = `/* @name ${nameA} */
(function () {
  var lx = globalThis.lx;
  async function delayed() { await Promise.resolve(); await new Promise(function (r) { setTimeout(r, 10); }); }
  lx.on('request', async function (payload) {
    if (globalThis.__r4AOld) {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(A_OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r4AOldResult = { code: err ? (err.code || err.name || '') : '' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    await delayed();
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(A_NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r4ANewResult = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  const scriptB = `/* @name ${nameB} */
(function () {
  var lx = globalThis.lx;
  async function delayed() { await new Promise(function (r) { setTimeout(r, 8); }); await Promise.resolve(); }
  lx.on('request', async function (payload) {
    await delayed();
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(B_NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r4BNewResult = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => {
    if (url === A_OLD_URL || url === A_NEW_URL || url === B_NEW_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(nameA, scriptA);
    await importSource(nameB, scriptB);
    settings.sourceMode = 'auto';
    settings.sourceName = '';
    const loadedList = await luoxue.getLoadedSources();
    const entryA = loadedList.find((item) => item.name === nameA);
    const entryB = loadedList.find((item) => item.name === nameB);
    assert.ok(entryA && entryB, '两个源都应已加载');
    globalThis.host.__console = false;
    const infoA = makeInfo('R4CA');
    const infoB = makeInfo('R4CB');

    const tokenOld = entryA.acquireBackendAllowlist([A_OLD_URL]);
    globalThis.__r4AOld = true;
    globalThis.__r4Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entryA.request('tx', 'flac', infoA, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 A 放弃'));
    await oldPromise;
    entryA.retireBackendAllowlist(tokenOld);

    const tokenA = entryA.acquireBackendAllowlist([A_NEW_URL]);
    const tokenB = entryB.acquireBackendAllowlist([B_NEW_URL]);
    globalThis.__r4AOld = false;
    globalThis.__r4Phase = 'new';
    const [hitA, hitB] = await Promise.all([
      entryA.request('tx', 'flac', infoA, { deadline: Date.now() + 3000 }),
      entryB.request('tx', 'flac', infoB, { deadline: Date.now() + 3000 }),
    ]);
    assert.equal(hitA.url, GOOD_URL, 'A 新代 job 应正常完成');
    assert.equal(hitB.url, GOOD_URL, 'B 并发 job 应正常完成');
    assert.equal(globalThis.__r4ANewResult.code, '', 'A 新 job 异步请求放行');
    assert.equal(globalThis.__r4BNewResult.code, '', 'B 并发 job 异步请求放行');
    entryA.releaseBackendAllowlist(tokenA);
    entryB.releaseBackendAllowlist(tokenB);

    assert.ok(await waitFor(() => globalThis.__r4AOldResult), '旧 A 定时器续体应被处理');
    assert.equal(globalThis.__r4AOldResult.code, 'REQUEST_ABANDONED');
    assert.equal(fetchLog.filter((u) => u === A_OLD_URL).length, 0, '旧 A 迟到请求不得发出');
    assert.equal(fetchLog.filter((u) => u === A_NEW_URL).length, 1);
    assert.equal(fetchLog.filter((u) => u === B_NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
    globalThis.__r4AOld = false;
  }
});

test('P2-1 脚本 Promise 保持原生语义（ALS/无 ALS 两种路径：async 返回、原生链、Promise.all 非法参数）', async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  try {
    for (const mode of ['als', 'no-als']) {
      resetAll();
      setAsyncLocalStorageForTest(mode === 'als' ? new AsyncLocalStorage() : null);
      const name = 'R4 Promise 语义 ' + mode;
      const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  var out = {
    instance: false, ctor: false, thenCall: false, chain: false,
    allUndefinedIsPromise: false, allUndefinedSyncThrow: false, allUndefinedRejected: false,
    allNullIsPromise: false, allNullSyncThrow: false, allNullRejected: false,
  };
  async function asyncFn() { return 7; }
  var p = asyncFn();
  out.instance = p instanceof Promise;
  out.ctor = p.constructor === Promise;
  p.then(function (value) { out.chain = (value === 7); });
  Promise.prototype.then.call(Promise.resolve(3), function (value) { if (value === 3) out.thenCall = true; });
  try {
    var u = Promise.all(undefined);
    out.allUndefinedIsPromise = u instanceof Promise;
    u.then(function () {}, function (err) { out.allUndefinedRejected = err instanceof TypeError; });
  } catch (e) { out.allUndefinedSyncThrow = true; }
  try {
    var n = Promise.all(null);
    out.allNullIsPromise = n instanceof Promise;
    n.then(function () {}, function (err) { out.allNullRejected = err instanceof TypeError; });
  } catch (e) { out.allNullSyncThrow = true; }
  globalThis.__r4Compat = out;
  lx.on('request', async function () { return ${JSON.stringify(GOOD_URL)}; });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
      await importSource(name, script);
      await sleep(30);
      const info = globalThis.__r4Compat;
      assert.ok(info, mode + ' 脚本应记录 Promise 语义');
      assert.equal(info.instance, true, mode + ': async function 返回应是 Promise 实例');
      assert.equal(info.ctor, true, mode + ': async function 返回 constructor 应为 Promise');
      assert.equal(info.thenCall, true, mode + ': Promise.prototype.then.call 应可用');
      assert.equal(info.chain, true, mode + ': 原生 Promise 链应正常执行');
      assert.equal(info.allUndefinedIsPromise, true, mode + ': Promise.all(undefined) 应返回 Promise');
      assert.equal(info.allUndefinedSyncThrow, false, mode + ': Promise.all(undefined) 不应同步抛错');
      assert.equal(info.allUndefinedRejected, true, mode + ': Promise.all(undefined) 应 reject TypeError');
      assert.equal(info.allNullIsPromise, true, mode + ': Promise.all(null) 应返回 Promise');
      assert.equal(info.allNullSyncThrow, false, mode + ': Promise.all(null) 不应同步抛错');
      assert.equal(info.allNullRejected, true, mode + ': Promise.all(null) 应 reject TypeError');
    }
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});
