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
