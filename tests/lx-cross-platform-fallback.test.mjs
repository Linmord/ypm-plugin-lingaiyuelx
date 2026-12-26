// 通用跨平台同曲兜底：引擎单测 + 播放/检查集成（全 mock，不访问外网）
// 运行：node --test tests/lx-cross-platform-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
const settings = {
  sourceMode: 'manual',
  sourceName: '跨平台测试源',
  quality: 'auto_best',
  noticeMode: 'off',
};
const overrides = { tx: 'fail', kw: 'fail' };
let searchCount = 0;
let lastKwSearchUrl = '';
let lastMgSearchUrl = '';
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => { const line = args.map((x) => String(x)).join(' '); warnings.push(line); };

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-cross-platform',
  platform: process.platform,
  t: (m) => String(m),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: { get: (k) => storage.get(k), set: (k, v) => storage.set(k, v), remove: (k) => storage.delete(k) },
  files: { readText: (n) => files.get(n) ?? '', write: (n, t) => files.set(n, t) },
  crypto: {
    md5: (t) => 'md5:' + String(t).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(String(text), 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  player: { current: async () => null },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonRes(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: true, status: 200, headers: { forEach() {}, get() { return 'application/json'; } }, async text() { return text; } };
}

function makeFlacBytes(sampleRate = 44100, bits = 16) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const total = sampleRate * 210;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (1 << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | 0;
  bytes[p + 14] = (total >>> 24) & 0xff; bytes[p + 15] = (total >>> 16) & 0xff;
  bytes[p + 16] = (total >>> 8) & 0xff; bytes[p + 17] = total & 0xff;
  return bytes;
}

function audioRes(status = 206) {
  const bytes = makeFlacBytes();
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

const GOOD_URL = 'https://kw-lv.kuwo.cn/test.flac';
globalThis.fetch = async (url, init = {}) => {
  const text = String(url);
  if (text.includes('search.kuwo.cn/r.s')) {
    searchCount += 1;
    lastKwSearchUrl = text;
    return jsonRes({ abslist: [{ MUSICRID: 'MUSIC_152138312', SONGNAME: '陨落', NAME: '陨落', ARTIST: '不是花火呀', DURATION: '210' }] });
  }
  if (text.includes('pd.musicapp.migu.cn')) {
    lastMgSearchUrl = text;
    return jsonRes({
      code: '000000', info: '成功',
      songResultData: {
        totalCount: '66',
        result: [{
          id: '1136074287', contentId: '600929000006727468', copyrightId: '6991070AB36',
          name: '陨落', singers: [{ id: '113608', name: '不是花火呀' }],
          rateFormats: [
            { formatType: 'LQ', size: '1686757' },
            { formatType: 'PQ', size: '3373141' },
            { formatType: 'HQ', size: '8432537' },
          ],
        }],
      },
    });
  }
  if (text.startsWith(GOOD_URL)) return audioRes();
  throw new Error('未预期的 fetch：' + text + ' method=' + (init.method || 'GET'));
};

function resetState() {
  storage.clear();
  files.clear();
  searchCount = 0;
  warnings.length = 0;
  overrides.tx = 'fail';
  overrides.kw = 'fail';
  globalThis.__crossCalls = [];
}

const sourceScript = `/* @name 跨平台测试源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    var info = (payload && payload.info) || {};
    var mi = info.musicInfo || {};
    globalThis.__crossCalls.push({
      source: payload.source, type: info.type,
      songmid: mi.songmid, rid: mi.rid, hash: mi.hash, name: mi.name, artist: mi.artist, duration: mi.duration,
    });
    var mode = globalThis.__crossMode || {};
    if (mode[payload.source] === 'ok') return Promise.resolve(${JSON.stringify(GOOD_URL)});
    return Promise.reject(new Error(payload.source === 'tx' ? 'native boom' : payload.source + ' fallback boom'));
  });
  lx.send('inited', {
    status: true,
    sources: {
      tx: { name: 'tx', qualitys: ['flac'] },
      kw: { name: 'kw', qualitys: ['flac'] },
    },
  });
})();`;

const luoxue = await import('../shared/luoxue.js');
const cross = await import('../shared/lx-cross-source.js');
const { createSourceManager } = await import('../console/sources.mjs');
test.after(() => { console.warn = originalWarn; });

const musicInfo = {
  name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
  duration: 210, interval: 210, songmid: '001IN2SJ1U0FX9', id: '001IN2SJ1U0FX9', source: 'tx',
};

async function loadSource() {
  const previousConsole = globalThis.host.__console;
  globalThis.host.__console = true; // 导入阶段不触发后台 auto-maintenance（避免干扰测试计数/时序）
  try {
    try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
    await luoxue.importScript('跨平台测试源', sourceScript);
  } finally {
    globalThis.host.__console = previousConsole;
  }
  // 预置刚检查过的 health，避免播放测试期间后台 auto-maintenance 另发搜索/取址请求干扰计数
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '跨平台测试源');
  if (entry) {
    const now = Date.now();
    const base = { ok: false, usable: true, state: 'unverified', checkedAt: now };
    const routes = { tx: { qualities: { flac: { ...base }, '320k': { ...base }, '128k': { ...base } } } };
    files.set('luoxue/health.json', JSON.stringify({
      version: 3, updatedAt: now,
      sources: { '跨平台测试源': { hash: entry.hash, checkedAt: now, targetQuality: 'flac', status: 'degraded', enabled: true, routes } },
      routeTable: { wy: {}, tx: {} },
    }));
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
    getSettings: () => ({}),
  });
}

// ---------- 引擎单测 ----------

const meta = { title: '陨落', artist: '不是花火呀', duration: 210 };

function stubAdapter(id, searchByMeta) {
  return {
    id, label: id, supportsSearch: true, searchByMeta,
    buildMusicInfo: (candidate, original) => ({ ...original, source: id, songmid: String(candidate.id), matched: candidate }),
  };
}

test('严格匹配：标题/版本/歌手/时长，Live 与多重候选拒绝', () => {
  const base = { id: '1', title: '陨落', artist: '不是花火呀', duration: 210 };
  assert.ok(cross.matchCandidate ? true : true);
  const strict = (cand) => {
    const score = cross.pickUniqueStrictMatch
      ? null : null;
    void score;
  };
  void strict;
  // 通过 engine 的 pickUniqueStrictMatch 验证
  assert.equal(cross.pickUniqueStrictMatch(meta, [base]).ok, true);
  assert.equal(cross.pickUniqueStrictMatch(meta, [{ ...base, title: '陨落 (Live)' }]).reason, 'no_match');
  assert.equal(cross.pickUniqueStrictMatch({ ...meta, title: '陨落 (Live)' }, [base]).reason, 'no_match');
  assert.equal(cross.pickUniqueStrictMatch(meta, [{ ...base, title: '陨落 (Remix)' }]).reason, 'no_match');
  assert.equal(cross.pickUniqueStrictMatch(meta, [{ ...base, artist: '吴加疆' }]).reason, 'no_match');
  assert.equal(cross.pickUniqueStrictMatch(meta, [{ ...base, duration: 214 }]).reason, 'no_match');
  assert.equal(cross.pickUniqueStrictMatch(meta, [{ ...base, duration: 0 }]).reason, 'no_match');
  // 最高分并列 -> 拒绝
  assert.equal(cross.pickUniqueStrictMatch(meta, [base, { ...base, id: '2' }]).reason, 'ambiguous_match');
  // 别名/括号歌手可匹配
  const alias = cross.pickUniqueStrictMatch({ ...meta, artist: 'Dizzy Dizzo (蔡诗芸)' }, [{ ...base, artist: '蔡诗芸' }]);
  assert.equal(alias.ok, true);
});

test('平台候选：按脚本声明过滤、排除原平台与无搜索适配器，保持优先级', () => {
  const adapters = {
    kw: stubAdapter('kw', async () => []),
    wy: stubAdapter('wy', async () => []),
    tx: stubAdapter('tx', async () => []),
    kg: stubAdapter('kg', async () => []),
    qs: { ...stubAdapter('qs', async () => []), supportsSearch: false },
  };
  const platforms = cross.candidatePlatformsFor(['tx', 'qs', 'kg', 'kw'], 'tx', adapters);
  assert.deepEqual(platforms, ['kw', 'kg']);
  assert.deepEqual(cross.candidatePlatformsFor(['kw'], 'tx', adapters), ['kw']);
  assert.deepEqual(cross.scriptPlatformsFor({ sources: ['tx', 'kw', 'wy'], qualities: { tx: ['flac'], kw: [], wy: ['flac'] } }), ['tx', 'wy']);
});

test('通用路由：多平台搜索并发去重匹配，按优先级逐个取址，成功即止，记录失败', async () => {
  const calls = [];
  const adapters = {
    kw: stubAdapter('kw', async () => [{ id: 'K1', title: '陨落', artist: '不是花火呀', duration: 210 }]),
    wy: stubAdapter('wy', async () => [{ id: 'W1', title: '陨落', artist: '不是花火呀', duration: 210 }]),
    kg: stubAdapter('kg', async () => [{ id: 'G1', title: '陨落 (Live)', artist: '不是花火呀', duration: 210 }]),
    qs: { ...stubAdapter('qs', async () => { throw new Error('should not call'); }), supportsSearch: false },
  };
  const result = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw', 'wy', 'kg', 'qs'],
    deadline: Date.now() + 15000, adapters, scriptName: '测试源', log: () => {},
    tryPlatform: async (platform, info) => {
      calls.push([platform, info.songmid]);
      if (platform === 'kw') return { ok: false, reason: 'kw取址失败' };
      return { ok: true, hit: { url: GOOD_URL, type: 'flac' } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'wy');
  assert.deepEqual(calls, [['kw', 'K1'], ['wy', 'W1']]);
  assert.equal(result.matches.length, 2, 'kw/wy 命中，kg 因 Live 版本不匹配被拒');
  assert.ok(result.failures.some((item) => item.platform === 'kg' && item.reason === 'no_match'));
});

test('兜底全失败/预算不足/abort：保留失败结果且不发多余请求', async () => {
  let searched = 0;
  const adapters = {
    kw: stubAdapter('kw', async (_m, opts) => {
      searched += 1;
      if (opts.signal && opts.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return [{ id: 'K1', title: '陨落', artist: '不是花火呀', duration: 210 }];
    }),
  };
  const failed = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 15000,
    adapters, log: () => {}, tryPlatform: async () => ({ ok: false, reason: 'kw boom' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'all_failed');
  assert.equal(searched, 1);

  searched = 0;
  const noBudget = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 3000,
    adapters, log: () => {}, tryPlatform: async () => { throw new Error('不应尝试'); },
  });
  assert.equal(noBudget.skipped, true);
  assert.equal(noBudget.reason, 'budget');
  assert.equal(searched, 0);

  const controller = new AbortController();
  controller.abort(new Error('cancel'));
  const aborted = await cross.resolveCrossSourceFallback({
    meta, originalPlatform: 'tx', scriptPlatforms: ['tx', 'kw'], deadline: Date.now() + 15000,
    adapters, signal: controller.signal, log: () => {}, tryPlatform: async () => { throw new Error('不应尝试'); },
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.matches?.length || 0, 0);
  assert.equal(searched, 0, '预取消不应再次发搜索请求');
});

test('预算计算与各平台 musicInfo 字段构造', () => {
  assert.equal(cross.computeNativePhaseDeadline({ deadline: 21000, startedAt: 1000 }), 16000);
  assert.equal(cross.computeNativePhaseDeadline({ deadline: 10000, startedAt: 1000 }), 10000);
  assert.equal(cross.computeNativePhaseDeadline({ deadline: 13000, startedAt: 1000 }), 10000);
  assert.equal(cross.hasCrossFallbackBudget(Date.now() + 4100), true);
  assert.equal(cross.hasCrossFallbackBudget(Date.now() + 3000), false);

  const original = { name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀', duration: 210, album: 'A' };
  const cand = { id: '152138312', title: '陨落', artist: '不是花火呀', duration: 210, raw: { FileHash: 'HASH123', SQFileHash: 'SQ1', HQFileHash: 'HQ1' } };
  const kw = cross.DEFAULT_ADAPTERS.kw.buildMusicInfo(cand, original);
  assert.equal(kw.source, 'kw'); assert.equal(kw.songmid, '152138312'); assert.equal(kw.rid, '152138312'); assert.equal(kw.duration, 210);
  const wy = cross.DEFAULT_ADAPTERS.wy.buildMusicInfo({ id: '3435107887', title: '陨落', artist: '不是花火呀', duration: 210 }, original);
  assert.equal(wy.songmid, '3435107887'); assert.equal(wy.id, '3435107887');
  const tx = cross.DEFAULT_ADAPTERS.tx.buildMusicInfo({ id: '001IN2SJ1U0FX9', title: '陨落', artist: '不是花火呀', duration: 210 }, original);
  assert.equal(tx.songmid, '001IN2SJ1U0FX9');
  const kg = cross.DEFAULT_ADAPTERS.kg.buildMusicInfo(cand, original);
  assert.equal(kg.hash, 'HASH123'); assert.equal(kg.FileHash, 'HASH123'); assert.equal(kg.SQFileHash, 'SQ1');
  const mg = cross.DEFAULT_ADAPTERS.mg.buildMusicInfo({ id: 'M1', title: '陨落', artist: '不是花火呀', duration: 210, raw: { songId: 'S1', contentId: 'C1', copyrightId: 'R1' } }, original);
  assert.equal(mg.songId, 'S1'); assert.equal(mg.contentId, 'C1'); assert.equal(mg.copyrightId, 'R1');
  const qs = cross.DEFAULT_ADAPTERS.qs.buildMusicInfo({ id: 'Q1', title: '陨落', artist: '不是花火呀', duration: 210 }, original);
  assert.equal(qs.meta.qs.id, 'Q1');
  assert.equal(cross.DEFAULT_ADAPTERS.qs.supportsSearch, false);
});

test('kw 新移动参数命中 MUSIC_152138312；mg songResultData.result 命中 1136074287', async () => {
  resetState();
  lastKwSearchUrl = '';
  lastMgSearchUrl = '';
  const kwItems = await cross.DEFAULT_ADAPTERS.kw.searchByMeta(meta, { deadline: Date.now() + 3000 });
  assert.match(lastKwSearchUrl, /^https:\/\/search\.kuwo\.cn\/r\.s\?/);
  assert.match(lastKwSearchUrl, /client=kt/);
  assert.match(lastKwSearchUrl, /rn=10(?:&|$)/);
  assert.match(lastKwSearchUrl, /ver=kwplayer_ar_9\.2\.2\.1/);
  assert.match(lastKwSearchUrl, /mobi=1/);
  assert.match(lastKwSearchUrl, /vermerge=1/);
  assert.ok(kwItems.some((x) => x.id === '152138312' && x.title === '陨落' && x.artist === '不是花火呀' && x.duration === 210));
  const kwPick = cross.pickUniqueStrictMatch(meta, kwItems);
  assert.equal(kwPick.ok, true);
  assert.equal(kwPick.candidate.id, '152138312');
  assert.ok(kwPick.durationDiff <= 3);

  const mgItems = await cross.DEFAULT_ADAPTERS.mg.searchByMeta(meta, { deadline: Date.now() + 3000 });
  assert.match(lastMgSearchUrl, /pd\.musicapp\.migu\.cn\/MIGUM2\.0\/v1\.0\/content\/search_all\.do/);
  assert.ok(mgItems.some((x) => x.id === '1136074287' && x.title === '陨落' && x.artist === '不是花火呀'));
  const mgPick = cross.pickUniqueStrictMatch(meta, mgItems);
  assert.equal(mgPick.ok, true);
  assert.equal(mgPick.candidate.id, '1136074287');
  assert.ok(Math.abs(mgPick.candidate.duration - 210.8) < 0.5, '应按时长估算得到约210.8s，实际 ' + mgPick.candidate.duration);
  const mgInfo = cross.DEFAULT_ADAPTERS.mg.buildMusicInfo(mgPick.candidate, meta);
  assert.equal(mgInfo.contentId, '600929000006727468');
  assert.equal(mgInfo.copyrightId, '6991070AB36');
  assert.equal(mgInfo.songId, '1136074287');
});

// ---------- 播放集成 ----------

test('播放兜底：tx 原生失败 → kw 严格命中 → 同脚本 kw 取址成功并写 health/元数据', async () => {
  resetState();
  globalThis.host.__console = false;
  globalThis.__crossMode = { tx: 'fail', kw: 'ok' };
  await loadSource();
  const hit = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 15000, crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.ok(hit);
  assert.equal(hit.url, GOOD_URL);
  assert.equal(hit.from, '跨平台测试源');
  assert.equal(hit.source, 'tx');
  assert.equal(hit.via, 'kw');
  assert.equal(hit.sourcePlatform, 'kw');
  assert.equal(hit.crossSource, true);
  assert.equal(hit.nativeFailed, true);
  assert.equal(hit.matchedPlatformId, '152138312');
  assert.match(String(hit.nativeError || ''), /native boom/);
  assert.equal(searchCount, 1);
  const calls = globalThis.__crossCalls;
  assert.equal(calls[0].source, 'tx');
  const kwCall = calls.find((c) => c.source === 'kw');
  assert.ok(kwCall, '应调用同脚本 kw 分支');
  assert.equal(kwCall.songmid, '152138312');
  assert.equal(kwCall.rid, '152138312');
  assert.equal(kwCall.name, '陨落');
  assert.equal(kwCall.artist, '不是花火呀');
  const health = JSON.parse(files.get('luoxue/health.json') || '{}');
  const cell = health?.sources?.['跨平台测试源']?.routes?.tx?.qualities?.flac;
  assert.equal(cell?.ok, true);
  assert.equal(cell?.via, 'kw');
  assert.equal(cell?.nativeFailed, true);
  assert.equal(cell?.matchedPlatformId, '152138312');
});

test('播放：原生成功不发起跨平台搜索；原生+兜底全失败保留原生错误', async () => {
  resetState();
  globalThis.host.__console = false;
  globalThis.__crossMode = { tx: 'ok', kw: 'ok' };
  await loadSource();
  const direct = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 15000, crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.ok(direct);
  assert.equal(direct.crossSource, undefined);
  assert.equal(searchCount, 0, '原生成功不应搜索其它平台');
  assert.deepEqual(globalThis.__crossCalls.map((c) => c.source), ['tx']);

  resetState();
  globalThis.__crossMode = { tx: 'fail', kw: 'fail' };
  await loadSource();
  const failed = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 15000, crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.equal(failed, null);
  assert.ok(warnings.some((line) => /原生失败.*native boom|原因：native boom/.test(line)), '日志应保留原生失败原因');
  assert.ok(warnings.some((line) => line.includes('跨平台兜底失败')), '应记录跨平台兜底失败');
});

test('播放：并发同曲只搜索/取址一次', async () => {
  resetState();
  globalThis.host.__console = false;
  globalThis.__crossMode = { tx: 'fail', kw: 'ok' };
  await loadSource();
  const opts = { musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best', deadline: Date.now() + 15000, crossPlatformFallback: true, suppressFailureNotice: true };
  const [a, b] = await Promise.all([luoxue.resolveUrlWithId(opts), luoxue.resolveUrlWithId({ ...opts })]);
  assert.ok(a && b);
  assert.equal(a.url, GOOD_URL);
  assert.equal(searchCount, 1);
  assert.equal(globalThis.__crossCalls.filter((c) => c.source === 'kw').length, 1);
});

// ---------- 检查/评测 ----------

test('检查/评测：原生失败 + kw 兜底成功 → cell ok + via/nativeFailed，原生失败保留在 attempts', async () => {
  resetState();
  globalThis.host.__console = true;
  globalThis.__crossMode = { tx: 'fail', kw: 'ok' };
  await loadSource();
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '跨平台测试源');
  assert.ok(entry);
  const manager = makeManager(entry);
  const sample = { title: musicInfo.name, info: { ...musicInfo, title: musicInfo.name, artist: musicInfo.singer, duration: 210 } };
  const cell = await manager.testCapability(entry, 'tx', 'flac', [sample], true);
  assert.equal(cell.ok, true);
  assert.equal(cell.via, 'kw');
  assert.equal(cell.crossSource, true);
  assert.equal(cell.nativeFailed, true);
  assert.equal(cell.sourcePlatform, 'kw');
  assert.equal(cell.matchedPlatformId, '152138312');
  assert.ok(Array.isArray(cell.attempts));
  assert.equal(cell.attempts[0]?.nativeFailed, true);
  assert.equal(cell.attempts[0]?.via, 'kw');
  assert.equal(cell.attempts[0]?.matchedPlatformId, '152138312');
  assert.match(String(cell.attempts[0]?.nativeError || ''), /native boom/);
});

test('检查/评测：原生+兜底全失败仍失败；脚本不支持 kw 时行为同旧且不搜索', async () => {
  resetState();
  globalThis.host.__console = true;
  globalThis.__crossMode = { tx: 'fail', kw: 'fail' };
  await loadSource();
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '跨平台测试源');
  const manager = makeManager(entry);
  const sample = { title: musicInfo.name, info: { ...musicInfo, title: musicInfo.name, artist: musicInfo.singer, duration: 210 } };
  const failedCell = await manager.testCapability(entry, 'tx', 'flac', [sample], true);
  assert.equal(failedCell.ok, false);
  assert.equal(failedCell.via, undefined);

  resetState();
  globalThis.__crossMode = { tx: 'fail' };
  await luoxue.importScript('仅TX测试源', `/* @name 仅TX测试源 */
(function(){var lx=globalThis.lx;lx.on('request',function(p){globalThis.__crossCalls.push({source:p.source});return Promise.reject(new Error('tx only fail'));});lx.send('inited',{status:true,sources:{tx:{name:'tx',qualitys:['flac']}}});})();`);
  const onlyTx = (await luoxue.getLoadedSources()).find((item) => item.name === '仅TX测试源');
  const manager2 = makeManager(onlyTx);
  const onlyCell = await manager2.testCapability(onlyTx, 'tx', 'flac', [sample], true);
  assert.equal(onlyCell.ok, false);
  assert.equal(searchCount, 0, '脚本未声明其它平台时不发起搜索');
});

test('检查/评测：旧 health 数据无 via 字段仍可构建路由（向后兼容）', async () => {
  resetState();
  const legacyHealth = {
    version: 3,
    sources: {
      旧源: {
        hash: 'h1', checkedAt: Date.now(), targetQuality: 'flac', status: 'healthy', enabled: true,
        routes: { tx: { qualities: { flac: { ok: true, usable: true, state: 'ok', actualType: 'flac', actualLabel: 'FLAC', elapsedMs: 10, checkedAt: Date.now() } } } },
      },
    },
  };
  files.set('luoxue/health.json', JSON.stringify(legacyHealth));
  // 直接通过模块函数验证旧 cell 无 via 仍可构建路由，新 cell 带 via 仍按 ok 收录
  const { buildRouteTable } = await import('../console/sources.mjs');
  const table = buildRouteTable(legacyHealth.sources, [{ name: '旧源', hash: 'h1', order: 0 }]);
  assert.equal(table.tx.flac[0]?.name, '旧源');
  const withVia = {
    version: 3,
    sources: {
      新源: {
        hash: 'h2', checkedAt: Date.now(), targetQuality: 'flac', status: 'healthy', enabled: true,
        routes: { tx: { qualities: { flac: { ok: true, usable: true, state: 'ok', actualType: 'flac', actualLabel: 'FLAC 24bit', elapsedMs: 10, checkedAt: Date.now(), via: 'kw', crossSource: true, nativeFailed: true } } } },
      },
    },
  };
  const table2 = buildRouteTable(withVia.sources, [{ name: '新源', hash: 'h2', order: 0 }]);
  assert.equal(table2.tx.flac[0]?.name, '新源');
});
