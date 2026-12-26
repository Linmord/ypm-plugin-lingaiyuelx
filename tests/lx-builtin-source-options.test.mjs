// 内置音源直选（5 个内置订阅源）+ 原手动改名控制台指定平台 回归测试（全部离线 mock）
// 运行：node --test tests/lx-builtin-source-options.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const plugin = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const sourceModeSetting = (plugin.settings || []).find((item) => item && item.key === 'sourceMode');
const html = readFileSync(new URL('../console/index.html', import.meta.url), 'utf8');

const storage = new Map();
const files = new Map();
const settings = {
  officialBridge: 'off',
  quality: 'auto_best',
  sourceMode: 'auto',
  sourceName: '',
};
const toasts = [];
let warnLogs = [];
const originalWarn = console.warn;
console.warn = (...args) => { warnLogs.push(args.map(String).join(' ')); };

const BUILTIN = [
  ['builtin:hebijunge/musicfree-plugins', '六源合一', 'hebijunge/musicfree-plugins'],
  ['builtin:dialen2/lx-music-source', 'Dialen音源', 'dialen2/lx-music-source'],
  ['builtin:Miao-moe/Lumen-Music-Source', '拾光音源', 'Miao-moe/Lumen-Music-Source'],
  ['builtin:liuyunss/LX-source', 'liuyunss/LX-source', 'liuyunss/LX-source'],
  ['builtin:pdone/lx-music-source', 'pdone/lx-music-source', 'pdone/lx-music-source'],
];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-builtin',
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
  crypto: { md5: (text) => 'md5:' + String(text), aesEcbEncrypt: () => '00' },
  player: { current: async () => ({ track: { id: 'test:1' } }) },
  ui: { toast: (message) => { toasts.push(String(message)); } },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = async (url) => {
  throw new Error('离线测试不允许访问网络: ' + String(url));
};
test.after(() => { console.warn = originalWarn; });

const luoxue = await import('../shared/luoxue.js');

function resetState({ sourceMode = 'auto', sourceName = '' } = {}) {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* 忽略 */ }
  storage.clear();
  files.clear();
  toasts.length = 0;
  warnLogs = [];
  globalThis.__lxAttempts = {};
  settings.officialBridge = 'off';
  settings.quality = 'auto_best';
  settings.sourceMode = sourceMode;
  settings.sourceName = sourceName;
}

function lit(text) {
  return '_d("' + Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(',') + '")';
}

function makeSource(name, { url = 'not-a-valid-url', platform = 'tx' } = {}) {
  return `/* @name ${name} */\n(function () {\n` +
    `  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };\n` +
    `  var _lx = globalThis[${lit('lx')}];\n` +
    `  _lx[${lit('on')}](${lit('request')}, function (payload) {\n` +
    `    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));\n` +
    `    var counts = globalThis[${lit('__lxAttempts')}] || (globalThis[${lit('__lxAttempts')}] = {});\n` +
    `    counts[${lit(name)}] = (counts[${lit(name)}] || 0) + 1;\n` +
    `    return Promise.resolve(${lit(url)});\n` +
    `  });\n` +
    `  var _sources = {};\n` +
    `  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };\n` +
    `  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });\n` +
    `})();\n`;
}

async function importFixture(items) {
  const previousConsole = globalThis.host.__console;
  globalThis.host.__console = true;
  try {
    for (const item of items) {
      await luoxue.importScript(item.name, makeSource(item.name, item.script || {}), item.meta || {});
    }
  } finally {
    globalThis.host.__console = previousConsole;
  }
}

function setupFreshFixture() {
  resetState();
  return importFixture([
    { name: '六源合一', meta: { subscription: 'hebijunge/musicfree-plugins' } },
    { name: 'Dialen音源', meta: { subscription: 'dialen2/lx-music-source' } },
    { name: '拾光音源', meta: { subscription: { id: 'Miao-moe/Lumen-Music-Source' } } },
    { name: '柳韵源A', meta: { subscription: 'liuyunss/LX-source' } },
    { name: '柳韵源B', meta: { subscription: { id: 'liuyunss/LX-source' } } },
    { name: 'PdoneA', meta: { subscription: 'pdone/lx-music-source' } },
    { name: 'PdoneB', meta: { subscription: { repoId: 'pdone/lx-music-source' } } },
    { name: '测试123', meta: { origin: '测试123' } },
    { name: '六源合一复制', meta: { origin: 'https://fastly.jsdelivr.net/gh/hebijunge/musicfree-plugins@master/plugins/lx.plugin.js' } },
    { name: '自定义副本', meta: { subscription: 'custom/user-repo', origin: 'https://github.com/hebijunge/musicfree-plugins/raw/master/plugins/lx.plugin.js' } },
  ]);
}

test('plugin.json：sourceMode 提供 5 个内置音源选项，默认自动，manual 改名控制台指定平台', () => {
  assert.ok(sourceModeSetting, '应存在 sourceMode 设置');
  assert.equal(sourceModeSetting.default, 'auto');
  const labels = new Map(sourceModeSetting.options.map((option) => [option.value, option.label]));
  assert.equal(labels.get('auto'), '自动');
  assert.equal(labels.get('manual'), '控制台指定平台');
  for (const [value, label] of BUILTIN) {
    assert.equal(labels.get(value), label, value + ' 的标签应为 ' + label);
  }
  assert.equal(sourceModeSetting.options.length, 7);
  const help = String(sourceModeSetting.help || '');
  assert.match(help, /默认：自动/);
  assert.doesNotMatch(help, /默认：内置/);
  assert.match(help, /内置音源/);
  assert.match(help, /六源合一/);
  assert.match(help, /控制台指定平台/);
  assert.doesNotMatch(help, /手动（即控制台/);
});

test('cleanSourceMode / readSourceSelection：支持 5 个内置值、旧别名与裸仓库 id，非法值安全回退 auto', () => {
  resetState();
  assert.equal(luoxue.cleanSourceMode('auto'), 'auto');
  assert.equal(luoxue.cleanSourceMode('自动'), 'auto');
  assert.equal(luoxue.cleanSourceMode('manual'), 'manual');
  assert.equal(luoxue.cleanSourceMode('手动'), 'manual');
  assert.equal(luoxue.cleanSourceMode('指定'), 'manual');
  assert.equal(luoxue.cleanSourceMode('控制台指定平台'), 'manual');
  for (const [value, , repoId] of BUILTIN) {
    assert.equal(luoxue.cleanSourceMode(value), value);
    assert.equal(luoxue.cleanSourceMode(repoId), value);
    assert.equal(luoxue.cleanSourceMode(repoId.toUpperCase()), value);
    assert.equal(luoxue.cleanSourceMode('builtin:' + repoId.toUpperCase()), value);
  }
  assert.equal(luoxue.cleanSourceMode('六源合一'), 'builtin:hebijunge/musicfree-plugins');
  assert.equal(luoxue.cleanSourceMode('Dialen音源'), 'builtin:dialen2/lx-music-source');
  assert.equal(luoxue.cleanSourceMode('内置：拾光音源'), 'builtin:Miao-moe/Lumen-Music-Source');
  for (const invalid of ['', '   ', null, undefined, 'bogus', 'builtin:unknown/repo', 'builtin:']) {
    assert.equal(luoxue.cleanSourceMode(invalid), 'auto', '非法值应回退 auto: ' + String(invalid));
  }

  settings.sourceMode = 'manual';
  settings.sourceName = '  测试123  ';
  let selection = luoxue.readSourceSelection();
  assert.equal(selection.mode, 'manual');
  assert.equal(selection.name, '测试123');
  assert.equal(selection.builtinRepoId, '');

  settings.sourceMode = 'builtin:liuyunss/LX-source';
  settings.sourceName = '测试123';
  selection = luoxue.readSourceSelection();
  assert.equal(selection.mode, 'builtin:liuyunss/LX-source');
  assert.equal(selection.builtinRepoId, 'liuyunss/LX-source');
  assert.equal(selection.name, '测试123');

  settings.sourceMode = '手动';
  settings.sourceName = '柳韵源A';
  assert.equal(luoxue.readSourceSelection().mode, 'manual');

  settings.sourceMode = 'unknown-value';
  settings.sourceName = '';
  selection = luoxue.readSourceSelection();
  assert.equal(selection.mode, 'auto');
  assert.equal(selection.builtinRepoId, '');
});

test('sourceSelectionSignature：包含内置分组，区分 auto / manual / 内置 A / 内置 B', () => {
  resetState();
  settings.sourceMode = 'auto';
  const autoSig = luoxue.sourceSelectionSignature();
  settings.sourceMode = 'manual';
  settings.sourceName = '测试123';
  const manualSig = luoxue.sourceSelectionSignature();
  settings.sourceMode = 'builtin:hebijunge/musicfree-plugins';
  const builtinASig = luoxue.sourceSelectionSignature();
  settings.sourceMode = 'builtin:pdone/lx-music-source';
  const builtinBSig = luoxue.sourceSelectionSignature();
  assert.equal(autoSig, 'auto');
  assert.equal(manualSig, 'manual:测试123');
  assert.match(builtinASig, /^builtin:hebijunge\/musicfree-plugins$/);
  assert.match(builtinBSig, /^builtin:pdone\/lx-music-source$/);
  assert.equal(new Set([autoSig, manualSig, builtinASig, builtinBSig]).size, 4);
  assert.equal(luoxue.builtinRepoIdOfScript({ subscription: { id: 'Miao-moe/Lumen-Music-Source' } }), 'Miao-moe/Lumen-Music-Source');
  assert.equal(luoxue.builtinRepoIdOfScript({ origin: 'https://raw.githubusercontent.com/liuyunss/LX-source/master/README.md' }), 'liuyunss/LX-source');
  assert.equal(luoxue.builtinRepoIdOfScript({ origin: '测试123' }), '');
  assert.equal(luoxue.builtinRepoIdOfScript({ subscription: 'custom/user-repo', origin: 'https://github.com/hebijunge/musicfree-plugins/raw/master/a.js' }), '');
});

test('内置加载过滤：六源合一仅选中该仓库内置脚本，按 subscription/origin 匹配并严格排除自定义副本', async () => {
  await setupFreshFixture();
  globalThis.host.__console = false;
  settings.sourceMode = 'builtin:hebijunge/musicfree-plugins';
  settings.sourceName = '测试123';
  const listed = luoxue.listScripts().map((item) => item.name).sort();
  assert.deepEqual(listed, ['六源合一', '六源合一复制'].sort());
  const loaded = (await luoxue.getLoadedSources()).map((item) => item.name).sort();
  assert.deepEqual(loaded, ['六源合一', '六源合一复制'].sort());
  assert.ok(!loaded.includes('测试123'));
  assert.ok(!loaded.includes('自定义副本'));
});

test('内置加载过滤：多脚本组只加载组内多个脚本；manual 只选 sourceName；auto 返回全部', async () => {
  await setupFreshFixture();
  globalThis.host.__console = false;
  const allNames = ['六源合一', 'Dialen音源', '拾光音源', '柳韵源A', '柳韵源B', 'PdoneA', 'PdoneB', '测试123', '六源合一复制', '自定义副本'];

  settings.sourceMode = 'builtin:liuyunss/LX-source';
  settings.sourceName = '测试123';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name).sort(), ['柳韵源A', '柳韵源B'].sort());
  assert.deepEqual(luoxue.listScripts().map((item) => item.name).sort(), ['柳韵源A', '柳韵源B'].sort());

  settings.sourceMode = 'builtin:pdone/lx-music-source';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name).sort(), ['PdoneA', 'PdoneB'].sort());

  settings.sourceMode = 'builtin:dialen2/lx-music-source';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name), ['Dialen音源']);

  settings.sourceMode = 'builtin:Miao-moe/Lumen-Music-Source';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name), ['拾光音源']);

  settings.sourceMode = 'manual';
  settings.sourceName = '测试123';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name), ['测试123']);

  settings.sourceMode = 'manual';
  settings.sourceName = 'PdoneB';
  assert.deepEqual((await luoxue.getLoadedSources()).map((item) => item.name), ['PdoneB']);

  settings.sourceMode = 'auto';
  settings.sourceName = '';
  const autoLoaded = (await luoxue.getLoadedSources()).map((item) => item.name).sort();
  assert.deepEqual(autoLoaded, allNames.sort());
});

test('内置模式取址：multi-script 组内按现有顺序尝试，不串组也不回落组外其它音源', async () => {
  const fixture = [
    { name: '六源合一', meta: { subscription: 'hebijunge/musicfree-plugins' } },
    { name: '柳韵源A', meta: { subscription: 'liuyunss/LX-source' } },
    { name: '柳韵源B', meta: { subscription: 'liuyunss/LX-source' } },
    { name: 'PdoneA', meta: { subscription: 'pdone/lx-music-source' } },
    { name: '测试123', meta: {} },
  ];
  resetState({ sourceMode: 'builtin:liuyunss/LX-source', sourceName: '测试123' });
  await importFixture(fixture);
  // 控制台运行时全量加载，但取址解析仍必须按 sourceMode 过滤，只尝试所选内置组内脚本
  globalThis.host.__console = true;
  const allLoaded = (await luoxue.getLoadedSources()).map((item) => item.name).sort();
  assert.deepEqual(allLoaded, fixture.map((item) => item.name).sort(), '控制台运行时仍应加载全部音源供管理/检查');

  globalThis.__lxAttempts = {};
  const musicInfo = {
    name: '测试歌曲', title: '测试歌曲', singer: '测试歌手', artist: '测试歌手',
    duration: 200, interval: 200, id: 'test-1', songmid: 'test-1', musicId: 'test-1', source: 'tx',
  };
  const hit = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 8000, suppressFailureNotice: true,
  });
  assert.equal(hit, null);
  const firstAttempts = globalThis.__lxAttempts;
  assert.ok((firstAttempts['柳韵源A'] || 0) > 0, '组内脚本 柳韵源A 应被尝试');
  assert.ok((firstAttempts['柳韵源B'] || 0) > 0, '组内脚本 柳韵源B 应被尝试');
  for (const outside of ['六源合一', 'PdoneA', '测试123']) {
    assert.equal(firstAttempts[outside] || 0, 0, outside + ' 不在所选内置组内，不应被尝试');
  }
  assert.ok(warnLogs.some((line) => line.includes('接入方式「内置音源」：只尝试「liuyunss/LX-source」')));
  assert.ok(!warnLogs.some((line) => line.includes('顺序尝试「测试123」')));

  settings.sourceMode = 'builtin:pdone/lx-music-source';
  globalThis.__lxAttempts = {};
  const hit2 = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 8000, suppressFailureNotice: true,
  });
  assert.equal(hit2, null);
  const secondAttempts = globalThis.__lxAttempts;
  assert.ok((secondAttempts['PdoneA'] || 0) > 0, '切换组后应尝试 PdoneA');
  for (const outside of ['六源合一', '柳韵源A', '柳韵源B', '测试123']) {
    assert.equal(secondAttempts[outside] || 0, 0, outside + ' 不应串入 pdone 组');
  }
  settings.sourceMode = 'builtin:hebijunge/musicfree-plugins';
  globalThis.__lxAttempts = {};
  const hit3 = await luoxue.resolveUrlWithId({
    musicInfo, source: 'tx', quality: 'flac', mode: 'auto_best',
    deadline: Date.now() + 8000, suppressFailureNotice: true,
  });
  assert.equal(hit3, null);
  const thirdAttempts = globalThis.__lxAttempts;
  assert.ok((thirdAttempts['六源合一'] || 0) > 0, '切换组后应尝试 六源合一');
  for (const outside of ['柳韵源A', '柳韵源B', 'PdoneA', '测试123']) {
    assert.equal(thirdAttempts[outside] || 0, 0, outside + ' 不应串入 六源合一 组');
  }
});

test('控制台接入方式 UI：正确展示/提交内置模式，禁用指定音源 picker 并保留 manual/auto', () => {
  assert.doesNotMatch(html, /settings\.sourceMode === 'manual' \? 'manual' : 'auto'/);
  assert.match(html, /function lxCleanSourceMode/);
  assert.match(html, /function lxSourceModeOptionsHtml/);
  for (const [value, label] of BUILTIN) {
    assert.ok(html.includes("id: '" + value.slice('builtin:'.length).replace(/'/g, "\\'") + "'"), '应包含内置仓库 ' + value);
    assert.ok(html.includes(label), '应包含内置标签 ' + label);
  }
  assert.match(html, /控制台指定平台/);
  assert.match(html, /内置：/);
  assert.match(html, /当前按插件设置使用内置音源/);
  assert.match(html, /切到控制台指定平台后可在此选择/);
  assert.match(html, /lxSourceModeOptionsHtml\(sourceMode\)/);
  assert.match(html, /data-set="sourceMode"/);
});

test('P2 未知形状 subscription 回退 origin/url 识别内置仓库；显式自定义仓库仍排除', () => {
  assert.equal(
    luoxue.builtinRepoIdOfScript({
      subscription: { shape: 'unknown-shape' },
      origin: 'https://github.com/liuyunss/LX-source/raw/master/scripts/a.js',
    }),
    'liuyunss/LX-source',
  );
  assert.equal(
    luoxue.builtinRepoIdOfScript({
      subscription: { meta: { note: 'no repo key' } },
      url: 'https://raw.githubusercontent.com/pdone/lx-music-source/main/a.js',
    }),
    'pdone/lx-music-source',
  );
  assert.equal(
    luoxue.builtinRepoIdOfScript({
      subscription: { id: 'custom/user-repo' },
      origin: 'https://github.com/hebijunge/musicfree-plugins/raw/master/a.js',
    }),
    '',
    '显式自定义订阅标识仍应排除内置归属',
  );
});

test('P2 内置筛选不因 routeTableScriptNames 交集误丢同组未测新脚本', async () => {
  await setupFreshFixture();
  globalThis.host.__console = false;
  settings.sourceMode = 'builtin:liuyunss/LX-source';
  settings.sourceName = '';
  files.set('luoxue/health.json', JSON.stringify({
    version: 3,
    updatedAt: Date.now(),
    sources: {},
    routeTable: { tx: { flac: [{ name: '柳韵源A' }] } },
  }));
  const listed = luoxue.listScripts().map((item) => item.name).sort();
  const loaded = (await luoxue.getLoadedSources()).map((item) => item.name).sort();
  assert.deepEqual(listed, ['柳韵源A', '柳韵源B']);
  assert.deepEqual(loaded, ['柳韵源A', '柳韵源B'], '同组未进路由表的新脚本不得被静默丢弃');
});
