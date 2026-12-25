// 评测后端选择按平台隔离回归：Dialen-like wy 已测/ tx 未测场景、只选当前平台有成功、全 not-selected 文案。
// 纯前端函数用 Function 沙盒实跑；后端链路用 mock fetch + 真实 lx.request trace，不访问外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

function extractUiSelectionApi() {
  const start = html.indexOf('function evalSelectionKey');
  const end = html.indexOf('function renderEvalPlatform', start);
  assert.ok(start > 0 && end > start, '应能提取平台隔离选择纯函数');
  const filterStart = html.indexOf('function evalBackendMatchesFilter');
  const filterEnd = html.indexOf('function applyEvalBackendFilter', filterStart);
  assert.ok(filterStart > 0 && filterEnd > filterStart, '应能提取过滤纯函数');
  const code = html.slice(start, end) + '\n' + html.slice(filterStart, filterEnd) + `
return {
  evalSelectionKey, evalBackendList, evalObservedBackends, evalPlatformRouteStats,
  evalBackendHasPlatformStats, evalBackendOtherPlatforms, evalBackendCurrentPlatformOk,
  evalEnsureBackendSelection, evalBackendSelectionConflict, evalBackendAllEnabledKeys,
  evalBackendPlatformSuccessKeys, evalBackendMatchesFilter,
};`;
  const lxBackendObserved = (b) => {
    const routes = (b && b.routes) || {};
    for (const table of Object.values(routes)) {
      for (const cell of Object.values(table || {})) {
        if (cell && ((Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0)) return true;
      }
    }
    return false;
  };
  return (state) => new Function('evalState', 'lxBackendObserved', code)(state, lxBackendObserved);
}

const DIALEN_WY = [
  'api.qijieya.cn/meting',
  'music-api.gdstudio.xyz/api.php',
  'musicapi.haitangw.net/music/wy_song_kw.php',
];
const DIALEN_TX = [
  'api.vkeys.cn/music/tencent/song/link',
  'api.xunhuisi.store/API/QQMusic/Song.php',
  'tang.api.s01s.cn/music_open_api.php',
  'yy.kxwa.top/lx/api/qs.php',
  'zrcdy.dpdns.org/lx/api/qs.php',
];

function makeRoute(platform, quality, ok = 0, fail = 0, calls = ok + fail) {
  return { [platform]: { [quality]: { calls, ok, fail } } };
}

function makeDialenScript(txSuccess = false) {
  const backends = [
    ...DIALEN_WY.map((key) => ({ key, enabled: true, host: key.split('/')[0], path: '/' + key.split('/').slice(1).join('/'), routes: makeRoute('wy', '128k', 2, 0, 2) })),
    ...DIALEN_TX.map((key, index) => ({
      key, enabled: true, host: key.split('/')[0], path: '/' + key.split('/').slice(1).join('/'),
      routes: txSuccess && index === 0 ? makeRoute('tx', '128k', 1, 0, 1) : {},
    })),
  ];
  return {
    name: 'Dialen音源',
    sources: ['tx', 'wy'],
    dynamicMultiBackend: true,
    dynamicBackendCount: backends.length,
    backends,
  };
}

test('平台隔离纯函数：默认全选含当前平台/未测后端；tx 只选 wy 后端被判定平台冲突；成功过滤只按当前平台', () => {
  const state = { platform: 'tx', backendSelections: {} };
  const api = extractUiSelectionApi()(state);
  const script = makeDialenScript(false);

  // tx 平台默认全选所有已启用后端（含从未测过的 tx 后端），不会只选 wy 已测后端导致全被 allowlist 挡住
  const txSel = api.evalEnsureBackendSelection(script);
  assert.ok(txSel);
  assert.equal(txSel.platform, 'tx');
  assert.deepEqual([...txSel.selected].sort(), [...DIALEN_WY, ...DIALEN_TX].sort());
  assert.equal(api.evalBackendSelectionConflict(script, txSel, 'tx'), null, '默认全选不能与当前平台冲突');

  // 用户把 tx 选择改成仅 wy 后端：必须被判为平台冲突，启动前可明确阻止
  txSel.selected = new Set(DIALEN_WY);
  const conflict = api.evalBackendSelectionConflict(script, txSel, 'tx');
  assert.ok(conflict, '仅选 wy 后端评测 tx 应判定冲突');
  assert.equal(conflict.platform, 'tx');
  assert.deepEqual(conflict.otherPlatforms, ['wy']);
  assert.deepEqual(conflict.selectedKeys.sort(), [...DIALEN_WY].sort());

  // 切换平台：选择按平台独立存储，不沿用 tx 的另一平台勾选
  state.platform = 'wy';
  const wySel = api.evalEnsureBackendSelection(script);
  assert.ok(wySel && wySel !== txSel);
  assert.equal(wySel.platform, 'wy');
  assert.equal(api.evalSelectionKey('Dialen音源', 'wy'), 'wy:Dialen音源');
  assert.equal(api.evalSelectionKey('Dialen音源', 'tx'), 'tx:Dialen音源');
  assert.deepEqual([...wySel.selected].sort(), [...DIALEN_WY, ...DIALEN_TX].sort(), 'wy 默认同样全选所有启用后端');
  assert.equal(api.evalBackendSelectionConflict(script, wySel, 'wy'), null);

  // 「只选有成功」按当前平台过滤：wy 选中 wy 成功后端；tx 初始无成功后端
  assert.deepEqual(api.evalBackendPlatformSuccessKeys(script, 'wy').sort(), [...DIALEN_WY].sort());
  assert.deepEqual(api.evalBackendPlatformSuccessKeys(script, 'tx'), []);
  // 「全选已启用」使用所有启用后端（确保包含当前平台/未测后端）
  assert.deepEqual(api.evalBackendAllEnabledKeys(script).sort(), [...DIALEN_WY, ...DIALEN_TX].sort());

  // tx 有成功记录后，tx 只选该 tx 成功后端；不会把 wy 成功后端套到 tx
  const scriptTxOk = makeDialenScript(true);
  assert.deepEqual(api.evalBackendPlatformSuccessKeys(scriptTxOk, 'tx'), [DIALEN_TX[0]]);
  assert.deepEqual(api.evalBackendPlatformSuccessKeys(scriptTxOk, 'wy').sort(), [...DIALEN_WY].sort());

  // 筛选器 success 也按当前平台：tx 下 wy 成功后端不匹配，vkeys 匹配
  state.platform = 'tx';
  assert.equal(api.evalBackendMatchesFilter(script.backends.find((b) => b.key === DIALEN_WY[0]), { filter: 'success' }), false);
  assert.equal(api.evalBackendMatchesFilter(scriptTxOk.backends.find((b) => b.key === DIALEN_TX[0]), { filter: 'success' }), true);

  // 未启用后端不进入全选/只选成功
  const disabledScript = makeDialenScript(true);
  disabledScript.backends[0].enabled = false;
  state.platform = 'wy';
  const selWithDisabled = api.evalEnsureBackendSelection(disabledScript);
  assert.ok(selWithDisabled.selected.has(DIALEN_WY[0]), '默认全选包含已禁用后端以便检查/评测复检探针');
  assert.ok(!api.evalBackendAllEnabledKeys(disabledScript).includes(DIALEN_WY[0]));
  assert.ok(!api.evalBackendPlatformSuccessKeys(disabledScript, 'wy').includes(DIALEN_WY[0]));
});

test('UI 源码断言：平台隔离 key/提示/非当前平台标记/一启动校验与空成功提示', () => {
  assert.match(html, /function evalSelectionKey\(/);
  assert.match(html, /evalState\.backendSelections\[evalSelectionKey\(/);
  assert.match(html, /data-platform-ok=/);
  assert.match(html, /当前平台有记录/);
  assert.match(html, /非当前平台/);
  assert.match(html, /当前平台未测/);
  assert.match(html, /当前平台：' \+ esc\(evalState\.platform\)/);
  assert.match(html, /只选当前平台（' \+ esc\(evalState\.platform\)/);
  assert.match(html, /所选后端均为/);
  assert.match(html, /评测会被全部挡掉/);
  assert.match(html, /暂无可用的成功后端记录；已保留当前选择/);
  assert.match(html, /evalBackendSelectionConflict\(entry, sel, evalState\.platform\)/);
  assert.match(html, /evalBackendPlatformSuccessKeys\(script, evalState\.platform\)/);
  assert.match(html, /startBtn\.disabled = [^\n]*backendConflicts\.length > 0/);
});

function extractUiApplyApi() {
  const start = html.indexOf('function evalSourceEntries');
  const end = html.indexOf('function renderEvalPlatform', start);
  assert.ok(start > 0 && end > start, '应能提取平台隔离选择纯函数');
  const code = html.slice(start, end) + `
return {
  evalSourceEntries, evalSelectionKey, evalBackendList, evalObservedBackends, evalPlatformRouteStats,
  evalBackendHasPlatformStats, evalBackendOtherPlatforms, evalBackendCurrentPlatformOk,
  evalEnsureBackendSelection, evalBackendSelectionConflict, evalBackendAllEnabledKeys,
  evalSharedPlatformOk, evalBackendSuccessOnPlatform, evalBackendPlatformSuccessKeys,
  evalBackendPlatformInfo, evalBackendPlatformRelevant, applySharedKeysToEval,
};`;
  const lxBackendObserved = (b) => {
    const routes = (b && b.routes) || {};
    for (const table of Object.values(routes)) {
      for (const cell of Object.values(table || {})) {
        if (cell && ((Number(cell.ok) || 0) > 0 || (Number(cell.fail) || 0) > 0)) return true;
      }
    }
    return false;
  };
  return (state, lastLx) => new Function(
    'evalState', 'lxBackendObserved', 'lastLx', '$', 'renderEvalSources', 'renderEvalControls', code,
  )(state, lxBackendObserved, lastLx, () => null, () => {}, () => {});
}

test('一键选取按当前平台过滤：tx 不写入 wy-only 后端、不制造平台冲突且允许开始评测', () => {
  const script = makeDialenScript(true);
  const state = { platform: 'tx', backendSelections: {} };
  const api = extractUiApplyApi()(state, { scripts: [script], sharedBackends: [] });
  const wanted = [DIALEN_WY[0], DIALEN_TX[0]];
  const result = api.applySharedKeysToEval(wanted);

  assert.equal(result.platform, 'tx');
  assert.equal(result.appliedSources, 1);
  assert.equal(result.skippedSources, 0);
  assert.equal(result.skippedByPlatform, 0);
  assert.deepEqual(result.selectedKeys, [DIALEN_TX[0]]);
  assert.deepEqual(result.appliedKeys, [DIALEN_TX[0]]);
  const sel = state.backendSelections['tx:Dialen音源'];
  assert.deepEqual([...sel.selected], [DIALEN_TX[0]], '只应选中 tx 相关 key，不写入 wy-only key');
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null, '一键选取后不得产生平台冲突');
  // 开始评测允许：有选择、非空且无冲突
  assert.ok(sel.selected.size > 0);
});

test('一键选取：源仅命中 wy-only key 时整源跳过，保留原选择/默认全选且不产生冲突', () => {
  const script = makeDialenScript(false);
  const state = { platform: 'tx', backendSelections: {} };
  const api = extractUiApplyApi()(state, { scripts: [script], sharedBackends: [] });
  const defaultKeys = [...DIALEN_WY, ...DIALEN_TX].sort();
  const result = api.applySharedKeysToEval([DIALEN_WY[0]]);

  assert.equal(result.appliedSources, 0);
  assert.equal(result.skippedSources, 1);
  assert.equal(result.skippedByPlatform, 1);
  assert.deepEqual(result.selectedKeys, []);
  assert.deepEqual(result.appliedKeys, []);
  const sel = state.backendSelections['tx:Dialen音源'];
  assert.deepEqual([...sel.selected].sort(), defaultKeys, '无当前平台匹配时不得覆盖默认全选');
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null);
});

test('一键选取：wy 平台正常选中 wy 后端；unknown 后端不误排除；tx/wy 选择互不影响', () => {
  const script = makeDialenScript(true);
  const unknownKey = 'unknown.api.test/music/url';
  script.backends.push({ key: unknownKey, enabled: true, routes: {} });
  const state = { platform: 'tx', backendSelections: {} };
  const api = extractUiApplyApi()(state, { scripts: [script], sharedBackends: [] });
  const wanted = [DIALEN_WY[0], DIALEN_TX[0], unknownKey];

  const txResult = api.applySharedKeysToEval(wanted);
  assert.equal(txResult.appliedSources, 1);
  assert.deepEqual([...state.backendSelections['tx:Dialen音源'].selected].sort(), [DIALEN_TX[0], unknownKey].sort(),
    'tx 下选 tx 后端与 unknown 后端，排除 wy-only');
  assert.equal(api.evalBackendSelectionConflict(script, state.backendSelections['tx:Dialen音源'], 'tx'), null);

  // 平台切换到 wy：同一集合在 wy 只取 wy 后端，tx 选择保持不变
  state.platform = 'wy';
  const wyResult = api.applySharedKeysToEval(wanted);
  assert.equal(wyResult.platform, 'wy');
  assert.equal(wyResult.appliedSources, 1);
  assert.deepEqual([...state.backendSelections['wy:Dialen音源'].selected].sort(), [DIALEN_WY[0], unknownKey].sort(),
    'wy 下选 wy 后端与 unknown 后端，排除 tx-only');
  assert.deepEqual([...state.backendSelections['tx:Dialen音源'].selected].sort(), [DIALEN_TX[0], unknownKey].sort(),
    'tx 已选后端不受 wy 应用影响');
  assert.equal(api.evalBackendSelectionConflict(script, state.backendSelections['wy:Dialen音源'], 'wy'), null);
});

test('一键选取：共享聚合当前平台成功记录也视为当前平台相关', () => {
  const sharedKey = 'api.shared-tx-only.test/music/url';
  const script = {
    name: '共享成功源', sources: ['tx', 'wy'], dynamicMultiBackend: true, health: { status: 'healthy' },
    backends: [
      { key: sharedKey, enabled: true, routes: {} },
      { key: 'api.shared-local.test/music/url', enabled: true, routes: {} },
    ],
  };
  const state = { platform: 'tx', backendSelections: {} };
  const lastLx = {
    scripts: [script],
    sharedBackends: [{ key: sharedKey, routes: { tx: { flac: { calls: 2, ok: 2, fail: 0 } } } }],
  };
  const api = extractUiApplyApi()(state, lastLx);
  const result = api.applySharedKeysToEval([sharedKey]);
  assert.equal(result.appliedSources, 1);
  assert.deepEqual([...state.backendSelections['tx:共享成功源'].selected], [sharedKey]);
  assert.equal(api.evalBackendSelectionConflict(script, state.backendSelections['tx:共享成功源'], 'tx'), null);

  // 同一 key 在 wy 无任何记录且只有 tx 记录 => wy 应用时跳过，不写入 tx-only key
  state.platform = 'wy';
  const wyResult = api.applySharedKeysToEval([sharedKey]);
  assert.equal(wyResult.appliedSources, 0);
  assert.equal(wyResult.skippedByPlatform, 1);
  assert.deepEqual([...state.backendSelections['wy:共享成功源'].selected].sort(),
    [sharedKey, 'api.shared-local.test/music/url'].sort(), 'wy 保持默认全选');
});

test('UI 源码断言：一键选取按平台过滤提示、toast 跳过说明与旧冲突选择自愈', () => {
  assert.match(html, /skippedByPlatform/);
  assert.match(html, /appliedKeys/);
  assert.match(html, /evalBackendPlatformRelevant\(/);
  assert.match(html, /其它平台的 key 会跳过，不会覆盖当前平台默认选择/);
  assert.match(html, /仅应用当前评测平台（/);
  assert.match(html, /data-shared-platform/);
  assert.match(html, /个音源无当前平台匹配保持原选择（不会写入其它平台后端）/);
  assert.match(html, /没有可应用的匹配后端/);
  assert.match(html, /原选择均为其它平台后端，已恢复当前平台/);
});

// ---------------- 真实 lx.request + console/sources 全链路 ----------------

const storage = new Map();
const files = new Map();
let fetchLog = [];
let fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-lx-platform',
  platform: process.platform,
  t: (m) => String(m),
  setting: () => '',
  storage: {
    get: (k) => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: (k) => storage.delete(k),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (t) => 'md5:' + String(t).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
const originalFetch = globalThis.fetch;
globalThis.fetch = (...args) => {
  fetchLog.push(String(args[0]));
  return fetchImpl(...args);
};
const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const { importScript, clearScripts, getLoadedSources } = await import('../shared/luoxue.js');
const { createSourceManager, setSourceTimeoutForTest } = await import('../console/sources.mjs');

function enc(text) { return Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(','); }
function lit(text) { return `_d("${enc(text)}")`; }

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
    status: 200,
    url: String(url),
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

function makeDialenLikeSource(name) {
  const wyList = DIALEN_WY.map((u) => `https://${u}`).map((u) => lit(u)).join(', ');
  const txList = DIALEN_TX.map((u) => `https://${u}`).map((u) => lit(u)).join(', ');
  const source = `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  var _lists = {};
  _lists[${lit('wy')}] = [${wyList}];
  _lists[${lit('tx')}] = [${txList}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return new Promise(function (resolve, reject) {
      var _urls = _lists[payload.source] || [];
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
  _sources[${lit('tx')}] = { name: ${lit('tx')}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _sources[${lit('wy')}] = { name: ${lit('wy')}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
  assert.doesNotMatch(source, /globalThis\.lx|\.request\(/);
  return source;
}

test('Dialen 场景全链路：只选 wy 后端评测 tx 128k 明确提示全被未选中过滤；选 tx vkeys 后端评测 tx 128k 成功', async () => {
  const name = 'Dialen评测源';
  const cdn = 'https://cdn.example.test/dialen-tx.flac';
  try {
    clearScripts();
    storage.clear();
    files.clear();
    fetchLog = [];
    const vkeysKey = DIALEN_TX[0];
    setSourceTimeoutForTest(1200);
    fetchImpl = async (url) => {
      const target = String(url);
      if (target === 'https://' + vkeysKey) {
        return { status: 200, headers: new Map(), text: async () => JSON.stringify({ url: cdn }) };
      }
      if (target === cdn) return audioResponse(cdn);
      if (DIALEN_WY.some((k) => target === 'https://' + k)) {
        return { status: 200, headers: new Map(), text: async () => JSON.stringify({ token: 'aux-no-url' }) };
      }
      return { status: 500, headers: new Map(), text: async () => 'upstream error' };
    };
    await importScript(name, makeDialenLikeSource(name));
    let entry = (await getLoadedSources()).find((item) => item.name === name);
    assert.ok(entry);
    const api = {
      getLoadedSourcesForHealth: async () => [entry],
      listSources: () => [entry],
      listSourceBackends: () => [],
    };
    const manager = createSourceManager({
      getApi: async () => api,
      files: { readText: () => '', write: () => {} },
      log: () => {},
      getSettings: () => ({}),
    });

    // 错误场景：评测 tx 却只选 wy 后端 -> 所有 tx 请求 not-selected，cell 明确说明被 allowlist 全部过滤
    const wySelection = [...DIALEN_WY];
    fetchLog = [];
    const blockedCell = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: wySelection });
    assert.equal(blockedCell.ok, false);
    assert.equal(blockedCell.selectedAllFiltered, true, '应标记全部后端未选中');
    assert.equal(blockedCell.filteredPlatform, 'tx');
    assert.match(blockedCell.error, /评测后端选择把本次会用的后端全部过滤了（未选中）/);
    assert.match(blockedCell.error, /当前平台 tx/);
    assert.match(blockedCell.error, /api\.vkeys\.cn\/music\/tencent\/song\/link/);
    assert.match(blockedCell.error, /全选已启用/);
    assert.ok(!/^该曲取址失败：.*网络请求失败$/.test(blockedCell.error), '不应回退成笼统的网络请求失败');
    assert.equal(fetchLog.length, 0, '全部未选中时不应发生任何真实网络请求');
    const blockedTrace = blockedCell.attempts.flatMap((a) => a.backends || []);
    assert.ok(blockedTrace.length >= 1);
    assert.ok(blockedTrace.every((item) => item.status === 'not-selected'), 'trace 应全部是 not-selected');
    assert.ok(blockedTrace.some((item) => item.backendKey === vkeysKey));

    // 正确场景：选择 tx vkeys 后端评测 tx 128k -> 成功
    fetchLog = [];
    const okCell = await manager.testCapability(entry, 'tx', '128k', null, true, { backends: [vkeysKey] });
    assert.equal(okCell.ok, true, '选 tx 正确后端应评测成功：' + (okCell.error || okCell.reason || ''));
    assert.equal(okCell.state, 'ok');
    assert.equal(okCell.finalUrl, cdn);
    assert.equal(okCell.backendSelectionLimited, true);
    assert.ok(okCell.backendAttempts >= 1);
    assert.ok(okCell.backendSuccesses >= 1);
    assert.ok(fetchLog.includes('https://' + vkeysKey), '应实际请求 tx vkeys 后端');
    assert.ok(!fetchLog.some((u) => u.includes('qijieya') || u.includes('gdstudio')), '不应请求未选中的 wy 后端');
  } finally {
    setSourceTimeoutForTest();
    globalThis.fetch = originalFetch;
  }
});
