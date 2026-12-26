// 控制台 UI 成熟度静态回归：后端面板默认折叠、摘要徽章、移除手动排序入口、表格可读性。
// 不依赖 DOM 库；直接检查 console/index.html 源码与内联脚本。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
const server = readFileSync(path.join(root, 'console', 'server.mjs'), 'utf8');

test('UI：动态后端与成功后端汇总默认折叠，保留显式展开状态', () => {
  assert.match(html, /function lxDetailsOpen\(key, fallback = false\)/);
  assert.match(html, /lxDetailsOpen\(detailsKey, false\) \? ' open' : ''/);
  assert.match(html, /lxDetailsOpen\('lx-shared-backends', false\) \? ' open' : ''/);
  assert.doesNotMatch(html, /lxDetailsOpen\([^)]*,\s*true\)/);
  assert.match(html, /bindLxDetailsState\(\$\('#luoxue'\)\)/);
  assert.match(html, /setLxDetailsOpen\(details\.dataset\.detailsKey, details\.open\)/);
});

test('UI：折叠摘要行包含标题、数量与异常/冷却徽章', () => {
  assert.match(html, /class="lx-summary-title">动态后端/);
  assert.match(html, /class="lx-summary-count"/);
  assert.match(html, /已禁用 ' \+ disabledBackends\.length/);
  assert.match(html, /自动软隔离 ' \+ autoSkipCount/);
  assert.match(html, /冷却 ' \+ cooldownCount/);
  assert.match(html, /0 成功 ' \+ zeroOkEnabled\.length/);
  assert.match(html, /class="lx-summary-title">成功后端汇总（去重）/);
  assert.match(html, /成功 ' \+ successItems\.length/);
  assert.match(html, /class="lx-backends-body"/);
  assert.match(html, /class="lx-shared-body"/);
});

test('UI：手动排序入口已移除，后端 /api/sources/reorder 兼容保留', () => {
  assert.doesNotMatch(html, /draggable="true"/);
  assert.doesNotMatch(html, /data-act="lx-move"/);
  assert.doesNotMatch(html, /addEventListener\('drag(start|over|end)'/);
  assert.doesNotMatch(html, /let lxDrag\b/);
  assert.doesNotMatch(html, /\.source-row\.dragging/);
  assert.doesNotMatch(html, /cursor:\s*grab/);
  assert.doesNotMatch(html, /ico\('(grip|up|down)'\)/);
  assert.doesNotMatch(html, /拖动或点/);
  assert.doesNotMatch(html, /调整同优先级参考顺序/);
  assert.match(html, /自动模式按可用音源实测路由表与评分回落/);
  assert.match(html, /指定模式只尝试所选音源/);
  assert.match(server, /\/api\/sources\/reorder/, '后端排序接口与 order 兼容保留');
});

test('UI：关键功能按钮仍在且后端表格可横向滚动、字号可读', () => {
  for (const act of ['lx-sync', 'lx-check', 'lx-import', 'lx-remove', 'eval-source', 'lx-backend-toggle', 'lx-backend-autoskip', 'lx-backend-reset', 'lx-backend-reset-stats']) {
    assert.match(html, new RegExp('data-act="' + act + '"'));
  }
  assert.match(html, /\.lx-backend-wrap \{[^}]*overflow-x: auto/);
  assert.match(html, /\.lx-backend-table \{[^}]*font-size: 12px/);
  assert.match(html, /\.lx-backend-key \{[^}]*word-break: break-all/);
  assert.match(html, /\.lx-backend-acts \{[^}]*flex-wrap: wrap/);
  assert.doesNotMatch(html, /\.lx-backend-table \{[^}]*font-size: (9|10)px/);
});

test('UI：跨平台搜索适配器面板默认折叠、可渲染快照并容忍缺失', () => {
  assert.match(html, /function crossSearchAdaptersHtml\(lx\)/);
  assert.match(html, /data-details-key="lx-cross-search-adapters"' \+ \(lxDetailsOpen\('lx-cross-search-adapters', false\) \? ' open' : ''\)/);
  assert.match(html, /crossSearchAdaptersHtml\(lx\) \+ sharedBackendsHtml\(lx\)/);
  assert.match(html, /crossSearchAdapters: lx\.crossSearchAdapters \|\| 0/);
  assert.match(html, /\.lx-search-panel \{[^}]*overflow: hidden/);

  const start = html.indexOf('function lxSearchAdapterStatus');
  const end = html.indexOf('function sharedBackendsHtml', start);
  assert.ok(start > 0 && end > start, '应能提取跨平台搜索适配器渲染函数');
  const code = html.slice(start, end);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const fmtTime = (ts) => (ts ? new Date(Number(ts)).toISOString() : '尚未');
  const truncate = (text, max) => { const value = String(text || ''); return value.length > max ? value.slice(0, max - 1) + '…' : value; };
  const labels = { kw: '酷我', wy: '网易云', tx: 'QQ', kg: '酷狗', mg: '咪咕', qs: '汽水' };
  const lxCrossPlatformLabel = (platform) => labels[String(platform || '').toLowerCase()] || String(platform || '');
  let openValue = false;
  const lxDetailsOpen = () => openValue;
  const api = new Function('esc', 'fmtTime', 'truncate', 'lxCrossPlatformLabel', 'lxDetailsOpen',
    code + '\nreturn { lxSearchAdapterStatus, crossSearchAdaptersHtml };')(
    esc, fmtTime, truncate, lxCrossPlatformLabel, lxDetailsOpen);

  assert.equal(api.crossSearchAdaptersHtml({}), '', '旧 API 缺失时安全隐藏');
  assert.equal(api.crossSearchAdaptersHtml({ crossSearchAdapters: null }), '', 'null 安全隐藏');
  assert.equal(api.crossSearchAdaptersHtml({ crossSearchAdapters: [] }), '', '数组形态安全隐藏');

  const now = Date.now();
  const out = api.crossSearchAdaptersHtml({ crossSearchAdapters: {
    kw: { platform: 'kw', calls: 12, ok: 10, fail: 2, skipped: 1, aborted: 0, consecutiveFailures: 0, lastError: '', lastSuccessAt: now - 1000, lastFailureAt: now - 5000 },
    wy: { platform: 'wy', calls: 8, ok: 0, fail: 8, skipped: 2, consecutiveFailures: 3, lastError: 'search returned empty result boom', lastFailureAt: now - 2000, coolingDown: true, cooldownUntil: now + 300000, breakerTier: 2, remainingCooldownMs: 300000 },
    tx: { platform: 'tx', calls: 3, ok: 2, fail: 1, skipped: 0, halfOpen: true, probeInFlight: true, breakerTier: 1 },
    kg: { platform: 'kg', calls: 0, ok: 0, fail: 0, skipped: 0 },
  } });
  assert.doesNotMatch(out, /<details[^>]*\bopen\b/, '默认不含 open 属性');
  assert.match(out, /跨平台搜索适配器/);
  assert.match(out, /4 个平台/);
  assert.match(out, /有调用 3/);
  assert.match(out, /冷却中 2/);
  assert.match(out, /异常 2/);
  assert.match(out, /酷我/);
  assert.match(out, /正常/);
  assert.match(out, /冷却中至/);
  assert.match(out, /半开试探中/);
  assert.match(out, /暂无调用/);
  assert.match(out, /title="[^"]*search returned empty result boom/);
  assert.match(out, /title="[^"]*熔断档位 2/);
  assert.match(out, /12 \/ <b style="color:var\(--ok\)">10<\/b> \/ <b style="color:var\(--err\)">2<\/b> \/ 1/);

  openValue = true;
  const opened = api.crossSearchAdaptersHtml({ crossSearchAdapters: { kw: { platform: 'kw' } } });
  assert.match(opened, /<details[^>]*\bopen\b/, '显式展开状态生效');
});
