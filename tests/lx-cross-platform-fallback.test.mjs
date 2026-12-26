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
const toastMessages = [];
let currentTrackId = '';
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
  ui: { toast: (text) => { toastMessages.push(String(text)); } },
  player: { current: async () => (currentTrackId ? { track: { id: currentTrackId } } : null) },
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
  };
}

function backendJsonRes(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'application/json']]),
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
const GOOD_URL_352 = GOOD_URL + '?duration=352';
const ALLOW_TX_SELECTED = 'https://api.eval-allowlist.test/tx-selected';
const ALLOW_TX_UNSELECTED = 'https://api.eval-allowlist.test/tx-unselected';
const ALLOW_KW_DISABLED = 'https://api.eval-allowlist.test/kw-disabled';
const ALLOW_KW_MOBI = 'https://mobi.kuwo.cn/mobi.s?f=kuwo&q=285030';
const ALLOW_KW_API = 'https://musicapi.haitangw.net/music/kw.php?id=285030&level=lossless';
globalThis.fetch = async (url, init = {}) => {
  const text = String(url);
  if (text.includes('search.kuwo.cn/r.s')) {
    searchCount += 1;
    lastKwSearchUrl = text;
    if (decodeURIComponent(text).includes('够爱')) {
      return jsonRes({ abslist: [
        { MUSICRID: 'MUSIC_285030', SONGNAME: '够爱-《终极一家》电视剧主题曲', NAME: '够爱-《终极一家》电视剧主题曲', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285031', SONGNAME: '够爱 (DJ版)', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285032', SONGNAME: '够爱 (TV版)', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285033', SONGNAME: '够爱 (伴奏)', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285034', SONGNAME: '够爱 (纯音乐)', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285035', SONGNAME: '够爱 (网友改编)', ARTIST: '东城卫', DURATION: '352' },
        { MUSICRID: 'MUSIC_285036', SONGNAME: '够爱（Cover 东城卫）', ARTIST: '东城卫', DURATION: '352' },
      ] });
    }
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
  if (text.startsWith(ALLOW_TX_SELECTED)) return backendJsonRes({ error: 'tx native backend failed' }, 500);
  if (text.startsWith(ALLOW_TX_UNSELECTED) || text.startsWith(ALLOW_KW_DISABLED)) {
    throw new Error('被 allowlist 拦截的后端不应发真实请求：' + text);
  }
  if (text.startsWith(ALLOW_KW_MOBI)) return backendJsonRes({ error: 'kw mobi backend failed' }, 500);
  if (text.startsWith(ALLOW_KW_API)) return backendJsonRes({ url: GOOD_URL_352 }, 200);
  if (text.startsWith(GOOD_URL)) return audioRes(206, text.includes('duration=352') ? 352 : 210);
  throw new Error('未预期的 fetch：' + text + ' method=' + (init.method || 'GET'));
};

function resetState() {
  storage.clear();
  files.clear();
  searchCount = 0;
  lastKwSearchUrl = '';
  lastMgSearchUrl = '';
  warnings.length = 0;
  toastMessages.length = 0;
  currentTrackId = '';
  settings.noticeMode = 'off';
  overrides.tx = 'fail';
  overrides.kw = 'fail';
  globalThis.__crossCalls = [];
  globalThis.__crossDelayMs = 0;
  globalThis.__crossKwFail = false;
  globalThis.__crossTxDelayMs = 0;
  globalThis.__crossTxFail = true;
  if (typeof luoxue !== 'undefined') {
    luoxue.setLiveSharedWaitForTest(0);
    luoxue.setScriptTimeoutForTest(0);
  }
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

const deferredSourceScript = `/* @name 延迟跨平台源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    var info = (payload && payload.info) || {};
    var mi = info.musicInfo || {};
    globalThis.__crossCalls.push({ source: payload.source, type: info.type, songmid: mi.songmid, rid: mi.rid });
    if (payload.source === 'tx') {
      var txDelay = Number(globalThis.__crossTxDelayMs) || 0;
      return new Promise(function (resolve, reject) {
        setTimeout(function () {
          if (globalThis.__crossTxFail) reject(new Error('native boom'));
          else resolve(${JSON.stringify(GOOD_URL)});
        }, txDelay);
      });
    }
    var delay = Number(globalThis.__crossDelayMs) || 0;
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        if (globalThis.__crossKwFail) reject(new Error('kw boom'));
        else resolve(${JSON.stringify(GOOD_URL)});
      }, delay);
    });
  });
  lx.send('inited', {
    status: true,
    sources: {
      tx: { name: 'tx', qualitys: ['flac'] },
      kw: { name: 'kw', qualitys: ['flac'] },
    },
  });
})();`;

const mgSourceScript = `/* @name MG兜底源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    globalThis.__crossCalls.push({ source: payload.source });
    if (payload.source === 'tx') return Promise.reject(new Error('native boom'));
    return Promise.resolve(${JSON.stringify(GOOD_URL)});
  });
  lx.send('inited', {
    status: true,
    sources: {
      tx: { name: 'tx', qualitys: ['flac'] },
      mg: { name: 'mg', qualitys: ['flac'] },
    },
  });
})();`;

const luoxue = await import('../shared/luoxue.js');
const cross = await import('../shared/lx-cross-source.js');
const { createSourceManager, setSourceTimeoutForTest, setRetryBudgetForTest } = await import('../console/sources.mjs');
test.after(() => { console.warn = originalWarn; });

const musicInfo = {
  name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
  duration: 210, interval: 210, songmid: '001IN2SJ1U0FX9', id: '001IN2SJ1U0FX9', source: 'tx',
};

async function loadSource(scriptText = sourceScript, name = '跨平台测试源') {
  settings.sourceName = name;
  const previousConsole = globalThis.host.__console;
  globalThis.host.__console = true; // 导入阶段不触发后台 auto-maintenance（避免干扰测试计数/时序）
  try {
    try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
    await luoxue.importScript(name, scriptText);
  } finally {
    globalThis.host.__console = previousConsole;
  }
  // 预置刚检查过的 health，避免播放测试期间后台 auto-maintenance 另发搜索/取址请求干扰计数
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  if (entry) {
    const now = Date.now();
    const base = { ok: false, usable: true, state: 'unverified', checkedAt: now };
    const routes = { tx: { qualities: { flac: { ...base }, '320k': { ...base }, '128k': { ...base } } } };
    files.set('luoxue/health.json', JSON.stringify({
      version: 3, updatedAt: now,
      sources: { [name]: { hash: entry.hash, checkedAt: now, targetQuality: 'flac', status: 'degraded', enabled: true, routes } },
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

test('标题作品说明尾缀规范化：够爱-《终极一家》电视剧主题曲命中，版本/DJ/伴奏/Cover/改编均拒绝；kw 候选 285030 不被解析丢弃', async () => {
  const GouAi = { title: '够爱', artist: '东城卫', duration: 352 };
  const cand = (id, title, extra = {}) => ({ id, title, artist: '东城卫', duration: 352, ...extra });
  for (const title of [
    '够爱-《终极一家》电视剧主题曲',
    '够爱 - 电视剧《终极一家》主题曲',
    '够爱 / 《终极一家》片尾曲',
  ]) {
    const picked = cross.pickUniqueStrictMatch(GouAi, [cand('285030', title)]);
    assert.equal(picked.ok, true, '作品说明尾缀不应阻断 canonical 命中：' + title);
    assert.equal(picked.candidate.id, '285030');
    assert.equal(picked.score, 170);
  }
  for (const title of [
    '够爱 (DJ版)',
    '够爱 (TV版)',
    '够爱 (伴奏)',
    '够爱 (纯音乐)',
    '够爱 (网友改编)',
    '够爱（Cover 东城卫）',
    '够爱 (Live)',
    '够爱 (Remix)',
    '够爱 (0.8x)',
    '够爱 (片段)',
    '够爱 (铃声)',
  ]) {
    assert.equal(cross.pickUniqueStrictMatch(GouAi, [cand('bad', title)]).ok, false, '版本/DJ/伴奏/Cover/未知括号必须拒绝：' + title);
  }
  assert.equal(cross.pickUniqueStrictMatch({ ...GouAi, title: '像我这样的人 (Live)' }, [cand('x', '像我这样的人', { artist: '毛不易' })]).ok, false, 'Live 不误配录音室版');

  // kw 搜索结果解析：MUSIC_ 前缀剥离、SONGNAME/ARTIST/DURATION 保留，候选 285030 进入严格 rank
  const items = await cross.DEFAULT_ADAPTERS.kw.searchByMeta(GouAi, { deadline: Date.now() + 3000 });
  assert.ok(Array.isArray(items) && items.length === 7);
  assert.equal(items[0].id, '285030');
  assert.equal(items[0].title, '够爱-《终极一家》电视剧主题曲');
  assert.equal(items[0].artist, '东城卫');
  assert.equal(items[0].duration, 352);
  const pickedKw = cross.pickUniqueStrictMatch(GouAi, items);
  assert.equal(pickedKw.ok, true);
  assert.equal(pickedKw.candidate.id, '285030');
  assert.ok(decodeURIComponent(lastKwSearchUrl).includes('够爱 东城卫'));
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

test('跨平台提示直接显示平台中文名（kw/mg 实测 toast + 各平台前缀），不产生空括号', async () => {
  resetState();
  assert.equal(cross.crossPlatformNoticePrefix('kw'), '酷我·');
  assert.equal(cross.crossPlatformNoticePrefix('wy'), '网易云·');
  assert.equal(cross.crossPlatformNoticePrefix('tx'), 'QQ·');
  assert.equal(cross.crossPlatformNoticePrefix('kg'), '酷狗·');
  assert.equal(cross.crossPlatformNoticePrefix('mg'), '咪咕·');
  assert.equal(cross.crossPlatformNoticePrefix('qs'), '汽水·');
  assert.equal(cross.crossPlatformNoticePrefix('', ''), '跨平台·');
  assert.ok(!cross.crossPlatformNoticePrefix('', '').includes('（）'), '缺省平台不得出现空括号');
  assert.equal(cross.crossPlatformNoticePrefix('unknown'), '其它平台·');
  assert.ok(!cross.crossPlatformNoticePrefix('unknown').includes('（）'));
  assert.ok(!cross.crossPlatformNoticePrefix('unknown').includes('跨平台兜底'));

  globalThis.host.__console = false;
  settings.noticeMode = 'every';
  currentTrackId = 'tx:notice-kw';
  globalThis.__crossMode = { tx: 'fail', kw: 'ok' };
  await loadSource();
  const hit = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    notice: { trackId: 'tx:notice-kw' }, live: true, deadline: Date.now() + 15000,
    crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.ok(hit && hit.url === GOOD_URL);
  assert.equal(toastMessages.length, 1);
  assert.match(toastMessages[0], /来自跨平台测试源:酷我·/);
  assert.ok(!toastMessages[0].includes('跨平台兜底'));
  assert.ok(!toastMessages[0].includes('（）'));
  assert.ok(warnings.some((line) => line.includes('命中提示已显示') && line.includes('酷我·')));

  resetState();
  globalThis.host.__console = false;
  settings.noticeMode = 'every';
  currentTrackId = 'tx:notice-mg';
  await loadSource(mgSourceScript, 'MG兜底源');
  const hitMg = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    notice: { trackId: 'tx:notice-mg' }, live: true, deadline: Date.now() + 15000,
    crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.ok(hitMg && hitMg.url === GOOD_URL);
  assert.equal(hitMg.via, 'mg');
  assert.equal(toastMessages.length, 1);
  assert.match(toastMessages[0], /来自MG兜底源:咪咕·/);
  assert.ok(warnings.some((line) => line.includes('命中提示已显示') && line.includes('咪咕·')));
});

test('live caller 晚到 370ms 成功仍返回 URL 且只提示一次；预取按自身 deadline 返回 null', async () => {
  resetState();
  globalThis.host.__console = false;
  settings.noticeMode = 'every';
  currentTrackId = 'tx:late';
  globalThis.__crossDelayMs = 450;
  globalThis.__crossTxFail = true;
  await loadSource(deferredSourceScript, '延迟跨平台源');
  const notice = { trackId: 'tx:late' };
  const base = {
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best', notice,
    deadline: Date.now() + 80, crossPlatformFallback: true, suppressFailureNotice: true,
  };
  const prefetchStart = Date.now();
  const prefetchP = luoxue.resolveUrlWithId({ ...base, live: false });
  const liveStart = Date.now();
  const liveP = luoxue.resolveUrlWithId({ ...base, live: true });
  const liveLongP = luoxue.resolveUrlWithId({ ...base, live: true, deadline: Date.now() + 2000 });
  const prefetch = await prefetchP;
  const prefetchElapsed = Date.now() - prefetchStart;
  assert.equal(prefetch, null, '预取 caller 仍按自己 deadline 返回 null');
  assert.ok(prefetchElapsed < 300, '预取不应被共享慢请求拖长，实际 ' + prefetchElapsed + 'ms');
  const [live, liveLong] = await Promise.all([liveP, liveLongP]);
  const liveElapsed = Date.now() - liveStart;
  assert.ok(live && live.url === GOOD_URL, 'live caller 应拿到晚到共享成功结果');
  assert.ok(liveLong && liveLong.url === GOOD_URL, '不同 deadline 的并发 live waiter 都应拿到同一成功结果');
  assert.ok(liveElapsed >= 380 && liveElapsed < 1500, 'live 应等待共享成功，实际 ' + liveElapsed + 'ms');
  assert.equal(searchCount, 1, '并发共享只搜索一次');
  assert.equal(globalThis.__crossCalls.filter((c) => c.source === 'tx').length, 1);
  assert.equal(globalThis.__crossCalls.filter((c) => c.source === 'kw').length, 1);
  assert.equal(toastMessages.length, 1, 'live/prefetch 共用 flight 只提示一次');
  assert.match(toastMessages[0], /酷我·/);
  assert.ok(warnings.some((line) => line.includes('同曲取址等待超时（共享请求继续）')));
  assert.ok(warnings.some((line) => line.includes('命中提示已显示') && line.includes('酷我·')));
});

test('共享请求失败时 live 晚等返回 null 不挂起，flight 清理后新请求可正常启动', async () => {
  resetState();
  globalThis.host.__console = false;
  settings.noticeMode = 'off';
  globalThis.__crossDelayMs = 120;
  globalThis.__crossTxFail = true;
  globalThis.__crossKwFail = true;
  await loadSource(deferredSourceScript, '延迟跨平台源');
  const started = Date.now();
  const failed = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    notice: { trackId: 'tx:fail' }, live: true, deadline: Date.now() + 30,
    crossPlatformFallback: true, suppressFailureNotice: true,
  });
  const elapsed = Date.now() - started;
  assert.equal(failed, null);
  assert.ok(elapsed >= 100 && elapsed < 800, '应等共享失败而非挂起，实际 ' + elapsed + 'ms');
  assert.ok(warnings.some((line) => line.includes('同曲取址等待超时（共享请求继续）')));
  assert.ok(warnings.some((line) => line.includes('跨平台兜底失败')));
  assert.equal(searchCount, 1);

  globalThis.__crossKwFail = false;
  globalThis.__crossDelayMs = 0;
  globalThis.__crossTxFail = true;
  globalThis.__crossCalls = [];
  searchCount = 0;
  const second = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    notice: { trackId: 'tx:fail2' }, live: true, deadline: Date.now() + 5000,
    crossPlatformFallback: true, suppressFailureNotice: true,
  });
  assert.ok(second && second.url === GOOD_URL, 'flight 清理后新调用应可成功');
  assert.equal(searchCount, 1);
});

test('live 晚到等待有上限：超时后放弃且不补发提示；默认上限 35s', async () => {
  resetState();
  globalThis.host.__console = false;
  settings.noticeMode = 'every';
  currentTrackId = 'tx:cap';
  globalThis.__crossDelayMs = 300;
  globalThis.__crossTxFail = true;
  luoxue.setLiveSharedWaitForTest(150);
  try {
    await loadSource(deferredSourceScript, '延迟跨平台源');
    const started = Date.now();
    const res = await luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      notice: { trackId: 'tx:cap' }, live: true, deadline: Date.now() + 40,
      crossPlatformFallback: true, suppressFailureNotice: true,
    });
    const elapsed = Date.now() - started;
    assert.equal(res, null);
    assert.ok(elapsed >= 120 && elapsed < 330, 'cap 应限制晚到等待，实际 ' + elapsed + 'ms');
    assert.ok(warnings.some((line) => line.includes('达到上限')));
    await new Promise((resolve) => setTimeout(resolve, 280));
    assert.equal(toastMessages.length, 0, '已放弃的 live caller 不应再收到延迟成功提示');
  } finally {
    luoxue.setLiveSharedWaitForTest(0);
    assert.equal(luoxue.setLiveSharedWaitForTest(0), 35000);
  }
});

test('单次取址超时默认放宽到 9s：8s 慢成功 live 直接返回不被 5s 截断', async () => {
  resetState();
  assert.equal(luoxue.setScriptTimeoutForTest(0), 9000);
  globalThis.host.__console = false;
  settings.noticeMode = 'every';
  currentTrackId = 'tx:slow';
  globalThis.__crossDelayMs = 8000;
  globalThis.__crossTxFail = true;
  await loadSource(deferredSourceScript, '延迟跨平台源');
  const started = Date.now();
  const hit = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    notice: { trackId: 'tx:slow' }, live: true, deadline: started + 12000,
    crossPlatformFallback: true, suppressFailureNotice: true,
  });
  const elapsed = Date.now() - started;
  assert.ok(hit && hit.url === GOOD_URL, '8s 慢成功应直接命中');
  assert.ok(elapsed >= 7800 && elapsed < 9000, '总耗时应覆盖 8s 且 <9s，实际 ' + elapsed + 'ms');
  assert.equal(toastMessages.length, 1);
  assert.match(toastMessages[0], /酷我·/);
});

test('控制台评测：native 1.7s 失败后跨平台兜底仍获独立预算并命中 kw 285030', { timeout: 15000 }, async () => {
  resetState();
  globalThis.host.__console = true;
  setSourceTimeoutForTest();
  const slowNativeScript = `/* @name 够爱跨平台测试源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.source === 'tx') {
      return new Promise(function (resolve, reject) {
        setTimeout(function () { reject(new Error('native chain all failed')); }, 1700);
      });
    }
    return Promise.resolve(${JSON.stringify(GOOD_URL_352)});
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  globalThis.__crossDelayMs = 0;
  globalThis.__crossKwFail = false;
  try {
    await loadSource(slowNativeScript, '够爱跨平台测试源');
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '够爱跨平台测试源');
    const manager = makeManager(entry);
    const enoughInfo = {
      name: '够爱', title: '够爱', singer: '东城卫', artist: '东城卫',
      duration: 352, interval: 352, songmid: '001TXQwj2Aoz3n', id: '001TXQwj2Aoz3n', source: 'tx',
    };
    const sample = { title: enoughInfo.name, info: enoughInfo };
    const started = Date.now();
    const cell = await manager.testCapability(entry, 'tx', 'flac', [sample], true);
    const elapsed = Date.now() - started;
    assert.equal(cell.ok, true, 'native 1.7s 失败后应通过 kw 兜底达标，实际: ' + (cell.reason || cell.error || cell.state));
    assert.equal(cell.via, 'kw');
    assert.equal(cell.crossSource, true);
    assert.equal(cell.nativeFailed, true);
    assert.equal(cell.matchedPlatformId, '285030');
    assert.equal(cell.actualType, 'flac');
    assert.ok(searchCount > 0, '应实际发起 kw 跨平台搜索');
    assert.ok(elapsed >= 1650 && elapsed < 10000, '总耗时应包含 1.7s 原生阶段且落在总预算内，实际 ' + elapsed + 'ms');
  } finally {
    setSourceTimeoutForTest();
  }
});

test('控制台评测：原平台超时后仍用独立兜底预算成功（测试缩放超时）', { timeout: 10000 }, async () => {
  resetState();
  globalThis.host.__console = true;
  const hangingNativeScript = `/* @name 原生超时兜底源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    if (payload.source === 'tx') return new Promise(function () {});
    return Promise.resolve(${JSON.stringify(GOOD_URL_352)});
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  setSourceTimeoutForTest(180);
  setRetryBudgetForTest(120);
  globalThis.__crossDelayMs = 0;
  globalThis.__crossKwFail = false;
  try {
    await loadSource(hangingNativeScript, '原生超时兜底源');
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '原生超时兜底源');
    const manager = makeManager(entry);
    const enoughInfo = {
      name: '够爱', title: '够爱', singer: '东城卫', artist: '东城卫',
      duration: 352, interval: 352, songmid: '001TXQwj2Aoz3n', id: '001TXQwj2Aoz3n', source: 'tx',
    };
    const sample = { title: enoughInfo.name, info: enoughInfo };
    const started = Date.now();
    const cell = await manager.testCapability(entry, 'tx', 'flac', [sample], true);
    const elapsed = Date.now() - started;
    assert.equal(cell.ok, true, '原平台超时后应在总预算内由兜底成功，实际: ' + (cell.reason || cell.error || cell.state) + ' elapsed=' + elapsed + ' searches=' + searchCount + ' warnings=' + warnings.slice(-4).join(' || '));
    assert.equal(cell.via, 'kw');
    assert.equal(cell.crossSource, true);
    assert.equal(cell.nativeFailed, true);
    assert.equal(cell.matchedPlatformId, '285030');
    assert.ok(elapsed >= 150 && elapsed < 2000, '原平台超时后兜底应立即接上，实际 ' + elapsed + 'ms');
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
  }
});

test('控制台评测：非跨平台兜底源保持 sourceTimeout 预算，不额外保留 5s', { timeout: 10000 }, async () => {
  resetState();
  globalThis.host.__console = true;
  const hangingKwScript = `/* @name 非兜底超时源 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () { return new Promise(function () {}); });
  lx.send('inited', { status: true, sources: { kw: { name: 'kw', qualitys: ['flac'] } } });
})();`;
  setSourceTimeoutForTest(120);
  setRetryBudgetForTest(50);
  globalThis.__crossDelayMs = 0;
  globalThis.__crossKwFail = false;
  try {
    await loadSource(hangingKwScript, '非兜底超时源');
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === '非兜底超时源');
    const manager = makeManager(entry);
    const sample = { title: '够爱', info: { name: '够爱', title: '够爱', singer: '东城卫', duration: 352, interval: 352, source: 'kw' } };
    const started = Date.now();
    const cell = await manager.testCapability(entry, 'kw', 'flac', [sample], true);
    const elapsed = Date.now() - started;
    assert.equal(cell.ok, false);
    assert.equal(cell.state, 'timeout');
    assert.ok(elapsed >= 90 && elapsed < 1200, '非跨平台源应按 sourceTimeout 超时而非额外加 5s，实际 ' + elapsed + 'ms');
    assert.equal(searchCount, 0, '非跨平台源不应触发跨平台搜索');
  } finally {
    setSourceTimeoutForTest();
    setRetryBudgetForTest();
  }
});

test('控制台评测：fallback allowlist 放行 kw 已启用后端，原生未选/禁用后端仍被拦且 finally 恢复', { timeout: 15000 }, async () => {
  resetState();
  globalThis.host.__console = true;
  setSourceTimeoutForTest();
  const name = '六源合一允许列表评测源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  function callList(list, done) {
    var idx = 0;
    function next(lastErr) {
      if (idx >= list.length) { done(lastErr || new Error('all backends failed')); return; }
      var url = list[idx++];
      lx.request(url, { method: 'GET', timeout: 1500 }, function (err, resp, body) {
        if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
          var parsed = null;
          try { parsed = JSON.parse(body || ''); } catch (_) { parsed = null; }
          if (parsed && parsed.url) { done(null, parsed.url); return; }
        }
        next(err || new Error('backend ' + (resp && resp.statusCode)));
      });
    }
    next(null);
  }
  lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    var urls = payload.source === 'tx'
      ? [${JSON.stringify(ALLOW_TX_UNSELECTED)}, ${JSON.stringify(ALLOW_TX_SELECTED)}]
      : [${JSON.stringify(ALLOW_KW_DISABLED)}, ${JSON.stringify(ALLOW_KW_MOBI)}, ${JSON.stringify(ALLOW_KW_API)}];
    return new Promise(function (resolve, reject) {
      callList(urls, function (err, url) { if (err) reject(err); else resolve(url); });
    });
  });
  lx.send('inited', { status: true, sources: {
    tx: { name: 'tx', qualitys: ['flac'] },
    kw: { name: 'kw', qualitys: ['flac'] },
  } });
})();`;
  try {
    await loadSource(script, name);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    luoxue.setSourceBackendPolicy(name, 'api.eval-allowlist.test/kw-disabled', { enabled: false });
    const manager = makeManager(entry);
    const enoughInfo = {
      name: '够爱', title: '够爱', singer: '东城卫', artist: '东城卫',
      duration: 352, interval: 352, songmid: '001TXQwj2Aoz3n', id: '001TXQwj2Aoz3n', source: 'tx',
    };
    const sample = { title: enoughInfo.name, info: enoughInfo };
    const selected = ['api.eval-allowlist.test/tx-selected'];
    const cell = await manager.testCapability(entry, 'tx', 'flac', [sample], true, { backends: selected });
    assert.equal(cell.ok, true, 'kw 兜底后端放行后应成功：' + (cell.reason || cell.error || cell.state));
    assert.equal(cell.via, 'kw');
    assert.equal(cell.crossSource, true);
    assert.equal(cell.nativeFailed, true);
    assert.equal(cell.matchedPlatformId, '285030');
    assert.equal(cell.actualType, 'flac');
    const backends = cell.attempts.flatMap((attempt) => Array.isArray(attempt.backends) ? attempt.backends : []);
    const byKey = new Map(backends.map((item) => [String(item.backendKey || item.key || ''), item]));
    const txUnselected = byKey.get('api.eval-allowlist.test/tx-unselected');
    const txSelected = byKey.get('api.eval-allowlist.test/tx-selected');
    const kwDisabled = byKey.get('api.eval-allowlist.test/kw-disabled');
    const kwMobi = byKey.get('mobi.kuwo.cn/mobi.s');
    const kwApi = byKey.get('musicapi.haitangw.net/music/kw.php');
    assert.equal(txUnselected && txUnselected.status, 'not-selected', '原生阶段未选中的 tx 后端仍必须被拦');
    assert.ok(txSelected && txSelected.status !== 'not-selected' && txSelected.statusCode === 500, '原生已选后端应真实请求' + JSON.stringify(txSelected));
    assert.equal(kwDisabled && kwDisabled.status, 'not-selected', '未选且禁用的 kw 后端不得被兜底放行');
    assert.ok(kwMobi && kwMobi.status !== 'not-selected' && kwMobi.statusCode === 500, 'kw mobi 已启用后端应真实请求' + JSON.stringify(kwMobi));
    assert.ok(kwApi && ['ok', 'media-ok'].includes(kwApi.status), 'kw.php 应成功归因' + JSON.stringify(kwApi));
    assert.equal(kwApi && kwApi.route && kwApi.route.platform, 'kw');
    assert.equal(entry.getBackendAllowlist(), null, '评测结束后临时 allowlist 应恢复清空');
    const token = entry.acquireBackendAllowlist(selected);
    try {
      await assert.rejects(
        () => entry.request('kw', 'flac', { ...enoughInfo }, { deadline: Date.now() + 3000 }),
        /backend not selected/i,
        '后续不带 fallbackPlatforms 的临时 allowlist 仍应拦截未选 kw 后端',
      );
    } finally {
      entry.releaseBackendAllowlist(token);
    }
    assert.equal(entry.getBackendAllowlist(), null);
  } finally {
    setSourceTimeoutForTest();
  }
});

test('单次超时后后续兜底仍能命中，失败时延受控（测试缩放超时）', async () => {
  resetState();
  globalThis.host.__console = false;
  settings.noticeMode = 'off';
  luoxue.setScriptTimeoutForTest(120);
  try {
    globalThis.__crossTxDelayMs = 200;
    globalThis.__crossTxFail = false;
    globalThis.__crossDelayMs = 0;
    globalThis.__crossKwFail = false;
    await loadSource(deferredSourceScript, '延迟跨平台源');
    const started = Date.now();
    const hit = await luoxue.resolveUrlWithId({
      musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
      notice: { trackId: 'tx:timeout-chain' }, live: true, deadline: started + 5000,
      crossPlatformFallback: true, suppressFailureNotice: true,
    });
    const elapsed = Date.now() - started;
    assert.ok(hit && hit.url === GOOD_URL, '超时后兜底/后续档仍应命中');
    assert.ok(elapsed >= 100 && elapsed < 1500, '超时后成功时延应受控，实际 ' + elapsed + 'ms');
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    luoxue.setScriptTimeoutForTest(0);
  }
});
