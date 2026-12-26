// PR #28 第六次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖全局别名(global/this/window/self/UMD)、proxy defineProperty 陷阱、重建失败清理、ring counter 超时。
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
const GOOD_URL = 'https://cdn.pr28-r6.test/audio.flac';
const OLD_URL = 'https://api.pr28-r6.test/old';
const NEW_URL = 'https://api.pr28-r6.test/new';
const FAIL_URL = 'https://api.pr28-r6.test/fail';
const INIT_URL = 'https://api.pr28-r6.test/init';
const OLD_RELOAD_URL = 'https://api.pr28-r6.test/old-reload';
const NEW_RELOAD_URL = 'https://api.pr28-r6.test/new-reload';
const NEW_ENTRY_URL = 'https://api.pr28-r6.test/new-entry';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r6',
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
  globalThis.__r6Phase = '';
  globalThis.__r6OldRes = null;
  globalThis.__r6NewRes = null;
  globalThis.__r6Run = null;
  globalThis.__r6FailRequest = null;
  globalThis.__r6Obs = { failRequest: null };
  globalThis.__r6FailRes = null;
  globalThis.__r6ProxyOut = null;
  globalThis.__r6Ring = null;
  try { delete globalThis.__sharedLxR6; } catch (_) { /* ignore */ }
  try { delete globalThis.__umdRoot; } catch (_) { /* ignore */ }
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



test('P1-2 全局别名遮蔽：global/this/window/self/globalThis/UMD 旧 handler 迟到请求均被拒且不落真实全局', { timeout: 15000 }, async () => {
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const modes = ['global', 'window', 'self', 'this', 'umd', 'globalThis'];
  try {
    for (const mode of modes) {
      resetAll();
      const name = 'R6 别名 ' + mode;
      const commonHandler = `
  lx.on('request', async function (payload) {
    if (globalThis.__r6Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      return await new Promise(function (resolve) {
        PAIR_ROOT.__sharedLxR6.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r6OldRes = { code: err ? (err.code || err.name || '') : '' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    return await new Promise(function (resolve) {
      PAIR_ROOT.__sharedLxR6.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r6NewRes = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });`;
      let script;
      if (mode === 'this') {
        script = `/* @name ${name} */
(function (root) {
  var lx = globalThis.lx;
  root.__sharedLxR6 = lx;
${commonHandler.replaceAll('PAIR_ROOT', 'root')}
})(this);`;
      } else if (mode === 'umd') {
        script = `/* @name ${name} */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(root); }
  else { root.__umdRoot = root; factory(root); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  var lx = globalThis.lx;
  root.__umdRoot.__sharedLxR6 = lx;
${commonHandler.replaceAll('PAIR_ROOT', 'root.__umdRoot')}
});`;
      } else {
        script = `/* @name ${name} */
(function () {
  var root = ${mode};
  var lx = globalThis.lx;
  root.__sharedLxR6 = lx;
${commonHandler.replaceAll('PAIR_ROOT', 'root')}
})();`;
      }
      fetchImpl = async (url) => {
        if (url === OLD_URL || url === NEW_URL) return jsonRes({ ok: true });
        return jsonRes({ error: 'unexpected' }, 500);
      };
      await importSource(name, script);
      assert.equal(globalThis.__sharedLxR6, undefined, mode + ': 脚本全局别名写入不应把 lx 落到真实全局');
      const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
      globalThis.host.__console = false;
      const info = makeInfo('R6ALIAS' + mode);
      globalThis.__r6Phase = 'old';
      const c1 = new AbortController();
      const oldPromise = entry.request('tx', 'flac', info, {
        signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
        deadline: Date.now() + 3000,
      }).catch((e) => e);
      await sleep(15);
      c1.abort(new Error('旧 job 放弃'));
      await oldPromise;

      globalThis.__r6Phase = 'new';
      const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
      assert.equal(newHit.url, GOOD_URL, mode + ': 新 job 应正常完成');
      assert.equal(globalThis.__r6NewRes && globalThis.__r6NewRes.code, '', mode + ': 新 job 经别名请求应放行');
      assert.ok(await waitFor(() => globalThis.__r6OldRes), mode + ': 旧 handler 定时器续体应到达拒绝回调');
      assert.equal(globalThis.__r6OldRes.code, 'REQUEST_ABANDONED', mode + ': 旧 handler 经 ' + mode + ' 别名迟到请求必须被拒');
      assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, mode + ': oldFetched 必须为 0');
      assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, mode + ': newFetched 必须为 1');
    }
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-1 globalThis proxy 陷阱：Object.defineProperty/keys/in/delete/不可配置属性语义完整且不抛不变量错误', async () => {
  resetAll();
  const name = 'R6 proxy 陷阱源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  var out = {};
  Object.defineProperty(globalThis, '__p2Def', { value: 42, writable: true, configurable: true, enumerable: true });
  out.defRead = globalThis.__p2Def;
  out.defIn = ('__p2Def' in globalThis);
  out.defKeys = Object.keys(globalThis).includes('__p2Def');
  out.defDesc = (function () {
    var d = Object.getOwnPropertyDescriptor(globalThis, '__p2Def');
    return Boolean(d && d.value === 42 && d.enumerable === true && d.configurable === true);
  })();
  Object.defineProperty(globalThis, '__p2Nc', { value: 7, configurable: false, enumerable: true });
  out.ncRead = globalThis.__p2Nc;
  out.ncIn = ('__p2Nc' in globalThis);
  out.ncKeysError = false;
  out.ncKeys = false;
  try {
    var keys = Object.keys(globalThis);
    out.ncKeys = keys.includes('__p2Nc');
  } catch (e) {
    out.ncKeysError = true;
  }
  out.ncDesc = (function () {
    var d = Object.getOwnPropertyDescriptor(globalThis, '__p2Nc');
    return Boolean(d && d.value === 7 && d.configurable === false && d.enumerable === true);
  })();
  out.deleteConfigurable = delete globalThis.__p2Def;
  out.afterDeleteRead = (typeof globalThis.__p2Def);
  out.afterDeleteIn = ('__p2Def' in globalThis);
  out.deleteNc = delete globalThis.__p2Nc;
  out.ncReadAfterDelete = globalThis.__p2Nc;
  globalThis.__r6ProxyOut = out;
  lx.on('request', async function () { return ${JSON.stringify(GOOD_URL)}; });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  await sleep(20);
  const out = globalThis.__r6ProxyOut;
  assert.ok(out, '脚本应记录代理陷阱结果');
  assert.equal(out.defRead, 42);
  assert.equal(out.defIn, true);
  assert.equal(out.defKeys, true);
  assert.equal(out.defDesc, true);
  assert.equal(out.ncRead, 7);
  assert.equal(out.ncIn, true);
  assert.equal(out.ncKeysError, false, 'ownKeys 不应因不可配置属性抛不变量错误');
  assert.equal(out.ncKeys, true);
  assert.equal(out.ncDesc, true);
  assert.equal(out.deleteConfigurable, true);
  assert.equal(out.afterDeleteRead, 'undefined');
  assert.equal(out.afterDeleteIn, false);
  assert.equal(out.deleteNc, false);
  assert.equal(out.ncReadAfterDelete, 7);
});

test('P2-2 重建初始化失败清理：连续失败不累积 pending，失败 setup 的 lx 被退役且迟到请求被拒', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R6 重建失败清理源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r6Run = (globalThis.__r6Run || 0) + 1;
  var run = globalThis.__r6Run;
  lx.on('request', async function () {
    if (globalThis.__r6Phase === 'old') return new Promise(function () {});
    return ${JSON.stringify(GOOD_URL)};
  });
  if (run === 1) {
    lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
  } else {
    globalThis.__r6Obs.failRequest = function () {
      lx.request(${JSON.stringify(FAIL_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r6FailRes = { code: err ? (err.code || err.name || '') : '' };
      });
    };
    setTimeout(function () {
      lx.send('inited', { status: false, message: 'init failed' });
    }, 5);
  }
})();`;
  fetchImpl = async (url) => {
    if (url === FAIL_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R6FAIL');
    globalThis.__r6Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r6Phase = 'new';

    for (let i = 0; i < 5; i++) {
      const err = await entry.request('tx', 'flac', info, { deadline: Date.now() + 1000 }).catch((e) => e);
      assert.ok(err instanceof Error, '第 ' + (i + 1) + ' 次重建失败应 reject');
    }
    assert.equal(globalThis.__r6Run, 6, '初始执行 1 次 + 5 次重建失败执行');
    assert.equal(typeof globalThis.__r6Obs.failRequest, 'function', '失败 setup 的引用应存在用于验证退役');
    globalThis.__r6Obs.failRequest();
    assert.ok(await waitFor(() => globalThis.__r6FailRes), '失败 setup lx 的迟到请求应到达拒绝回调');
    assert.equal(globalThis.__r6FailRes.code, 'REQUEST_ABANDONED', '失败 setup lx 应已退役，迟到请求被拒');
    assert.equal(fetchLog.filter((u) => u === FAIL_URL).length, 0, '失败 setup 迟到请求不得真实 fetch');
    await sleep(40);
    assert.equal(fetchLog.length, 0, '失败重建过程不得发网络');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-3 超时重建非幂等 ring counter 回归：顶层重跑计数递增但旧代迟到请求仍拒、新 job 正常', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  luoxue.setHandlerWatchdogMsForTest(150);
  const name = 'R6 非幂等 ring counter 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r6Ring = (globalThis.__r6Ring || 0) + 1;
  var run = globalThis.__r6Ring;
  lx.on('request', async function () {
    if (run === 1) {
      await new Promise(function (resolve) { setTimeout(resolve, 250); });
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r6OldRes = { code: err ? (err.code || err.name || '') : '', ring: globalThis.__r6Ring };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    await new Promise(function (resolve) { setTimeout(resolve, 50); });
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r6NewRes = { code: err ? (err.code || err.name || '') : '', ring: globalThis.__r6Ring };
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
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R6RING');
    const first = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 }).catch((e) => e);
    assert.ok(first instanceof Error, '旧 job 应看门狗超时失败');

    const second = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 }).catch((e) => e);
    assert.ok(second && second.url === GOOD_URL, '超时后重建的新 job 应正常取址');
    assert.equal(globalThis.__r6NewRes && globalThis.__r6NewRes.code, '', '新代异步请求应放行');
    assert.equal(globalThis.__r6NewRes.ring, 2, '新代读到的 ring counter 为 2');
    assert.ok(await waitFor(() => globalThis.__r6OldRes, 1200), '旧 handler 250ms 定时器续体应到达拒绝回调');
    assert.equal(globalThis.__r6OldRes.code, 'REQUEST_ABANDONED', '旧代超时后迟到请求必须被拒');
    assert.equal(globalThis.__r6OldRes.ring, 1, '旧代闭包/全局快照 ring 保持 1');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, '旧代迟到请求不得真实 fetch');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, '新 job 请求正常');
    assert.equal(globalThis.__r6Ring, 2, '顶层脚本按次重建计数为 2（已知重初始化残留，产品预期）');
  } finally {
    luoxue.setHandlerWatchdogMsForTest(11000);
    setAsyncLocalStorageForTest(originalStorage);
  }
});
