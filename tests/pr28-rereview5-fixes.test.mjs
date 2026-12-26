// PR #28 第五次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖卸载/重载竞态、globalThis.__sharedLx 代次隔离、重执行初始化/全局态、退役 timer、同名重载 finalize。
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
const GOOD_URL = 'https://cdn.pr28-r5.test/audio.flac';
const OLD_URL = 'https://api.pr28-r5.test/old';
const NEW_URL = 'https://api.pr28-r5.test/new';
const INIT_URL = 'https://api.pr28-r5.test/init';
const OLD_RELOAD_URL = 'https://api.pr28-r5.test/old-reload';
const NEW_RELOAD_URL = 'https://api.pr28-r5.test/new-reload';
const NEW_ENTRY_URL = 'https://api.pr28-r5.test/new-entry';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r5',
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
  globalThis.__r5Phase = '';
  globalThis.__r5Old = false;
  globalThis.__r5GenRun = null;
  globalThis.__r5SharedLx = undefined;
  globalThis.__r5OldRes = null;
  globalThis.__r5NewRes = null;
  globalThis.__r5Runs = null;
  globalThis.__r5ReleaseOld = null;
  globalThis.__r5Obs = { releaseOld: null, lateInit: null };
  globalThis.__r5InitResult = null;
  globalThis.__r5Ticks = 0;
  globalThis.__r5ReloadRun = null;
  globalThis.__r5NewReload = null;
  globalThis.__r5LateInit = null;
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


test('P1-1 卸载竞态：异步重建中 removeScript 后不得提交活代/初始化 timer/发网络，旧 entry 不可复活', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R5 卸载竞态源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r5GenRun = (globalThis.__r5GenRun || 0) + 1;
  var genRun = globalThis.__r5GenRun;
  lx.on('request', async function (payload) {
    if (globalThis.__r5Old) return new Promise(function () {});
    return ${JSON.stringify(GOOD_URL)};
  });
  if (genRun === 1) {
    lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
  } else {
    setTimeout(function () {
      lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
      setTimeout(function () {
        lx.request(${JSON.stringify(INIT_URL)}, { method: 'GET', timeout: 1000 }, function () {});
      }, 70);
    }, 80);
  }
})();`;
  fetchImpl = async (url) => {
    if (url === INIT_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R5UNLOAD');
    globalThis.__r5Old = true;
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;

    globalThis.__r5Old = false;
    const newPromise = entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 }).catch((e) => e);
    await sleep(10);
    luoxue.removeScript(name);
    const requestErr = await newPromise;
    assert.ok(requestErr && (requestErr.code === 'SOURCE_UNLOADED' || requestErr.code === 'REQUEST_ABORTED'), '卸载后新请求应失败: ' + JSON.stringify(requestErr));

    await sleep(260);
    assert.equal(fetchLog.filter((u) => u === INIT_URL).length, 0, '卸载后重建代的 init timer 不得发网络');
    assert.equal(fetchLog.length, 0, '卸载后不得有任何网络请求');
    const runsAfterUnload = globalThis.__r5GenRun;
    const second = await entry.request('tx', 'flac', info, { deadline: Date.now() + 1000 }).catch((e) => e);
    assert.equal(second && second.code, 'SOURCE_UNLOADED', '已移除 entry 再请求不得重建复活');
    assert.equal(globalThis.__r5GenRun, runsAfterUnload, '已移除 entry 再请求不得再次执行脚本');
    await sleep(40);
    assert.equal(fetchLog.length, 0, '已移除 entry 不得发网络');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-2 globalThis.__sharedLx：重建后旧 handler 通过共享全局引用仍命中旧代退役 lx 被拒，不污染新 job', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R5 sharedLx 隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r5SharedLx = globalThis.lx;
  lx.on('request', async function (payload) {
    if (globalThis.__r5Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      return await new Promise(function (resolve) {
        globalThis.__r5SharedLx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r5OldRes = { code: err ? (err.code || err.name || '') : '' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    return await new Promise(function (resolve) {
      globalThis.__r5SharedLx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r5NewRes = { code: err ? (err.code || err.name || '') : '' };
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
    globalThis.host.__console = false;
    const info = makeInfo('R5SHARED');
    const token1 = entry.acquireBackendAllowlist([OLD_URL]);
    globalThis.__r5Phase = 'old';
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
    globalThis.__r5Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL, '新 job 应正常完成');
    assert.equal(globalThis.__r5NewRes && globalThis.__r5NewRes.code, '', '新 job 经 globalThis.__sharedLx 请求应放行');
    entry.releaseBackendAllowlist(token2);
    assert.ok(await waitFor(() => globalThis.__r5OldRes), '旧 handler 40ms 定时器续体应执行到拒绝回调');
    assert.equal(globalThis.__r5OldRes.code, 'REQUEST_ABANDONED', '旧 handler 经 globalThis.__sharedLx 迟到请求必须被拒');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, 'oldFetched 必须为 0');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, 'newFetched 必须为 1');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-1 重执行初始化与全局态隔离：新代 init 请求成功、top-level 状态不串旧 handler，旧迟到请求被拒', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R5 重执行初始化源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r5Runs = (globalThis.__r5Runs || 0) + 1;
  var runNo = globalThis.__r5Runs;
  function sendInited() {
    lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
  }
  lx.on('request', async function (payload) {
    if (globalThis.__r5Phase === 'old') {
      await new Promise(function (resolve) { globalThis.__r5Obs.releaseOld = resolve; });
      var seenRuns = globalThis.__r5Runs;
      return await new Promise(function (resolve) {
        lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r5OldRes = { code: err ? (err.code || err.name || '') : '', runsSeen: seenRuns };
          if (seenRuns !== 1) globalThis.__r5NewRes = { code: 'REQUEST_ABANDONED' };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      });
    }
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r5NewRes = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  if (runNo === 1) {
    sendInited();
  } else {
    setTimeout(function () {
      lx.request(${JSON.stringify(INIT_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r5InitResult = { code: err ? (err.code || err.name || '') : '', run: globalThis.__r5Runs };
        sendInited();
      });
    }, 20);
  }
})();`;
  fetchImpl = async (url) => {
    if (url === INIT_URL || url === OLD_URL || url === NEW_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R5INIT');
    globalThis.__r5Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;

    globalThis.__r5Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL, '重建代 init 请求成功后新 job 应正常取址');
    assert.equal(globalThis.__r5NewRes && globalThis.__r5NewRes.code, '', '新代结果不应被旧 handler 全局引用覆盖');
    assert.equal(globalThis.__r5InitResult && globalThis.__r5InitResult.code, '', '新代 init 请求应成功');
    assert.equal(globalThis.__r5InitResult.run, 2, '新代 init 应运行在第 2 次 top-level');
    assert.equal(fetchLog.filter((u) => u === INIT_URL).length, 1, '新代 init 请求应真实发出一次');

    globalThis.__r5Obs.releaseOld();
    assert.ok(await waitFor(() => globalThis.__r5OldRes), '旧 handler 释放后应执行到拒绝回调');
    assert.equal(globalThis.__r5OldRes.code, 'REQUEST_ABANDONED');
    assert.equal(globalThis.__r5OldRes.runsSeen, 1, '旧 handler 读到的 globalThis.__r5Runs 应保持旧代快照值 1');
    assert.equal(globalThis.__r5NewRes.code, '', '旧 handler 迟到写全局不得覆盖新代结果');
    assert.equal(globalThis.__r5Runs, 2, 'top-level 重执行计数应为 2');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-2 退役代不再放行新 timer 调度，旧 handler 自循环计时器停止且不泄漏', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R5 退役 timer 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function (payload) {
    if (globalThis.__r5Phase === 'old') {
      function tick() {
        globalThis.__r5Ticks = (globalThis.__r5Ticks || 0) + 1;
        setTimeout(tick, 5);
      }
      tick();
      return new Promise(function () {});
    }
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R5TIMER');
    globalThis.__r5Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(12);
    assert.ok(globalThis.__r5Ticks >= 1, '退役前应至少运行一次 tick');
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    await sleep(120);
    const settledTicks = globalThis.__r5Ticks;
    await sleep(120);
    assert.equal(globalThis.__r5Ticks, settledTicks, '退役后旧代不得继续调度新 timer');
    assert.ok(settledTicks <= 5, '退役代 timer 执行次数应受限于已入队回调，不应持续自循环: ' + settledTicks);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P2-3 同名 remove+reimport 竞态：旧异步重建晚到回调不得覆盖新 entry 或复活旧代', { timeout: 8000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R5 同名重载源';
  const oldScript = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r5ReloadRun = (globalThis.__r5ReloadRun || 0) + 1;
  var runNo = globalThis.__r5ReloadRun;
  lx.on('request', async function (payload) {
    if (globalThis.__r5Phase === 'old') return new Promise(function () {});
    return ${JSON.stringify(GOOD_URL)};
  });
  if (runNo === 1) {
    lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
  } else {
    globalThis.__r5Obs.lateInit = function () {
      if (typeof setTimeout === 'function') setTimeout(function () {
        lx.request(${JSON.stringify(OLD_RELOAD_URL)}, { method: 'GET', timeout: 1000 }, function () {});
      }, 10);
      lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
    };
  }
})();`;
  const newScript = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r5NewReload = (globalThis.__r5NewReload || 0) + 1;
  lx.on('request', async function () {
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_ENTRY_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        if (err) resolve('');
        else resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => {
    if (url === OLD_RELOAD_URL || url === NEW_ENTRY_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, oldScript);
    const oldEntry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const info = makeInfo('R5RELOAD');
    globalThis.__r5Phase = 'old';
    const c1 = new AbortController();
    const oldJob = oldEntry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true,
      deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await oldJob;

    const rebuilding = oldEntry.request('tx', 'flac', info, { deadline: Date.now() + 2000 }).catch((e) => e);
    await sleep(5);
    assert.equal(typeof globalThis.__r5Obs.lateInit, 'function', '旧源第二次执行应已挂起异步初始化');
    luoxue.removeScript(name);
    const oldRebuildErr = await rebuilding;
    assert.ok(oldRebuildErr && (oldRebuildErr.code === 'SOURCE_UNLOADED' || oldRebuildErr.code === 'REQUEST_ABORTED'), '卸载应取消进行中的重建等待');

    await importSource(name, newScript);
    settings.sourceMode = 'auto';
    settings.sourceName = '';
    const loadedList = await luoxue.getLoadedSources();
    const newEntry = loadedList.find((item) => item.name === name);
    assert.ok(newEntry && newEntry !== oldEntry, '同名新 entry 应已加载');

    // 旧重建晚到回调（模拟异步 send inited / 定时 init 请求）不得覆盖新 entry
    globalThis.__r5Obs.lateInit();
    await sleep(80);
    assert.equal(globalThis.__r5NewReload, 1, '新 entry 顶层状态应保持独立');
    const newHit = await newEntry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL, '同名重载后新 entry 请求应正常');
    assert.equal(fetchLog.filter((u) => u === NEW_ENTRY_URL).length, 1, '新 entry 请求应发出');
    assert.equal(fetchLog.filter((u) => u === OLD_RELOAD_URL).length, 0, '旧异步重建晚到请求不得发出');

    const oldAfter = await oldEntry.request('tx', 'flac', info, { deadline: Date.now() + 1000 }).catch((e) => e);
    assert.equal(oldAfter && oldAfter.code, 'SOURCE_UNLOADED', '已卸载旧 entry 不得复活');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});
