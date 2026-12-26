// PR #28 评审 P1 修复回归（全离线 mock，不访问真实网络）
// 运行：node --test tests/pr28-p1-fixes.test.mjs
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
let searchCalls = 0;
let kwHandlerCalls = 0;
const GOOD_URL = 'https://cdn.pr28.test/audio.flac';
const TX_REJECT = 'https://api.pr28.test/tx';

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-p1',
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
    ok: true, status,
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
  if (text.includes('search.kuwo.cn/r.s')) {
    searchCalls++;
    if (globalThis.__pr28SearchMode === 'hang') {
      const signal = init.signal;
      return new Promise((resolve, reject) => {
        const fail = () => reject(abortError('aborted'));
        if (!signal) return;
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      });
    }
    return jsonRes({
      abslist: [{ MUSICRID: 'MUSIC_285030', SONGNAME: '陨落', ARTIST: '不是花火呀', DURATION: '210' }],
    });
  }
  return jsonRes({ error: 'unexpected fetch ' + text }, 500);
};

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const luoxue = await import('../shared/luoxue.js');
const cross = await import('../shared/lx-cross-source.js');
const { createSourceManager, setSourceTimeoutForTest, setRetryBudgetForTest } = await import('../console/sources.mjs');
const { createBackendManager, BACKEND_STATS_FILE } = await import('../shared/lx-backends.js');

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  searchCalls = 0;
  kwHandlerCalls = 0;
  globalThis.__pr28AllowPhase = '';
  globalThis.__pr28LateResult = null;
  globalThis.__pr28SearchMode = 'ok';
  settings.sourceMode = 'manual';
  settings.sourceName = '';
}

async function importSource(name, source, meta = {}) {
  settings.sourceName = name;
  const previous = globalThis.host.__console;
  globalThis.host.__console = true;
  try {
    await luoxue.importScript(name, source, meta);
  } finally {
    globalThis.host.__console = previous;
  }
}

function makeManager(entry) {
  return createSourceManager({
    getApi: async () => ({
      listSources: () => [entry],
      listSourceBackends: () => [],
      getLoadedSourcesForHealth: async () => [entry],
    }),
    files: { readText: (n) => files.get(n) ?? '', write: (n, t) => files.set(n, t) },
    log: () => {},
    getSettings: () => ({ ...settings }),
  });
}

test('P1-1：单格超时后 allowlist 不提前释放，遗留 handler 迟到 lx.request 被拒且不污染下一格', { timeout: 10000 }, async () => {
  resetAll();
  const name = "P1-1 allowlist 生命周期源";
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve) {
      if (globalThis.__pr28AllowPhase === 'ok') { resolve(${JSON.stringify(GOOD_URL)}); return; }
      setTimeout(function () {
        lx.request('https://api.pr28.test/next-cell-backend', { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__pr28LateResult = {
            code: err && (err.code || err.name || ''),
            message: err && err.message || '',
          };
          resolve(${JSON.stringify(GOOD_URL)});
        });
      }, 140);
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  const entry = await (async () => {
    await importSource(name, script);
    return (await luoxue.getLoadedSources()).find((item) => item.name === name);
  })();
  const manager = makeManager(entry);
  const info = {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: '001PR28', id: '001PR28', source: 'tx',
  };
  const selectedA = ['https://api.pr28.test/first-selected'];
  const selectedB = ['https://api.pr28.test/next-cell-backend'];
  try {
    globalThis.host.__console = true;
    setSourceTimeoutForTest(30);
    setRetryBudgetForTest(20);
    globalThis.__pr28AllowPhase = 'late';
    const first = await manager.testCapability(entry, 'tx', 'flac', [{ title: '陨落', info }], true, { backends: selectedA });
    assert.equal(first.ok, false);
    assert.equal(first.state, 'timeout');

    globalThis.__pr28AllowPhase = 'ok';
    const second = await manager.testCapability(entry, 'tx', 'flac', [{ title: '陨落', info }], true, { backends: selectedB });
    assert.equal(second.ok, true, '下一格不应被上一格遗留状态污染：' + (second.reason || second.error || second.state));

    // 等遗留 handler 延迟发出的请求被拒绝
    const started = Date.now();
    while (!globalThis.__pr28LateResult && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(globalThis.__pr28LateResult, '遗留 handler 的迟到请求应被处理');
    assert.equal(globalThis.__pr28LateResult.code, 'REQUEST_ABANDONED', '应被 abandoned handler 标记直接拒绝：' + JSON.stringify(globalThis.__pr28LateResult));
    assert.ok(!fetchLog.some((url) => url.includes('api.pr28.test/next-cell-backend')), '遗留 handler 不得发出真实网络请求');
    assert.ok(!fetchLog.some((url) => url.includes('api.pr28.test/first-selected')), '超时前未发请求，不得补发');
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
  }
});

test('P1-2：双 manager 共享统计文件单调合并，A 写后 B flush 不丢数据且重复 flush 不膨胀', () => {
  resetAll();
  const map = new Map();
  const filesApi = {
    readText: (name) => map.has(name) ? map.get(name) : '',
    write: (name, text) => map.set(name, String(text)),
  };
  const clock = { value: 1000 };
  const make = () => createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 0 });
  function success(manager, source, key, resultUrl) {
    const trace = manager.beginTrace({ source, platform: 'tx', quality: 'flac' });
    const plan = manager.beginRequest({ source, method: 'GET', url: 'https://' + key, trace });
    assert.equal(plan.action, 'run');
    manager.scheduleRequest(plan, () => {
      manager.finishHttp(plan, { status: 200, body: JSON.stringify({ url: resultUrl }), contentType: 'application/json' });
    });
    manager.finishTrace(trace, { ok: true, url: resultUrl });
  }
  const a = make();
  const b = make();
  // 两个 manager 都先 hydrate 到空文件，模拟 console/播放器各自启动
  assert.deepEqual(a.listAll(), []);
  assert.deepEqual(b.listAll(), []);
  success(a, '源A', 'api.pr28-a.test/music/url', 'https://cdn.pr28.test/a.flac');
  a.flushStats();
  success(b, '源B', 'api.pr28-b.test/music/url', 'https://cdn.pr28.test/b.flac');
  b.flushStats();
  const merged = JSON.parse(map.get(BACKEND_STATS_FILE));
  assert.ok(merged.sources['源A'] && merged.sources['源A']['api.pr28-a.test/music/url'].ok === 1, 'B flush 不能清掉 A 的统计');
  assert.ok(merged.sources['源B'] && merged.sources['源B']['api.pr28-b.test/music/url'].ok === 1, 'A 写后 B 自己的统计应保留');

  // 同一 source/backend 双方各自记录 1 次：max 合并，反复 flush 不重复累加
  const c = make();
  const d = make();
  c.listAll();
  d.listAll();
  success(c, '共享源', 'api.pr28-shared.test/music/url', 'https://cdn.pr28.test/shared.flac');
  c.flushStats();
  success(d, '共享源', 'api.pr28-shared.test/music/url', 'https://cdn.pr28.test/shared.flac');
  d.flushStats();
  for (let i = 0; i < 4; i++) { c.flushStats(); d.flushStats(); }
  const shared = JSON.parse(map.get(BACKEND_STATS_FILE)).sources['共享源']['api.pr28-shared.test/music/url'];
  assert.equal(shared.ok, 2, '并发双方各记 1 次应按增量合并为 2，不因重复 flush 变成 4/8');
  assert.equal(shared.routes.tx.flac.ok, 2);
});

test('P2：统计写失败保留 dirty 并在下次 flush 重试；支持 tmp+rename 原子写', () => {
  resetAll();
  const map = new Map();
  let failWrites = true;
  let renameCount = 0;
  const filesApi = {
    readText: (name) => map.has(name) ? map.get(name) : '',
    write(name, text) {
      if (name.includes('backend-stats') && failWrites) throw new Error('disk full');
      map.set(name, String(text));
    },
    rename(from, to) {
      renameCount++;
      map.set(to, map.get(from));
      map.delete(from);
    },
  };
  const clock = { value: 2000 };
  const m = createBackendManager({ files: filesApi, now: () => clock.value, persistDebounceMs: 60000 });
  const trace = m.beginTrace({ source: '写失败源', platform: 'tx', quality: 'flac' });
  const plan = m.beginRequest({ source: '写失败源', method: 'GET', url: 'https://api.pr28-write.test/music/url', trace });
  m.scheduleRequest(plan, () => m.finishHttp(plan, { status: 200, body: '{}', contentType: 'application/json' }));
  m.finishTrace(trace, { ok: true, url: 'https://cdn.pr28.test/write.flac' });
  m.flushStats();
  assert.equal(map.has(BACKEND_STATS_FILE), false, '写失败时不应假装成功落盘');
  failWrites = false;
  m.flushStats();
  assert.equal(map.has(BACKEND_STATS_FILE), true, '释放故障后 flush 应重试成功');
  assert.equal(renameCount, 1, '通过 tmp+rename 原子替换');
  assert.equal(JSON.parse(map.get(BACKEND_STATS_FILE)).sources['写失败源']['api.pr28-write.test/music/url'].ok, 1);
});

test('P1-3：内部搜索预算超时计入失败并累计熔断/冷却；调用方 abort 仍不计故障', { timeout: 8000 }, async () => {
  cross.resetCrossSearchHealth();
  try {
  await cross.searchCrossSourceMatches({
    meta: { title: '陨落', artist: '不是花火呀', duration: 210 },
    originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'],
    deadline: Date.now() + 700, searchBudgetMs: 700,
    adapters: {
      ...cross.DEFAULT_ADAPTERS,
      kw: { id: 'kw', label: 'kw', supportsSearch: true, searchByMeta: () => new Promise(() => {}) },
    },
  });
  await cross.searchCrossSourceMatches({
    meta: { title: '陨落', artist: '不是花火呀', duration: 210 },
    originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'],
    deadline: Date.now() + 700, searchBudgetMs: 700,
    adapters: {
      ...cross.DEFAULT_ADAPTERS,
      kw: { id: 'kw', label: 'kw', supportsSearch: true, searchByMeta: () => new Promise(() => {}) },
    },
  });
  let snap = cross.crossSearchHealthSnapshot().kw;
  assert.equal(snap.fail, 2, '两次预算超时都应计入失败');
  assert.equal(snap.aborted, 0, '内部搜索超时不得记 aborted');
  assert.equal(snap.consecutiveFailures, 2);
  assert.equal(snap.breakerTier, 1);
  assert.equal(snap.coolingDown, true, '连续超时应触发冷却熔断');

  // 调用方主动取消仍走 aborted，不累计失败
  const beforeFail = cross.crossSearchHealthSnapshot().wy.fail;
  const controller = new AbortController();
  const res = await cross.searchCrossSourceMatches({
    meta: { title: '陨落', artist: '不是花火呀', duration: 210 },
    originalPlatform: 'tx', scriptPlatforms: ['tx', 'wy'],
    deadline: Date.now() + 3000, signal: controller.signal,
    adapters: {
      ...cross.DEFAULT_ADAPTERS,
      wy: {
        id: 'wy', label: 'wy', supportsSearch: true,
        searchByMeta: async () => {
          controller.abort(new Error('caller cancel'));
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        },
      },
    },
  });
  snap = cross.crossSearchHealthSnapshot().wy;
  assert.equal(snap.fail, beforeFail, '调用方 abort 不应计失败');
  assert.equal(snap.aborted, 1);
  assert.equal(res.failures[0].reason, 'aborted');
  } finally {
    cross.resetCrossSearchHealth();
  }
});

test('P1-4：buildMusicInfo 按目标平台白名单构造，不泄漏原平台字段/ID；providerItems 保留 raw mediaMid', async () => {
  const originalWy = {
    source: 'wy', id: 'WY_ORIGINAL', songmid: 'WY_ORIGINAL', musicId: 'WY_ORIGINAL', rid: 'WY_ORIGINAL',
    hash: 'WY_HASH', FileHash: 'WY_HASH', HQFileHash: 'WY_HQ', SQFileHash: 'WY_SQ',
    mediaMid: 'WY_MEDIA', strMediaMid: 'WY_STR_MEDIA',
    meta: { wy: { id: 'WY_ORIGINAL' }, hash: 'WY_HASH' },
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀', position: 7, album: '专辑',
    duration: 210, interval: 210,
  };
  const txCandidate = { id: 'TX_CANDIDATE', title: '陨落', artist: '不是花火呀', duration: 210, raw: { mediaMid: 'TX_MEDIA', strMediaMid: 'TX_STR_MEDIA' } };
  const tx = cross.DEFAULT_ADAPTERS.tx.buildMusicInfo(txCandidate, originalWy);
  assert.equal(tx.source, 'tx');
  assert.equal(tx.id, 'TX_CANDIDATE');
  assert.equal(tx.songmid, 'TX_CANDIDATE');
  assert.equal(tx.mediaMid, 'TX_MEDIA');
  assert.equal(tx.strMediaMid, 'TX_STR_MEDIA');
  assert.equal(tx.meta, undefined, '不得继承原平台 meta');
  assert.equal(tx.FileHash, 'TX_CANDIDATE', 'hash 字段应指向目标候选 id，不是原平台 hash');
  assert.equal(tx.HQFileHash, '');
  assert.equal(tx.songName, '陨落');
  assert.equal(tx.position, undefined, '不得整包展开 originalMeta');

  // raw 缺失 mediaMid 时只回退目标候选 id，绝不回退原平台 mediaMid
  const tx2 = cross.DEFAULT_ADAPTERS.tx.buildMusicInfo({ id: 'TX_ONLY', title: '陨落', artist: '不是花火呀', duration: 210 }, originalWy);
  assert.equal(tx2.mediaMid, 'TX_ONLY');
  assert.equal(tx2.strMediaMid, 'TX_ONLY');
  assert.notEqual(tx2.mediaMid, 'WY_MEDIA');

  // wy → tx 候选 raw 保留
  const items = await cross.providerItems([
    { id: 'TX_FROM_SEARCH', name: '陨落', artist: '不是花火呀', duration: 210000, mediaMid: 'RAW_M', strMediaMid: 'RAW_S' },
  ], true);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'TX_FROM_SEARCH');
  assert.equal(items[0].raw.mediaMid, 'RAW_M');
  assert.equal(items[0].raw.strMediaMid, 'RAW_S');
  const fromProvider = cross.DEFAULT_ADAPTERS.tx.buildMusicInfo(items[0], originalWy);
  assert.equal(fromProvider.mediaMid, 'RAW_M');
  assert.equal(fromProvider.strMediaMid, 'RAW_S');

  // tx → kw 同样不泄漏旧平台字段
  const txOriginal = {
    source: 'tx', id: 'TX_ORIGINAL', songmid: 'TX_ORIGINAL', mediaMid: 'TX_MEDIA_OLD', strMediaMid: 'TX_STR_OLD',
    meta: { tx: { id: 1 } }, hash: 'TX_HASH', FileHash: 'TX_HASH', SQFileHash: 'TX_SQ',
  };
  const kw = cross.DEFAULT_ADAPTERS.kw.buildMusicInfo({ id: 'KW_CANDIDATE', title: '陨落', artist: '不是花火呀', duration: 210 }, txOriginal);
  assert.equal(kw.source, 'kw');
  assert.equal(kw.id, 'KW_CANDIDATE');
  assert.equal(kw.songmid, 'KW_CANDIDATE');
  assert.equal(kw.mediaMid, undefined);
  assert.equal(kw.strMediaMid, undefined);
  assert.equal(kw.meta, undefined);
  assert.equal(kw.SQFileHash, '');
});

test('P1-5：主路径 resolveFromScripts 跨平台兜底传播外部 signal，取消后搜索/取址立即中止', { timeout: 10000 }, async () => {
  resetAll();
  const name = 'P1-5 signal 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    if (payload.source === 'tx') return Promise.reject(new Error('native tx fail'));
    globalThis.__kwHandlerCalls = (globalThis.__kwHandlerCalls || 0) + 1;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 220);
    });
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  await importSource(name, script);
  globalThis.host.__console = false;
  const musicInfo = {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: '001PR28', id: '001PR28', source: 'tx',
  };
  try {
    // 1) 取消搜索阶段
    globalThis.__pr28SearchMode = 'hang';
    globalThis.__kwHandlerCalls = 0;
    const beforeSearchCalls = searchCalls;
    const searchController = new AbortController();
    const searchPromise = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      crossPlatformFallback: true, signal: searchController.signal,
      deadline: Date.now() + 8000, suppressFailureNotice: true,
    });
    const searchWait = Date.now();
    while (searchCalls === beforeSearchCalls && Date.now() - searchWait < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(searchCalls > beforeSearchCalls, '应已发起跨平台搜索');
    searchController.abort(new Error('caller cancel'));
    const searchHit = await searchPromise;
    assert.equal(searchHit, null, '取消后不应返回命中');
    assert.equal(globalThis.__kwHandlerCalls, 0, '搜索被取消后不应进入脚本取址');

    // 2) 取消脚本取址阶段（搜索命中后等待 kw handler 期间 cancel）
    globalThis.__pr28SearchMode = 'ok';
    globalThis.__kwHandlerCalls = 0;
    const getUrlController = new AbortController();
    const getUrlPromise = luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      crossPlatformFallback: true, signal: getUrlController.signal,
      deadline: Date.now() + 8000, suppressFailureNotice: true,
    });
    const getWait = Date.now();
    while (globalThis.__kwHandlerCalls === 0 && Date.now() - getWait < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(globalThis.__kwHandlerCalls >= 1, '应已进入 kw 脚本取址');
    const abortAt = Date.now();
    getUrlController.abort(new Error('caller cancel'));
    const getHit = await getUrlPromise;
    assert.equal(getHit, null, '取址取消后不应返回命中');
    assert.ok(Date.now() - abortAt < 200, '外部取消应尽快中止，不等脚本 220ms 自然完成');
    assert.equal(globalThis.__kwHandlerCalls, 1, '取消后不应再发起新的脚本取址');
  } finally {
    globalThis.host.__console = true;
  }
});

test('P2：卸载/重载音源时 flush 后端统计到磁盘', async () => {
  resetAll();
  const name = 'P2 卸载 flush 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve) {
      lx.request('https://api.pr28-flush.test/music/url', { method: 'GET', timeout: 1000 }, function (err, resp, body) {
        if (err) { resolve(''); return; }
        var parsed = JSON.parse(body || '{}');
        resolve(parsed.url || '');
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    fetchLog.push(text);
    if (text.includes('api.pr28-flush.test/music/url')) {
      return jsonRes({ url: GOOD_URL }, 200);
    }
    if (text.startsWith(GOOD_URL)) return audioRes(206, 210);
    return jsonRes({ error: 'unexpected' }, 500);
  };
  await importSource(name, script);
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  globalThis.host.__console = true;
  const hit = await entry.request('tx', 'flac', { songmid: '1', title: '陨落', artist: '不是花火呀', duration: 210 }, { deadline: Date.now() + 3000 });
  assert.equal(hit.url, GOOD_URL);
  // 默认 debounce=1200ms，尚未落盘；重载同名音源触发 dropLoaded 卸载 flush
  const before = files.get(BACKEND_STATS_FILE) || '';
  assert.equal(before, '', '未 flush 前默认 debounce 不应落盘');
  await luoxue.importScript(name, script);
  const after = JSON.parse(files.get(BACKEND_STATS_FILE) || '{}');
  const saved = after.sources && after.sources[name] && after.sources[name]['api.pr28-flush.test/music/url'];
  assert.ok(saved && saved.ok === 1, '重载/卸载时应 flush 旧统计：' + JSON.stringify(after).slice(0, 200));
  globalThis.fetch = previousFetch;
});
