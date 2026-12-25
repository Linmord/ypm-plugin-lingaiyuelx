// 预取 vs 现场播放重试：mock host.current / provider HTTP / 洛雪源，不访问外网。
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
const settings = { officialBridge: 'auto', quality: 'high', noticeMode: 'every', fallback: 'true', sourceMode: 'auto', sourceName: '' };
const toasts = [];
let currentTrack = 'netease:1001';
let neteaseStreamCalls = 0;
let sourceHits = 0;
let officialPlan = [];
let sourcePlan = [];
let fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };

function encJson(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { getSetCookie: () => [], forEach: () => {} },
  };
}
function mapResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => body };
}
function makeFlacBytes() {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const sampleRate = 44100, channels = 2, bits = 16, total = sampleRate * 300;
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
  const bytes = makeFlacBytes();
  return {
    ok: true, status: 200, url: String(url),
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/flac';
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

// 预置一个已保存但无凭据的 QQ 账号：auto 官方桥在网易于本平台失败后提前返回，测试只用网易官方接口
files.set('credentials.json', JSON.stringify({ 'p:core:accounts:qq': [{ id: 'qq-saved', updatedAt: Date.now() }] }));

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-stream-retry',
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
  player: { current: async () => ({ track: { id: currentTrack } }) },
  ui: { toast: (message) => { toasts.push(String(message)); } },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => fetchImpl(...args);
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('127.0.0.1:47800')) return { ok: true, status: 200, json: async () => ({}), text: async () => '{}', headers: { getSetCookie: () => [] } };
  return fetchImpl(u, init);
};
const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const { stream } = await import('../index.js');
const { importScript, clearScripts, setSourceBackendPolicy, listSourceBackends } = await import('../shared/luoxue.js');

function lit(text) { return `_d("${Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(',')}")`; }
function makeSource(name, urls, platform = 'wy') {
  const list = urls.map((u) => lit(u)).join(', ');
  return `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _urls = [${list}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      var idx = 0;
      var next = function (lastErr) {
        if (idx >= _urls.length) { reject(lastErr || new Error('all backends failed')); return; }
        var target = _urls[idx++];
        _lx[${lit('request')}](target, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
          if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
            var parsed = null;
            try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
            if (parsed && parsed.url) { resolve(parsed.url); return; }
          }
          next(err || new Error('backend ' + (resp && resp.statusCode)));
        });
      };
      next(null);
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
}

function resetState() {
  clearScripts();
  neteaseStreamCalls = 0;
  sourceHits = 0;
  officialPlan = [];
  sourcePlan = [];
  toasts.length = 0;
  settings.officialBridge = 'auto';
  settings.sourceMode = 'auto';
  settings.sourceName = '';
  settings.quality = 'high';
  currentTrack = 'netease:1001';
}

function installFetch() {
  fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/eapi/song/enhance/player/url')) {
      neteaseStreamCalls++;
      const step = officialPlan.length ? officialPlan.shift() : 'unavailable';
      if (step === 'signIn') return encJson(401, { code: 401 });
      const data = step === 'success'
        ? [{ url: 'https://cdn.example.test/official.flac', type: 'flac', level: 'exhigh', br: 320000 }]
        : [{}];
      return encJson(200, { code: 200, data });
    }
    if (u.includes('/eapi/v3/song/detail')) {
      return encJson(200, { code: 200, songs: [{ name: '测试歌', ar: [{ name: '测试歌手' }], dt: 180000 }] });
    }
    if (u === 'https://api.stream-retry.test/music/url') {
      sourceHits++;
      const step = sourcePlan.length ? sourcePlan.shift() : 'fail';
      if (step === 'success') return mapResponse(200, JSON.stringify({ url: 'https://cdn.example.test/source.flac' }));
      return mapResponse(500, 'source fail');
    }
    if (u === 'https://cdn.example.test/source.flac' || u === 'https://cdn.example.test/official.flac') {
      return audioResponse(u);
    }
    throw new Error('unexpected fetch ' + u);
  };
}

test('预取失败不 toast、不重试、不污染官方失败缓存；到点 live 成功不出现错误提示', async () => {
  resetState();
  installFetch();
  currentTrack = 'netease:other'; // 请求曲不是当前播放曲 -> 预取
  officialPlan = ['unavailable'];
  await assert.rejects(stream({ id: 'netease:1001', quality: 'high' }), (err) => err && err.code === 'unavailable');
  assert.equal(neteaseStreamCalls, 1, '预取请求不进行 live 重试');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 0, '预取失败不得弹出错误提示');

  currentTrack = 'netease:1001'; // 到点真正播放
  officialPlan = ['success'];
  const started = Date.now();
  const hit = await stream({ id: 'netease:1001', quality: 'high' });
  assert.equal(hit.url, 'https://cdn.example.test/official.flac');
  assert.equal(neteaseStreamCalls, 2, 'live 首次即成功（若被预取失败缓存污染需走重试会多一次/延迟）');
  assert.ok(Date.now() - started < 380, 'live 成功不应等待重试退避');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 0, '成功播放无错误 toast');
});

test('live 自动官方模式：第一次失败第二次成功会重试一次并绕过 officialAccountFailures；两次失败只 toast 一次', async () => {
  resetState();
  installFetch();
  currentTrack = 'netease:1001';
  officialPlan = ['unavailable', 'success'];
  const started = Date.now();
  const hit = await stream({ id: 'netease:1001', quality: 'high' });
  assert.equal(hit.url, 'https://cdn.example.test/official.flac');
  assert.equal(neteaseStreamCalls, 2, '第一次失败后重试一次成功');
  assert.ok(Date.now() - started >= 350, '重试应有短暂退避');
  assert.ok(Date.now() - started < 2500);
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 0, '重试成功前/成功后都不应弹错误 toast');

  resetState();
  installFetch();
  currentTrack = 'netease:1001';
  officialPlan = ['unavailable', 'unavailable'];
  await assert.rejects(stream({ id: 'netease:1001', quality: 'high' }), (err) => err && err.code === 'unavailable');
  assert.equal(neteaseStreamCalls, 2, '两次都失败只额外重试一次，不递归');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 1, '最终失败只 toast 一次');
});

test('live 指定音源：第一次失败第二次成功（重跑指定源、无错误 toast）；两次失败只报错一次；signIn/unsupported 不重试', async () => {
  resetState();
  installFetch();
  settings.officialBridge = 'off';
  settings.sourceMode = 'manual';
  settings.sourceName = '指定重试源';
  currentTrack = 'netease:1001';
  await importScript('指定重试源', makeSource('指定重试源', ['https://api.stream-retry.test/music/url']));
  sourcePlan = ['fail', 'success'];
  const hit = await stream({ id: 'netease:1001', quality: 'high' });
  assert.equal(hit.url, 'https://cdn.example.test/source.flac');
  assert.equal(sourceHits, 2, 'live 指定源首次失败后重跑一次指定源解析');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 0);

  resetState();
  installFetch();
  settings.officialBridge = 'off';
  settings.sourceMode = 'manual';
  settings.sourceName = '指定重试源';
  currentTrack = 'netease:1001';
  await importScript('指定重试源', makeSource('指定重试源', ['https://api.stream-retry.test/music/url']));
  sourcePlan = ['fail', 'fail'];
  await assert.rejects(stream({ id: 'netease:1001', quality: 'high' }));
  assert.equal(sourceHits, 2, '两次失败只重试一次，不递归');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 1, '最终失败仅一次错误 toast');

  resetState();
  installFetch();
  currentTrack = 'netease:1001';
  officialPlan = ['signIn', 'success'];
  await assert.rejects(stream({ id: 'netease:1001', quality: 'high' }), (err) => err && err.code === 'signIn');
  assert.equal(neteaseStreamCalls, 1, 'signIn 确定性错误不重试');
  assert.equal(toasts.filter((m) => /无可用音源/.test(m)).length, 1, '非重试错误立即提示一次');
});

test('live 重试不绕过用户手动 enabled=false 后端；预取失败不升级/污染后端统计', async () => {
  resetState();
  installFetch();
  settings.officialBridge = 'off';
  settings.sourceMode = 'manual';
  settings.sourceName = '禁用不重试源';
  currentTrack = 'netease:1001';
  const url = 'https://api.stream-retry.test/music/url';
  await importScript('禁用不重试源', makeSource('禁用不重试源', [url]));
  const key = 'api.stream-retry.test/music/url';
  setSourceBackendPolicy('禁用不重试源', key, { enabled: false });
  sourcePlan = ['success', 'success'];
  sourceHits = 0;
  await assert.rejects(stream({ id: 'netease:1001', quality: 'high' }));
  assert.equal(sourceHits, 0, 'live 重试也不得放行用户手动禁用后端');
  assert.equal(listSourceBackends('禁用不重试源').backends.find((b) => b.key === key).enabled, false);

  // 预取失败不累计 fail/route.fail/autoSkip：用双后端源，坏后端预取连续失败 3 次仍零失败统计
  resetState();
  installFetch();
  settings.officialBridge = 'off';
  settings.sourceMode = 'manual';
  settings.sourceName = '预取统计源';
  currentTrack = 'netease:1001';
  const bad = 'https://api.stream-retry.test/music/url';
  const goodKey = 'api.good-pre.test/music/url';
  fetchImpl = async (u) => {
    const target = String(u);
    if (target.includes('/eapi/song/enhance/player/url')) return encJson(200, { code: 200, data: [{}] });
    if (target.includes('/eapi/v3/song/detail')) return encJson(200, { code: 200, songs: [{ name: '测试歌', ar: [{ name: '测试歌手' }], dt: 180000 }] });
    if (target === bad) return mapResponse(500, 'prefetch bad');
    if (target === 'https://api.good-pre.test/music/url') return mapResponse(200, JSON.stringify({ url: 'https://cdn.example.test/source.flac' }));
    if (target === 'https://cdn.example.test/source.flac') return audioResponse(target);
    throw new Error('unexpected ' + target);
  };
  await importScript('预取统计源', makeSource('预取统计源', [bad, 'https://api.good-pre.test/music/url']));
  const loaded = await import('../shared/luoxue.js').then((m) => m.getLoadedSources());
  const entry = loaded.find((e) => e.name === '预取统计源');
  // 当前曲不是请求曲 -> live=false/prefetch；三次预取请求都会走 bad 500 再 good 成功
  currentTrack = 'netease:9999';
  for (let i = 0; i < 3; i++) {
    const hit = await entry.request('wy', '320k', { songmid: 'p' + i }, { live: false, prefetch: true });
    assert.equal(hit.url, 'https://cdn.example.test/source.flac');
  }
  const badKey = 'api.stream-retry.test/music/url';
  const badInfo = listSourceBackends('预取统计源').backends.find((b) => b.key === badKey);
  assert.equal(badInfo.fail, 0, '预取失败不累计 fail');
  assert.equal(badInfo.autoSkipped, 0, '预取失败不触发 autoSkip');
  assert.equal(badInfo.consecutiveFailures, 0);
  assert.equal(badInfo.routes && badInfo.routes.wy && badInfo.routes.wy['320k'] ? badInfo.routes.wy['320k'].fail : 0, 0, '预取失败不计路由 fail');
  // live 请求仍会真实尝试 bad；失败一次后才开始统计/autoSkip
  currentTrack = 'netease:1001';
  const liveHit = await entry.request('wy', '320k', { songmid: 'live1' });
  assert.equal(liveHit.url, 'https://cdn.example.test/source.flac');
  const badAfter = listSourceBackends('预取统计源').backends.find((b) => b.key === badKey);
  assert.equal(badAfter.fail, 1, 'live 失败才累计 fail');
  assert.equal(badAfter.routes.wy['320k'].fail, 1);
});
