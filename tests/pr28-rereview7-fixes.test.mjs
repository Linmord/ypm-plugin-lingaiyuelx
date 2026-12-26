// PR #28 第七次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖对象载体 {lx}、Function/eval/this/UMD 逃逸、proxy accessor/preventExtensions/delete fetch。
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
const GOOD_URL = 'https://cdn.pr28-r7.test/audio.flac';
const OLD_URL = 'https://api.pr28-r7.test/old';
const NEW_URL = 'https://api.pr28-r7.test/new';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r7',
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
  globalThis.__r7Phase = '';
  globalThis.__r7Obs = { old: null, new: null };
  globalThis.__r7Out = null;
  globalThis.__r7Run = null;
  globalThis.__sharedLxR7 = undefined;
  globalThis.__r7Carrier1 = undefined;
  globalThis.__r7Carrier2 = undefined;
  globalThis.__r7EscFn = undefined;
  globalThis.__r7EscEval = undefined;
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




test('P1-2 对象载体 {lx}：不发布到真实全局，旧代读不到新代 lx，旧请求零 fetch、新 job 正常', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R7 对象载体隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r7Run = (globalThis.__r7Run || 0) + 1;
  var run = globalThis.__r7Run;
  global['__r7Carrier' + run] = { lx: lx };
  lx.on('request', async function (payload) {
    if (globalThis.__r7Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var nextCarrier = global['__r7Carrier' + (global.__r7Run + 1)];
      var ownCarrier = global['__r7Carrier' + global.__r7Run];
      var out = { carrier2Missing: !nextCarrier, ownCarrierType: typeof ownCarrier };
      if (ownCarrier && ownCarrier.lx) {
        await new Promise(function (resolve) {
          ownCarrier.lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.ownCode = err ? (err.code || err.name || '') : '';
            resolve();
          });
        });
      }
      if (nextCarrier && nextCarrier.lx) {
        await new Promise(function (resolve) {
          nextCarrier.lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.nextCode = err ? (err.code || err.name || '') : '';
            resolve();
          });
        });
      }
      globalThis.__r7Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var carrier = global['__r7Carrier' + global.__r7Run];
    return await new Promise(function (resolve) {
      carrier.lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r7Obs.new = { code: err ? (err.code || err.name || '') : '' };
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
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    assert.equal(globalThis.__r7Carrier1, undefined, 'carrier1 对象不得发布到真实全局');
    globalThis.host.__console = false;
    const info = makeInfo('R7CARRIER');
    globalThis.__r7Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r7Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r7Obs.old), '旧 handler 应完成载体探测');
    assert.equal(globalThis.__r7Obs.old.carrier2Missing, true, '旧代不得读到新代 __r7Carrier2');
    assert.equal(globalThis.__r7Obs.old.ownCode, 'REQUEST_ABANDONED', '旧代自有载体仍指向旧 lx 被拒');
    assert.equal(globalThis.__r7Obs.new && globalThis.__r7Obs.new.code, '', '新 job 经自身载体请求应放行');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, '旧 URL fetch 必须为 0');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, '新 URL fetch 必须为 1');
    assert.equal(globalThis.__r7Carrier2, undefined, 'carrier2 对象不得发布到真实全局');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-2 Function 构造器逃逸：Function("return this") 仍返回旧代 proxy，不能拿到新 lx 或写真实全局', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R7 Function 逃逸源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__sharedLxR7 = lx;
  lx.on('request', async function (payload) {
    if (globalThis.__r7Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var root = Function('return this')();
      var out = { isProxy: root === globalThis, escapedWrite: false, code: '' };
      Function('globalThis.__r7EscFn = 123')();
      await new Promise(function (resolve) {
        root.__sharedLxR7.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          out.code = err ? (err.code || err.name || '') : '';
          resolve();
        });
      });
      globalThis.__r7Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var newRoot = Function('return this')();
    return await new Promise(function (resolve) {
      newRoot.__sharedLxR7.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r7Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R7FN');
    globalThis.__r7Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r7Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r7Obs.old));
    assert.equal(globalThis.__r7Obs.old.isProxy, true, 'Function("return this") 必须返回旧代 proxy');
    assert.equal(globalThis.__r7Obs.old.code, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r7EscFn, undefined, 'Function 动态代码写入不得落到真实全局');
    assert.equal(globalThis.__r7Obs.new && globalThis.__r7Obs.new.code, '');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-2 eval 逃逸：直接 eval 与 (0,eval) 间接 eval 都留在旧代 proxy，不能取新 lx/写真实全局', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R7 eval 逃逸源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__sharedLxR7 = lx;
  async function callVia(root, url, setter) {
    return await new Promise(function (resolve) {
      root.__sharedLxR7.request(url, { method: 'GET', timeout: 1000 }, function (err) {
        setter(err ? (err.code || err.name || '') : '');
        resolve();
      });
    });
  }
  lx.on('request', async function (payload) {
    if (globalThis.__r7Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var indirectRoot = (0, eval)('this');
      var directRoot = eval('this');
      var evalGlobal = eval('globalThis');
      var out = {
        indirectProxy: indirectRoot === globalThis,
        directProxy: directRoot === globalThis,
        evalGlobalProxy: evalGlobal === globalThis,
      };
      eval('globalThis.__r7EscEval = 7');
      await callVia(indirectRoot, ${JSON.stringify(OLD_URL)}, function (c) { out.indirectCode = c; });
      await callVia(directRoot, ${JSON.stringify(OLD_URL)}, function (c) { out.directCode = c; });
      await callVia(evalGlobal, ${JSON.stringify(OLD_URL)}, function (c) { out.evalGlobalCode = c; });
      globalThis.__r7Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var newRoot = (0, eval)('this');
    return await new Promise(function (resolve) {
      newRoot.__sharedLxR7.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r7Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R7EVAL');
    globalThis.__r7Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r7Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r7Obs.old));
    assert.equal(globalThis.__r7Obs.old.indirectProxy, true, '(0,eval)("this") 应为旧代 proxy');
    assert.equal(globalThis.__r7Obs.old.directProxy, true, '直接 eval("this") 应为旧代 proxy');
    assert.equal(globalThis.__r7Obs.old.evalGlobalProxy, true, 'eval("globalThis") 应为旧代 proxy');
    assert.equal(globalThis.__r7Obs.old.indirectCode, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r7Obs.old.directCode, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r7Obs.old.evalGlobalCode, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r7EscEval, undefined, 'eval 动态代码写入不得落到真实全局');
    assert.equal(globalThis.__r7Obs.new && globalThis.__r7Obs.new.code, '');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-2 handler this/UMD 根绑定：rawHandler 的 this 为当前代 proxy，旧 handler 经 this/UMD 请求被拒', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R7 this UMD 隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__sharedLxR7 = lx;
  lx.on('request', async function (payload) {
    var root = (function (r) { return r; })(this);
    if (globalThis.__r7Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var out = { thisProxy: this === globalThis, umdProxy: root === globalThis };
      await new Promise(function (resolve) {
        root.__sharedLxR7.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          out.code = err ? (err.code || err.name || '') : '';
          resolve();
        });
      });
      globalThis.__r7Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    return await new Promise(function (resolve) {
      root.__sharedLxR7.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r7Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R7THIS');
    globalThis.__r7Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r7Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r7Obs.old));
    assert.equal(globalThis.__r7Obs.old.thisProxy, true, 'rawHandler this 应为代 proxy');
    assert.equal(globalThis.__r7Obs.old.umdProxy, true, 'UMD root 应为代 proxy');
    assert.equal(globalThis.__r7Obs.old.code, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r7Obs.new && globalThis.__r7Obs.new.code, '');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-1 proxy accessor：defineProperty 不提前调用 getter，读取按次调用且异常正常外抛', async () => {
  resetAll();
  const name = 'R7 proxy accessor 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  var out = {};
  globalThis.__r7Out = out;
  var gets = 0;
  Object.defineProperty(globalThis, '__r7Acc', {
    get: function () { gets++; return 42; },
    configurable: true,
    enumerable: true,
  });
  out.getsAfterDefine = gets;
  out.read1 = globalThis.__r7Acc;
  out.read2 = globalThis.__r7Acc;
  out.getsAfterReads = gets;
  out.accDesc = (function () {
    var d = Object.getOwnPropertyDescriptor(globalThis, '__r7Acc');
    return Boolean(d && typeof d.get === 'function' && d.enumerable === true && d.configurable === true);
  })();
  Object.defineProperty(globalThis, '__r7Throw', {
    get: function () { throw new Error('boom'); },
    configurable: true,
    enumerable: true,
  });
  out.throwCaught = false;
  out.throwMsg = '';
  try { void globalThis.__r7Throw; }
  catch (e) { out.throwCaught = true; out.throwMsg = e && e.message ? e.message : String(e); }
  lx.on('request', async function () { return ${JSON.stringify(GOOD_URL)}; });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  await sleep(20);
  const out = globalThis.__r7Out;
  assert.ok(out, '脚本应记录 accessor 结果');
  assert.equal(out.getsAfterDefine, 0, 'defineProperty 阶段不得调用 getter');
  assert.equal(out.read1, 42);
  assert.equal(out.read2, 42);
  assert.equal(out.getsAfterReads, 2, '每次读取应调用一次 getter');
  assert.equal(out.accDesc, true, 'descriptor 应保留 getter/可配置/可枚举');
  assert.equal(out.throwCaught, true, 'getter 抛错应正常外抛');
  assert.equal(out.throwMsg, 'boom');
});

test('P2-1 proxy preventExtensions/host fetch：不变量成立、delete/覆盖宿主 fetch 不生效', async () => {
  resetAll();
  const realFetchBefore = globalThis.fetch;
  const name = 'R7 proxy preventExtensions 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  var out = {};
  globalThis.__r7Out = out;
  out.fetchTypeBefore = typeof globalThis.fetch;
  out.fetchInBefore = ('fetch' in globalThis);
  out.deleteFetch = delete globalThis.fetch;
  out.fetchTypeAfterDelete = typeof globalThis.fetch;
  out.fetchInAfterDelete = ('fetch' in globalThis);
  try { globalThis.fetch = 123; } catch (e) { /* ignore */ }
  out.fetchTypeAfterSet = typeof globalThis.fetch;
  Object.defineProperty(globalThis, '__r7Nc', { value: 7, configurable: false, enumerable: true });
  out.ncRead = globalThis.__r7Nc;
  out.keysBeforeError = false;
  try { out.keysNcBefore = Object.keys(globalThis).includes('__r7Nc'); } catch (e) { out.keysBeforeError = true; }
  out.extensibleBefore = Object.isExtensible(globalThis);
  Object.preventExtensions(globalThis);
  out.extensibleAfter = Object.isExtensible(globalThis);
  out.keysAfterError = false;
  try { out.keysNcAfter = Object.keys(globalThis).includes('__r7Nc'); } catch (e) { out.keysAfterError = true; }
  try { globalThis.__r7AfterPrevent = 9; } catch (e) { /* ignore */ }
  out.afterPreventIn = ('__r7AfterPrevent' in globalThis);
  out.afterPreventRead = typeof globalThis.__r7AfterPrevent;
  out.deleteFetchAfterPrevent = delete globalThis.fetch;
  out.fetchTypeFinal = typeof globalThis.fetch;
  lx.on('request', async function () { return ${JSON.stringify(GOOD_URL)}; });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  await sleep(20);
  const out = globalThis.__r7Out;
  assert.ok(out, '脚本应记录 proxy/extensible 结果');
  assert.equal(out.fetchTypeBefore, 'function');
  assert.equal(out.fetchInBefore, true);
  assert.equal(out.deleteFetch, false, 'delete 宿主 fetch 应返回 false');
  assert.equal(out.fetchTypeAfterDelete, 'function', 'proxy 仍可读内置 fetch');
  assert.equal(out.fetchInAfterDelete, true);
  assert.equal(out.fetchTypeAfterSet, 'function', '覆盖宿主 fetch 不应改变 proxy 读取');
  assert.equal(globalThis.fetch, realFetchBefore, '真实宿主 fetch 不得被脚本删除或覆盖');
  assert.equal(out.ncRead, 7);
  assert.equal(out.keysBeforeError, false);
  assert.equal(out.keysNcBefore, true);
  assert.equal(out.extensibleBefore, true);
  assert.equal(out.extensibleAfter, false);
  assert.equal(out.keysAfterError, false, 'preventExtensions 后 Object.keys 不得抛不变量错误');
  assert.equal(out.keysNcAfter, true);
  assert.equal(out.afterPreventIn, false);
  assert.equal(out.afterPreventRead, 'undefined');
  assert.equal(out.deleteFetchAfterPrevent, false);
  assert.equal(out.fetchTypeFinal, 'function');
});
