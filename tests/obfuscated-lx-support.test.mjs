// 混淆洛雪 LX 音源的动态校验回归测试。
// 覆盖：无明文 globalThis.lx / EVENT_NAMES 的混淆脚本导入与取址、importFromUrl、
// 动态探测超时与定时器清理、HTML / 空 / 过短 / 过大 / 语法错误拒绝、
// fetchScriptPlayer 与 refreshScriptOrigin 的自动更新闸门。
// 运行：node --test tests/obfuscated-lx-support.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
let fetchImpl = async () => { throw new Error('未预期的 fetch'); };

globalThis.host = {
  __console: true, // 阻止 importScript 触发播放器侧自动维护定时器
  dir: '/tmp/fake-plugin',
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
globalThis.fetch = (...args) => fetchImpl(...args);

const originalWarn = console.warn;
console.warn = () => {};
after(() => { console.warn = originalWarn; });

const {
  importScript, importFromUrl, probeScript, listScripts, getLoadedSources,
  fetchScriptPlayer, refreshScriptOrigin,
} = await import('../shared/luoxue.js');

const STORE_FILE = 'luoxue/scripts.json';

/**
 * 构造混淆风格的洛雪音源：字符串数组 + charCodeAt 解码得到 lx / on / send /
 * inited / request 等标识符，全文不出现明文 `globalThis.lx` 或 `EVENT_NAMES`。
 */
function makeObfuscatedSource(options = {}) {
  const {
    platform = 'tx',
    asyncInit = false,
    asyncInitDelay = 15,
    noInited = false,
    noRequest = false,
    timerLeak = false,
    throwOnRun = false,
  } = options;
  const words = [
    'lx', 'on', 'send', 'inited', 'request', 'status', 'sources', 'qualitys',
    'https://lx-test.example/', '.flac',
  ];
  const table = words.map((w) => Array.from(w).map((c) => c.charCodeAt(0)).join('|')).join('","');
  const result = `/* @name 混淆动态校验测试源 */
(function (_0x1) {
  var _0x2 = ["${table}"];
  var _0x3 = function (i) { return String.fromCharCode.apply(null, _0x2[i].split('|').map(Number)); };
  var _0x4 = globalThis[_0x3(0)];
  ${throwOnRun ? 'throw new Error("混淆脚本运行时异常");' : ''}
  ${timerLeak ? 'setTimeout(function () { globalThis.__lxProbeLeak = true; }, 400);' : ''}
  ${noRequest ? '' : `_0x4[_0x3(1)](_0x3(4), function (arg) {
    return _0x3(8) + arg.source + _0x3(9);
  });`}
  var _0x5 = {};
  _0x5[_0x3(5)] = true;
  var _0x6 = {};
  _0x6["${platform}"] = { name: "${platform}", qualitys: ['128k', '320k', 'flac'] };
  _0x5[_0x3(6)] = _0x6;
  var _0x7 = function () { ${noInited ? '' : `_0x4[_0x3(2)](_0x3(3), _0x5);`} };
  ${asyncInit ? 'setTimeout(_0x7, ' + asyncInitDelay + ');' : '_0x7();'}
})(1);
`;
  assert.doesNotMatch(result, /globalThis\.lx|EVENT_NAMES/);
  return result;
}

const HTML_PAGE = '<!DOCTYPE html>\n<html><head><title>522 Origin Connection Time-out</title></head><body>error</body></html>\n' + 'x'.repeat(120);
const SYNTAX_ERROR = '/* @name 语法错误源 */\n(function(){ const = ; })();\n' + '// '.repeat(40);

function mockFetch(map) {
  fetchImpl = async (url, init) => {
    const key = String(url);
    const entry = typeof map === 'function' ? map(key, init) : map[key];
    if (!entry) throw new Error('未预期的地址：' + key);
    if (entry instanceof Error) throw entry;
    const body = typeof entry === 'function' ? entry(url, init) : entry;
    return {
      ok: body.ok !== false,
      status: body.status || 200,
      text: async () => body.text,
    };
  };
}

function resetState() {
  storage.clear();
  files.clear();
  delete globalThis.__lxProbeLeak;
  delete globalThis.lx;
}

test('混淆风格音源（无明文 globalThis.lx / EVENT_NAMES）可导入并正常取址', async () => {
  resetState();
  const source = makeObfuscatedSource({ platform: 'tx' });
  const info = await importScript('混淆测试源', source);
  assert.deepEqual(info.sources, ['tx']);
  assert.equal(listScripts().some((x) => x.name === '混淆测试源'), true);
  const loaded = await getLoadedSources();
  const entry = loaded.find((x) => x.name === '混淆测试源');
  assert.ok(entry);
  assert.deepEqual(entry.sources, ['tx']);
  const got = await entry.request('tx', '320k', { id: '001xu6nK47SZjH' });
  assert.equal(got.url, 'https://lx-test.example/tx.flac');
  assert.equal(globalThis.lx, undefined, 'globalThis.lx 必须已恢复');
});

test('异步 send(inited) 的混淆脚本也能通过 importScript 与 probeScript', async () => {
  resetState();
  const source = makeObfuscatedSource({ platform: 'wy', asyncInit: true });
  const probe = await probeScript('异步混淆源', source, { timeoutMs: 300 });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.sources, ['wy']);
  const info = await importScript('异步混淆源', source);
  assert.deepEqual(info.sources, ['wy']);
});

test('importFromUrl：混淆脚本成功，HTML 错误页与语法错误明确失败', async () => {
  resetState();
  const source = makeObfuscatedSource({ platform: 'tx' });
  mockFetch({
    'https://example.com/obf.js': { text: source },
    'https://example.com/404.html': { text: HTML_PAGE },
    'https://example.com/bad.js': { text: SYNTAX_ERROR },
    'https://example.com/empty.js': { text: '   ' },
  });
  const ok = await importFromUrl('URL 混淆源', 'https://example.com/obf.js');
  assert.deepEqual(ok.sources, ['tx']);
  assert.equal(ok.from, 'https://example.com/obf.js');
  await assert.rejects(
    () => importFromUrl('错误页', 'https://example.com/404.html'),
    /返回了网页|不是洛雪音源脚本/,
  );
  await assert.rejects(
    () => importFromUrl('语法错误', 'https://example.com/bad.js'),
    /语法错误/,
  );
  await assert.rejects(
    () => importFromUrl('空文件', 'https://example.com/empty.js'),
    /下载到的脚本是空的|不像洛雪音源脚本/,
  );
  assert.equal(listScripts().some((x) => x.name === '错误页'), false);
  assert.equal(listScripts().some((x) => x.name === '语法错误'), false);
});

test('probeScript：合法 JS 但未初始化 / 未注册 request 回调均失败，且无定时器泄漏', async () => {
  resetState();
  const noInited = makeObfuscatedSource({ noInited: true, timerLeak: true });
  const a = await probeScript('未初始化', noInited, { timeoutMs: 120 });
  assert.equal(a.ok, false);
  assert.match(a.reason, /没有完成初始化/);
  assert.equal(globalThis.lx, undefined, 'globalThis.lx 必须恢复');

  delete globalThis.__lxProbeLeak;
  const noRequest = makeObfuscatedSource({ noRequest: true, timerLeak: true });
  const b = await probeScript('未注册音源', noRequest, { timeoutMs: 120 });
  assert.equal(b.ok, false);
  assert.match(b.reason, /没有注册 request 回调|未注册任何音源/);

  // 探测中脚本注册了一个 400ms 定时器；探测结束后等待它本应触发的时刻，
  // 若 clearTimerRuntime 有遗漏，__lxProbeLeak 会被置为 true。
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(globalThis.__lxProbeLeak, undefined, '失败探测残留了脚本定时器');
});

test('probeScript：语法错误 / 执行异常 / 过短 / 过大 / HTML 均被拒绝', async () => {
  resetState();
  for (const [label, source, pattern] of [
    ['语法错误', SYNTAX_ERROR, /语法错误/],
    ['执行异常', makeObfuscatedSource({ throwOnRun: true }), /执行失败：混淆脚本运行时异常/],
    ['过短', 'var a = 1;', /内容过短/],
    ['过大', '/* @name 超大源 */\n' + 'a'.repeat(4 * 1024 * 1024 + 10), /内容过大/],
    ['HTML', HTML_PAGE, /返回了网页/],
  ]) {
    const result = await probeScript(label, source, { timeoutMs: 120 });
    assert.equal(result.ok, false, label);
    assert.match(result.reason, pattern, label);
  }
  assert.equal(globalThis.lx, undefined);
});

test('probeScript：不持久化、不污染 loaded / 顺序 / 存储', async () => {
  resetState();
  const source = makeObfuscatedSource();
  const beforeList = JSON.stringify(listScripts());
  const beforeStorage = JSON.stringify([...storage]);
  const beforeFiles = JSON.stringify([...files]);
  const probe = await probeScript('只探测', source, { timeoutMs: 120 });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.sources, ['tx']);
  assert.equal(JSON.stringify(listScripts()), beforeList);
  assert.equal(JSON.stringify([...storage]), beforeStorage);
  assert.equal(JSON.stringify([...files]), beforeFiles);
  assert.equal(globalThis.lx, undefined);
});

test('fetchScriptPlayer：接受混淆合法脚本，拒绝 HTML 与无初始化脚本', async () => {
  resetState();
  const source = makeObfuscatedSource({ platform: 'kg' });
  mockFetch({
    'https://example.com/mirror/obf.js': { text: source },
    'https://example.com/mirror/page.html': { text: HTML_PAGE },
    'https://example.com/mirror/plain.js': { text: makeObfuscatedSource({ noInited: true }) },
  });
  const ok = await fetchScriptPlayer({ name: '混淆订阅源', urls: ['https://example.com/mirror/obf.js'] });
  assert.equal(ok.text, source);
  assert.equal(ok.url, 'https://example.com/mirror/obf.js');
  await assert.rejects(
    () => fetchScriptPlayer({ name: '网页', urls: ['https://example.com/mirror/page.html'] }),
    /返回了网页/,
  );
  await assert.rejects(
    () => fetchScriptPlayer({ name: '普通 JS', urls: ['https://example.com/mirror/plain.js'] }),
    /不是洛雪音源脚本.*没有完成初始化/,
  );
});

test('refreshScriptOrigin：混淆新版通过才写回 STORE_FILE，HTML 新版不覆盖旧好脚本', async () => {
  resetState();
  const oldSource = makeObfuscatedSource({ platform: 'tx' });
  const newSource = makeObfuscatedSource({ platform: 'wy' });
  files.set(STORE_FILE, JSON.stringify({
    version: 1,
    scripts: [{ name: '自动更新源', source: oldSource, origin: 'https://example.com/latest.js', importedAt: 1 }],
    order: ['自动更新源'],
  }));
  const item = { name: '自动更新源', source: oldSource, origin: 'https://example.com/latest.js' };

  mockFetch({ 'https://example.com/latest.js': { text: HTML_PAGE } });
  await assert.rejects(() => refreshScriptOrigin(item), /新版洛雪脚本校验失败.*返回了网页/);
  assert.equal(JSON.parse(files.get(STORE_FILE)).scripts[0].source, oldSource, 'HTML 不能覆盖旧脚本');

  mockFetch({ 'https://example.com/latest.js': { text: newSource } });
  const changed = await refreshScriptOrigin(item);
  assert.equal(changed, true);
  assert.equal(JSON.parse(files.get(STORE_FILE)).scripts[0].source, newSource);
});

test('refreshScriptOrigin：fingerprint 未变直接返回 false，不重复执行 probeScript', async () => {
  resetState();
  const oldSource = makeObfuscatedSource({ platform: 'tx' });
  // 与 item.source 完全一致的「合法 JS 但不会 send(inited)」内容：
  // 若先跑 probeScript 会抛「没有完成初始化」；先比对 fingerprint 则应直接返回 false。
  const unchanged = makeObfuscatedSource({ noInited: true });
  assert.notEqual(unchanged, oldSource);
  files.set(STORE_FILE, JSON.stringify({
    version: 1,
    scripts: [{ name: '自动更新源', source: oldSource, origin: 'https://example.com/latest.js', importedAt: 1 }],
    order: ['自动更新源'],
  }));
  mockFetch({ 'https://example.com/latest.js': { text: unchanged } });
  const changed = await refreshScriptOrigin({
    name: '自动更新源', source: unchanged, origin: 'https://example.com/latest.js',
  });
  assert.equal(changed, false);
  assert.equal(JSON.parse(files.get(STORE_FILE)).scripts[0].source, oldSource);
});

test('PROBE_WAIT 与 INITED_WAIT 一致：1700ms 异步 inited 的混淆源经订阅/自动更新通过', async () => {
  resetState();
  const slowSource = makeObfuscatedSource({ platform: 'mg', asyncInit: true, asyncInitDelay: 1700 });
  const url = 'https://example.com/mirror/slow.js';
  mockFetch({ [url]: { text: slowSource } });
  const got = await fetchScriptPlayer({ name: '慢初始化混淆源', urls: [url] });
  assert.equal(got.text, slowSource);
  const oldSource = makeObfuscatedSource({ platform: 'tx' });
  files.set(STORE_FILE, JSON.stringify({
    version: 1,
    scripts: [{ name: '慢初始化混淆源', source: oldSource, origin: url, importedAt: 1 }],
    order: ['慢初始化混淆源'],
  }));
  const changed = await refreshScriptOrigin({ name: '慢初始化混淆源', source: oldSource, origin: url });
  assert.equal(changed, true);
  assert.equal(JSON.parse(files.get(STORE_FILE)).scripts[0].source, slowSource);
});

test('体积上限统一 4MB：2～4MB 混淆源放行，超 4MB 明确报内容过大', async () => {
  resetState();
  const bigSource = makeObfuscatedSource({ platform: 'wy' }) + '\n/* ' + 'p'.repeat(3 * 1024 * 1024) + ' */\n';
  const tooBig = '/* @name 超大源 */\n' + 'x'.repeat(4 * 1024 * 1024 + 10);
  assert.ok(bigSource.length > 2 * 1024 * 1024 && bigSource.length <= 4 * 1024 * 1024);
  const probe = await probeScript('3MB 混淆源', bigSource);
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.sources, ['wy']);
  mockFetch({
    'https://example.com/big.js': { text: bigSource },
    'https://example.com/too-big.js': { text: tooBig },
  });
  const imported = await importFromUrl('3MB 混淆源', 'https://example.com/big.js');
  assert.deepEqual(imported.sources, ['wy']);
  const fetched = await fetchScriptPlayer({ name: '3MB 订阅源', urls: ['https://example.com/big.js'] });
  assert.equal(fetched.text, bigSource);
  await assert.rejects(
    () => fetchScriptPlayer({ name: '超大订阅源', urls: ['https://example.com/too-big.js'] }),
    (e) => /下载失败：内容过大/.test(e.message) && !/不是洛雪音源脚本：内容过大/.test(e.message),
  );
});

test('console/sources.mjs 订阅下载：轻量校验放行混淆脚本，拒绝 HTML 与语法错误', async () => {
  resetState();
  const { createSourceManager } = await import('../console/sources.mjs');
  const obfSource = makeObfuscatedSource({ platform: 'tx' }) + '\n/* ' + 'p'.repeat(3 * 1024 * 1024) + ' */\n';
  const imported = [];
  mockFetch((url) => {
    if (String(url).includes('lx-source.js')) return { text: obfSource };
    if (String(url).includes('lumen.js') && String(url).includes('jsdelivr.net')) return { text: SYNTAX_ERROR };
    if (String(url).includes('lumen.js') && String(url).includes('raw.githubusercontent.com')) {
      return { text: '/* @name 超大源 */\n' + 'x'.repeat(4 * 1024 * 1024 + 10) };
    }
    return { text: HTML_PAGE };
  });
  const manager = createSourceManager({
    getApi: async () => ({ listSources: () => [], importSource: async (item) => imported.push(item) }),
    files: {
      readText: (name) => files.get('console:' + name) ?? '',
      write: (name, text) => files.set('console:' + name, text),
    },
    log: () => {},
    getSettings: () => ({}),
  });
  assert.deepEqual(manager.startSync('manual', { autoCheck: false }), { started: true });
  for (let i = 0; i < 100 && (await manager.getState()).subscription.syncing; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const state = await manager.getState();
  assert.equal(state.subscription.syncing, false);
  assert.equal(imported.length, 1, '仅混淆合法脚本放行给插件侧动态校验');
  assert.equal(imported[0].source, obfSource);
  assert.ok(imported[0].meta.origin.includes('lx-source.js'));
  const failedText = JSON.stringify(state.subscription.lastResult?.failed || []) +
    JSON.stringify(state.subscription.lastError || '');
  assert.match(failedText, /返回了网页|语法错误|内容过大/);
});
