// PR #28 复审残留修复回归（全离线 mock，不访问真实网络）
// 运行：node --test tests/pr28-rereview-fixes.test.mjs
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
const GOOD_URL = 'https://cdn.pr28-rereview.test/audio.flac';
const OLD_URL = 'https://api.pr28-rereview.test/old-unselected';
const SECOND_URL = 'https://api.pr28-rereview.test/second-selected';
const THIRD_URL = 'https://api.pr28-rereview.test/third-selected';
let fetchImpl = async (url) => new Response(JSON.stringify({ error: 'unexpected ' + url }), { status: 500 });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-rereview',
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

function abortError(message = 'aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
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
const { createSourceManager, setSourceTimeoutForTest, setRetryBudgetForTest } = await import('../console/sources.mjs');
const { createBackendManager, BACKEND_STATS_FILE } = await import('../shared/lx-backends.js');
const { getAsyncLocalStorage, setAsyncLocalStorageForTest } = await import('../shared/async-context.js');

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  settings.sourceMode = 'manual';
  settings.sourceName = '';
  globalThis.__rrPhase = '';
  globalThis.__rrLateResult = null;
  globalThis.__rrSecondResult = null;
  globalThis.__rrThirdResult = null;
  globalThis.__releaseOld = null;
  globalThis.__releaseThird = null;
  globalThis.__rrObs = { releaseOld: null, releaseThird: null };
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function simulateFailure(manager, { source, platform = 'tx', quality = 'flac', url, status = 500, clock }) {
  const trace = manager.beginTrace({ source, platform, quality });
  const plan = manager.beginRequest({ source, method: 'GET', url, trace });
  assert.equal(plan.action, 'run');
  manager.scheduleRequest(plan, () => {
    manager.finishHttp(plan, { status, body: 'fail', contentType: 'application/json' });
  });
  manager.finishTrace(trace, { ok: false, error: new Error('fail') });
  if (clock) clock.value += 1;
}

function simulateAbandoned(manager, { source, platform = 'tx', quality = 'flac', url }) {
  const trace = manager.beginTrace({ source, platform, quality });
  const plan = manager.beginRequest({ source, method: 'GET', url, trace });
  assert.equal(plan.action, 'run');
  manager.scheduleRequest(plan, () => { /* 永不完成 */ });
  manager.finishTrace(trace, { ok: false, error: new Error('abandoned'), abandoned: true });
}

function makeManager(filesApi, clock, extra = {}) {
  return createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000, ...extra });
}

test('P1-1 无 ALS 回退：格1超时后格2启动，格1迟到 lx.request 被拒且格2正常放行，旧 job settle 后清理', async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'RR P1-1 无ALS源';
  const aliases = { old: OLD_URL, second: SECOND_URL, third: THIRD_URL };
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
    var phase = globalThis.__rrPhase;
    if (phase === 'old') {
      await new Promise(function (resolve) { globalThis.__rrObs.releaseOld = resolve; });
      return await new Promise(function (resolve) {
        requestCall(${JSON.stringify(aliases.old)}, '__rrLateResult', resolve);
      });
    }
    if (phase === 'third') {
      await new Promise(function (resolve) { globalThis.__rrObs.releaseThird = resolve; });
      return await new Promise(function (resolve) {
        requestCall(${JSON.stringify(aliases.third)}, '__rrThirdResult', resolve);
      });
    }
    // 格2：经过 Promise.resolve().then / await / setTimeout 异步边界后正常发请求，应被放行
    await Promise.resolve();
    await new Promise(function (resolve) { setTimeout(resolve, 10); });
    return await new Promise(function (resolve) {
      requestCall(${JSON.stringify(aliases.second)}, '__rrSecondResult', resolve);
    });
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  fetchImpl = async (url) => {
    if (url === SECOND_URL || url === THIRD_URL || url === OLD_URL) return jsonRes({ ok: true });
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    await importSource(name, script);
    globalThis.host.__console = true;
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    assert.ok(entry, '音源应加载成功');
    const info = {
      name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
      duration: 210, interval: 210, songmid: '001RR', id: '001RR', source: 'tx',
    };
    // 格1：allowlist 只选 OLD grid backend；超时 abort 后 leave old raw handler pending
    const token1 = entry.acquireBackendAllowlist([OLD_URL]);
    globalThis.__rrPhase = 'old';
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

    // 格2：新 token 选择 SECOND_URL；在旧 job 仍未 settle 时启动，同步 lx.request 必须放行
    const token2 = entry.acquireBackendAllowlist([SECOND_URL]);
    globalThis.__rrPhase = 'second';
    const secondHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(secondHit.url, GOOD_URL, '格2正常取址应成功');
    assert.equal(globalThis.__rrSecondResult.code, '', '格2 lx.request 不应被误拒');
    assert.ok(fetchLog.includes(SECOND_URL), '格2请求应真实发出');
    entry.releaseBackendAllowlist(token2);

    // 释放旧 job：其 await 之后迟到的 lx.request 必须被拒且不发 fetch
    const oldFetchBefore = fetchLog.filter((u) => u === OLD_URL).length;
    globalThis.__rrObs.releaseOld();
    const waitStart = Date.now();
    while (!globalThis.__rrLateResult && Date.now() - waitStart < 800) await sleep(10);
    assert.ok(globalThis.__rrLateResult, '旧 handler 迟到请求应被处理');
    assert.equal(globalThis.__rrLateResult.code, 'REQUEST_ABANDONED', '旧 handler 迟到请求应被拒绝：' + JSON.stringify(globalThis.__rrLateResult));
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, oldFetchBefore, '旧 handler 不得发出真实 fetch');
    await sleep(20);

    // 旧 job 真正 settle 后，其 abandoned 状态清理：新 job 异步微任务请求应放行
    const token3 = entry.acquireBackendAllowlist([THIRD_URL]);
    globalThis.__rrPhase = 'third';
    const thirdPromise = entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    await sleep(20);
    globalThis.__rrObs.releaseThird();
    const thirdHit = await thirdPromise;
    assert.equal(thirdHit.url, GOOD_URL);
    assert.equal(globalThis.__rrThirdResult.code, '', '旧 job settle 后新 job 异步请求不应再被拒：' + JSON.stringify(globalThis.__rrThirdResult));
    assert.ok(fetchLog.includes(THIRD_URL), '旧 job settle 后新 job 请求应真实发出');
    entry.releaseBackendAllowlist(token3);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
    fetchImpl = async () => jsonRes({ error: 'unexpected' }, 500);
  }
});

test('P1-1 Console/Node 静态注入 AsyncLocalStorage（兼容 Node 18，不依赖 getBuiltinModule）', async () => {
  // console/sources.mjs 已静态 import node:async_hooks 并注入
  assert.ok(getAsyncLocalStorage(), '控制台侧应已注入 AsyncLocalStorage');
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../console/sources.mjs', import.meta.url), 'utf8'));
  assert.match(src, /import\s*\{\s*AsyncLocalStorage\s*\}\s*from\s*'node:async_hooks'/);
  assert.doesNotMatch(src, /getBuiltinModule/);
});

test('P1-2 增量合并：disk=10 后 A 增 3、B 增 2，最终计数为 15 且 ok/fail/abandoned/route 同样相加', () => {
  resetAll();
  const filesApi = makeFilesMap();
  const clock = { value: 1000 };
  const source = '增量合并源';
  const key = 'api.rereview-stats.test/music/url';
  const url = 'https://' + key;
  const resultUrl = 'https://cdn.pr28-rereview.test/s.flac';
  // 种子：calls=10, ok=8, fail=2
  const seed = makeManager(filesApi, clock);
  for (let i = 0; i < 8; i++) simulateSuccess(seed, { source, url, resultUrl, clock });
  for (let i = 0; i < 2; i++) simulateFailure(seed, { source, url, clock });
  seed.flushStats();
  let saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source][key];
  assert.equal(saved.calls, 10);
  assert.equal(saved.ok, 8);
  assert.equal(saved.fail, 2);

  // A/B 各自在盘面 10 的基础上 hydrate，然后各自本地并发前进
  const a = makeManager(filesApi, clock);
  const b = makeManager(filesApi, clock);
  assert.equal(backendOf(a.listSource(source), key).calls, 10, 'A 应 hydrate 到 10');
  assert.equal(backendOf(b.listSource(source), key).calls, 10, 'B 应 hydrate 到 10');
  // A: +2 success +1 fail => calls+3, ok+2, fail+1
  simulateSuccess(a, { source, url, resultUrl, clock });
  simulateSuccess(a, { source, url, resultUrl, clock });
  simulateFailure(a, { source, url, clock });
  // B: +1 success +1 abandoned => calls+2, ok+1, abandoned+1
  simulateSuccess(b, { source, url, resultUrl, clock });
  simulateAbandoned(b, { source, url, platform: 'tx', quality: 'flac' });
  a.flushStats();
  b.flushStats();
  // 多次 flush 不重复累加
  for (let i = 0; i < 3; i++) { a.flushStats(); b.flushStats(); }
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source][key];
  assert.equal(saved.calls, 15, 'calls 应合并为 10+3+2=15');
  assert.equal(saved.ok, 11, 'ok 应合并为 8+2+1=11');
  assert.equal(saved.fail, 3, 'fail 应合并为 2+1+0=3');
  assert.equal(saved.abandonedFailures, 1, 'abandoned 应合并为 0+0+1=1');
  assert.equal(saved.abandonedByPlatform.tx, 1);
  assert.equal(saved.routes.tx.flac.calls, 15, '路由 cell calls 同样按增量相加');
  assert.equal(saved.routes.tx.flac.ok, 11);
  assert.equal(saved.routes.tx.flac.fail, 3);
});

test('P1-2 墓碑：resetStats 后旧 manager flush 不复活旧统计/autoSkip，reset 后新计数保留', () => {
  resetAll();
  const filesApi = makeFilesMap();
  const clock = { value: 5000 };
  const source = '墓碑重置源';
  const key = 'api.rereview-reset.test/music/url';
  const url = 'https://' + key;
  const resultUrl = 'https://cdn.pr28-rereview.test/r.flac';
  const seed = makeManager(filesApi, clock);
  simulateSuccess(seed, { source, url, resultUrl, clock });
  simulateFailure(seed, { source, url, clock });
  seed.flushStats();

  const oldManager = makeManager(filesApi, clock);
  const oldView = backendOf(oldManager.listSource(source), key);
  assert.equal(oldView.calls, 2, '旧 manager 持有盘面旧统计');
  const resetter = makeManager(filesApi, clock);
  resetter.resetStats(source, key);
  const resetView = backendOf(resetter.listSource(source), key);
  assert.equal(resetView && resetView.calls, 0, 'reset 后当前 manager 统计应归零');
  let resetFileTable = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source] || {};
  assert.equal(resetFileTable[key], undefined, 'reset 后统计文件条目应被删除');

  // 旧 manager 内存仍旧；此时 flush 不能把旧统计/autoSkip 并回文件
  oldManager.flushStats();
  let table = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source] || {};
  assert.equal(table[key], undefined, '旧 manager flush 不得复活被 reset 的统计与软隔离');

  // reset 后同一 clock 产生新统计：新计数应保留，旧数据不复活
  simulateSuccess(resetter, { source, url, resultUrl, clock });
  resetter.flushStats();
  const afterReset = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source][key];
  assert.equal(afterReset.calls, 1, 'reset 后新计数应保存为新的 1 次');
  assert.equal(afterReset.ok, 1);
  assert.equal(afterReset.fail, 0);

  // 旧 manager 后续再 flush 仍不能覆盖新统计/复活旧数据
  oldManager.flushStats();
  const finalSaved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE)).sources[source][key];
  assert.equal(finalSaved.calls, 1);
  assert.equal(finalSaved.ok, 1);
});

test('P1-2 墓碑：removeSource 后旧 manager flush 不复活，其它源保留', () => {
  resetAll();
  const filesApi = makeFilesMap();
  const clock = { value: 6000 };
  const keepSource = '墓碑保留源';
  const dropSource = '墓碑删除源';
  const keepKey = 'api.rereview-keep.test/music/url';
  const dropKey = 'api.rereview-drop.test/music/url';
  const seed = makeManager(filesApi, clock);
  simulateSuccess(seed, { source: keepSource, url: 'https://' + keepKey, resultUrl: 'https://cdn.pr28-rereview.test/k.flac', clock });
  simulateSuccess(seed, { source: dropSource, url: 'https://' + dropKey, resultUrl: 'https://cdn.pr28-rereview.test/d.flac', clock });
  seed.flushStats();

  const oldManager = makeManager(filesApi, clock);
  assert.equal(oldManager.listAll().length, 2, '旧 manager 持有两个源');
  const remover = makeManager(filesApi, clock);
  remover.removeSource(dropSource);
  // 旧 manager flush 不得复活被 remove 的源
  oldManager.flushStats();
  let saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[dropSource], undefined, '被 remove 的源不得被旧 manager flush 复活');
  assert.equal(saved.sources[keepSource][keepKey].ok, 1, '其它源统计应保留');
  // 旧 manager 再次 flush 仍不能复活
  oldManager.flushStats();
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[dropSource], undefined);
  assert.equal(saved.sources[keepSource][keepKey].ok, 1);
});

test('P1-2 墓碑：clearAll 后旧 manager flush 不复活已清统计', () => {
  resetAll();
  const filesApi = makeFilesMap();
  const clock = { value: 7000 };
  const source = '墓碑清空源';
  const key = 'api.rereview-clear.test/music/url';
  const seed = makeManager(filesApi, clock);
  simulateSuccess(seed, { source, url: 'https://' + key, resultUrl: 'https://cdn.pr28-rereview.test/c.flac', clock });
  seed.flushStats();
  const oldManager = makeManager(filesApi, clock);
  assert.equal(backendOf(oldManager.listSource(source), key).ok, 1);
  const clearer = makeManager(filesApi, clock);
  clearer.clearAll();
  oldManager.flushStats();
  let saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[source], undefined, 'clearAll 后旧 manager flush 不得复活统计');
  oldManager.flushStats();
  saved = JSON.parse(filesApi.map.get(BACKEND_STATS_FILE));
  assert.equal(saved.sources[source], undefined);
});

test('P2 共享取址 flight：A 取消不影响共享 B，仅全部取消才中止底层', { timeout: 8000 }, async () => {
  resetAll();
  const name = 'RR flight 共享信号源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    globalThis.__rrHandlerCalls = (globalThis.__rrHandlerCalls || 0) + 1;
    if (payload.source === 'tx') {
      if (globalThis.__rrProbeAbort) {
        setTimeout(function () {
          lx.request('https://api.pr28-rereview.test/aborted-marker', { method: 'GET', timeout: 1000 }, function (err) {
            globalThis.__rrLateAbortCode = err ? (err.code || err.name || '') : '';
          });
        }, 60);
      }
      return new Promise(function (resolve) { setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80); });
    }
    return Promise.reject(new Error('unexpected source'));
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  globalThis.host.__console = false;
  const musicInfo = {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: '001FL', id: '001FL', source: 'tx',
  };
  try {
    globalThis.__rrHandlerCalls = 0;
    globalThis.__rrProbeAbort = false;
    globalThis.__rrLateAbortCode = null;
    const aController = new AbortController();
    const aPromise = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: aController.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    const bPromise = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    await sleep(20);
    aController.abort(new Error('A cancel'));
    const aHit = await aPromise;
    assert.equal(aHit, null, 'A 取消应返回 null');
    const bHit = await bPromise;
    assert.ok(bHit && bHit.url === GOOD_URL, 'B 应继续拿到共享成功结果');
    assert.equal(globalThis.__rrHandlerCalls, 1, '共享 flight 只执行一次底层 handler');

    // 全部 waiters 取消 -> 中止底层
    await sleep(120);
    globalThis.__rrHandlerCalls = 0;
    globalThis.__rrProbeAbort = true;
    globalThis.__rrLateAbortCode = null;
    fetchLog.length = 0;
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: c1.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    const p2 = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      signal: c2.signal, deadline: Date.now() + 2000, suppressFailureNotice: true,
    });
    await sleep(20);
    c1.abort(new Error('C1 cancel'));
    assert.equal(await p1, null);
    assert.equal(globalThis.__rrLateAbortCode, null, '仍有 B2 等待时不得中止底层');
    c2.abort(new Error('C2 cancel'));
    assert.equal(await p2, null);
    await sleep(90);
    assert.equal(globalThis.fetch && fetchLog.some((u) => u.includes('aborted-marker')), false, '全部取消后底层 handler 迟到 lx.request 应被拒绝且不发 fetch');
    assert.equal(globalThis.__rrLateAbortCode, 'REQUEST_ABANDONED', '全部 waiters 取消应中止共享底层并标记 abandoned');
  } finally {
    globalThis.host.__console = true;
  }
});

test('P2 共享取址 flight：各 waiter 按自身 deadline 独立超时，短 deadline 取消不影响长等待者', async () => {
  resetAll();
  const name = 'RR flight 独立超时源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () {
    return new Promise(function (resolve) { setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 90); });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  globalThis.host.__console = false;
  const musicInfo = {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: '001FL2', id: '001FL2', source: 'tx',
  };
  try {
    const shortP = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      deadline: Date.now() + 25, suppressFailureNotice: true,
    });
    const longP = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      deadline: Date.now() + 1500, suppressFailureNotice: true,
    });
    const short = await shortP;
    assert.equal(short, null, '短 deadline waiter 应独立返回 null');
    const long = await longP;
    assert.ok(long && long.url === GOOD_URL, '长 deadline waiter 应拿到共享成功结果');
  } finally {
    globalThis.host.__console = true;
  }
});

test('P2 resolveUrl 搜 ID 阶段透传 signal，取消可中止 findId 搜索 fetch', { timeout: 8000 }, async () => {
  resetAll();
  const name = 'RR findId signal 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () { return Promise.resolve(${JSON.stringify(GOOD_URL)}); });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  globalThis.host.__console = false;
  let searchStarted = false;
  let searchSignalAborted = false;
  let searchFetchCount = 0;
  fetchImpl = async (url, init = {}) => {
    if (String(url).includes('search.kuwo.cn')) {
      searchFetchCount++;
      searchStarted = true;
      const signal = init.signal;
      return new Promise((resolve, reject) => {
        const onAbort = () => { searchSignalAborted = true; reject(abortError('aborted')); };
        if (!signal) return;
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    return jsonRes({ error: 'unexpected' }, 500);
  };
  try {
    const controller = new AbortController();
    const promise = luoxue.resolveUrl({
      title: '陨落', artist: '不是花火呀', duration: 210, quality: 'flac',
      signal: controller.signal,
    });
    const waitStart = Date.now();
    while (!searchStarted && Date.now() - waitStart < 1000) await sleep(10);
    assert.equal(searchStarted, true, 'findId 搜索阶段应已发起 fetch');
    const abortAt = Date.now();
    controller.abort(new Error('cancel search'));
    const result = await promise;
    assert.equal(result, null, '取消搜索后 resolveUrl 应返回 null');
    assert.equal(searchSignalAborted, true, 'findId 搜索 fetch 应收到 abort signal');
    assert.ok(Date.now() - abortAt < 300, '取消应尽快结束搜索阶段');
    assert.equal(searchFetchCount, 1, '取消后不应继续搜索下一个平台');
  } finally {
    globalThis.host.__console = true;
    fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);
  }
});
