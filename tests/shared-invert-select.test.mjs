// 共享后端汇总「反选」与评测页单源后端「反选」：纯函数行为 + UI 源码断言 + 与跨源批量禁用联动。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bulkSharedBackendsAction } from '../console/backends.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

function extractInvertApi() {
  const start = html.indexOf('function sharedBackendVisibleItems');
  const end = html.indexOf('function sharedBackendsHtml', start);
  assert.ok(start > 0 && end > start, '应能提取共享后端反选纯函数');
  const code = html.slice(start, end) + '\nreturn { sharedBackendVisibleItems, invertSharedSelection };';
  return new Function(code)();
}

const ITEMS = [
  { key: 'api.a.test/music/url', hasSuccess: true },
  { key: 'api.b.test/music/url', hasSuccess: false },
  { key: 'api.c.test/music/url', hasSuccess: true },
];

test('共享汇总反选：无筛选反转全部 key，再次反选还原', () => {
  const { invertSharedSelection } = extractInvertApi();
  const selected = new Set(['api.a.test/music/url']);
  const inverted = invertSharedSelection(selected, ITEMS, false);
  assert.deepEqual([...inverted].sort(), ['api.b.test/music/url', 'api.c.test/music/url']);
  assert.deepEqual([...selected], ['api.a.test/music/url'], '不应修改原 Set');
  const back = invertSharedSelection(inverted, ITEMS, false);
  assert.deepEqual([...back].sort(), ['api.a.test/music/url']);
});

test('共享汇总反选：仅成功后端筛选只反转可见项，不可见已选保持；空列表安全', () => {
  const { invertSharedSelection, sharedBackendVisibleItems } = extractInvertApi();
  assert.deepEqual(sharedBackendVisibleItems(ITEMS, true).map((item) => item.key), ['api.a.test/music/url', 'api.c.test/music/url']);
  const selected = new Set(['api.a.test/music/url', 'api.b.test/music/url']);
  const inverted = invertSharedSelection(selected, ITEMS, true);
  assert.deepEqual([...inverted].sort(), ['api.b.test/music/url', 'api.c.test/music/url']);
  const back = invertSharedSelection(inverted, ITEMS, true);
  assert.deepEqual([...back].sort(), ['api.a.test/music/url', 'api.b.test/music/url']);

  const empty = invertSharedSelection(selected, [], false);
  assert.deepEqual([...empty].sort(), [...selected].sort(), '空列表反选保持原选择');
  assert.deepEqual([...invertSharedSelection(new Set(), null, true)], []);
});

test('反选后与跨源批量禁用联动：仅禁用反选选中的其余 key', () => {
  const { invertSharedSelection } = extractInvertApi();
  const selected = invertSharedSelection(new Set(['api.a.test/music/url']), ITEMS, false);
  const sources = [
    { name: '源A', backends: ITEMS.map((item) => ({ key: item.key, enabled: true, autoSkip: true })) },
  ];
  const calls = [];
  const api = {
    listSourceBackends() { return sources; },
    setSourceBackendPolicy({ name, backendKey, patch }) {
      calls.push({ name, backendKey, patch });
      const src = sources.find((s) => s.name === name);
      const backend = src && src.backends.find((b) => b.key === backendKey);
      if (backend) Object.assign(backend, patch);
      return { key: backendKey, ...patch };
    },
  };
  const res = bulkSharedBackendsAction(api, { action: 'disable', keys: [...selected] });
  assert.equal(res.ok, true);
  assert.equal(res.changed, 2);
  assert.deepEqual(calls.map((c) => c.backendKey).sort(), ['api.b.test/music/url', 'api.c.test/music/url']);
  assert.equal(sources[0].backends.find((b) => b.key === 'api.a.test/music/url').enabled, true, '未被反选选中的 key 不受影响');
});

test('UI 源码断言：共享反选按钮/处理函数/toast 与评测单源反选按钮', () => {
  assert.match(html, /function sharedBackendVisibleItems\(/);
  assert.match(html, /function invertSharedSelection\(/);
  assert.match(html, /data-act="lx-shared-invert-select"/);
  assert.match(html, />反选<\/button>/);
  assert.match(html, /lx-shared-invert-select[^>]*title="[^"]*已选取消、未选选中/);
  assert.match(html, /lxView\.sharedSelected = invertSharedSelection\(lxView\.sharedSelected, items, lxView\.sharedOnlySuccess\)/);
  assert.match(html, /toast\('已反选，当前选中 ' \+ lxView\.sharedSelected\.size \+ ' 个唯一 key'\)/);
  assert.match(html, /data-act="lx-shared-select-success"/);
  assert.match(html, /data-act="lx-shared-select-enabled"/);
  assert.match(html, /data-act="lx-shared-select-none"/);
  assert.match(html, /data-act="eval-backend-invert"/);
  assert.match(html, /act === 'eval-backend-all' \|\| act === 'eval-backend-none' \|\| act === 'eval-backend-success' \|\| act === 'eval-backend-invert'/);
});
