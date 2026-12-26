// 深因排查修复回归：LX Mobile 1.9.4 请求头/表单对齐 + 失败摘要优先展示真实业务错误。
// 全程本地 mock，不访问外网。
// 运行：node --test tests/lx-deep-cause-mitigation.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatFailureTraceSummary } from '../shared/lx-backends.js';

const storage = new Map();
const files = new Map();
const settings = {
  sourceMode: 'manual',
  sourceName: '宿主对齐测试',
  quality: 'high',
  noticeMode: 'off',
};
const captured = [];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-deep-cause',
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
  ui: { toast: () => {} },
  player: { current: async () => null },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonResponse(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    headers: {
      forEach(cb) { cb('application/json', 'content-type'); },
      get(name) { return String(name || '').toLowerCase() === 'content-type' ? 'application/json' : ''; },
    },
    async text() { return text; },
  };
}

function makeFlacBytes(sampleRate = 44100, bits = 24) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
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
  const bytes = makeFlacBytes();
  return {
    ok: true,
    status: 206,
    url: String(url),
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'content-type') return 'audio/flac';
        if (key === 'content-range') return 'bytes 0-63/' + (60 * 1024 * 1024);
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

globalThis.fetch = async (url, init = {}) => {
  const text = String(url);
  if (text.includes('ws.stream.qqmusic.qq.com')) return audioResponse(text);
  captured.push({
    url: text,
    method: init.method || 'GET',
    headers: { ...(init.headers || {}) },
    body: init.body,
  });
  return jsonResponse({ code: 0, url: 'https://ws.stream.qqmusic.qq.com/test.flac' });
};

const originalWarn = console.warn;
console.warn = () => {};

const { clearScripts, importScript, resolveUrlWithId } = await import('../shared/luoxue.js');
test.after(() => { console.warn = originalWarn; });

const sourceScript = `/* @name 宿主对齐测试 */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    return new Promise(function (resolve, reject) {
      lx.request('https://api.example.test/plain', { method: 'GET', timeout: 1000 }, function (err) {
        if (err) return reject(err);
        lx.request('https://api.example.test/custom', {
          method: 'GET', timeout: 1000,
          headers: { 'user-agent': 'Custom UA', Accept: 'text/plain' },
        }, function (err2) {
          if (err2) return reject(err2);
          lx.request('https://api.example.test/form', {
            method: 'POST', timeout: 1000,
            headers: { Referer: 'https://y.qq.com/' },
            form: { a: '1', b: 'x y' },
          }, function (err3) {
            if (err3) return reject(err3);
            resolve('https://ws.stream.qqmusic.qq.com/test.flac');
          });
        });
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();
`;

test('LX Mobile host 对齐：默认 Accept/UA，脚本 header 优先，form 编码并补 Content-Type', async () => {
  try { clearScripts(); } catch (_) {}
  storage.clear();
  files.clear();
  captured.length = 0;
  settings.sourceName = '宿主对齐测试';
  await importScript('宿主对齐测试', sourceScript);
  const url = await resolveUrlWithId({
    musicInfo: { id: 'test', songmid: 'test', name: 'test', singer: 'test', source: 'tx', duration: 180 },
    source: 'tx',
    quality: 'flac',
    mode: 'lossless',
    suppressFailureNotice: true,
  });
  assert.ok(url, '测试源应返回可播地址');
  assert.equal(typeof url === 'string' ? url : url.url, 'https://ws.stream.qqmusic.qq.com/test.flac');
  assert.equal(captured.length, 3);

  const plain = captured.find((item) => item.url === 'https://api.example.test/plain');
  assert.equal(plain.headers.Accept, 'application/json');
  assert.equal(plain.headers['User-Agent'], 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36');

  const custom = captured.find((item) => item.url === 'https://api.example.test/custom');
  assert.equal(custom.headers.Accept, 'text/plain');
  assert.equal(custom.headers['user-agent'], 'Custom UA');
  assert.ok(!Object.prototype.hasOwnProperty.call(custom.headers, 'User-Agent'), '脚本已提供 UA 时不应再重复注入默认 UA');

  const form = captured.find((item) => item.url === 'https://api.example.test/form');
  assert.equal(form.method, 'POST');
  assert.equal(form.body, 'a=1&b=x%20y');
  assert.equal(form.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(form.headers.Referer, 'https://y.qq.com/');
  assert.equal(form.headers.Accept, 'application/json');
  assert.equal(form.headers['User-Agent'], 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36');
});

test('失败摘要优先展示真实失败并把 HTTP200 业务错误压成 biz=code:message', () => {
  const attempts = [
    {
      backendKey: 'api.vkeys.cn/music/tencent/song/link', method: 'GET', status: 'no-result',
      label: '无结果/未采用', statusCode: 200, durationMs: 92,
      responsePreview: '{"code":110001,"message":"cookie异常：账号被风控无法获取","data":null}',
    },
    {
      backendKey: '103.79.184.97/api/music/url', method: 'GET', status: 'no-result',
      label: '无结果/未采用', statusCode: 200, durationMs: 81,
      responsePreview: '{"actualQuality":"flac","code":200,"data":{"url":"http://103.79.184.97/api/music/decrypt?token=SECRET"}}',
    },
    {
      backendKey: 'api.vkeys.cn/v2/music/tencent/geturl', method: 'GET', status: 'no-result',
      label: '无结果/未采用', statusCode: 200, durationMs: 120,
      responsePreview: '{"code":503,"message":"系统运行错误！"}',
    },
    {
      backendKey: '103.79.184.97/api/music/decrypt', method: 'GET', status: 'failed',
      label: '失败', statusCode: 502, durationMs: 40, error: '',
    },
    {
      backendKey: 'musicserver.haitangw.cc/v1/music/resolve-url', method: 'POST', status: 'no-result',
      label: '无结果/未采用', statusCode: 200, durationMs: 66,
      responsePreview: '{"code":"APP_UPGRADE_REQUIRED","reasonCode":"AUTH_CREDENTIALS_REJECTED","message":"客户端授权校验失败，请重新打开 App 后重试"}',
    },
  ];
  const summary = formatFailureTraceSummary(attempts, { maxAttempts: 8, maxChars: 600 });
  assert.ok(summary.length <= 600);
  assert.match(summary, /103\.79\.184\.97\/api\/music\/decrypt GET HTTP502 502|103\.79\.184\.97\/api\/music\/decrypt GET HTTP502/);
  assert.ok(summary.startsWith('103.79.184.97/api/music/decrypt'), '真实 502 失败应排在 HTTP200 no-result 之前：' + summary);
  assert.match(summary, /api\.vkeys\.cn\/music\/tencent\/song\/link GET HTTP200 biz=110001: cookie异常/);
  assert.match(summary, /api\.vkeys\.cn\/v2\/music\/tencent\/geturl GET HTTP200 biz=503: 系统运行错误/);
  assert.match(summary, /APP_UPGRADE_REQUIRED.*客户端授权校/);
  assert.ok(!summary.includes('SECRET'), '敏感 query 仍须打码');
});
