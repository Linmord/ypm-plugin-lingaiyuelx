// 同曲同档 in-flight 去重 + 失败响应摘要日志测试。
// 全程本地 mock host / fetch，不访问外网。
// 运行：node --test tests/lx-dedupe-fail-summary.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceManager } from '../console/sources.mjs';
import { formatFailureTraceSummary, redactSensitiveText, summarizeResponseSnippet } from '../shared/lx-backends.js';

const storage = new Map();
const files = new Map();
const settings = {
  sourceMode: 'manual',
  sourceName: '去重测试源',
  quality: 'auto_best',
  noticeMode: 'off',
};
const GOOD_URL = 'https://ws.stream.qqmusic.qq.com/AI00002daKUr0jN5b4.flac?guid=dedupe-test';
let audioSpec = { sampleRate: 44100, bitsPerSample: 16 };
let fetchImpl = async (url) => { throw new Error('未预期的 fetch：' + String(url)); };
let currentTrackId = '';
let toastMessages = [];
let warnLines = [];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-dedupe-fail-summary',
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
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: (text) => { toastMessages.push(String(text)); } },
  player: {
    current: async () => (currentTrackId ? { track: { id: currentTrackId } } : null),
  },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => fetchImpl(...args);
globalThis.__dedupeCalls = [];

const originalWarn = console.warn;
console.warn = (...args) => { warnLines.push(args.map((item) => String(item)).join(' ')); };

const {
  clearScripts, importScript, getLoadedSources, resolveUrlWithId,
} = await import('../shared/luoxue.js');

test.after(() => { console.warn = originalWarn; });

function makeFlacBytes(sampleRate, bits) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0); // fLaC
  bytes[4] = 0x80;
  bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const channels = 2;
  const total = sampleRate * 200;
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

function audioResponse(url) {
  const bytes = makeFlacBytes(audioSpec.sampleRate, audioSpec.bitsPerSample);
  return {
    ok: true,
    status: 200,
    url: String(url),
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'content-type') return 'audio/flac';
        if (key === 'content-length') return String(60 * 1024 * 1024);
        return '';
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

function textResponse(status, body, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      forEach(cb) { cb(contentType, 'content-type'); },
      get(name) { return String(name || '').toLowerCase() === 'content-type' ? contentType : ''; },
    },
    async text() { return body; },
  };
}

function resetState({ sourceName = '去重测试源', noticeMode = 'off' } = {}) {
  try { clearScripts(); } catch (_) { /* 清理失败不影响后续用例 */ }
  storage.clear();
  files.clear();
  globalThis.__dedupeCalls = [];
  globalThis.__dedupeMode = 'ok';
  settings.sourceMode = 'manual';
  settings.sourceName = sourceName;
  settings.quality = 'auto_best';
  settings.noticeMode = noticeMode;
  audioSpec = { sampleRate: 44100, bitsPerSample: 16 };
  fetchImpl = async (url) => {
    if (String(url) === GOOD_URL || String(url).includes('cdn.example.test/')) return audioResponse(url);
    throw new Error('未预期的 fetch：' + String(url));
  };
  currentTrackId = '';
  toastMessages = [];
  warnLines = [];
}

/** 计数/延迟/可切换失败的测试源：支持四档，成功时返回 GOOD_URL。 */
function makeCountingSource({ name = '去重测试源', delayMs = 0, failMessage = 'race: all 3 failed', qualities = ['128k', '320k', 'flac', 'flac24bit'] } = {}) {
  return `/* @name ${name} */
(function () {
  var _lx = globalThis.lx;
  var _qualities = ${JSON.stringify(qualities)};
  _lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    var info = (payload && payload.info) || {};
    var mi = info.musicInfo || {};
    globalThis.__dedupeCalls.push({
      type: info.type,
      id: String(mi.songmid || mi.id || ''),
      source: payload.source,
    });
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        if (globalThis.__dedupeMode === 'fail') {
          reject(new Error(${JSON.stringify(failMessage)}));
          return;
        }
        resolve(${JSON.stringify(GOOD_URL)});
      }, ${Number(delayMs) || 0});
    });
  });
  var _sources = {};
  _sources.tx = { name: 'tx', qualitys: _qualities };
  _lx.send('inited', { status: true, sources: _sources });
})();
`;
}

/** 用 lx.request 逐个尝试后端并全部失败的源（用于验证失败摘要日志）。 */
function makeBackendFailureSource({ name, urls, failMessage = 'race: all 3 failed' }) {
  return `/* @name ${name} */
(function () {
  var _lx = globalThis.lx;
  var _urls = ${JSON.stringify(urls)};
  _lx.on('request', function (payload) {
    if (payload.action !== 'musicUrl') return Promise.reject(new Error('unsupported'));
    globalThis.__dedupeCalls.push({ type: payload.info && payload.info.type });
    return new Promise(function (resolve, reject) {
      var left = _urls.length;
      var failures = [];
      _urls.forEach(function (target) {
        _lx.request(target, { method: 'GET', timeout: 1500 }, function (err, resp, body) {
          if (err) failures.push(String(err && err.message || err));
          else if (!resp || resp.statusCode < 200 || resp.statusCode >= 300) failures.push('HTTP ' + (resp && resp.statusCode));
          else {
            var parsed = null;
            try { parsed = JSON.parse(body || ''); } catch (_) {}
            if (!parsed || !parsed.url) failures.push('no-url code=' + (parsed && parsed.code));
          }
          left -= 1;
          if (left === 0) reject(new Error(${JSON.stringify(failMessage)} + (failures.length ? ': ' + failures.join('; ') : '')));
        });
      });
    });
  });
  var _sources = {};
  _sources.tx = { name: 'tx', qualitys: ['flac24bit'] };
  _lx.send('inited', { status: true, sources: _sources });
})();
`;
}

const musicInfo = {
  id: '00375L600p9sxv',
  songmid: '00375L600p9sxv',
  name: '像我这样的人 (Live)',
  singer: '毛不易',
  source: 'tx',
  duration: 200,
};

function resolveFor(info = musicInfo, extra = {}) {
  return resolveUrlWithId({
    musicInfo: { ...musicInfo, ...info },
    source: 'tx',
    quality: 'flac',
    mode: 'lossless',
    suppressFailureNotice: true,
    ...extra,
  });
}

test('并发同曲同档只调用一次 handler，两个等待者拿到同一结果', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 70 }));
  const [a, b] = await Promise.all([
    resolveFor(),
    resolveFor(),
  ]);
  assert.equal(globalThis.__dedupeCalls.length, 1, '同一首同档并发请求只应进一次脚本 handler');
  assert.ok(a && b);
  assert.equal(a.url, GOOD_URL);
  assert.equal(b.url, GOOD_URL);
  assert.deepEqual(a, b, '共享请求的两个调用者应拿到一致结果');
});

test('同曲同档跨预取与现场播放共享一次请求，命中提示只发一次', async () => {
  resetState({ noticeMode: 'every' });
  const trackId = 'tx:00375L600p9sxv';
  currentTrackId = trackId;
  await importScript('去重测试源', makeCountingSource({ delayMs: 70 }));
  const notice = { trackId };
  const [prefetch, live] = await Promise.all([
    resolveFor(musicInfo, { notice, live: false }),
    resolveFor(musicInfo, { notice, live: true }),
  ]);
  assert.equal(globalThis.__dedupeCalls.length, 1);
  assert.equal(prefetch.url, GOOD_URL);
  assert.equal(live.url, GOOD_URL);
  assert.equal(toastMessages.length, 1, '两个等待者不能重复弹命中提示');
  assert.match(toastMessages[0], /来自/);
});

test('不同歌曲、不同质量档位、不同模式不会合并', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 50 }));

  const [a, b] = await Promise.all([
    resolveFor({ id: 'song-A', songmid: 'song-A' }),
    resolveFor({ id: 'song-B', songmid: 'song-B' }),
  ]);
  assert.equal(globalThis.__dedupeCalls.length, 2, '不同歌曲不应共享请求');
  assert.ok(a && b);

  globalThis.__dedupeCalls = [];
  await Promise.all([
    resolveFor(musicInfo, { quality: 'flac', mode: 'lossless' }),
    resolveFor(musicInfo, { quality: '320k', mode: 'high' }),
  ]);
  assert.equal(globalThis.__dedupeCalls.length, 2, '不同质量/模式不应共享请求');

  globalThis.__dedupeCalls = [];
  await Promise.all([
    resolveFor(musicInfo, { quality: '320k', mode: 'high' }),
    resolveFor(musicInfo, { quality: '320k', mode: 'standard' }),
  ]);
  assert.equal(globalThis.__dedupeCalls.length, 2, '不同模式即使请求质量相同也不应合并');
  assert.deepEqual(
    globalThis.__dedupeCalls.map((item) => item.type).sort(),
    ['128k', '320k'],
  );
});

test('共享请求失败后立即清理 map，后续调用会重新尝试并成功', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 40, qualities: ['flac'] }));
  globalThis.__dedupeMode = 'fail';
  const [a, b] = await Promise.all([resolveFor(), resolveFor()]);
  assert.equal(a, null);
  assert.equal(b, null);
  assert.equal(globalThis.__dedupeCalls.length, 1, '失败的两个并发等待者共享一次尝试');

  globalThis.__dedupeMode = 'ok';
  const retry = await resolveFor();
  assert.ok(retry, '失败不应被永久缓存，后续调用必须重新尝试');
  assert.equal(retry.url, GOOD_URL);
  assert.equal(globalThis.__dedupeCalls.length, 2, '清理后重试应再次调用 handler');
});

test('一个等待者超时只结束自己的等待，不影响其他等待者共享的底层请求', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 90 }));
  const now = Date.now();
  const leader = resolveFor(musicInfo, { deadline: now + 2000 });
  const impatient = resolveFor(musicInfo, { deadline: now + 25 });
  const started = Date.now();
  const impatientResult = await impatient;
  const impatientElapsed = Date.now() - started;
  assert.equal(impatientResult, null, '超时等待者应返回 null');
  assert.ok(impatientElapsed < 70, '超时等待者不应被底层 90ms 请求拖住，实际 ' + impatientElapsed + 'ms');

  const leaderResult = await leader;
  assert.ok(leaderResult, '底层请求仍应完成并交给未超时的等待者');
  assert.equal(leaderResult.url, GOOD_URL);
  assert.equal(globalThis.__dedupeCalls.length, 1, '等待者超时不能取消共享请求或触发重复调用');
});

test('首个等待者 deadline 很短时，不会取消共享底层请求；后续等待者仍能成功', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 90 }));
  const now = Date.now();
  const impatient = resolveFor(musicInfo, { deadline: now + 25 });
  const patient = resolveFor(musicInfo, { deadline: now + 2000 });
  const impatientResult = await impatient;
  assert.equal(impatientResult, null, '短 deadline 的等待者应按时返回 null');
  const patientResult = await patient;
  assert.ok(patientResult, '共享请求不应被首个等待者的短 deadline 取消');
  assert.equal(patientResult.url, GOOD_URL);
  assert.equal(globalThis.__dedupeCalls.length, 1, '共享请求应只调用一次 handler');
});

test('共享失败提示只发一次，预取先到时现场播放等待者仍能收到失败提示', async () => {
  resetState({ noticeMode: 'every' });
  const trackId = 'tx:00375L600p9sxv';
  currentTrackId = trackId;
  await importScript('去重测试源', makeCountingSource({ delayMs: 50, qualities: ['flac'] }));
  globalThis.__dedupeMode = 'fail';
  const notice = { trackId };
  const [prefetch, live] = await Promise.all([
    resolveFor(musicInfo, { notice, live: false, suppressFailureNotice: false }),
    resolveFor(musicInfo, { notice, live: true, suppressFailureNotice: false }),
  ]);
  assert.equal(prefetch, null);
  assert.equal(live, null);
  assert.equal(globalThis.__dedupeCalls.length, 1);
  const failureToasts = toastMessages.filter((text) => text.includes('无可用音源'));
  assert.equal(failureToasts.length, 1, '失败提示应只发一次且不丢失');
  assert.match(failureToasts[0], /race: all 3 failed/);
});

test('失败摘要日志包含 backend key/HTTP 状态/原因，敏感 query 打码且超长响应截断', async () => {
  resetState({ sourceName: '失败摘要源' });
  const warnings = [];
  console.warn = (...args) => { const line = args.map((item) => String(item)).join(' '); warnings.push(line); warnLines.push(line); };
  const secrets = [
    'SECRET_VKEY_BODY_123456',
    'SECRET_GUID_LINK_123456',
    'SECRET_TOKEN_REQ_123456',
    'SECRET_SIGN_REQ_123456',
    'SECRET_AA_LINK_123456',
    'SECRET_COOKIE_123456',
  ];
  const urls = [
    'https://api.vkeys.cn/music/tencent/song/link?mid=00375L600p9sxv&quality=14',
    'https://a.aa.cab/qq.music?token=SECRET_TOKEN_REQ_123456&sign=SECRET_SIGN_REQ_123456',
    'https://musicserver.haitangw.cc/v1/music/resolve-url?key=SECRET_TOKEN_REQ_123456',
  ];
  fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes('api.vkeys.cn')) {
      return textResponse(200, JSON.stringify({
        code: 110001,
        message: 'cookie异常：账号被风控无法获取',
        data: {
          vkey: 'SECRET_VKEY_BODY_123456',
          url: 'https://cdn.example.test/x.flac?vkey=SECRET_VKEY_BODY_123456&guid=SECRET_GUID_LINK_123456',
        },
      }));
    }
    if (text.includes('a.aa.cab')) {
      return textResponse(200, JSON.stringify({
        code: 0,
        message: 'missing playable url',
        url: 'https://cdn.example.test/y.flac?vkey=SECRET_AA_LINK_123456&cookie=SECRET_COOKIE_123456',
      }));
    }
    if (text.includes('musicserver.haitangw.cc')) {
      return textResponse(500, '<html><body>' + 'x'.repeat(1200) + ' cookie=SECRET_COOKIE_123456 tail</body></html>', 'text/html');
    }
    throw new Error('未预期的 fetch：' + text);
  };
  await importScript('失败摘要源', makeBackendFailureSource({ name: '失败摘要源', urls }));
  try {
    const hit = await resolveUrlWithId({
      musicInfo: { ...musicInfo },
      source: 'tx',
      quality: 'flac24bit',
      mode: 'lossless',
      suppressFailureNotice: true,
    });
    assert.equal(hit, null);
  } finally {
    console.warn = (...args) => { warnLines.push(args.map((item) => String(item)).join(' ')); };
  }

  assert.equal(globalThis.__dedupeCalls.length, 1, 'flac24bit 单档只调用一次脚本 handler');
  const summaryLines = warnings.filter((line) => line.includes('[luoxue] 后端失败摘要'));
  assert.equal(summaryLines.length, 1, '一次失败尝试应输出一行紧凑失败摘要');
  const summaryLine = summaryLines[0];
  assert.ok(summaryLine.length <= 700, '含前缀后的摘要行仍应有界，实际 ' + summaryLine.length);
  assert.match(summaryLine, /api\.vkeys\.cn\/music\/tencent\/song\/link/);
  assert.match(summaryLine, /a\.aa\.cab\/qq\.music/);
  assert.match(summaryLine, /musicserver\.haitangw\.cc\/v1\/music\/resolve-url/);
  assert.match(summaryLine, /HTTP200|200/);
  assert.match(summaryLine, /HTTP500|500/);
  assert.match(summaryLine, /110001|风控/);
  assert.match(summaryLine, /missing playable url/);
  assert.ok(!summaryLine.includes('x'.repeat(400)), '超长响应体必须截断，不能灌入整段 HTML');

  const allLogs = warnings.join('\n');
  for (const secret of secrets) {
    assert.ok(!allLogs.includes(secret), '日志中不应出现敏感值：' + secret);
  }
});

test('失败摘要 helper：敏感 query/字段打码、JSON 保留排障字段、最多列 8 个尝试并标注溢出', () => {
  const redacted = redactSensitiveText(
    'https://a.test/x?mid=1&vkey=SECRET&guid=G2&token=T&sign=S&cookie=C&key=K and {"code":110001,"message":"风控","cookie":"ck=1; sid=SECRET; x=2","token":"T2"}',
  );
  for (const secret of ['SECRET', 'G2', 'T', 'S', 'C', 'K', 'ck=1', 'T2']) {
    assert.ok(!redacted.includes(secret), '脱敏失败，仍出现：' + secret + ' in ' + redacted);
  }
  assert.match(redacted, /code.*110001/);
  assert.match(redacted, /message.*风控/);

  const snippet = summarizeResponseSnippet(JSON.stringify({
    code: 110001,
    message: 'cookie异常：账号被风控无法获取',
    url: 'https://cdn.test/a.flac?vkey=SECRET',
    pad: 'z'.repeat(300),
  }), 200);
  assert.match(snippet, /110001/);
  assert.match(snippet, /风控/);
  assert.ok(!snippet.includes('SECRET'));
  assert.ok(snippet.length <= 200);

  const attempts = Array.from({ length: 11 }, (_, index) => ({
    backendKey: 'backend.example.test/path/' + index,
    method: 'GET',
    status: 'failed',
    label: '失败',
    statusCode: 500,
    durationMs: 12,
    error: 'boom',
    responsePreview: 'secret vkey=SECRET_' + index + ' ' + 'y'.repeat(400),
  }));
  const summary = formatFailureTraceSummary(attempts, { maxAttempts: 8, maxChars: 600 });
  assert.ok(summary.length <= 600, '紧凑摘要单行不得超过 600 字符，实际 ' + summary.length);
  assert.match(summary, /backend\.example\.test\/path\/0/);
  assert.match(summary, /backend\.example\.test\/path\/7/);
  assert.ok(!summary.includes('path/8'), '最多只列前 8 个尝试');
  assert.match(summary, /…\+3/);
  assert.ok(!summary.includes('SECRET_'));
  assert.ok(!summary.includes('y'.repeat(100)));
});

test('成功路径不输出额外失败摘要噪声', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 0 }));
  const hit = await resolveFor();
  assert.ok(hit);
  assert.equal(hit.url, GOOD_URL);
  assert.ok(!warnLines.some((line) => line.includes('后端失败摘要')), '成功取址不应输出失败摘要日志');
});

test('评测检查路径仍可加载脚本（未回归现有 console/sources 接口）', async () => {
  resetState();
  await importScript('去重测试源', makeCountingSource({ delayMs: 0 }));
  const [entry] = (await getLoadedSources()).filter((item) => item.name === '去重测试源');
  assert.ok(entry);
  const manager = createSourceManager({
    getApi: async () => ({ listSources: () => [entry], listSourceBackends: () => [] }),
    files: { readText: () => '', write: () => {} },
    log: () => {},
    getSettings: () => ({}),
  });
  const cell = await manager.testCapability(entry, 'tx', 'flac', [{
    title: musicInfo.name,
    info: { ...musicInfo, title: musicInfo.name, artist: musicInfo.singer, interval: 200 },
  }], true);
  assert.equal(cell.ok, true);
  assert.equal(cell.pickedQuality, 'flac');
});
