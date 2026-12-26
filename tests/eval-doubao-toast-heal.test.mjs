// 控制台评测页：默认选择只保留当前平台相关后端；旧跨平台冲突选择自愈且不重复 toast。
// 运行：node --test tests/eval-doubao-toast-heal.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

function extractEvalApi() {
  const start = html.indexOf('function evalSourceEntries');
  const end = html.indexOf('function renderEvalPlatform', start);
  assert.ok(start > 0 && end > start, '应能提取评测选择函数');
  const syncStart = html.indexOf('function syncEvalSources');
  const syncEnd = html.indexOf('function setEvalPlatform', syncStart);
  assert.ok(syncStart > 0 && syncEnd > syncStart, '应能提取 syncEvalSources');
  const code = html.slice(start, end) + '\n' + html.slice(syncStart, syncEnd) + `
return {
  evalSourceEntries, evalSelectionKey, evalBackendList, evalEnsureBackendSelection,
  evalBackendSelectionConflict, evalBackendPlatformRelevant, evalRelevantBackendKeys,
  evalHealBackendSelection, syncEvalSources,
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
  return (state, lastLx, toasts = []) => new Function(
    'evalState', 'lxBackendObserved', 'lastLx', '$', '$$', 'CORE_QUALITIES', 'lxQualityMode',
    'toast', 'renderEvalSources', 'renderEvalControls', 'withScrollPreserved',
    'updateEvalBackendStatsInPlace', 'applyEvalBackendFilter', 'evalSourcesStructureSig', 'evalSourcesStatsSig',
    code,
  )(
    state, lxBackendObserved, lastLx,
    () => null, () => [], ['128k', '320k', 'flac'], (value) => String(value || 'auto_best'),
    (message) => { toasts.push(String(message)); },
    () => {}, () => {}, (fn) => { if (typeof fn === 'function') fn(); },
    () => {}, () => {},
    (entries, platform) => String(platform || '') + '|' + entries.map((entry) => entry.name).join(','),
    () => 'stats',
  );
}

function route(platform, ok = 2, fail = 0) {
  return { [platform]: { '128k': { calls: ok + fail, ok, fail } } };
}

function makeState(platform, scriptName) {
  return {
    platform,
    backendSelections: {},
    selectedSources: new Set([scriptName]),
    sourcesTouched: true,
    qualities: new Set(['128k']),
    qualitiesInitialized: true,
    sourceSig: '',
    statsSig: '',
    backendUI: {},
  };
}

function makeDouBaoScript() {
  return {
    name: 'DouBao',
    sources: ['tx', 'wy'],
    dynamicMultiBackend: true,
    health: { status: 'healthy', enabled: true },
    backends: [
      { key: 'api.doubao-wy-a.test/music', enabled: true, routes: route('wy') },
      { key: 'api.doubao-wy-b.test/music', enabled: true, routes: route('wy') },
      { key: 'api.doubao-wy-c.test/music', enabled: false, routes: route('wy') },
    ],
  };
}

test('DouBao 场景：tx 默认不选 wy-only 后端；旧冲突选择自愈且重复 sync 不重复 toast', () => {
  const script = makeDouBaoScript();
  const lastLx = { scripts: [script], sharedBackends: [] };
  const state = makeState('tx', script.name);
  const toasts = [];
  const api = extractEvalApi()(state, lastLx, toasts);

  const sel = api.evalEnsureBackendSelection(script);
  assert.ok(sel);
  assert.equal(sel.selected.size, 0, 'tx 下全为 wy-only 后端时默认选择为空');
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null, '空选择不算平台冲突');

  // 模拟旧版状态：tx 选择里全是 wy-only key
  sel.selected = new Set(script.backends.map((b) => b.key));
  assert.ok(api.evalBackendSelectionConflict(script, sel, 'tx'), '旧冲突选择应被识别');

  for (let i = 0; i < 10; i++) api.syncEvalSources();
  assert.ok(toasts.length <= 1, '重复 sync 不得循环 toast，实际 ' + toasts.length);
  assert.equal(toasts.length, 1);
  assert.equal(sel.selected.size, 0, '自愈后 tx 选择为空集合，不含 wy-only key');
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null, '自愈后冲突消失');

  for (let i = 0; i < 10; i++) api.syncEvalSources();
  assert.equal(toasts.length, 1, '后续刷新周期不再重复提示');
  assert.ok(/原选择均为其它平台后端，已恢复当前平台/.test(toasts[0]));
});

test('DouBao 场景：全新状态重复 sync 不 toast，平台切换 wy→tx→wy 不污染选择', () => {
  const script = makeDouBaoScript();
  const lastLx = { scripts: [script], sharedBackends: [] };
  const state = makeState('tx', script.name);
  const toasts = [];
  const api = extractEvalApi()(state, lastLx, toasts);

  for (let i = 0; i < 10; i++) api.syncEvalSources();
  assert.equal(toasts.length, 0, '修复后的默认选择不应触发冲突 toast');
  assert.equal(state.backendSelections['tx:DouBao'].selected.size, 0);

  // 切到 wy：三个后端都有 wy 记录，默认全选且不冲突
  state.platform = 'wy';
  state.sourceSig = '';
  api.syncEvalSources(true);
  const wySel = state.backendSelections['wy:DouBao'];
  assert.ok(wySel);
  assert.deepEqual([...wySel.selected].sort(), script.backends.map((b) => b.key).sort());
  assert.equal(api.evalBackendSelectionConflict(script, wySel, 'wy'), null);
  for (let i = 0; i < 10; i++) api.syncEvalSources();
  assert.equal(toasts.length, 0, 'wy 轮询不应 toast');

  // 切回 tx：仍为空选择，wy 选择不被污染
  state.platform = 'tx';
  state.sourceSig = '';
  api.syncEvalSources(true);
  assert.equal(state.backendSelections['tx:DouBao'].selected.size, 0);
  assert.equal(api.evalBackendSelectionConflict(script, state.backendSelections['tx:DouBao'], 'tx'), null);
  assert.deepEqual([...state.backendSelections['wy:DouBao'].selected].sort(), script.backends.map((b) => b.key).sort(),
    '切回 tx 不影响 wy 已保存选择');
  for (let i = 0; i < 10; i++) api.syncEvalSources();
  assert.equal(toasts.length, 0, 'wy→tx→wy 往返无重复 toast');
});

test('混合后端：默认/heal 只保留 tx 相关（含 unknown）；手动全选 wy-only 冲突仍被检测', () => {
  const txKey = 'api.mixed-tx.test/music';
  const wyKey = 'api.mixed-wy.test/music';
  const unknownKey = 'api.mixed-unknown.test/music';
  const script = {
    name: '混合源',
    sources: ['tx', 'wy'],
    dynamicMultiBackend: true,
    health: { status: 'healthy', enabled: true },
    backends: [
      { key: txKey, enabled: true, routes: route('tx') },
      { key: wyKey, enabled: true, routes: route('wy') },
      { key: unknownKey, enabled: true, routes: {} },
    ],
  };
  const lastLx = { scripts: [script], sharedBackends: [] };
  const state = makeState('tx', script.name);
  const toasts = [];
  const api = extractEvalApi()(state, lastLx, toasts);

  const sel = api.evalEnsureBackendSelection(script);
  assert.deepEqual([...sel.selected].sort(), [txKey, unknownKey].sort(),
    '默认只选 tx 记录后端与 unknown 后端，排除 wy-only');
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null);

  // 旧状态 heal：把 wy-only 混进选择仍只恢复 tx 相关集合
  sel.selected = new Set([txKey, wyKey, unknownKey]);
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null, '含 tx 记录时不算全其它平台冲突');
  sel.selected = new Set([wyKey]);
  assert.ok(api.evalBackendSelectionConflict(script, sel, 'tx'));
  api.syncEvalSources();
  assert.deepEqual([...sel.selected].sort(), [txKey, unknownKey].sort());
  assert.equal(api.evalBackendSelectionConflict(script, sel, 'tx'), null);
  assert.equal(toasts.length, 1);

  // 手动全选 wy-only：显式选择标记后 sync 不静默覆盖，冲突持续并被启动前校验阻止
  sel.selected = new Set([wyKey]);
  sel.userTouched = true;
  for (let i = 0; i < 10; i++) api.syncEvalSources();
  const conflict = api.evalBackendSelectionConflict(script, sel, 'tx');
  assert.ok(conflict, '显式 wy-only 选择冲突必须仍被检测');
  assert.deepEqual(conflict.selectedKeys, [wyKey]);
  assert.deepEqual(conflict.otherPlatforms, ['wy']);
  assert.equal(toasts.length, 1, '显式冲突不触发自动 heal toast');
  assert.match(html, /startBtn\.disabled = [^\n]*emptyBackendSources\.length > 0[^\n]*backendConflicts\.length > 0/);
  assert.match(html, /if \(!sel\.selected\.size\) \{ toast\('音源「' \+ entry\.name \+ '」未选择任何后端/);
});

test('UI 源码断言：默认选择按平台相关后端，heal 不回到跨平台全选', () => {
  assert.match(html, /function evalRelevantBackendKeys\(/);
  assert.match(html, /new Set\(evalRelevantBackendKeys\(script, evalState\.platform\)\)/);
  assert.match(html, /function evalHealBackendSelection\(/);
  assert.match(html, /selection\.selected = new Set\(relevantKeys\)/);
  assert.match(html, /selection\.userTouched/);
  assert.doesNotMatch(html, /原选择均为其它平台后端，已恢复当前平台 ' \+ evalState\.platform \+ ' 默认全选/);
});
