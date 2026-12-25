// 控制台 UI 滚动稳定与交互稳定性测试：纯函数行为断言 + console/index.html 源码断言。
// 不依赖 DOM 库；用轻量 fake DOM 驱动从内联脚本抽取的纯逻辑，验证保存/恢复、跳过重绘、竞态与就地更新。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

const helperStart = html.indexOf('// ---- 轮询重绘滚动稳定');
const helperEnd = html.indexOf('const scrollGuard = createScrollGuardState();', helperStart);
assert.ok(helperStart > 0 && helperEnd > helperStart, '应能抽取滚动稳定纯函数块');
const helperCode = html.slice(helperStart, helperEnd);

const HELPER_NAMES = [
  'SCROLL_IDLE_MS', 'SCROLL_RETRY_MS', 'SCROLL_RESTORE_HOLD_MS', 'SCROLL_SELECTORS', 'SCROLL_KEYS',
  'createScrollGuardState', 'noteComposition', 'noteFocusChange', 'isRefreshStale', 'noteScrollUserInput',
  'noteScrollEvent', 'shouldDeferRefresh', 'shouldSkipRefreshForInteraction', 'shouldDeferEvalRender',
  'scrollContainerKey', 'captureScrollSnapshot', 'shouldRestoreScroll', 'restoreScrollSnapshot',
  'withScrollPreserved', 'scheduleScrollRestoreVerify', 'focusWithoutScroll',
  'captureFocusSnapshot', 'restoreFocusSnapshot',
];

function loadHelpers(overrides = {}) {
  const factory = new Function('document', 'window', 'requestAnimationFrame', '__guard',
    helperCode + '\nconst scrollGuard = __guard || createScrollGuardState();\nreturn { ' + HELPER_NAMES.join(', ') + ', scrollGuard };');
  return factory(overrides.document || null, overrides.window || null,
    overrides.requestAnimationFrame || null, overrides.scrollGuard || undefined);
}

function matchesSimple(el, sel) {
  let rest = String(sel || '').trim();
  if (rest === '*') return true;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
  if (tagMatch) {
    if (String(el.tagName || '').toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  while (rest) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]/);
      const attr = m && m[1].startsWith('data-') ? m[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : (m && m[1]);
      if (!m || String((el.dataset && el.dataset[attr]) || '') !== m[2]) return false;
      rest = rest.slice(m[0].length);
    } else return false;
  }
  return true;
}

function buildEl(spec, parent = null) {
  const el = {
    nodeType: 1,
    tagName: String(spec.tagName || 'DIV').toUpperCase(),
    id: spec.id || '',
    className: spec.className || '',
    classList: String(spec.className || '').split(/\s+/).filter(Boolean),
    dataset: spec.dataset || {},
    scrollTop: spec.scrollTop || 0,
    scrollHeight: spec.scrollHeight || 0,
    clientHeight: spec.clientHeight || 0,
    hidden: Boolean(spec.hidden),
    children: [],
    parentElement: parent,
    focusCalls: [],
    selectionCalls: [],
    innerHTML: spec.innerHTML || '',
    textContent: spec.textContent || '',
    focus(opts) { this.focusCalls.push(opts); },
    setSelectionRange(start, end) { this.selectionCalls.push([start, end]); },
    closest(sel) {
      let cur = this;
      while (cur) { if (matchesSimple(cur, sel)) return cur; cur = cur.parentElement; }
      return null;
    },
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    },
  };
  el.children = (spec.children || []).map((child) => buildEl(child, el));
  return el;
}

function makeDoc(children) {
  const body = buildEl({ id: 'body', tagName: 'BODY', children }, null);
  const htmlEl = buildEl({ id: 'html', tagName: 'HTML' }, null);
  htmlEl.children = [body];
  body.parentElement = htmlEl;
  function collect(node, out) { out.push(node); for (const child of node.children) collect(child, out); }
  function matches(el, sel) {
    return String(sel || '').split(',').some((part) => {
      const s = part.trim();
      if (!s) return false;
      const descendant = s.match(/^(.+)\s+\*$/);
      if (descendant) {
        let cur = el.parentElement;
        while (cur) { if (matchesSimple(cur, descendant[1])) return true; cur = cur.parentElement; }
        return false;
      }
      return matchesSimple(el, s);
    });
  }
  const doc = {
    body,
    documentElement: htmlEl,
    scrollingElement: htmlEl,
    activeElement: null,
    querySelectorAll(sel) { const all = []; collect(htmlEl, all); return all.filter((el) => matches(el, sel)); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    getElementById(id) { return this.querySelectorAll('#' + id)[0] || null; },
    contains(node) { const all = []; collect(htmlEl, all); return all.includes(node); },
  };
  return doc;
}

function makeWin(y) {
  return { scrollY: y, pageYOffset: y, scrollTo(x, top) { this.scrollY = top; this.pageYOffset = top; } };
}

function sampleTree() {
  return makeDoc([{
    id: 'luoxue',
    children: [
      {
        id: 'lx-list', className: 'source-list', scrollHeight: 900, clientHeight: 200, scrollTop: 340,
        children: [{ className: 'lx-row', textContent: 'row' }],
      },
      {
        id: 'eval-sources', className: 'source-checks',
        children: [{
          className: 'eval-source-card', dataset: { source: '源A' },
          children: [{
            className: 'eval-source-backends', dataset: { source: '源A' },
            scrollHeight: 600, clientHeight: 200, scrollTop: 120,
            children: [{ className: 'detail-pre', scrollHeight: 500, clientHeight: 100, scrollTop: 55 }],
          }],
        }],
      },
      { className: 'modal-body', scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
    ],
  }]);
}

function block(code) {
  const start = html.indexOf(code);
  assert.ok(start >= 0, '源码应包含：' + code);
  const end = html.indexOf('\nfunction ', start + code.length);
  return html.slice(start, end > start ? end : start + 600);
}

test('滚动快照：保存 window/pageYOffset 与实际可滚动容器，忽略不可滚动元素', () => {
  const h = loadHelpers();
  const doc = sampleTree();
  const win = makeWin(0);
  win.scrollY = undefined;
  win.pageYOffset = 620;
  doc.scrollingElement.scrollTop = 620;
  const snap = h.captureScrollSnapshot(doc, win, h.SCROLL_SELECTORS, 1000, 3);
  assert.equal(snap.windowY, 620, '兼容 window.pageYOffset 与 scrollingElement.scrollTop');
  assert.equal(snap.epoch, 3);
  const keys = snap.containers.map((c) => c.key);
  assert.ok(keys.includes('#lx-list'), '应保存 #lx-list');
  assert.ok(keys.some((k) => k.includes('.eval-source-backends[data-source="源A"]')), '应保存后端面板滚动');
  assert.ok(keys.some((k) => k.includes('.detail-pre')), '应保存详情代码块滚动');
  assert.equal(snap.containers.length, 3, '仅保存真正可滚动的容器');
  assert.equal(snap.containers.find((c) => c.key === '#lx-list').top, 340);
  assert.equal(snap.containers.find((c) => c.key.includes('.eval-source-backends[data-source="源A"]')).top, 120);

  // 模拟整块 DOM 替换 + 浏览器 clamp 后恢复
  const oldList = doc.querySelector('#lx-list');
  const newList = buildEl({ id: 'lx-list', className: 'source-list', scrollHeight: 900, clientHeight: 200, scrollTop: 0 }, oldList.parentElement);
  oldList.parentElement.children[0] = newList;
  const modal = doc.querySelector('.modal-body');
  modal.scrollTop = 0;
  win.scrollY = 0;
  doc.scrollingElement.scrollTop = 0;
  const state = h.createScrollGuardState();
  state.epoch = 3;
  assert.equal(h.restoreScrollSnapshot(doc, win, snap, { selectors: h.SCROLL_SELECTORS, state, now: 1100 }), true);
  assert.equal(win.scrollY, 620);
  assert.equal(doc.scrollingElement.scrollTop, 620);
  assert.equal(newList.scrollTop, 340);
  assert.equal(doc.querySelector('.eval-source-backends[data-source="源A"]').scrollTop, 120);
  assert.equal(doc.querySelector('.detail-pre').scrollTop, 55);
  assert.equal(modal.scrollTop, 0, '不可滚动元素不得被赋值');
});

test('瞬时 clamp 后同步恢复一次，并在下一帧 rAF 复核恢复', () => {
  const doc = sampleTree();
  const win = makeWin(480);
  doc.scrollingElement.scrollTop = 480;
  const rafQueue = [];
  const h = loadHelpers({ document: doc, window: win, requestAnimationFrame: (cb) => rafQueue.push(cb) });
  const list = doc.querySelector('#lx-list');
  list.scrollTop = 220;
  h.withScrollPreserved(() => {
    // 模拟 innerHTML 替换瞬间浏览器把滚动 clamp 到 0
    win.scrollY = 0;
    doc.scrollingElement.scrollTop = 0;
    list.scrollTop = 0;
  });
  assert.equal(win.scrollY, 480, '同步恢复一次');
  assert.equal(list.scrollTop, 220);
  assert.equal(rafQueue.length, 1, '安排一次 rAF 复核');
  // 浏览器在替换后布局撑开前的瞬时 clamp
  win.scrollY = 0;
  doc.scrollingElement.scrollTop = 0;
  list.scrollTop = 0;
  rafQueue.shift()();
  assert.equal(win.scrollY, 480, 'rAF 复核恢复页面滚动');
  assert.equal(list.scrollTop, 220, 'rAF 复核恢复容器滚动');
});

test('用户主动滚动后放弃旧快照，不强行拉回', () => {
  const doc = sampleTree();
  const win = makeWin(480);
  doc.scrollingElement.scrollTop = 480;
  const rafQueue = [];
  const h = loadHelpers({ document: doc, window: win, requestAnimationFrame: (cb) => rafQueue.push(cb) });
  h.withScrollPreserved(() => {});
  assert.equal(rafQueue.length, 1);
  h.noteScrollUserInput(h.scrollGuard, 'wheel', 2000);
  win.scrollY = 900;
  doc.scrollingElement.scrollTop = 900;
  rafQueue.shift()();
  assert.equal(win.scrollY, 900, 'rAF 不得覆盖用户新滚动位置');
  assert.equal(h.shouldRestoreScroll({ windowY: 480, epoch: 0 }, h.scrollGuard), false);

  // 刷新请求在途时用户已滚动：重绘时直接不恢复旧快照
  win.scrollY = 700;
  doc.scrollingElement.scrollTop = 700;
  h.withScrollPreserved(() => { win.scrollY = 0; doc.scrollingElement.scrollTop = 0; }, { userMoved: true });
  assert.equal(win.scrollY, 0, 'userMoved 时不覆盖用户新位置');
  assert.equal(rafQueue.length, 0, 'userMoved 时不安排复核');
});

test('最近滚动/操作跳过刷新并按 1500ms 重试，程序性恢复不误判', () => {
  const h = loadHelpers();
  assert.equal(h.SCROLL_IDLE_MS, 1000);
  assert.equal(h.SCROLL_RETRY_MS, 1500);
  const state = h.createScrollGuardState();
  h.noteScrollUserInput(state, 'wheel', 10000);
  assert.equal(h.shouldDeferRefresh(state, { now: 10500 }), true, '滚轮 500ms 内延后刷新');
  assert.equal(h.shouldDeferRefresh(state, { now: 11100 }), false, '空闲 1s 后恢复刷新');
  h.noteScrollUserInput(state, 'touchmove', 12000);
  assert.equal(h.shouldDeferRefresh(state, { now: 12500 }), true, '触摸滚动延后刷新');
  h.noteScrollUserInput(state, 'pointerdown', 13000);
  h.noteScrollUserInput(state, 'pointerup', 13100);
  assert.equal(state.pointerDown, false);
  assert.equal(h.shouldDeferRefresh(state, { now: 14100 }), false, '指针抬起后不永久停刷新');
  h.noteScrollUserInput(state, 'pointerdown', 15000);
  assert.equal(h.shouldDeferRefresh(state, { now: 16000 }), true, '指针按下时延后');
  h.noteScrollUserInput(state, 'blur', 16000);
  assert.equal(state.pointerDown, false, '失焦清理按压态');
  assert.equal(h.shouldDeferRefresh(state, { now: 17100 }), false, '失焦后不永久停刷新');

  const epochBefore = state.epoch;
  state.redrawing = true;
  h.noteScrollEvent(state, 17000);
  assert.equal(state.epoch, epochBefore, '重绘瞬间 clamp 产生的 scroll 不算用户滚动');
  state.redrawing = false;
  h.noteScrollUserInput(state, 'keydown', 18000, 'PageDown');
  h.noteScrollEvent(state, 18020);
  assert.equal(state.epoch, epochBefore + 2, '方向键/PageDown 引发的用户滚动计入 epoch');
});

test('模态/输入法/选区/交互元素跳过刷新，条件解除后恢复；评测轮询同样延迟重绘', () => {
  const h = loadHelpers();
  const doc = makeDoc([{
    id: 'eval-results',
    children: [{ id: 'result-text', textContent: '后端尝试详情' }],
  }]);
  const win = { getSelection: () => ({ toString: () => '', anchorNode: null }) };
  const state = h.createScrollGuardState();
  const now = 50000;
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now, modalOpen: true }), true, '弹窗打开跳过刷新');
  assert.equal(h.shouldDeferEvalRender(doc, win, state, { now, modalOpen: true }), true, '评测轮询弹窗打开时推迟重绘');
  h.noteComposition(state, true);
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), true, '输入法组合中跳过刷新');
  assert.equal(h.shouldDeferEvalRender(doc, win, state, { now }), true, '输入法组合中推迟评测重绘');
  h.noteComposition(state, false);
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), false, '组合结束后恢复刷新');
  const input = doc.querySelector('#result-text');
  input.tagName = 'INPUT';
  doc.activeElement = input;
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), true, 'INPUT 聚焦时跳过刷新');
  doc.activeElement = doc.body;
  win.getSelection = () => ({ toString: () => '选中的文本', anchorNode: doc.querySelector('#result-text') });
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), true, '非空文本选区跳过刷新');
  assert.equal(h.shouldDeferEvalRender(doc, win, state, { now }), true, '结果区有选区时推迟重绘');
  win.getSelection = () => ({ toString: () => '', anchorNode: null });
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), false, '条件解除后恢复刷新');
  assert.equal(h.shouldDeferEvalRender(doc, win, state, { now }), false, '条件解除后恢复评测重绘');
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now, modalOpen: true, ignoreGuard: true }), false, '显式刷新可越过守卫');
  const btn = doc.querySelector('#result-text');
  btn.tagName = 'BUTTON';
  doc.activeElement = btn;
  h.noteFocusChange(state, now - 300);
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), true, '按钮刚聚焦时延后刷新');
  h.noteFocusChange(state, now - 3000);
  assert.equal(h.shouldSkipRefreshForInteraction(doc, win, state, { now }), false, '按钮长期聚焦但不阻塞轮询');
});

test('焦点恢复使用 focus({preventScroll:true}) 并尽量恢复选区，失败时回退', () => {
  const h = loadHelpers();
  const el = { focusCalls: [], selectionCalls: [], focus(opts) { this.focusCalls.push(opts); }, setSelectionRange(a, b) { this.selectionCalls.push([a, b]); } };
  h.focusWithoutScroll(el);
  assert.deepEqual(el.focusCalls, [{ preventScroll: true }]);
  const legacy = { focusCalls: [], focus(opts) { if (opts) throw new TypeError('no options'); this.focusCalls.push(opts); } };
  h.focusWithoutScroll(legacy);
  assert.equal(legacy.focusCalls.length, 1, '老浏览器回退无参 focus');
  assert.equal(legacy.focusCalls[0], undefined);

  const doc = makeDoc([{ id: 'lx-filter-q', tagName: 'INPUT', children: [] }]);
  const input = doc.querySelector('#lx-filter-q');
  input.selectionStart = 2;
  input.selectionEnd = 5;
  doc.activeElement = input;
  const snap = h.captureFocusSnapshot(doc, {});
  const rebuilt = buildEl({ id: 'lx-filter-q', tagName: 'INPUT' }, doc.body);
  doc.body.children[0] = rebuilt;
  assert.equal(h.restoreFocusSnapshot(doc, snap), true);
  assert.deepEqual(rebuilt.focusCalls, [{ preventScroll: true }]);
  assert.deepEqual(rebuilt.selectionCalls, [[2, 5]], '恢复 selectionStart/End');
});

test('overflow-anchor 样式、滚动事件监听与切页 scrollTo 保持', () => {
  assert.match(html, /html, body \{ margin: 0; overflow-anchor: none; \}/);
  assert.match(html, /#lx-list, \.eval-source-backends, \.modal-body, \.detail-pre, \.diag-text[^}]*overflow-anchor: none;/);
  assert.match(html, /for \(const type of \['wheel', 'touchmove', 'pointerdown', 'keydown'\]\)/);
  assert.match(html, /window\.addEventListener\('scroll', \(\) => noteScrollEvent\(scrollGuard, Date\.now\(\)\), \{ passive: true \}\)/);
  assert.match(html, /window\.addEventListener\('compositionstart', \(\) => noteComposition\(scrollGuard, true\), true\)/);
  assert.match(html, /window\.addEventListener\('compositionend', \(\) => noteComposition\(scrollGuard, false\), true\)/);
  assert.match(html, /window\.addEventListener\('focusin', \(\) => noteFocusChange\(scrollGuard, Date\.now\(\)\), true\)/);
  assert.match(html, /function switchPage\(page, options = \{\}\)[\s\S]*?window\.scrollTo\(0, 0\);/, '切页回顶逻辑不得误删');
});

test('sig 未变不重建、refresh seq 忽略旧响应且操作后不丢最终刷新', () => {
  const refreshBlock = block('async function refresh(options = {})');
  assert.match(refreshBlock, /if \(sig !== refresh\._sig\)/);
  assert.match(refreshBlock, /refresh\._sig = sig;[\s\S]*?withScrollPreserved\(/);
  assert.match(refreshBlock, /if \(isRefreshStale\(seq, refreshCtrl\)\) return;/);
  assert.match(refreshBlock, /refreshCtrl\.running = true;/);
  assert.match(refreshBlock, /if \(refreshCtrl\.pending\)[\s\S]*?timer = setTimeout\(refresh, 0\);/);
  assert.match(html, /function invalidateRefresh\(\)[\s\S]*?refreshCtrl\.seq \+= 1;/);
  assert.match(html, /async function refreshNow\(\)[\s\S]*?invalidateRefresh\(\);[\s\S]*?refresh\(\{ ignoreGuard: true \}\)/);
  assert.equal((html.match(/invalidateRefresh\(\);/g) || []).length >= 6, true, '关键用户操作均使旧响应失效');
  const h = loadHelpers();
  assert.equal(h.isRefreshStale(1, { seq: 2 }), true);
  assert.equal(h.isRefreshStale(2, { seq: 2 }), false);
  assert.equal(h.isRefreshStale(2, null), true);
  assert.doesNotMatch(html, /!active\.matches\('#lx-filter-q, #lx-filter-state'\)/, '筛选输入与状态下拉不得被刷新打断');
});

test('勾选评测后端只更新受影响 DOM，不重建卡片、不重置滚动与焦点', () => {
  const changeBlock = html.slice(html.indexOf("const backendInput = event.target.closest('input[data-eval-backend]')"));
  assert.match(changeBlock, /updateEvalBackendSelectionDom\(sourceName\);/);
  assert.doesNotMatch(changeBlock, /renderEvalSources\(\);/);
  const fn = block('function updateEvalBackendSelectionDom(sourceName)');
  assert.match(fn, /\.eval-source-side \.hint/);
  assert.match(fn, /input\[data-eval-backend\]\[data-key\]/);
  assert.match(fn, /input\.checked !== want/);
  assert.doesNotMatch(fn, /innerHTML/);
  assert.match(html, /function renderEvalSources\(options = \{\}\) \{\s*withScrollPreserved\(renderEvalSourcesNow, options\);/);
  assert.match(html, /function renderEvalSourcesNow\(\)/);
  assert.match(html, /evalBackendUI\(script\.name\)/, '结构重建保留搜索/筛选/展开状态');
  assert.match(html, /function findEvalSourceCard\(sourceName\)/);
});

test('syncEvalSources 仅统计变动不重绘结构；结构变动才重建卡片', () => {
  const body = [
    'function evalBackendList(script) { return Array.isArray(script && script.backends) ? script.backends.slice() : []; }',
    'function evalPlatformRouteStats(backend, platform = "tx") {',
    '  const table = backend && backend.routes && backend.routes[platform];',
    '  let calls = 0, ok = 0, fail = 0;',
    '  if (table && typeof table === "object") for (const cell of Object.values(table)) {',
    '    if (!cell || typeof cell !== "object") continue;',
    '    calls += Number(cell.calls) || 0; ok += Number(cell.ok) || 0; fail += Number(cell.fail) || 0;',
    '  }',
    '  return { calls, ok, fail, has: calls > 0 || ok > 0 || fail > 0 };',
    '}',
    'function evalBackendOtherPlatforms(backend, platform = "tx") {',
    '  const out = [];',
    '  for (const name of Object.keys((backend && backend.routes) || {})) {',
    '    if (name !== platform && evalPlatformRouteStats(backend, name).has) out.push(name);',
    '  }',
    '  return out;',
    '}',
  ].join('\n');
  const start = html.indexOf('function evalSourcesStructureSig(entries, platform)');
  const end = html.indexOf('function findEvalSourceCard(sourceName)', start);
  const code = body + '\n' + html.slice(start, end) + '\nreturn { evalSourcesStructureSig, evalSourcesStatsSig };';
  const { evalSourcesStructureSig, evalSourcesStatsSig } = new Function(code)();
  const entries = [{ name: '源A', sources: ['tx'], health: { enabled: true, status: 'healthy' }, backends: [
    { key: 'b1', enabled: true, calls: 3, ok: 1, fail: 2, routes: { tx: { flac: { calls: 3, ok: 1, fail: 2 } } } },
  ] }];
  const struct1 = evalSourcesStructureSig(entries, 'tx');
  const stats1 = evalSourcesStatsSig(entries, 'tx');
  entries[0].backends[0].calls = 9;
  entries[0].backends[0].ok = 4;
  entries[0].backends[0].autoSkipping = true;
  entries[0].backends[0].coolingDown = true;
  assert.equal(evalSourcesStructureSig(entries, 'tx'), struct1, '实时统计变化不应改变结构签名');
  assert.notEqual(evalSourcesStatsSig(entries, 'tx'), stats1, '统计签名应体现 calls/ok/autoSkipping/coolingDown 变化');
  entries[0].backends[0].enabled = false;
  assert.notEqual(evalSourcesStructureSig(entries, 'tx'), struct1, '后端启用状态变化属于结构变化');

  const sync = block('function syncEvalSources(force = false, options = {})');
  assert.match(sync, /structureSig !== evalState\.sourceSig/);
  assert.match(sync, /statsSig !== evalState\.statsSig/);
  assert.match(sync, /withScrollPreserved\(\(\) => updateEvalBackendStatsInPlace\(entries\), options\)/);
  const update = block('function updateEvalBackendStatsInPlace(entries)');
  assert.match(update, /item\.dataset\.ok = String/);
  assert.match(update, /item\.dataset\.platformOk = String/);
  assert.match(update, /applyEvalBackendFilter\(script\.name\)/);
  assert.doesNotMatch(update, /#eval-sources'\)\.innerHTML|\.eval-source-card[^=]*=\s*''/);
});

test('评测结果轮询在交互期间延迟重绘并保留求值状态与窗口滚动', () => {
  const renderBlock = block('function renderEvaluation(options = {})');
  assert.match(renderBlock, /shouldDeferEvalRender\(document, window, scrollGuard/);
  assert.match(renderBlock, /scheduleEvalRenderRetry\(\);/);
  assert.match(renderBlock, /withScrollPreserved\(renderEvaluationNow\);/);
  assert.match(html, /function scheduleEvalRenderRetry\(\)[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?renderEvaluation\(\);/);
  const apply = block('function applyEvaluationJob(job)');
  assert.match(apply, /evalState\.job = job;/);
  assert.match(apply, /renderEvaluation\(\);/);
  assert.ok(apply.indexOf('evalState.job = job') < apply.indexOf('renderEvaluation();'), '先保存状态再延迟渲染');
});
