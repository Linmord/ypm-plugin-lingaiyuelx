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
} = await import('../shared/luoxue.js');
const { normalizeBackendKey, BACKENDS_FILE } = await import('../shared/lx-backends.js');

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
      headers: new Map(),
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
  assert.equal(defTwo.cooldownMs, 300000);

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
  setSourceBackendPolicy(name, 'overflow:other', { failureThreshold: 100, cooldownMs: 0 });
  await assert.rejects(callSource(name));
  assert.equal(fetchLog.length, 90, '隐藏在脚本里的后端都应被尝试');
  const listed = listSourceBackends(name);
  assert.ok(listed.backends.length <= 80, '单源后端数量必须有上限，实际 ' + listed.backends.length);
  assert.equal(listed.backends.length, 80);
  const overflow = backendOf(name, 'overflow:other');
  assert.equal(overflow.calls, 11, '第 80~90 个不同后端应归入 overflow 桶（含策略项）');
  assert.ok(listed.backends.some((b) => b.key === 'overflow:other'));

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
  await importScript(name, makeBackendSource(name, [url]));
  setSourceBackendPolicy(name, url, { failureThreshold: 2, cooldownMs: 40 });
  await assert.rejects(callSource(name));
  await assert.rejects(callSource(name));
  let b = backendOf(name, 'api.halfopen.test/music/url');
  assert.equal(b.coolingDown, true);
  assert.equal(b.fail, 2);

  await new Promise((resolve) => setTimeout(resolve, 65));
  let release;
  fetchLog = [];
  fetchImpl = async () => new Promise((resolve) => { release = resolve; });
  const p1 = callSource(name);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const p2 = callSource(name);
  await assert.rejects(p2);
  assert.equal(fetchLog.length, 1, '半开期间只允许一次真实试探请求');
  release({ status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) });
  const result = await p1;
  assert.equal(result.url, cdn);
  b = backendOf(name, 'api.halfopen.test/music/url');
  assert.equal(b.ok, 1);
  assert.equal(b.coolingDown, false);
  assert.equal(b.consecutiveFailures, 0);
  assert.equal(b.halfOpenInFlight, false);
});

test('后端级 maxConcurrent / minIntervalMs 限流生效，默认策略不改变原有行为', async () => {
  resetAll();
  const name = '限流源';
  const url = 'https://api.throttle.test/music/url';
  const cdn = 'https://cdn.example.test/throttle.flac';
  await importScript(name, makeBackendSource(name, [url]));
  const times = [];
  fetchImpl = async () => {
    times.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
  };
  setSourceBackendPolicy(name, url, { maxConcurrent: 1, minIntervalMs: 50 });
  const [r1, r2] = await Promise.all([callSource(name), callSource(name)]);
  assert.equal(r1.url, cdn);
  assert.equal(r2.url, cdn);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 35, '第二个请求应等首个完成并满足最小间隔，实际间隔 ' + (times[1] - times[0]));
  const b = backendOf(name, 'api.throttle.test/music/url');
  assert.equal(b.calls, 2);
  assert.equal(b.ok, 2);
  assert.equal(b.inFlight, 0);
});
