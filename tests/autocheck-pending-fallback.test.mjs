// 自动检查日志可见性 + 自动检查未完成时 pending 源兜底回归测试（全部本地 mock，不访问外网）
// 运行：node --test tests/autocheck-pending-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
const settings = {
  officialBridge: 'off',
  noticeMode: 'every',
  quality: 'auto_best',
  fallback: 'false',
  sourceMode: 'auto',
  sourceName: '',
};
const toasts = [];
let fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };
let warnLogs = [];
const originalWarn = console.warn;
console.warn = (...args) => { warnLogs.push(args.map(String).join(' ')); };

function encJson(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { getSignedCookie: () => [], getSetCookie: () => [], forEach: () => {} },
  };
}

function makeFlacBytes(sampleRate, bits) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const channels = 2, total = sampleRate * 300;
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

function audioResponse(url, spec, contentType = 'audio/flac') {
  const bytes = makeFlacBytes(spec ? spec.sampleRate : 44100, spec ? spec.bitsPerSample : 16);
  return {
    ok: true, status: 200, url: String(url),
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return contentType;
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

// 低码率/非无损音频（ID3 头 + audio/mpeg + .mp3 后缀），用于固定档位「不降级」校验
function lowQualityResponse(url) {
  const bytes = new Uint8Array(64);
  bytes.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 0);
  return {
    ok: true, status: 200, url: String(url),
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/mpeg';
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

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-autocheck-pending',
  platform: process.platform,
  t: (m) => String(m),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: {
    get: (k) => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: (k) => storage.delete(k),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (t) => 'md5:' + String(t).length, aesEcbEncrypt: () => '00' },
  player: { current: async () => ({ track: { id: 'tx:1001' } }) },
  ui: { toast: (message) => { toasts.push(String(message)); } },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('127.0.0.1:47800')) return encJson(200, {});
  return fetchImpl(u, init);
};
test.after(() => { console.warn = originalWarn; });

const { clearScripts, importScript, resolveUrlWithId, kickAutoMaintenance } = await import('../shared/luoxue.js');

function resetState() {
  try { clearScripts(); } catch (_) { /* 忽略 */ }
  storage.clear();
  files.clear();
  toasts.length = 0;
  warnLogs = [];
  globalThis.__lxAttempts = {};
  globalThis.host.__console = true;
  settings.noticeMode = 'every';
  settings.quality = 'auto_best';
  settings.sourceMode = 'auto';
  settings.sourceName = '';
  fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };
}

function makeSource(name, { url = '', reject = false, platform = 'tx' } = {}) {
  const lit = (text) => `_d("${Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(',')}")`;
  return `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    var counts = globalThis[${lit('__lxAttempts')}] || (globalThis[${lit('__lxAttempts')}] = {});
    counts[${lit(name)}] = (counts[${lit(name)}] || 0) + 1;
    ${reject ? "return Promise.reject(new Error('取址失败'));" : `return Promise.resolve(${lit(url)});`}
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
}

function emptyRouteTable() {
  return {
    wy: { '128k': [], '320k': [], flac: [] },
    tx: { '128k': [], '320k': [], flac: [] },
  };
}

function okCell(quality) {
  return {
    ok: true, usable: true, state: 'ok', status: 'ok', requestedQuality: quality,
    pickedQuality: quality, actualType: quality, actualLabel: quality, reason: '', error: '',
    confirmed: true, elapsedMs: 100, checkedAt: Date.now(),
  };
}

function failCell(quality, state = 'timeout') {
  return {
    ok: false, usable: false, state, status: state, requestedQuality: quality,
    pickedQuality: quality, actualType: '', actualLabel: '', reason: '检查超时', error: '检查超时',
    elapsedMs: 1000, checkedAt: Date.now(),
  };
}

function routeRow(name, quality) {
  return { rank: 1, name, hash: '', state: 'ok', priority: 100, actualType: quality, elapsedMs: 100, checkedAt: Date.now() };
}

function writeHealth(sources, routeTable) {
  files.set('luoxue/health.json', JSON.stringify({
    version: 3,
    updatedAt: Date.now(),
    checking: false,
    sources,
    routeTable: routeTable || emptyRouteTable(),
  }));
}

function warnings() {
  return warnLogs.join('\n');
}

test('自动检查日志：开始 / 结果 / 本轮汇总均写入 console.warn', async () => {
  resetState();
  await importScript('自动检查源', makeSource('自动检查源', { url: 'https://cdn.example.test/auto-check.flac' }));
  fetchImpl = async (url) => audioResponse(url, { sampleRate: 44100, bitsPerSample: 16 });
  warnLogs = [];
  globalThis.host.__console = false; // 启用播放器侧自动维护
  kickAutoMaintenance();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !warnLogs.some((line) => line.includes('本轮检查汇总'))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  globalThis.host.__console = true;
  const text = warnings();
  assert.match(text, /\[luoxue\]\[auto\] 开始检查「自动检查源」\(tx 128k\)/);
  assert.match(text, /\[luoxue\]\[auto\] 检查「自动检查源」\(tx 128k\): ok/);
  assert.match(text, /\[luoxue\]\[auto\] 检查「自动检查源」\(tx 320k\): ok/);
  assert.match(text, /\[luoxue\]\[auto\] 检查「自动检查源」\(tx 无损\): ok/);
  assert.match(text, /\[luoxue\]\[auto\] 本轮检查汇总：完成 3 项，已全部完成/);
  assert.match(text, /耗时 \d+ms/);
});

test('自动模式：部分路由表（A ok 但取址失败）+ 未检查源 B 可用 → 最终命中 B', async () => {
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('待检查源B', makeSource('待检查源B', { url: 'https://cdn.example.test/pending-b.flac' }));
  writeHealth({
    '已测源A': { status: 'healthy', enabled: true, routes: { tx: { qualities: { '128k': okCell('128k') } } } },
  }, {
    ...emptyRouteTable(),
    tx: { '128k': [routeRow('已测源A', '128k')], '320k': [], flac: [] },
  });
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/pending-b.flac') return audioResponse(url, { sampleRate: 44100, bitsPerSample: 16 });
    throw new Error('unexpected fetch ' + String(url));
  };

  const hit = await resolveUrlWithId({
    musicInfo: { id: '3001', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: '320k', mode: 'auto_best', notice: { silent: true },
    deadline: Date.now() + 15000,
  });
  assert.ok(hit, '应通过 pending 源兜底命中');
  assert.equal(hit.from, '待检查源B');
  assert.equal(globalThis.__lxAttempts['已测源A'], 1, '已测 ok 源先被尝试一次');
  assert.equal(globalThis.__lxAttempts['待检查源B'], 1, 'pending 源兜底尝试一次');
  assert.match(warnings(), /\[luoxue\] 自动回落：1 个源尚未检查完成，按顺序兜底尝试/);
  assert.match(warnings(), /路由表跳过「待检查源B」\(tx 128k\): 尚未检查/);
});

test('已检查失败源 C 不在 pending 兜底里重试；完整路由表无 pending 时行为保持原样', async () => {
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('待检查源B', makeSource('待检查源B', { reject: true }));
  await importScript('失败源C', makeSource('失败源C', { url: 'https://cdn.example.test/failed-c.flac' }));
  writeHealth({
    '已测源A': { status: 'healthy', enabled: true, routes: { tx: { qualities: { '128k': okCell('128k') } } } },
    '失败源C': {
      status: 'degraded', enabled: true,
      routes: { tx: { qualities: {
        '128k': failCell('128k', 'timeout'),
        '320k': failCell('320k', 'timeout'),
        flac: failCell('flac', 'timeout'),
      } } },
    },
  }, {
    ...emptyRouteTable(),
    tx: { '128k': [routeRow('已测源A', '128k')], '320k': [], flac: [] },
  });
  fetchImpl = async (url) => { throw new Error('unexpected fetch ' + String(url)); };

  const hit = await resolveUrlWithId({
    musicInfo: { id: '3002', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: '320k', mode: 'auto_best', notice: { silent: true }, suppressFailureNotice: true,
    deadline: Date.now() + 15000,
  });
  assert.equal(hit, null);
  assert.ok(globalThis.__lxAttempts['待检查源B'] >= 1, 'pending 源 B 应被兜底尝试');
  assert.equal(globalThis.__lxAttempts['失败源C'] || 0, 0, '已检查失败源 C 不得在 pending 兜底重试');

  // 完整路由表（无 pending）：只尝试路由表内已测 ok 源，不触发 pending 兜底
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('失败源C', makeSource('失败源C', { url: 'https://cdn.example.test/failed-c.flac' }));
  writeHealth({
    '已测源A': { status: 'healthy', enabled: true, routes: { tx: { qualities: { '128k': okCell('128k') } } } },
    '失败源C': {
      status: 'degraded', enabled: true,
      routes: { tx: { qualities: {
        '128k': failCell('128k', 'timeout'),
        '320k': failCell('320k', 'timeout'),
        flac: failCell('flac', 'timeout'),
      } } },
    },
  }, {
    ...emptyRouteTable(),
    tx: { '128k': [routeRow('已测源A', '128k')], '320k': [], flac: [] },
  });
  fetchImpl = async (url) => { throw new Error('unexpected fetch ' + String(url)); };
  const hit2 = await resolveUrlWithId({
    musicInfo: { id: '3003', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: '320k', mode: 'auto_best', notice: { silent: true }, suppressFailureNotice: true,
    deadline: Date.now() + 15000,
  });
  assert.equal(hit2, null);
  assert.equal(globalThis.__lxAttempts['失败源C'] || 0, 0, '完整路由表下不重试已检查失败源');
  assert.doesNotMatch(warnings(), /个源尚未检查完成，按顺序兜底尝试/, '无 pending 时不得出现 pending 兜底日志');
});

test('路由表为空时原兜底仍正常：按用户顺序回落命中可用源', async () => {
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('待检查源B', makeSource('待检查源B', { url: 'https://cdn.example.test/empty-b.flac' }));
  writeHealth({}, emptyRouteTable());
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/empty-b.flac') return audioResponse(url, { sampleRate: 44100, bitsPerSample: 16 });
    throw new Error('unexpected fetch ' + String(url));
  };
  const hit = await resolveUrlWithId({
    musicInfo: { id: '3004', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: '320k', mode: 'auto_best', notice: { silent: true },
    deadline: Date.now() + 15000,
  });
  assert.ok(hit);
  assert.equal(hit.from, '待检查源B');
  assert.match(warnings(), /自动模式无可用路由/);
});

test('固定档位：pending 兜底仍校验实际档位，低档音频不得命中，达标才命中', async () => {
  // 场景 1：A 为路由表 ok 源但取址失败；B 是未检查源，返回非无损 → 必须拒绝
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('待检查源B', makeSource('待检查源B', { url: 'https://cdn.example.test/pending-low.mp3' }));
  writeHealth({
    '已测源A': { status: 'healthy', enabled: true, routes: { tx: { qualities: { flac: okCell('flac') } } } },
  }, {
    ...emptyRouteTable(),
    tx: { '128k': [], '320k': [], flac: [routeRow('已测源A', 'flac')] },
  });
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/pending-low.mp3') return lowQualityResponse(url);
    throw new Error('unexpected fetch ' + String(url));
  };
  const rejected = await resolveUrlWithId({
    musicInfo: { id: '3005', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: 'flac', mode: 'lossless', notice: { silent: true }, suppressFailureNotice: true,
    deadline: Date.now() + 15000,
  });
  assert.equal(rejected, null, '固定无损档不得接受低档音频');
  assert.ok(globalThis.__lxAttempts['待检查源B'] >= 1, 'pending 源 B 应被固定档兜底尝试');
  assert.match(warnings(), /固定档位路由表未完成：1 个源尚未检查完成，按顺序兜底尝试（仍校验实际档位）/);
  assert.match(warnings(), /待检查源B.*可播但未达|可播但未达.*无损/s);

  // 场景 2：B 返回达标无损 → 固定档 pending 兜底可命中
  resetState();
  await importScript('已测源A', makeSource('已测源A', { reject: true }));
  await importScript('待检查源B', makeSource('待检查源B', { url: 'https://cdn.example.test/pending-good.flac' }));
  writeHealth({
    '已测源A': { status: 'healthy', enabled: true, routes: { tx: { qualities: { flac: okCell('flac') } } } },
  }, {
    ...emptyRouteTable(),
    tx: { '128k': [], '320k': [], flac: [routeRow('已测源A', 'flac')] },
  });
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/pending-good.flac') return audioResponse(url, { sampleRate: 44100, bitsPerSample: 16 });
    throw new Error('unexpected fetch ' + String(url));
  };
  const accepted = await resolveUrlWithId({
    musicInfo: { id: '3006', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: 'flac', mode: 'lossless', notice: { silent: true },
    deadline: Date.now() + 15000,
  });
  assert.ok(accepted, '固定档 pending 源返回达标无损应命中');
  assert.equal(accepted.from, '待检查源B');
  assert.match(warnings(), /固定档位路由表未完成：1 个源尚未检查完成，按顺序兜底尝试（仍校验实际档位）/);
});

test('失败通知不递归：非 silent/liveContext 仅通知一次，suppressed 与 silent 不通知', async () => {
  const resolveFailing = async (extra = {}) => {
    resetState();
    await importScript('失败源', makeSource('失败源', { reject: true }));
    writeHealth({}, emptyRouteTable());
    fetchImpl = async (url) => { throw new Error('unexpected fetch ' + String(url)); };
    return await resolveUrlWithId({
      musicInfo: { id: '4001', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
      source: 'tx', quality: '320k', mode: 'auto_best',
      notice: { trackId: 'tx:1001' },
      deadline: Date.now() + 10000,
      ...extra,
    });
  };

  // suppressFailureNotice=false 且 liveContext=true：不得栈溢出/无限递归，且只 toast 一次
  const hit = await resolveFailing();
  assert.equal(hit, null);
  assert.equal(toasts.length, 1, '失败通知只应触发一次 toast');
  assert.match(toasts[0], /无可用音源/);

  // suppressFailureNotice=true：不通知
  const suppressedHit = await resolveFailing({ suppressFailureNotice: true });
  assert.equal(suppressedHit, null);
  assert.equal(toasts.length, 0, 'suppressFailureNotice=true 不通知');

  // notice.silent=true：不通知
  resetState();
  await importScript('失败源', makeSource('失败源', { reject: true }));
  writeHealth({}, emptyRouteTable());
  fetchImpl = async (url) => { throw new Error('unexpected fetch ' + String(url)); };
  const silentHit = await resolveUrlWithId({
    musicInfo: { id: '4002', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: '320k', mode: 'auto_best',
    notice: { trackId: 'tx:1001', silent: true },
    deadline: Date.now() + 10000,
  });
  assert.equal(silentHit, null);
  assert.equal(toasts.length, 0, 'silent 通知不触发 toast');
});
