// 洛雪音源黑盒后端代管测试：不反混淆、不改脚本，全部 fetch 均由本地 mock 接管，不访问外网。
// 运行：node --test tests/lx-backend-control.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
let fetchImpl = async (url) => { throw new Error('未预期的 fetch：' + String(url)); };
let fetchLog = [];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-backends',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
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
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => {
  fetchLog.push(String(args[0]));
  return fetchImpl(...args);
};

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const {
  importScript, clearScripts, removeScript, getLoadedSources,
  listSourceBackends, setSourceBackendPolicy, resetSourceBackendStats, resetSourceBackendCooldown,
  setHandlerWatchdogMsForTest,
} = await import('../shared/luoxue.js');
const { normalizeBackendKey, BACKENDS_FILE } = await import('../shared/lx-backends.js');
const { bulkBackendAction } = await import('../console/backends.mjs');

function resetAll() {
  try { clearScripts(); } catch (_) { /* 清理失败不影响后续用例 */ }
  storage.clear();
  files.clear();
  fetchLog = [];
  fetchImpl = async (url) => { throw new Error('未预期的 fetch：' + String(url)); };
}

function makeFetchMap(map) {
  fetchImpl = async (url, init) => {
    const key = String(url);
    const entry = typeof map === 'function' ? await map(key, init) : map[key];
    if (entry === undefined) throw new Error('未预期的地址：' + key);
    if (entry instanceof Error) throw entry;
    const status = Number(entry.status) || 200;
    const body = entry.body !== undefined ? String(entry.body) : String(entry.text ?? '');
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Map(Object.entries(entry.headers || {})),
      text: async () => body,
    };
  };
}

/** 把字符串编码成 charCode 序列，模拟混淆脚本里没有明文 URL / lx.request 的结构 */
function enc(text) {
  return Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(',');
}
function lit(text) {
  return `_d("${enc(text)}")`;
}

/**
 * 生成混淆风格的多后端 LX 音源：按顺序串行尝试 urls，HTTP 2xx 且响应 JSON 含 url 即成功，
 * 否则把错误/空结果交给下一个后端；全部失败则 Promise reject。
 */
function makeBackendSource(name, urls, platform = 'tx') {
  const urlList = urls.map((u) => lit(u)).join(', ');
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _urls = [${urlList}];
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
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/**
 * 同一 handler 内并发发起多个 lx.request 的源，用来验证后端级排队/半开/handler 挂起。
 * hangOnSuccess 时若任一请求返回 url，则 handler 永不 settle（模拟异常脚本）。
 */
function makeMultiRequestSource(name, urls, platform = 'tx', options = {}) {
  const urlList = urls.map((u) => lit(u)).join(', ');
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _urls = [${urlList}];
  var _hang = ${options.hangOnSuccess ? 'true' : 'false'};
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      var left = _urls.length;
      var first = null;
      var errors = [];
      var finish = function () {
        if (left > 0) return;
        if (first) { if (_hang) return; resolve(first); return; }
        reject(errors[0] || new Error('all backends failed'));
      };
      _urls.forEach(function (target) {
        _lx[${lit('request')}](target, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
          if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
            var parsed = null;
            try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
            if (parsed && parsed.url && !first) first = parsed.url;
          } else {
            errors.push(err || new Error('backend ' + (resp && resp.statusCode)));
          }
          left--;
          finish();
        });
      });
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/** 异步 await 之后才发 lx.request 的源：320k 走 goodUrl，flac 走 badUrl */
function makeAsyncRaceSource(name, goodUrl, badUrl, platform = 'tx') {
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _good = ${lit(goodUrl)};
  var _bad = ${lit(badUrl)};
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve) { setTimeout(resolve, 20); }).then(function () {
      var target = payload && payload.info && payload.info.type === ${lit('flac')} ? _bad : _good;
      return new Promise(function (resolve, reject) {
        _lx[${lit('request')}](target, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
          if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
            var parsed = null;
            try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
            if (parsed && parsed.url) { resolve(parsed.url); return; }
          }
          reject(err || new Error('backend ' + (resp && resp.statusCode)));
        });
      });
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/** 观察快速失败回调是否在当前调用栈同步触发 */
function makeCallbackTimingSource(name, url, platform = 'tx') {
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve) {
      var sync = true;
      _lx[${lit('request')}](${lit(url)}, { method: ${lit('GET')}, timeout: 1500 }, function () {
        resolve(sync ? ${lit('https://cdn.example.test/sync')} : ${lit('https://cdn.example.test/async')});
      });
      sync = false;
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/** 看门狗测试源：flac 永不 settle；128k 延迟 settle（晚于看门狗窗口）；其余请求正常走 url */
function makeWatchdogSource(name, url, platform = 'tx') {
  const lateUrl = 'https://cdn.example.test/late-resolve.flac';
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    var type = payload && payload.info ? payload.info.type : '';
    if (type === ${lit('flac')}) return new Promise(function () {});
    if (type === ${lit('128k')}) {
      return new Promise(function (resolve) {
        setTimeout(function () { resolve(${lit(lateUrl)}); }, 90);
      });
    }
    return new Promise(function (resolve, reject) {
      _lx[${lit('request')}](${lit(url)}, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
        if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
          var parsed = null;
          try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
          if (parsed && parsed.url) { resolve(parsed.url); return; }
        }
        reject(err || new Error('backend ' + (resp && resp.statusCode)));
      });
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/** 按 (platform, quality) 路由到不同 URL 链的混淆多后端源，用于自动跳过按路由隔离测试 */
function makeRoutedMultiSource(name, routes, platforms = ['wy', 'tx']) {
  const routeExpr = Object.entries(routes).map(([key, urls]) => {
    const [platform, quality] = key.split('|');
    return `{ platform: ${lit(platform)}, quality: ${lit(quality)}, urls: [${urls.map((u) => lit(u)).join(', ')}] }`;
  }).join(', ');
  const sourceDecls = platforms.map((platform) =>
    `_sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };`
  ).join('\n  ');
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _routes = [${routeExpr}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    var platform = payload.source || '';
    var quality = payload.info && payload.info.type || '';
    var match = null;
    for (var i = 0; i < _routes.length; i++) {
      if (_routes[i].platform === platform && _routes[i].quality === quality) { match = _routes[i]; break; }
    }
    if (!match) return Promise.reject(new Error('no route'));
    return new Promise(function (resolve, reject) {
      var idx = 0;
      var next = function (lastErr) {
        if (idx >= match.urls.length) { reject(lastErr || new Error('all backends failed')); return; }
        var target = match.urls[idx++];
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
  ${sourceDecls}
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

/** 音乐 handler 只有一个真实后端，但初始化阶段先请求一个无 trace 的辅助接口 URL */
function makeAuxiliarySource(name, auxUrl, mainUrl, platform = 'tx') {
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      _lx[${lit('request')}](${lit(mainUrl)}, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
        if (!err && resp && resp.statusCode >= 200 && resp.statusCode < 300) {
          var parsed = null;
          try { parsed = JSON.parse(body || ''); } catch (e) { parsed = null; }
          if (parsed && parsed.url) { resolve(parsed.url); return; }
        }
        reject(err || new Error('backend ' + (resp && resp.statusCode)));
      });
    });
  });
  _lx[${lit('request')}](${lit(auxUrl)}, { method: ${lit('GET')}, timeout: 1500 }, function () {
    _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
  });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

async function callSource(name, platform = 'tx', quality = '320k') {
  const loaded = await getLoadedSources();
  const entry = loaded.find((item) => item.name === name);
  assert.ok(entry, '未找到已加载音源 ' + name);
  return entry.request(platform, quality, { songmid: '123', mid: '123' });
}

function backendOf(name, key) {
  const source = listSourceBackends(name);
  const backend = source.backends.find((item) => item.key === key || item.backendKey === key);
  assert.ok(backend, '未找到后端 ' + key + '，实际：' + source.backends.map((b) => b.key).join(', '));
  return backend;
}

test('黑盒发现与归因：三个连续后端，只把产出 musicUrl 的后端记为成功', async () => {
  resetAll();
  const name = '三后端混淆源';
  const urls = [
    'https://api.one.test/music/url?mid=1',
    'https://api.two.test/music/url?mid=2',
    'https://api.three.test/music/url?mid=3',
  ];
  const cdn = 'https://cdn.example.test/audio/123.flac';
  makeFetchMap({
    [urls[0]]: { status: 500, body: 'boom' },
    [urls[1]]: { status: 200, body: JSON.stringify({ code: 1, msg: '业务错误' }) },
    [urls[2]]: { status: 200, body: JSON.stringify({ code: 0, url: cdn }) },
  });
  await importScript(name, makeBackendSource(name, urls));
  const result = await callSource(name);
  assert.equal(result.url, cdn);
  assert.deepEqual(fetchLog, urls);

  const state = listSourceBackends(name);
  assert.equal(state.name, name);
  assert.equal(state.backends.length, 3);
  assert.deepEqual(state.backends.map((b) => b.key).sort(), [
    'api.one.test/music/url',
    'api.three.test/music/url',
    'api.two.test/music/url',
  ]);

  const one = backendOf(name, 'api.one.test/music/url');
  assert.equal(one.calls, 1);
  assert.equal(one.ok, 0);
  assert.equal(one.fail, 1);
  assert.equal(one.httpFail, 1);
  assert.equal(one.lastStatus, 500);

  const two = backendOf(name, 'api.two.test/music/url');
  assert.equal(two.calls, 1);
  assert.equal(two.ok, 0, 'HTTP 200 但业务失败，不能算成功');
  assert.equal(two.httpOk, 1);
  assert.equal(two.unattributed, 1, '成功 trace 里未产出结果的尝试只记 unattributed，不误伤辅助接口');

  const three = backendOf(name, 'api.three.test/music/url');
  assert.equal(three.calls, 1);
  assert.equal(three.ok, 1);
  assert.equal(three.fail, 0);
  assert.equal(three.httpOk, 1);
  assert.equal(three.lastStatus, 200);
  assert.equal(three.routes.tx['320k'].ok, 1);
  assert.equal(three.routes.tx['320k'].calls, 1);
  assert.ok(three.avgMs >= 0);
  assert.ok(three.firstSeen > 0 && three.lastSeen >= three.firstSeen);

  const all = listSourceBackends();
  assert.ok(Array.isArray(all));
  assert.ok(all.find((item) => item.name === name));
});

test('禁用后端快速失败并由下一个后端立即接管；重新启用后恢复；策略写入 backends.json', async () => {
  resetAll();
  const name = '双后端链';
  const urls = [
    'https://api.first.test/api/music/url?x=1',
    'https://api.second.test/api/music/url?x=2',
  ];
  const firstUrl = 'https://cdn.example.test/first.flac';
  const secondUrl = 'https://cdn.example.test/second.flac';
  makeFetchMap({
    [urls[0]]: { status: 200, body: JSON.stringify({ url: firstUrl }) },
    [urls[1]]: { status: 200, body: JSON.stringify({ url: secondUrl }) },
  });
  await importScript(name, makeBackendSource(name, urls));
  assert.equal((await callSource(name)).url, firstUrl);

  setSourceBackendPolicy(name, 'api.first.test/api/music/url', { enabled: false });
  const saved = JSON.parse(files.get(BACKENDS_FILE));
  assert.equal(saved.version, 1);
  assert.equal(saved.sources[name]['api.first.test/api/music/url'].enabled, false);
  const afterDisable = backendOf(name, 'api.first.test/api/music/url');
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.calls, 1);
  assert.equal(afterDisable.ok, 1);

  fetchLog = [];
  const start = Date.now();
  const result = await callSource(name);
  const elapsed = Date.now() - start;
  assert.equal(result.url, secondUrl);
  assert.deepEqual(fetchLog, [urls[1]], '被禁用的第一个后端绝不能真实发起 fetch');
  assert.ok(elapsed < 1000, '禁用快速失败应立刻回落到下一个后端');
  const blocked = backendOf(name, 'api.first.test/api/music/url');
  assert.equal(blocked.calls, 2);
  assert.equal(blocked.blocked, 1);
  assert.equal(blocked.ok, 1);
  const second = backendOf(name, 'api.second.test/api/music/url');
  assert.equal(second.calls, 1);
  assert.equal(second.ok, 1);
  assert.equal(second.routes.tx['320k'].ok, 1);

  setSourceBackendPolicy({ name, backendKey: 'api.first.test/api/music/url', patch: { enabled: true } });
  fetchLog = [];
  assert.equal((await callSource(name)).url, firstUrl);
  assert.deepEqual(fetchLog, [urls[0]]);
  const restored = backendOf(name, 'api.first.test/api/music/url');
  assert.equal(restored.enabled, true);
  assert.equal(restored.ok, 2);
  assert.equal(restored.blocked, 1);
});

test('连续失败达阈值进入冷却，不发网络；到期半开试探成功恢复；手动 reset 可立即试探', async () => {
  resetAll();
  const name = '冷却测试源';
  const url = 'https://api.cool.test/api/music/url';
  const cdn = 'https://cdn.example.test/cool.flac';
  const failures = [];
  let mode = 'fail';
  fetchImpl = async () => {
    if (mode === 'fail') return { status: 500, headers: new Map(), text: async () => (++failures.length, 'fail') };
    if (mode === 'timeout') return { status: 0, headers: new Map(), text: async () => '' };
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
  };
  await importScript(name, makeBackendSource(name, [url]));
  setSourceBackendPolicy(name, 'api.cool.test/api/music/url', { failureThreshold: 2, cooldownMs: 60 });

  await assert.rejects(callSource(name));
  let b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.fail, 1);
  assert.equal(b.consecutiveFailures, 1);
  assert.equal(b.coolingDown, false);

  await assert.rejects(callSource(name));
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.fail, 2);
  assert.equal(b.consecutiveFailures, 2);
  assert.equal(b.coolingDown, true);
  assert.ok(b.cooldownUntil > Date.now());

  fetchLog = [];
  await assert.rejects(callSource(name));
  assert.equal(fetchLog.length, 0, '冷却期内不得发真实网络请求');
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.blocked, 1);
  assert.equal(b.calls, 3);

  // 等冷却到期后允许半开试探一次，成功清冷却
  await new Promise((resolve) => setTimeout(resolve, 90));
  mode = 'ok';
  fetchLog = [];
  assert.equal((await callSource(name)).url, cdn);
  assert.equal(fetchLog.length, 1);
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.ok, 1);
  assert.equal(b.consecutiveFailures, 0);
  assert.equal(b.cooldownUntil, 0);
  assert.equal(b.coolingDown, false);
  assert.equal(b.halfOpenInFlight, false);

  // 再次累计失败进入冷却，然后手动重置冷却，立刻恢复试探资格
  mode = 'fail';
  await assert.rejects(callSource(name));
  await assert.rejects(callSource(name));
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.coolingDown, true);
  resetSourceBackendCooldown(name, 'api.cool.test/api/music/url');
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.coolingDown, false);
  assert.equal(b.consecutiveFailures, 0);
  mode = 'ok';
  fetchLog = [];
  assert.equal((await callSource(name)).url, cdn);
  assert.equal(fetchLog.length, 1);
  b = backendOf(name, 'api.cool.test/api/music/url');
  assert.equal(b.ok, 2);
});

test('策略持久化：按文件文本重读立即生效，删除音源清理策略；默认无策略行为不变', async () => {
  resetAll();
  const name = '持久化测试源';
  const url = 'https://api.persist.test/api/music/url';
  makeFetchMap({ [url]: { status: 200, body: JSON.stringify({ url: 'https://cdn.example.test/p.flac' }) } });
  await importScript(name, makeBackendSource(name, [url]));

  const key = 'api.persist.test/api/music/url';
  setSourceBackendPolicy(name, key, {
    enabled: false, priority: 7, preferred: true, tier: 2,
    failureThreshold: 5, cooldownMs: 1234, timeoutMs: 500,
    maxConcurrent: 2, minIntervalMs: 30,
  });
  const disk = JSON.parse(files.get(BACKENDS_FILE));
  assert.equal(disk.version, 1);
  const policy = disk.sources[name][key];
  assert.equal(policy.enabled, false);
  assert.equal(policy.priority, 7);
  assert.equal(policy.preferred, true);
  assert.equal(policy.tier, 2);
  assert.equal(policy.failureThreshold, 5);
  assert.equal(policy.cooldownMs, 1234);
  assert.equal(policy.timeoutMs, 500);
  assert.equal(policy.maxConcurrent, 2);
  assert.equal(policy.minIntervalMs, 30);

  // 模拟另一个进程直接改写持久化文件：下一次读取应按新文本生效
  disk.sources[name][key].enabled = true;
  disk.sources[name][key].priority = 9;
  files.set(BACKENDS_FILE, JSON.stringify(disk));
  const reread = backendOf(name, key);
  assert.equal(reread.enabled, true);
  assert.equal(reread.priority, 9);

  // enabled 只认布尔值：字符串/数字拒绝；外部文件里的 "false" 也只按非 false 处理（视为启用）
  assert.throws(() => setSourceBackendPolicy(name, key, { enabled: 'false' }), /enabled|布尔/);
  assert.throws(() => setSourceBackendPolicy(name, key, { enabled: 0 }), /enabled|布尔/);
  disk.sources[name][key].enabled = 'false';
  files.set(BACKENDS_FILE, JSON.stringify(disk));
  assert.equal(backendOf(name, key).enabled, true);

  // 默认无策略：不生成 backends.json，正常串联调用
  clearScripts();
  files.clear();
  storage.clear();
  fetchLog = [];
  const defaultName = '默认无策略源';
  const urls = [
    'https://api.default-one.test/api/music/url',
    'https://api.default-two.test/api/music/url',
  ];
  makeFetchMap({
    [urls[0]]: { status: 404, body: 'no' },
    [urls[1]]: { status: 200, body: JSON.stringify({ url: 'https://cdn.example.test/def.flac' }) },
  });
  await importScript(defaultName, makeBackendSource(defaultName, urls));
  assert.equal((await callSource(defaultName)).url, 'https://cdn.example.test/def.flac');
  assert.equal(files.has(BACKENDS_FILE), false, '默认行为不应凭空写入策略文件');
  assert.equal(fetchLog.length, 2);
  const defTwo = backendOf(defaultName, 'api.default-two.test/api/music/url');
  assert.equal(defTwo.enabled, true);
  assert.equal(defTwo.ok, 1);
  assert.equal(defTwo.failureThreshold, 3);
  assert.equal(defTwo.cooldownMs, 0);

  // 删除音源清理该源策略
  setSourceBackendPolicy(defaultName, 'api.default-one.test/api/music/url', { priority: 3 });
  assert.ok(JSON.parse(files.get(BACKENDS_FILE)).sources[defaultName]);
  removeScript(defaultName);
  const afterRemove = JSON.parse(files.get(BACKENDS_FILE));
  assert.equal(afterRemove.sources[defaultName], undefined);
});

test('边界：后端数量封顶 80 且超出归入 overflow；异常 URL 不崩；宿主 URL 归一化区分同域路径', async () => {
  resetAll();
  assert.equal(
    normalizeBackendKey('GET', 'https://api.vkeys.cn/music/tencent/song/link?mid=abc&quality=flac#x'),
    'api.vkeys.cn/music/tencent/song/link',
  );
  assert.equal(normalizeBackendKey('GET', 'https://103.79.184.97/api/music/url?token=1'), '103.79.184.97/api/music/url');
  assert.equal(normalizeBackendKey('GET', 'https://103.79.184.97/api/music/decrypt'), '103.79.184.97/api/music/decrypt');
  assert.notEqual(
    normalizeBackendKey('GET', 'https://103.79.184.97/api/music/url'),
    normalizeBackendKey('GET', 'https://103.79.184.97/api/music/decrypt'),
  );
  assert.equal(normalizeBackendKey('GET', 'https://api.example.test/song/123456'), 'api.example.test/song/:n');
  assert.equal(
    normalizeBackendKey('GET', 'https://api.example.test/item/550e8400-e29b-41d4-a716-446655440000'),
    'api.example.test/item/:id',
  );
  assert.match(normalizeBackendKey('GET', 'not a url'), /^invalid:get:/);
  assert.match(normalizeBackendKey('POST', 'ftp://example.test/a'), /^invalid:post:/);
  assert.match(normalizeBackendKey('GET', ''), /^invalid:get:/);
  assert.doesNotThrow(() => normalizeBackendKey('GET', 'http://[bad'));

  const name = '上限测试源';
  const many = [];
  for (let i = 0; i < 90; i++) many.push('https://api.many.test/path/p' + i);
  fetchImpl = async () => ({ status: 404, headers: new Map(), text: async () => 'no' });
  await importScript(name, makeBackendSource(name, many));
  // overflow 桶会承接超限后的所有请求，调高其阈值以观察全部 90 次真实尝试
  setSourceBackendPolicy(name, 'overflow:other', { failureThreshold: 100, cooldownMs: 0, autoSkip: false });
  await assert.rejects(callSource(name));
  assert.equal(fetchLog.length, 90, '隐藏在脚本里的后端都应被尝试');
  const listed = listSourceBackends(name);
  const realListed = listed.backends.filter((b) => b.key !== 'overflow:other');
  assert.equal(realListed.length, 80, '应有 80 个独立后端可命中各自策略');
  assert.equal(listed.backends.length, 81, '另有 1 个 overflow 桶承接超限');
  assert.equal(backendOf(name, 'api.many.test/path/p0').calls, 1);
  assert.equal(backendOf(name, 'api.many.test/path/p79').calls, 1, '第 80 个后端必须命中自己的 key 而非 overflow');
  assert.equal(backendOf(name, 'api.many.test/path/p79').fail, 1);
  const overflow = backendOf(name, 'overflow:other');
  assert.equal(overflow.calls, 10, '第 81~90 个不同后端应归入 overflow 桶');
  assert.ok(listed.backends.some((b) => b.key === 'overflow:other'));
  // 策略上限与运行态一致：80 个普通后端可配且第 80 条可命中，第 81 个普通后端被拒绝；overflow 不占普通额度
  setSourceBackendPolicy(name, 'api.many.test/path/p79', { priority: 7 });
  assert.equal(backendOf(name, 'api.many.test/path/p79').priority, 7);
  for (let i = 0; i < 80; i++) setSourceBackendPolicy(name, 'api.many.test/path/p' + i, { priority: 1 });
  assert.throws(() => setSourceBackendPolicy(name, 'api.many.test/path/p80', { priority: 1 }), /上限/);

  const malformedName = '异常 URL 源';
  const malformed = ['', 'not a url', 'http://[bad', 'ftp://example.test/a'];
  fetchLog = [];
  fetchImpl = async () => ({ status: 400, headers: new Map(), text: async () => 'bad' });
  await importScript(malformedName, makeBackendSource(malformedName, malformed));
  await assert.rejects(callSource(malformedName));
  assert.equal(fetchLog.length, 4);
  const badList = listSourceBackends(malformedName);
  assert.equal(badList.backends.length, 4);
  assert.ok(badList.backends.every((b) => b.key.startsWith('invalid:get:')));
  assert.ok(badList.backends.every((b) => b.calls === 1 && b.fail === 1 && b.halfOpenInFlight === false));
});

test('策略 timeoutMs 覆盖单请求超时且不超过全局上限；重置统计清零', async () => {
  resetAll();
  const name = '超时测试源';
  const url = 'https://api.slow.test/api/music/url';
  fetchImpl = async (target, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({ status: 200, headers: new Map(), text: async () => JSON.stringify({ url: 'https://cdn.example.test/late.flac' }) });
    }, 250);
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal.reason || new DOMException('aborted', 'AbortError'));
      }, { once: true });
    }
  });
  await importScript(name, makeBackendSource(name, [url]));
  setSourceBackendPolicy(name, url, { timeoutMs: 30, failureThreshold: 5 });
  const started = Date.now();
  await assert.rejects(callSource(name));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 220, '策略 timeoutMs 应提前中止请求，实际耗时 ' + elapsed);
  const b = backendOf(name, 'api.slow.test/api/music/url');
  assert.equal(b.timeouts, 1);
  assert.equal(b.fail, 1);
  assert.equal(b.lastStatus, 0);
  assert.match(b.lastError, /timeout|abort/i);

  resetSourceBackendStats(name, 'api.slow.test/api/music/url');
  const cleared = backendOf(name, 'api.slow.test/api/music/url');
  assert.equal(cleared.calls, 0);
  assert.equal(cleared.ok, 0);
  assert.equal(cleared.fail, 0);
  assert.equal(cleared.timeouts, 0);
  assert.equal(cleared.consecutiveFailures, 0);
  assert.equal(cleared.timeoutMs, 30, '重置统计不应改策略');
});

test('冷却到期半开只放行一个试探请求，其余并发请求快速失败', async () => {
  resetAll();
  const name = '半开并发源';
  const url = 'https://api.halfopen.test/music/url';
  const cdn = 'https://cdn.example.test/half.flac';
  fetchImpl = async () => ({ status: 500, headers: new Map(), text: async () => 'err' });
  await importScript(name, makeMultiRequestSource(name, [url, url]));
  setSourceBackendPolicy(name, url, { failureThreshold: 2, cooldownMs: 40 });
  await assert.rejects(callSource(name));
  let b = backendOf(name, 'api.halfopen.test/music/url');
  assert.equal(b.coolingDown, true);
  assert.ok(b.fail >= 2);

  await new Promise((resolve) => setTimeout(resolve, 65));
  let release;
  fetchLog = [];
  fetchImpl = async () => new Promise((resolve) => { release = resolve; });
  const pending = callSource(name);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchLog.length, 1, '半开期间只允许一次真实试探请求');
  release({ status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) });
  const result = await pending;
  assert.equal(result.url, cdn);
  b = backendOf(name, 'api.halfopen.test/music/url');
  assert.equal(b.ok, 1);
  assert.equal(b.blocked, 1);
  assert.equal(b.coolingDown, false);
  assert.equal(b.consecutiveFailures, 0);
  assert.equal(b.halfOpenInFlight, false);
});

test('后端级 maxConcurrent / minIntervalMs 限流生效，默认策略不改变原有行为', async () => {
  resetAll();
  const name = '限流源';
  const url = 'https://api.throttle.test/music/url';
  const cdn = 'https://cdn.example.test/throttle.flac';
  await importScript(name, makeMultiRequestSource(name, [url, url]));
  const times = [];
  fetchImpl = async () => {
    times.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
  };
  setSourceBackendPolicy(name, url, { maxConcurrent: 1, minIntervalMs: 50 });
  const result = await callSource(name);
  assert.equal(result.url, cdn);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 35, '第二个请求应等首个完成并满足最小间隔，实际间隔 ' + (times[1] - times[0]));
  const b = backendOf(name, 'api.throttle.test/music/url');
  assert.equal(b.calls, 2);
  assert.equal(b.ok, 1);
  assert.equal(b.fail, 0);
  assert.equal(b.inFlight, 0);
});

test('默认策略不自动开启冷却：单后端连续失败 3 次后恢复立即可用', async () => {
  resetAll();
  const name = '默认冷却关闭源';
  const url = 'https://api.default-cool.test/music/url';
  const cdn = 'https://cdn.example.test/default-cool.flac';
  let healthy = false;
  fetchImpl = async () => healthy
    ? { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) }
    : { status: 500, headers: new Map(), text: async () => 'err' };
  await importScript(name, makeBackendSource(name, [url]));
  for (let i = 0; i < 3; i++) await assert.rejects(callSource(name));
  let b = backendOf(name, 'api.default-cool.test/music/url');
  assert.equal(b.calls, 3);
  assert.equal(b.fail, 3);
  assert.equal(b.cooldownMs, 0);
  assert.equal(b.coolingDown, false);
  assert.equal(b.cooldownUntil, 0);
  assert.equal(b.consecutiveFailures, 3);

  healthy = true;
  fetchLog = [];
  const result = await callSource(name);
  assert.equal(result.url, cdn);
  assert.equal(fetchLog.length, 1, '未显式配置冷却时恢复后应立即真实请求');
  b = backendOf(name, 'api.default-cool.test/music/url');
  assert.equal(b.ok, 1);
  assert.equal(b.consecutiveFailures, 0);
});

test('P1-1 排队时间不计入请求超时：maxConcurrent 排队后第二请求仍获得完整超时预算', async () => {
  resetAll();
  const name = '排队超时源';
  const url = 'https://api.queue.test/music/url';
  const cdn = 'https://cdn.example.test/queue.flac';
  const starts = [];
  const durations = [];
  let seq = 0;
  fetchImpl = async (target, init) => {
    const idx = ++seq;
    starts.push(Date.now());
    const startedAt = Date.now();
    const delay = idx === 1 ? 1200 : 500;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { durations[idx - 1] = Date.now() - startedAt; resolve(); }, delay);
        if (init && init.signal) {
          const abort = () => {
            clearTimeout(timer);
            durations[idx - 1] = Date.now() - startedAt;
            reject(init.signal.reason || new DOMException('aborted', 'AbortError'));
          };
          if (init.signal.aborted) abort();
          else init.signal.addEventListener('abort', abort, { once: true });
        }
      });
    } catch (err) {
      if (durations[idx - 1] === undefined) durations[idx - 1] = Date.now() - startedAt;
      throw err;
    }
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
  };
  await importScript(name, makeMultiRequestSource(name, [url, url]));
  setSourceBackendPolicy(name, url, { maxConcurrent: 1 });
  const started = Date.now();
  const result = await callSource(name);
  const elapsed = Date.now() - started;
  assert.equal(result.url, cdn);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 1000, '第二个请求应等待第一个完成，实际间隔 ' + (starts[1] - starts[0]));
  assert.ok(durations[1] >= 450, '第二个请求启动后应获得完整 1500ms 超时预算，实际仅 ' + durations[1] + 'ms');
  assert.ok(elapsed >= 1600 && elapsed < 2600, '总耗时应约 1.7s，实际 ' + elapsed);
  const b = backendOf(name, 'api.queue.test/music/url');
  assert.equal(b.calls, 2);
  assert.equal(b.timeouts, 0);
  assert.equal(b.fail, 0);
});

test('并发归因：同源并发 musicUrl 串行 trace，不把成功后端记失败', async () => {
  resetAll();
  const name = '并发归因源';
  const good = 'https://api.good.test/music/url';
  const bad = 'https://api.bad.test/music/url';
  const cdn = 'https://cdn.example.test/race.flac';
  makeFetchMap({
    [good]: { status: 200, body: JSON.stringify({ url: cdn }) },
    [bad]: { status: 500, body: 'boom' },
  });
  await importScript(name, makeAsyncRaceSource(name, good, bad));
  const p1 = callSource(name, 'tx', '320k');
  const p2 = callSource(name, 'tx', 'flac');
  const first = await p1;
  await assert.rejects(p2);
  assert.equal(first.url, cdn);
  const x = backendOf(name, 'api.good.test/music/url');
  const y = backendOf(name, 'api.bad.test/music/url');
  assert.equal(x.calls, 1);
  assert.equal(x.ok, 1);
  assert.equal(x.fail, 0, '成功的健康后端不能被并发失败的 trace 记 fail');
  assert.equal(x.consecutiveFailures, 0);
  assert.equal(y.calls, 1);
  assert.equal(y.fail, 1);
  assert.equal(x.routes.tx['320k'].ok, 1);
  assert.equal(y.routes.tx.flac.fail, 1);
});

test('半开探测在 handler 永不 settle 时也会释放 halfOpenInFlight', async () => {
  resetAll();
  const name = '半开挂起源';
  const url = 'https://api.hang.test/music/url';
  const cdn = 'https://cdn.example.test/hang.flac';
  fetchImpl = async () => ({ status: 500, headers: new Map(), text: async () => 'err' });
  await importScript(name, makeMultiRequestSource(name, [url, url], 'tx', { hangOnSuccess: true }));
  setSourceBackendPolicy(name, url, { failureThreshold: 2, cooldownMs: 40 });
  await assert.rejects(callSource(name));
  let b = backendOf(name, 'api.hang.test/music/url');
  assert.equal(b.coolingDown, true);

  await new Promise((resolve) => setTimeout(resolve, 65));
  fetchLog = [];
  fetchImpl = async () => ({ status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) });
  const hanging = callSource(name);
  hanging.catch(() => {}); // 重新导入会 dispose 旧 handler 队列并拒绝悬挂调用
  assert.ok(hanging && typeof hanging.then === 'function');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fetchLog.length, 1);
  b = backendOf(name, 'api.hang.test/music/url');
  assert.equal(b.halfOpenInFlight, false, 'handler 不 settle 时探测锁也应释放');
  assert.equal(b.coolingDown, false);
  assert.equal(b.ok, 0, 'trace 未结束前不应把业务结果记为成功');

  // 重新导入同名正常脚本（运行态按源保留，但半开锁已释放）：卸载旧悬挂 trace 记失败后冷却 40ms，
  // 等冷却到期；若半开锁仍卡在 true 会被 BACKEND_COOLDOWN 拦截，因此下一次请求必须能再次试探并成功
  fetchLog = [];
  await importScript(name, makeBackendSource(name, [url]));
  await new Promise((resolve) => setTimeout(resolve, 55));
  const recovered = await callSource(name);
  assert.equal(recovered.url, cdn);
  assert.equal(fetchLog.length, 1, '半开锁释放后应允许新的试探请求真正发出');
  b = backendOf(name, 'api.hang.test/music/url');
  assert.equal(b.ok, 1);
  assert.equal(b.halfOpenInFlight, false);
  assert.equal(b.coolingDown, false);
  assert.equal(b.cooldownUntil, 0);
  assert.equal(b.consecutiveFailures, 0);
});

test('禁用快速失败回调异步触发（与 LX 回调时序一致），不消耗真实网络', async () => {
  resetAll();
  const name = '异步回调源';
  const url = 'https://api.async-cb.test/music/url';
  await importScript(name, makeCallbackTimingSource(name, url));
  setSourceBackendPolicy(name, url, { enabled: false });
  fetchLog = [];
  const result = await callSource(name);
  assert.equal(result.url, 'https://cdn.example.test/async', '禁用回调不应在 lx.request 同步栈内触发');
  assert.equal(fetchLog.length, 0);
  const b = backendOf(name, 'api.async-cb.test/music/url');
  assert.equal(b.blocked, 1);
});

test('安全：原型键不污染 Object.prototype，拒绝 __proto__/constructor/prototype 并可安全读取外部恶意策略', async () => {
  resetAll();
  assert.equal(({}).enabled, undefined);
  assert.equal(Object.prototype.enabled, undefined);
  assert.equal(Object.prototype.priority, undefined);
  assert.throws(() => setSourceBackendPolicy('__proto__', 'api.p.test/x', { enabled: false }), /非法/);
  assert.throws(() => setSourceBackendPolicy('normal-src', '__proto__', { enabled: false }), /非法/);
  assert.throws(() => setSourceBackendPolicy('normal-src', 'constructor', { enabled: false }), /非法/);
  assert.throws(() => setSourceBackendPolicy('normal-src', 'prototype', { enabled: false }), /非法/);
  assert.equal(({}).enabled, undefined);
  assert.equal(Object.prototype.enabled, undefined);

  const malicious = JSON.parse('{"version":1,"sources":{"__proto__":{"constructor":{"enabled":false}},"safe-src":{"__proto__":{"enabled":false},"api.safe.test/x":{"enabled":false,"priority":4}}}}');
  files.set(BACKENDS_FILE, JSON.stringify(malicious));
  const safe = backendOf('safe-src', 'api.safe.test/x');
  assert.equal(safe.enabled, false);
  assert.equal(safe.priority, 4);
  const safeList = listSourceBackends('safe-src');
  assert.equal(safeList.backends.length, 1);
  assert.equal(safeList.backends.some((b) => b.key === '__proto__'), false);
  assert.equal(({}).enabled, undefined);

  // 非保留但继承名（toString）作为源名/普通 key 应正常工作，不命中原型链
  setSourceBackendPolicy('toString', 'api.s.toString.test/x', { enabled: false });
  const own = backendOf('toString', 'api.s.toString.test/x');
  assert.equal(own.enabled, false);
  assert.equal(({}).enabled, undefined);
});


test('看门狗：handler 永不 settle 会超时释放同源槽位并 drain 后续请求，晚到 settle 不重复释放', async () => {
  resetAll();
  const name = '看门狗挂起源';
  const url = 'https://api.watchdog.test/music/url';
  const cdn = 'https://cdn.example.test/watchdog.flac';
  makeFetchMap({ [url]: { status: 200, body: JSON.stringify({ url: cdn }) } });
  setHandlerWatchdogMsForTest(40);
  try {
    await importScript(name, makeWatchdogSource(name, url));
    const p1 = callSource(name, 'tx', 'flac'); // handler 永不 settle
    const p2 = callSource(name, 'tx', '320k'); // 排队等待
    const started = Date.now();
    await assert.rejects(p1, (err) => err && err.code === 'HANDLER_TIMEOUT' && /timeout/i.test(err.message));
    const waited = Date.now() - started;
    assert.ok(waited >= 25, '看门狗应在窗口约 40ms 后触发，实际 ' + waited + 'ms');
    assert.ok(waited < 1000, '不应永久挂起，实际 ' + waited + 'ms');
    const r2 = await p2;
    assert.equal(r2.url, cdn, '看门狗释放槽位后，后续同源请求应真正执行并成功');
    assert.equal(fetchLog.length, 1);

    // 晚到 settle：handler 原 Promise 在 90ms 后才 resolve，但看门狗 40ms 已判超时
    fetchLog = [];
    const pLate = callSource(name, 'tx', '128k');
    const p3 = callSource(name, 'tx', '320k');
    await assert.rejects(pLate, (err) => err && err.code === 'HANDLER_TIMEOUT');
    const r3 = await p3;
    assert.equal(r3.url, cdn);
    assert.equal(fetchLog.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 110)); // 等晚到的原 Promise resolve
    // 晚到 settle 不得重复释放/破坏队列：后续请求继续正常执行
    const r4 = await callSource(name, 'tx', '320k');
    assert.equal(r4.url, cdn);
    assert.equal(fetchLog.length, 2);
    const b = backendOf(name, 'api.watchdog.test/music/url');
    assert.equal(b.calls, 3);
    assert.equal(b.ok, 3);
    assert.equal(b.fail, 0);
  } finally {
    setHandlerWatchdogMsForTest();
  }
  assert.equal(setHandlerWatchdogMsForTest(), 11000, '默认看门狗窗口应为 TIMEOUT(9000) + 2000ms');
});

test('看门狗不干扰正常快速 handler：短窗口下并发串行调用均正常返回', async () => {
  resetAll();
  const name = '看门狗正常源';
  const url = 'https://api.fastwatch.test/music/url';
  const cdn = 'https://cdn.example.test/fastwatch.flac';
  makeFetchMap({ [url]: { status: 200, body: JSON.stringify({ url: cdn }) } });
  setHandlerWatchdogMsForTest(40);
  try {
    await importScript(name, makeBackendSource(name, [url]));
    const [r1, r2, r3] = await Promise.all([
      callSource(name, 'tx', '128k'),
      callSource(name, 'tx', '320k'),
      callSource(name, 'tx', 'flac'),
    ]);
    assert.equal(r1.url, cdn);
    assert.equal(r2.url, cdn);
    assert.equal(r3.url, cdn);
    assert.equal(fetchLog.length, 3);
    // 正常 settle 已清除看门狗：等待超过窗口后再次调用仍正常且没有额外超时/释放
    await new Promise((resolve) => setTimeout(resolve, 60));
    const r4 = await callSource(name, 'tx', '320k');
    assert.equal(r4.url, cdn);
    assert.equal(fetchLog.length, 4);
    const b = backendOf(name, 'api.fastwatch.test/music/url');
    assert.equal(b.calls, 4);
    assert.equal(b.ok, 4);
    assert.equal(b.fail, 0);
    assert.equal(b.timeouts, 0);
  } finally {
    setHandlerWatchdogMsForTest();
  }
});


test('自动跳过：动态多后端按路由跳过已失败后端，TTL/手动重置可重试，不影响其他路由/平台与已成功后端', async () => {
  resetAll();
  const name = '路由自动跳过源';
  const bad = 'https://api.badroute.test/music/url';
  const good = 'https://api.goodroute.test/music/url';
  const cdn = 'https://cdn.example.test/route.flac';
  let badHealthy = false;
  let goodHealthy = true;
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === bad) {
      if (badHealthy) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn + '-bad' }) };
      return { status: 500, headers: new Map(), text: async () => 'bad' };
    }
    if (target === good) {
      if (goodHealthy) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
      return { status: 500, headers: new Map(), text: async () => 'good bad' };
    }
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeRoutedMultiSource(name, {
    'wy|flac': [bad, good],
    'wy|320k': [bad],
    'tx|flac': [bad],
  }, ['wy', 'tx']));
  const badKey = 'api.badroute.test/music/url';
  const goodKey = 'api.goodroute.test/music/url';
  setSourceBackendPolicy(name, badKey, { autoSkipTtlMs: 55 });

  const r1 = await callSource(name, 'wy', 'flac');
  assert.equal(r1.url, cdn);
  let badB = backendOf(name, badKey);
  let goodB = backendOf(name, goodKey);
  assert.equal(badB.routes.wy.flac.fail, 1);
  assert.equal(badB.routes.wy.flac.ok, 0);
  assert.equal(goodB.routes.wy.flac.ok, 1);

  // 再次 wy·flac：坏后端自动跳过（不真实 fetch），成功后端接管
  fetchLog = [];
  const r2 = await callSource(name, 'wy', 'flac');
  assert.equal(r2.url, cdn);
  assert.deepEqual(fetchLog, [good], '已失败且从未成功的后端应被自动跳过');
  badB = backendOf(name, badKey);
  assert.equal(badB.autoSkipped, 1);
  assert.equal(badB.blocked, 1);
  assert.equal(badB.autoSkipping, true);
  assert.ok(badB.autoSkipUntil > Date.now());
  assert.equal(badB.routes.wy.flac.calls, 2);
  assert.equal(badB.routes.wy.flac.fail, 1);

  // 同后端其他档位 wy·320k 不受影响：首次仍真实请求失败，下一次才自动跳过
  fetchLog = [];
  await assert.rejects(callSource(name, 'wy', '320k'));
  assert.deepEqual(fetchLog, [bad]);
  assert.equal(backendOf(name, badKey).routes.wy['320k'].fail, 1);
  fetchLog = [];
  await assert.rejects(callSource(name, 'wy', '320k'));
  assert.equal(fetchLog.length, 0, 'wy·320k 路由也应在失败后自动跳过');
  assert.equal(backendOf(name, badKey).autoSkipped, 2);

  // 其他平台 tx·flac 不受 wy 路由失败影响，首次仍真实请求
  fetchLog = [];
  await assert.rejects(callSource(name, 'tx', 'flac'));
  assert.deepEqual(fetchLog, [bad]);

  // TTL 到期后可重新试探一次：坏后端再次真实请求并失败，然后成功后端接管
  await new Promise((resolve) => setTimeout(resolve, 65));
  fetchLog = [];
  const r3 = await callSource(name, 'wy', 'flac');
  assert.equal(r3.url, cdn);
  assert.deepEqual(fetchLog, [bad, good], '自动跳过 TTL 到期后应允许重新试探');
  badB = backendOf(name, badKey);
  assert.equal(badB.routes.wy.flac.fail, 2);
  assert.equal(badB.routes.wy.flac.ok, 0);

  // 失败后下一次又自动跳过
  fetchLog = [];
  const r4 = await callSource(name, 'wy', 'flac');
  assert.equal(r4.url, cdn);
  assert.deepEqual(fetchLog, [good]);

  // 手动重置冷却/自动跳过：下一次立刻允许试探
  resetSourceBackendCooldown(name, badKey);
  fetchLog = [];
  const r5 = await callSource(name, 'wy', 'flac');
  assert.equal(r5.url, cdn);
  assert.deepEqual(fetchLog, [bad, good], '手动 reset 后应允许立即试探');

  // 有成功记录的后端（ok>0）之后即使失败也永不被自动跳过
  goodHealthy = false;
  fetchLog = [];
  await assert.rejects(callSource(name, 'wy', 'flac'));
  assert.deepEqual(fetchLog, [good], '坏后端仍跳过，成功过的后端失败后保留重试资格');
  goodB = backendOf(name, goodKey);
  assert.equal(goodB.routes.wy.flac.ok, 5);
  assert.equal(goodB.routes.wy.flac.fail, 1);
  goodHealthy = true;
  fetchLog = [];
  const r6 = await callSource(name, 'wy', 'flac');
  assert.equal(r6.url, cdn);
  assert.deepEqual(fetchLog, [good]);

  // 策略开关 autoSkip=false 时不做自动跳过
  setSourceBackendPolicy(name, badKey, { autoSkip: false });
  fetchLog = [];
  const r7 = await callSource(name, 'wy', 'flac');
  assert.equal(r7.url, cdn);
  assert.deepEqual(fetchLog, [bad, good], 'autoSkip=false 时应恢复真实请求');
});

test('自动跳过：单后端源不自动跳过（避免误伤唯一后端）', async () => {
  resetAll();
  const name = '单后端不跳过';
  const url = 'https://api.single.test/music/url';
  fetchImpl = async () => ({ status: 500, headers: new Map(), text: async () => 'fail' });
  await importScript(name, makeBackendSource(name, [url]));
  setSourceBackendPolicy(name, url, { autoSkipTtlMs: 55 });
  await assert.rejects(callSource(name));
  await assert.rejects(callSource(name));
  assert.equal(fetchLog.length, 2, '单后端源两次都应真实请求');
  const b = backendOf(name, 'api.single.test/music/url');
  assert.equal(b.autoSkipped, 0);
  assert.equal(b.coolingDown, false);
  assert.equal(b.routes.tx['320k'].fail, 2);
});

test('超时 abandoned：迟到 fetch/settle 只记 late 不记 ok；未完成/在途后端不记 route.fail、不触发 autoSkip', async () => {
  resetAll();
  const name = '超时放弃归因源';
  const slow = 'https://api.slowabandon.test/music/url';
  const good = 'https://api.goodabandon.test/music/url';
  const cdn = 'https://cdn.example.test/abandon.flac';
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === slow) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { status: 500, headers: new Map(), text: async () => 'slow fail' };
    }
    if (target === good) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
    }
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeBackendSource(name, [slow, good]));
  const loaded = await getLoadedSources();
  const entry = loaded.find((item) => item.name === name);
  const controller = new AbortController();
  const pending = entry.request('wy', 'flac', { songmid: '1' }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort(new Error('音源取址超时'));
  const lateResult = await pending;
  assert.equal(lateResult.url, cdn, '迟到完成仍会结束旧调用，但不应算成功归因');
  const slowKey = 'api.slowabandon.test/music/url';
  const goodKey = 'api.goodabandon.test/music/url';
  const slowB = backendOf(name, slowKey);
  const goodB = backendOf(name, goodKey);
  assert.equal(slowB.routes.wy.flac.fail, 0, '在途未完成后端在 abandoned 时不应写路由失败');
  assert.equal(slowB.routes.wy.flac.ok, 0);
  assert.equal(slowB.ok, 0);
  assert.equal(slowB.fail, 0, '迟到完成不应计 fail');
  assert.equal(slowB.autoSkipping, false);
  assert.equal(slowB.autoSkipped, 0);
  assert.equal(goodB.ok, 0, '迟到链路不应产生 ok 归因');

  // 下一次请求仍应真实尝试 slow（不被 skip）并在其真实 500 之后由 good 成功
  fetchLog = [];
  const okResult = await entry.request('wy', 'flac', { songmid: '1' });
  assert.equal(okResult.url, cdn);
  assert.deepEqual(fetchLog, [slow, good], 'abandoned 不应对在途后端产生 autoSkip');
  const slowB2 = backendOf(name, slowKey);
  const goodB2 = backendOf(name, goodKey);
  assert.equal(slowB2.autoSkipped, 0);
  assert.equal(slowB2.routes.wy.flac.fail, 1, '下一次真实 500 才应记路由失败');
  assert.equal(goodB2.routes.wy.flac.ok, 1);
  assert.equal(goodB2.ok, 1);
});

test('安全 P1-1：abandoned 不误伤已 HTTP 2xx 的 good 后端与在途 slow 后端，下一次两者都能真实请求', async () => {
  resetAll();
  const name = 'abandoned不误伤2xx源';
  const goodUrl = 'https://api.abandon-good.test/music/url';
  const slowUrl = 'https://api.abandon-slow.test/music/url';
  const cdnA = 'https://cdn.example.test/abandon-a.flac';
  const cdnB = 'https://cdn.example.test/abandon-b.flac';
  let delayGood = 10;
  let delaySlow = 120;
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === goodUrl) {
      await new Promise((resolve) => setTimeout(resolve, delayGood));
      return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdnA }) };
    }
    if (target === slowUrl) {
      await new Promise((resolve) => setTimeout(resolve, delaySlow));
      return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdnB }) };
    }
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeMultiRequestSource(name, [goodUrl, slowUrl]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const controller = new AbortController();
  const pending = entry.request('wy', 'flac', { songmid: '1' }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort(new Error('音源取址超时'));
  await pending.catch(() => {});
  const goodKey = 'api.abandon-good.test/music/url';
  const slowKey = 'api.abandon-slow.test/music/url';
  const goodB = backendOf(name, goodKey);
  const slowB = backendOf(name, slowKey);
  assert.equal(goodB.routes.wy.flac.ok, 0, 'abandoned 后 good 2xx 不应被记 ok');
  assert.equal(goodB.routes.wy.flac.fail, 0, 'abandoned 不应把已 2xx 的 good 记 fail');
  assert.equal(goodB.autoSkipping, false);
  assert.equal(slowB.routes.wy.flac.fail, 0, '在途 slow 不应在 abandoned 时记 fail');
  assert.equal(slowB.autoSkipping, false);
  assert.equal(slowB.autoSkipped, 0);

  // 下一次两者都健康且快速：都应真实 fetch，不被 autoSkip
  delayGood = 5;
  delaySlow = 15;
  fetchLog = [];
  const result = await entry.request('wy', 'flac', { songmid: '1' });
  assert.equal(result.url, cdnA);
  assert.deepEqual(fetchLog, [goodUrl, slowUrl], 'good/slow 都不应被跳过，均应重新真实请求');
  const goodAfter = backendOf(name, goodKey);
  assert.equal(goodAfter.routes.wy.flac.ok, 1);
  assert.equal(goodAfter.routes.wy.flac.fail, 0);
  assert.equal(goodAfter.autoSkipping, false);
  const slowAfter = backendOf(name, slowKey);
  assert.equal(slowAfter.routes.wy.flac.fail, 0);
  assert.equal(slowAfter.autoSkipped, 0);
});

test('安全 P1-1：A 返回 2xx 业务错误后 B 在途被 abort，A/B 都不被 autoSkip，后续 A 恢复或 B 出歌均成功', async () => {
  resetAll();
  const name = 'abandoned业务失败不误伤源';
  const urlA = 'https://api.a-business.test/music/url';
  const urlB = 'https://api.b-slow.test/music/url';
  const cdnA = 'https://cdn.example.test/a-good.flac';
  const cdnB = 'https://cdn.example.test/b-good.flac';
  let modeA = 'business';
  let delayB = 120;
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === urlA) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (modeA === 'ok') return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdnA }) };
      return { status: 200, headers: new Map(), text: async () => JSON.stringify({ code: 1, msg: '业务失败' }) };
    }
    if (target === urlB) {
      await new Promise((resolve) => setTimeout(resolve, delayB));
      return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdnB }) };
    }
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeBackendSource(name, [urlA, urlB]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const controller = new AbortController();
  const pending = entry.request('wy', 'flac', { songmid: '1' }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort(new Error('音源取址超时'));
  await pending.catch(() => {});
  const keyA = 'api.a-business.test/music/url';
  const keyB = 'api.b-slow.test/music/url';
  let a = backendOf(name, keyA);
  let b = backendOf(name, keyB);
  assert.equal(a.routes.wy.flac.fail, 0, 'A 返回 HTTP 2xx（业务错误）不应在 abandoned 时被记 fail');
  assert.equal(a.autoSkipping, false);
  assert.equal(b.routes.wy.flac.fail, 0, 'B 在途未完成不应被记 fail');
  assert.equal(b.autoSkipping, false);

  // A 恢复正常出歌：A 不应被 skip，第一次请求即命中 A
  modeA = 'ok';
  delayB = 10;
  fetchLog = [];
  const rA = await entry.request('wy', 'flac', { songmid: '1' });
  assert.equal(rA.url, cdnA);
  assert.deepEqual(fetchLog, [urlA], 'A 恢复后应被真实请求而不是 autoSkip');
  a = backendOf(name, keyA);
  assert.equal(a.routes.wy.flac.ok, 1);
  assert.equal(a.routes.wy.flac.fail, 0);

  // A 再返回业务错误时，B 也不应被 skip；脚本切换 B 成功
  modeA = 'business';
  fetchLog = [];
  const rB = await entry.request('wy', 'flac', { songmid: '1' });
  assert.equal(rB.url, cdnB);
  assert.deepEqual(fetchLog, [urlA, urlB], 'B 在途被 abort 后下一次仍应被真实请求并成功出歌');
  b = backendOf(name, keyB);
  assert.equal(b.routes.wy.flac.ok, 1);
  assert.equal(b.routes.wy.flac.fail, 0);
});

test('安全 P1-2：排队中 handler 的 signal 已 aborted 时，轮到它也不会执行 rawHandler/发网络', async () => {
  resetAll();
  const name = '排队中止源';
  const url = 'https://api.queueabort.test/music/url';
  const cdn = 'https://cdn.example.test/queueabort.flac';
  makeFetchMap({ [url]: { status: 200, body: JSON.stringify({ url: cdn }) } });
  setHandlerWatchdogMsForTest(50);
  try {
    await importScript(name, makeWatchdogSource(name, url));
    const entry = (await getLoadedSources()).find((item) => item.name === name);
    fetchLog = [];
    const p1 = entry.request('tx', 'flac', { songmid: '1' }, {}); // 永不 settle，占住串行槽位
    p1.catch(() => {});
    const controller = new AbortController();
    const p2 = entry.request('tx', '320k', { songmid: '1' }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('caller timeout'));
    await assert.rejects(p1, (err) => err && err.code === 'HANDLER_TIMEOUT');
    const p2Error = await p2.then(() => null, (err) => err);
    assert.ok(p2Error && p2Error.message === 'caller timeout', '已中止的排队任务应以 signal reason 拒绝');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(fetchLog.length, 0, '已中止的排队 handler 不得执行脚本或发出 HTTP');
    assert.equal(listSourceBackends(name).backends.length, 0, '不得产生任何后端运行统计');
  } finally {
    setHandlerWatchdogMsForTest();
  }
});

test('P2-1：单后端 + 无 trace 辅助 URL 不算动态多后端，不触发自动跳过', async () => {
  resetAll();
  const name = '单后端加辅助URL源';
  const auxUrl = 'https://api.aux-init.test/ping';
  const mainUrl = 'https://api.only-main.test/music/url';
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === auxUrl) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ ok: true }) };
    if (target === mainUrl) return { status: 500, headers: new Map(), text: async () => 'main fail' };
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeAuxiliarySource(name, auxUrl, mainUrl));
  fetchLog = [];
  await assert.rejects(callSource(name));
  await assert.rejects(callSource(name));
  assert.equal(fetchLog.length, 2, '单后端即使有辅助 URL 也不应被自动跳过');
  const mainB = backendOf(name, 'api.only-main.test/music/url');
  assert.equal(mainB.routes.tx['320k'].fail, 2);
  assert.equal(mainB.autoSkipped, 0);
  const loaded = await getLoadedSources();
  const entry = loaded.find((item) => item.name === name);
  assert.equal(entry.dynamicBackendCount, 1, '辅助无 trace 请求不计入动态多后端');
  assert.equal(entry.dynamicMultiBackend, false);
  assert.equal(entry.multiBackend, false);
});


test('动态多后端标记：getLoadedSources / listScripts 将运行态观察到 ≥2 后端视为多后端源', async () => {
  resetAll();
  const name = '动态标记源';
  const urls = ['https://api.dyn1.test/music/url', 'https://api.dyn2.test/music/url'];
  makeFetchMap({
    [urls[0]]: { status: 500, body: 'no' },
    [urls[1]]: { status: 200, body: JSON.stringify({ url: 'https://cdn.example.test/dyn.flac' }) },
  });
  await importScript(name, makeBackendSource(name, urls));
  await callSource(name);
  const loaded = await getLoadedSources();
  const entry = loaded.find((item) => item.name === name);
  assert.equal(entry.dynamicBackendCount, 2);
  assert.equal(entry.dynamicMultiBackend, true);
  assert.equal(entry.multiBackend, true);
  assert.equal(entry.backendCount, 2);
  assert.equal(entry.backendStatus().observedCount, 2);
  assert.equal(typeof entry.request, 'function');
  const listed = (await import('../shared/luoxue.js')).listScripts().find((item) => item.name === name);
  assert.equal(listed.dynamicMultiBackend, true);
  assert.equal(listed.dynamicBackendCount, 2);
  assert.equal(listed.multiBackend, true);
});

test('评测临时 allowlist：未选中快速失败不联网不计统计/不改策略，清除后恢复，选中集合内失败可自动跳过', async () => {
  resetAll();
  const name = '临时allowlist源';
  const bad = 'https://api.badallow.test/music/url';
  const good = 'https://api.goodallow.test/music/url';
  const cdn = 'https://cdn.example.test/allowlist.flac';
  fetchImpl = async (url) => {
    const target = String(url);
    if (target === bad) return { status: 500, headers: new Map(), text: async () => 'bad' };
    if (target === good) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
    throw new Error('unexpected ' + target);
  };
  await importScript(name, makeBackendSource(name, [bad, good]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const badKey = 'api.badallow.test/music/url';
  const goodKey = 'api.goodallow.test/music/url';
  setSourceBackendPolicy(name, badKey, { autoSkipTtlMs: 55, priority: 3 });
  const policyBefore = files.get(BACKENDS_FILE);

  // 只允许 good：bad 快速失败 BACKEND_NOT_SELECTED（脚本回退到 good），不联网、不记统计、不改策略
  entry.setBackendAllowlist([goodKey]);
  assert.deepEqual(entry.getBackendAllowlist(), [goodKey]);
  fetchLog = [];
  const r1 = await entry.request('tx', '320k', { songmid: '1' });
  assert.equal(r1.url, cdn);
  assert.deepEqual(fetchLog, [good]);
  let badB = backendOf(name, badKey);
  assert.equal(badB.calls, 0);
  assert.equal(badB.fail, 0);
  assert.equal(badB.blocked, 0);
  assert.equal(badB.autoSkipped, 0);
  assert.equal(badB.routes.tx, undefined, '未选中后端不应产生路由统计');
  assert.equal(files.get(BACKENDS_FILE), policyBefore, 'allowlist 不得修改持久化策略文件');
  assert.ok(backendOf(name, goodKey).routes.tx['320k'].ok === 1);

  // 清除 allowlist：全部恢复，bad 正常请求 500 记真实失败，good 接管成功
  entry.clearBackendAllowlist();
  assert.equal(entry.getBackendAllowlist(), null);
  fetchLog = [];
  const r2 = await entry.request('tx', '320k', { songmid: '1' });
  assert.equal(r2.url, cdn);
  assert.deepEqual(fetchLog, [bad, good]);
  badB = backendOf(name, badKey);
  assert.equal(badB.calls, 1);
  assert.equal(badB.routes.tx['320k'].fail, 1);

  // 选中集合内 bad 已失败且从未成功：下一次在 allowlist 内仍按 autoSkip 跳过 bad，good 命中
  entry.setBackendAllowlist([badKey, goodKey]);
  fetchLog = [];
  const r3 = await entry.request('tx', '320k', { songmid: '1' });
  assert.equal(r3.url, cdn);
  assert.deepEqual(fetchLog, [good], '选中集合内的失败后端仍按 autoSkip 快速跳过');
  assert.equal(backendOf(name, badKey).autoSkipped, 1);

  // 只选 bad：bad 被 autoSkip、good 未选中 BACKEND_NOT_SELECTED，不应有 fetch
  entry.setBackendAllowlist([badKey]);
  fetchLog = [];
  await assert.rejects(entry.request('tx', '320k', { songmid: '1' }));
  assert.equal(fetchLog.length, 0);
  assert.equal(backendOf(name, goodKey).calls, 3, '未选中的 good 不增加调用（此前 r1/r2/r3 共 3 次）');
  entry.clearBackendAllowlist();
});


test('P1-1 / P2-1：纯 HTTP 200 令牌辅助接口不被自动跳过、不被一键禁用；1 音频 + 1 令牌仍按单后端处理', async () => {
  resetAll();
  const name = '令牌辅助接口源';
  const bad = 'https://api.bad-token.test/music/url';
  const token = 'https://api.token-aux.test/music/token';
  const audio = 'https://api.audio-real.test/music/url';
  const cdn = 'https://cdn.example.test/token-aux.flac';
  makeFetchMap({
    [bad]: { status: 500, body: 'bad' },
    [token]: { status: 200, body: JSON.stringify({ token: 'abc', expires: 3600 }) },
    [audio]: { status: 200, body: JSON.stringify({ url: cdn }) },
  });
  await importScript(name, makeBackendSource(name, [bad, token, audio]));
  await callSource(name);
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const badKey = 'api.bad-token.test/music/url';
  const tokenKey = 'api.token-aux.test/music/token';
  const audioKey = 'api.audio-real.test/music/url';
  const tokenB = backendOf(name, tokenKey);
  assert.equal(tokenB.calls, 1);
  assert.equal(tokenB.ok, 0);
  assert.equal(tokenB.fail, 0, 'HTTP 200 辅助接口不应记真实失败');
  assert.equal(tokenB.httpOk, 1);
  assert.equal(backendOf(name, badKey).fail, 1);

  fetchLog = [];
  const r2 = await entry.request('tx', '320k', { songmid: '2' });
  assert.equal(r2.url, cdn);
  assert.deepEqual(fetchLog, [token, audio], '仅真实失败后端被自动跳过，令牌辅助接口必须照常请求');
  assert.equal(backendOf(name, tokenKey).calls, 2);
  assert.equal(backendOf(name, tokenKey).autoSkipped, 0);
  assert.equal(backendOf(name, badKey).autoSkipped, 1);

  const bulk = bulkBackendAction(
    { listSourceBackends, setSourceBackendPolicy },
    { name, action: 'disable-zero-ok' }
  );
  assert.equal(bulk.ok, true);
  assert.deepEqual(bulk.keys, [badKey]);
  assert.equal(backendOf(name, tokenKey).enabled, true);
  assert.equal(backendOf(name, audioKey).enabled, true);
  fetchLog = [];
  const r3 = await entry.request('tx', '320k', { songmid: '3' });
  assert.equal(r3.url, cdn);
  assert.deepEqual(fetchLog, [token, audio]);

  resetAll();
  const singleName = '单音频加令牌助手源';
  const token2 = 'https://api.token-helper.test/music/token';
  const audio2 = 'https://api.audio-only.test/music/url';
  const cdn2 = 'https://cdn.example.test/single-audio.flac';
  makeFetchMap({
    [token2]: { status: 200, body: JSON.stringify({ token: 'ok' }) },
    [audio2]: { status: 200, body: JSON.stringify({ url: cdn2 }) },
  });
  await importScript(singleName, makeBackendSource(singleName, [token2, audio2]));
  const singleEntry = (await getLoadedSources()).find((item) => item.name === singleName);
  const r4 = await singleEntry.request('tx', '320k', { songmid: '4' });
  assert.equal(r4.url, cdn2);
  const singleAfter = (await getLoadedSources()).find((item) => item.name === singleName);
  assert.equal(singleAfter.backendStatus().observedCount, 1, '仅真实结果后端（ok>0||fail>0）参与多后端判定');
  assert.equal(singleAfter.dynamicBackendCount, 1);
  assert.equal(singleAfter.dynamicMultiBackend, false);
  assert.equal(singleAfter.multiBackend, false);
  assert.equal(backendOf(singleName, 'api.token-helper.test/music/token').calls, 1);
  assert.equal(backendOf(singleName, 'api.token-helper.test/music/token').fail, 0);
});

test('P2-3：临时 allowlist 并发重叠拒绝（BACKEND_ALLOWLIST_BUSY），token 释放不误清当前持有者', async () => {
  resetAll();
  const name = 'allowlist并发保护源';
  const u1 = 'https://api.allow-one.test/music/url';
  const u2 = 'https://api.allow-two.test/music/url';
  const cdn = 'https://cdn.example.test/allow-token.flac';
  makeFetchMap({
    [u1]: { status: 500, body: 'no' },
    [u2]: { status: 200, body: JSON.stringify({ url: cdn }) },
  });
  await importScript(name, makeBackendSource(name, [u1, u2]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const k1 = 'api.allow-one.test/music/url';
  const k2 = 'api.allow-two.test/music/url';
  const token1 = entry.acquireBackendAllowlist([k2]);
  assert.ok(token1);
  assert.deepEqual(entry.getBackendAllowlist(), [k2]);
  assert.throws(() => entry.acquireBackendAllowlist([k1]), (err) => err && err.code === 'BACKEND_ALLOWLIST_BUSY');
  assert.equal(entry.releaseBackendAllowlist('wrong-token'), false, '错误 token 不得释放当前 allowlist');
  assert.deepEqual(entry.getBackendAllowlist(), [k2], '并发失败调用不能覆盖/清除原持有者 allowlist');
  assert.equal(entry.releaseBackendAllowlist(token1), true);
  assert.equal(entry.getBackendAllowlist(), null);
  const token2 = entry.acquireBackendAllowlist([k1]);
  assert.ok(token2 && token2 !== token1);
  assert.equal(entry.releaseBackendAllowlist(token1), false, '旧 token 不能释放新持有者');
  assert.deepEqual(entry.getBackendAllowlist(), [k1]);
  assert.equal(entry.releaseBackendAllowlist(token2), true);
  assert.equal(entry.getBackendAllowlist(), null);
});

test('m00940：request 返回 backendTrace 摘要（状态/HTTP/耗时/响应预览截断），未选中后端记录 not-selected 且零统计', async () => {
  resetAll();
  const name = 'trace摘要源';
  const bad = 'https://api.trace-bad.test/music/url';
  const good = 'https://api.trace-good.test/music/url';
  const cdn = 'https://cdn.example.test/trace.flac';
  const longBody = JSON.stringify({ url: cdn, pad: 'x'.repeat(800) });
  makeFetchMap({
    [bad]: { status: 500, body: 'backend failed body' },
    [good]: { status: 200, body: longBody },
  });
  await importScript(name, makeBackendSource(name, [bad, good]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  let captured = null;
  const r1 = await entry.request('tx', 'flac', { songmid: 'trace1' }, { onTrace: (list) => { captured = list; } });
  assert.equal(r1.url, cdn);
  assert.ok(Array.isArray(captured));
  assert.equal(captured.length, 2);
  assert.equal(captured[0].backendKey, 'api.trace-bad.test/music/url');
  assert.equal(captured[0].status, 'failed');
  assert.equal(captured[0].statusCode, 500);
  assert.equal(captured[0].route.platform, 'tx');
  assert.equal(captured[0].route.quality, 'flac');
  assert.ok(captured[0].responsePreview.includes('backend failed body'));
  assert.ok(captured[0].durationMs >= 0);
  assert.equal(captured[1].backendKey, 'api.trace-good.test/music/url');
  assert.equal(captured[1].status, 'ok');
  assert.equal(captured[1].statusCode, 200);
  assert.equal(captured[1].responsePreview.length, 300, '响应体预览截断到 300 字');
  assert.equal(captured[1].responseTruncated, true);
  assert.ok(Array.isArray(r1.backendTrace), '成功后返回 backendTrace 供评测 cell 使用');
  assert.deepEqual(r1.backendTrace, captured);

  const token = entry.acquireBackendAllowlist(['api.trace-good.test/music/url']);
  fetchLog = [];
  captured = null;
  const r2 = await entry.request('tx', 'flac', { songmid: 'trace2' }, { onTrace: (list) => { captured = list; } });
  assert.equal(r2.url, cdn);
  assert.deepEqual(fetchLog, [good]);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].status, 'not-selected');
  assert.equal(captured[0].label, '未选中');
  assert.equal(captured[0].notSelected, true);
  assert.equal(captured[0].statusCode, 0);
  assert.equal(captured[0].error, 'backend not selected');
  assert.equal(captured[1].status, 'ok');
  assert.equal(backendOf(name, 'api.trace-bad.test/music/url').calls, 1, 'not-selected 不得增加调用统计');
  assert.equal(backendOf(name, 'api.trace-good.test/music/url').calls, 2);
  assert.equal(entry.releaseBackendAllowlist(token), true);
});


test('df35772 P1/P2-1：辅助/令牌接口首次 500 后恢复 200，不被一键禁用、不被 autoSkip、不计入多后端', async () => {
  resetAll();
  const name = '瞬时失败辅助接口源';
  const token = 'https://api.aux.test/token?x=1';
  const main = 'https://api.main.test/song/url?mid=1';
  const cdn = 'https://cdn.example.test/transient-aux.flac';
  let tokenCalls = 0;
  makeFetchMap((url) => {
    if (url === token) {
      tokenCalls++;
      return { status: tokenCalls === 1 ? 500 : 200, body: tokenCalls === 1 ? 'transient' : JSON.stringify({ token: 't', expires: 100 }) };
    }
    if (url === main) return { status: 200, body: JSON.stringify({ url: cdn }) };
    throw new Error('unexpected ' + url);
  });
  await importScript(name, makeBackendSource(name, [token, main]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const tokenKey = 'api.aux.test/token';
  fetchLog = [];
  for (let i = 0; i < 3; i++) {
    const hit = await entry.request('tx', '320k', { songmid: 'aux-' + i });
    assert.equal(hit.url, cdn);
  }
  assert.deepEqual(fetchLog, [token, main, token, main, token, main], '辅助接口恢复后每次仍应真实请求，不能被 autoSkip 或禁用');
  const tokenB = backendOf(name, tokenKey);
  assert.equal(tokenB.calls, 3);
  assert.equal(tokenB.fail, 1, '历史失败保留计数');
  assert.equal(tokenB.ok, 0);
  assert.equal(tokenB.httpOk, 2);
  assert.equal(tokenB.lastRequestOk, true, '最后一次请求已恢复成功');
  assert.equal(tokenB.lastStatus, 200);
  assert.equal(tokenB.consecutiveFailures, 0);
  assert.equal(tokenB.musicCandidate, false);
  assert.equal(tokenB.autoSkipped, 0);
  const bulk = bulkBackendAction({ listSourceBackends, setSourceBackendPolicy }, { name, action: 'disable-zero-ok' });
  assert.equal(bulk.matched, 0, '瞬时失败后恢复的辅助接口不属于 0 成功后端');
  assert.deepEqual(bulk.keys, []);
  assert.equal(backendOf(name, tokenKey).enabled, true);
  const entryAfter = (await getLoadedSources()).find((item) => item.name === name);
  assert.equal(entryAfter.backendStatus('tx').observedCount, 1, '辅助接口不计入动态多后端观察数');
  assert.equal(entryAfter.dynamicMultiBackend, false);
  assert.equal(entryAfter.multiBackend, false);

  // 辅助接口即使当前仍失败，因为不是音乐候选后端，也不应被一键禁用
  resetAll();
  const name2 = '持续失败辅助接口源';
  const token2 = 'https://api.aux-fail.test/token';
  const main2 = 'https://api.main2.test/song/url';
  makeFetchMap({
    [token2]: { status: 500, body: 'bad' },
    [main2]: { status: 200, body: JSON.stringify({ url: cdn }) },
  });
  await importScript(name2, makeBackendSource(name2, [token2, main2]));
  await callSource(name2);
  const t2 = backendOf(name2, 'api.aux-fail.test/token');
  assert.equal(t2.lastRequestOk, false);
  assert.equal(t2.musicCandidate, false);
  const bulk2 = bulkBackendAction({ listSourceBackends, setSourceBackendPolicy }, { name: name2, action: 'disable-zero-ok' });
  assert.deepEqual(bulk2.keys, [], '辅助接口不是音乐候选后端，不应被一键禁用');
});

function makeVkeysRangeProbeSource(name, auxUrl, apiUrl, mediaUrl, platform = 'tx') {
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      _lx[${lit('request')}](${lit(auxUrl)}, { method: ${lit('GET')}, timeout: 1500 }, function () {
        _lx[${lit('request')}](${lit(apiUrl)}, { method: ${lit('GET')}, timeout: 1500 }, function (err, resp, body) {
          if (err || !resp || resp.statusCode < 200 || resp.statusCode >= 300) { reject(err || new Error('api')); return; }
          var u = '';
          try { var parsed = JSON.parse(body || ''); u = (parsed.data && parsed.data.url) || parsed.url || ''; } catch (e) { u = ''; }
          if (!u) { reject(new Error('no url')); return; }
          _lx[${lit('request')}](${lit(mediaUrl)}, { method: ${lit('GET')}, headers: { Range: ${lit('bytes=0-1')} }, timeout: 1500 }, function () {
            resolve(u);
          });
        });
      });
    });
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  return source;
}

test('评测详情分类：vkeys 返回 URL + 直链 Range 206 标直链成功，无 URL 的 200 辅助标无结果/未采用', async () => {
  resetAll();
  const name = '直链Range206源';
  const aux = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
  const api = 'https://api.vkeys.cn/music/tencent/song/link?mid=1';
  const media = 'https://ws.stream.qqmusic.qq.com/stream/abc.flac?guid=1';
  makeFetchMap({
    [aux]: { status: 200, body: JSON.stringify({ code: 0, data: {} }) },
    [api]: { status: 200, body: JSON.stringify({ data: { url: media } }) },
    [media]: { status: 206, headers: { 'content-type': 'audio/flac' }, body: 'fLaC' },
  });
  await importScript(name, makeVkeysRangeProbeSource(name, aux, api, media));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  let captured = null;
  const hit = await entry.request('tx', 'flac', { songmid: 'range206' }, { onTrace: (list) => { captured = list; } });
  assert.equal(hit.url, media);
  assert.ok(Array.isArray(hit.backendTrace));
  assert.equal(hit.backendTrace.length, 3);
  const auxTrace = hit.backendTrace.find((item) => item.backendKey === 'u.y.qq.com/cgi-bin/musicu.fcg');
  const apiTrace = hit.backendTrace.find((item) => item.backendKey === 'api.vkeys.cn/music/tencent/song/link');
  const mediaTrace = hit.backendTrace.find((item) => item.backendKey.startsWith('ws.stream.qqmusic.qq.com/'));
  assert.ok(auxTrace && apiTrace && mediaTrace, '三个请求都应进入 trace 摘要');
  assert.equal(apiTrace.status, 'ok');
  assert.equal(apiTrace.label, '成功');
  assert.equal(mediaTrace.status, 'media-ok', '直链 HTTP 206 应标媒体成功而非未产出');
  assert.match(mediaTrace.label, /直链成功|媒体成功/);
  assert.equal(mediaTrace.statusCode, 206);
  assert.equal(mediaTrace.contentType, 'audio/flac');
  assert.equal(auxTrace.status, 'no-result', 'HTTP 200 但未产出 URL 的辅助接口标无结果/未采用');
  assert.equal(auxTrace.label, '无结果/未采用');
  assert.notEqual(mediaTrace.status, 'unattributed');
  assert.deepEqual(captured, hit.backendTrace);
});

test('评审 7ebfecf P1：musicu.fcg 官方 JSON 辅助接口一次 500 后恢复 200 不被 autoSkip/不计 observed；真正产出与显式音频路径可标候选', async () => {
  resetAll();
  const name = 'musicu辅助接口源';
  const aux = 'https://u.y.qq.com/cgi-bin/musicu.fcg?format=json';
  const main = 'https://api.opaque-audio.test/song/url?mid=1';
  const cdn = 'https://cdn.example.test/musicu-recover.flac';
  let auxCalls = 0;
  makeFetchMap((url) => {
    if (url === aux) {
      auxCalls++;
      return { status: auxCalls === 1 ? 500 : 200, body: auxCalls === 1 ? 'upstream error' : JSON.stringify({ code: 0, data: { sip: [] } }) };
    }
    if (url === main) return { status: 200, body: JSON.stringify({ url: cdn }) };
    throw new Error('unexpected ' + url);
  });
  await importScript(name, makeBackendSource(name, [aux, main]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const auxKey = 'u.y.qq.com/cgi-bin/musicu.fcg';
  const mainKey = 'api.opaque-audio.test/song/url';
  fetchLog = [];
  for (let i = 0; i < 3; i++) {
    const hit = await entry.request('tx', '320k', { songmid: 'musicu-' + i });
    assert.equal(hit.url, cdn);
  }
  assert.deepEqual(fetchLog, [aux, main, aux, main, aux, main], 'musicu.fcg 恢复后每次都真实请求，不应被 autoSkip');
  const auxB = backendOf(name, auxKey);
  assert.equal(auxB.calls, 3);
  assert.equal(auxB.fail, 1);
  assert.equal(auxB.lastRequestOk, true);
  assert.equal(auxB.lastStatus, 200);
  assert.equal(auxB.musicCandidate, false, 'musicu.fcg 不得被裸 music 子串误判为音乐候选');
  assert.equal(auxB.autoSkipped, 0);
  const mainB = backendOf(name, mainKey);
  assert.equal(mainB.ok, 3);
  assert.equal(mainB.musicCandidate, true);
  const observed = entry.backendStatus('tx').observedCount;
  assert.equal(observed, 1, '辅助接口无产出不计入多后端观察；仅真正产出的音频后端计入');
  assert.equal(entry.dynamicMultiBackend, false);

  // 不透明路径即使没有显式 audio 关键词，产出结果后也应标 musicCandidate 并计入 observed
  resetAll();
  const opaqueName = '不透明路径产出源';
  const opaque = 'https://api.opaque.test/lx/api/qs.php';
  makeFetchMap({ [opaque]: { status: 200, body: JSON.stringify({ url: cdn }) } });
  await importScript(opaqueName, makeBackendSource(opaqueName, [opaque]));
  const opaqueEntry = (await getLoadedSources()).find((item) => item.name === opaqueName);
  const opaqueHit = await opaqueEntry.request('tx', '320k', { songmid: 'opaque-1' });
  assert.equal(opaqueHit.url, cdn);
  const opaqueB = backendOf(opaqueName, 'api.opaque.test/lx/api/qs.php');
  assert.equal(opaqueB.ok, 1);
  assert.equal(opaqueB.musicCandidate, true, '真实产出结果的后端应提升为音乐候选');
  assert.ok(opaqueEntry.backendStatus('tx').observedCount >= 1);
});

test('评审 7ebfecf P2：trace 整体失败时 HTTP 200 辅助接口不被记失败/不清 lastRequestOk；候选音频后端才记归因失败', async () => {
  resetAll();
  const name = '失败trace辅助不误伤源';
  const aux = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
  const candidate = 'https://api.noresult.test/music/url';
  makeFetchMap({
    [aux]: { status: 200, body: JSON.stringify({ code: 0, data: {} }) },
    [candidate]: { status: 200, body: JSON.stringify({ code: 200, msg: 'no url' }) },
  });
  await importScript(name, makeBackendSource(name, [aux, candidate]));
  await assert.rejects(callSource(name));
  const auxB = backendOf(name, 'u.y.qq.com/cgi-bin/musicu.fcg');
  const candB = backendOf(name, 'api.noresult.test/music/url');
  assert.equal(auxB.calls, 1);
  assert.equal(auxB.httpOk, 1);
  assert.equal(auxB.fail, 0, 'HTTP 200 辅助接口不因整体失败被记失败');
  assert.equal(auxB.lastRequestOk, true);
  assert.equal(auxB.lastStatus, 200);
  assert.equal(auxB.lastError, '');
  assert.equal(auxB.musicCandidate, false);
  assert.equal(candB.httpOk, 1);
  assert.equal(candB.fail, 1, '显式音频候选 HTTP 200 未产出应记归因失败');
  assert.equal(candB.lastRequestOk, false);
  assert.equal(candB.lastError, 'backend 200');
});

test('live 重试探测：retryBypass 可绕过 autoSkip/冷却一次，但 enabled=false 仍保持阻断', async () => {
  resetAll();
  const name = 'live重试放行源';
  const bad = 'https://api.live-bad.test/music/url';
  const good = 'https://api.live-good.test/music/url';
  const cdn = 'https://cdn.example.test/live-bypass.flac';
  makeFetchMap({
    [bad]: { status: 500, body: 'bad' },
    [good]: { status: 200, body: JSON.stringify({ url: cdn }) },
  });
  await importScript(name, makeBackendSource(name, [bad, good]));
  const entry = (await getLoadedSources()).find((item) => item.name === name);
  const badKey = 'api.live-bad.test/music/url';
  setSourceBackendPolicy(name, badKey, { failureThreshold: 1, cooldownMs: 10000, autoSkipTtlMs: 10000 });

  // 首次 live 失败：进入冷却 + 路由 fail，下一次普通请求被 autoSkip/冷却快速跳过
  fetchLog = [];
  assert.equal((await entry.request('tx', '320k', { songmid: 'l1' })).url, cdn);
  assert.deepEqual(fetchLog, [bad, good]);
  fetchLog = [];
  assert.equal((await entry.request('tx', '320k', { songmid: 'l2' })).url, cdn);
  assert.deepEqual(fetchLog, [good], '冷却/autoSkip 生效，普通请求跳过坏后端');

  // live 重试上下文：绕过 autoSkip/冷却，允许重新真实探测 bad 一次
  fetchLog = [];
  assert.equal((await entry.request('tx', '320k', { songmid: 'l3' }, { live: true, retryBypass: true })).url, cdn);
  assert.deepEqual(fetchLog, [bad, good], 'live 重试应绕过 autoSkip/冷却试探一次');

  // 用户手动 enabled=false 不受 retryBypass 影响
  setSourceBackendPolicy(name, badKey, { enabled: false, resetCooldown: true });
  fetchLog = [];
  assert.equal((await entry.request('tx', '320k', { songmid: 'l4' }, { live: true, retryBypass: true })).url, cdn);
  assert.deepEqual(fetchLog, [good], '手动禁用后端在 live 重试中仍被阻断');
});
