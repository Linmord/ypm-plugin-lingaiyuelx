// 控制台 UI 源码级冒烟：动态后端状态徽标、重新启用复检反馈、评测后端多选卡片与后端尝试详情。
// 不依赖 DOM 库；通过 console/index.html 源码与内联脚本检查关键结构存在且语法可解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

test('UI：后端状态徽标/重新启用反馈/一键禁用提示符合 m00915 口径', () => {
  assert.match(html, /未产出\/未证实（0\/' \+ calls/);
  assert.match(html, /未调用/);
  assert.match(html, /Number\(b\.calls\) > 0 && Number\(b\.fail\) > 0 && Number\(b\.ok\) === 0/);
  assert.match(html, /重新启用会立即复检，仍不可用会自动禁用/);
  assert.match(html, /toast\(res\.message \|\| \(res\.enabled \? '已重新启用' : '复检仍不可用，已自动禁用'\)\)/);
  assert.match(html, /const preview = targets\.slice\(0, 6\)\.join/);
  assert.match(html, /已禁用「' \+ sourceName \+ '」的 ' \+ res\.changed \+ ' 个后端/);
});

test('UI：评测页后端多选为可折叠卡片并带搜索/筛选/全选已启用/只选有成功/清空', () => {
  assert.match(html, /eval-source-card/);
  assert.match(html, /eval-backend-toggle/);
  assert.match(html, /data-eval-backend-search/);
  assert.match(html, /data-eval-backend-filter/);
  assert.match(html, /全选已启用/);
  assert.match(html, /只选有成功/);
  assert.match(html, /eval-backend-success/);
  assert.match(html, /eval-backend-none/);
  assert.match(html, /function applyEvalBackendFilter\(/);
  assert.match(html, /max-height:\s*340px/);
  assert.match(html, /overflow-wrap:\s*anywhere|word-break:\s*break-all/);
  const i = html.indexOf('function renderEvalSources');
  const j = html.indexOf('function renderEvalControls', i);
  const fn = html.slice(i, j);
  assert.ok(fn.includes('hidden') || fn.includes('ui.open'), '默认折叠面板应由 ui.open 控制');
  assert.ok(fn.includes('选择后端'), '折叠态按钮应显示「选择后端」');
});

test('UI：评测详情包含后端尝试区块、复制全部与结果 meta，详情按钮存在且标题说明后端返回', () => {
  assert.match(html, /后端尝试 \/ 各后端返回/);
  assert.match(html, /function backendAttemptHtml\(/);
  assert.match(html, /function backendAttemptPlainText\(/);
  assert.match(html, /function evalCellBackendAttempts\(/);
  assert.match(html, /function evalBackendAttemptSummary\(/);
  assert.match(html, /尝试 ' \+ backendAttemptsN \+ ' 后端 · 成功 ' \+ backendSuccessesN/);
  assert.match(html, /data-act="eval-detail"[^>]*title="查看请求地址、最终地址、响应片段与各后端返回"|title="查看请求地址、最终地址、响应片段与各后端返回"[^>]*data-act="eval-detail"/);
  assert.match(html, /该档位没有后端尝试记录/);
  assert.match(html, /data-act="eval-copy-all"[^>]*>复制全部</);
  const i = html.indexOf('function detailCellPlainText');
  const j = html.indexOf('function evalDetailPlainText', i);
  const plain = html.slice(i, j);
  assert.ok(plain.includes('backendAttemptPlainText'), '复制文本必须包含各后端返回摘要');
  const ci = html.indexOf('function detailCellHtml');
  const cj = html.indexOf('function detailCellPlainText', ci);
  const cellHtml = html.slice(ci, cj);
  assert.ok(cellHtml.includes('backend-attempts'), '详情 HTML 应包含后端尝试区块');
  assert.ok(cellHtml.includes('evalCellBackendAttempts'), '详情 HTML 应读取 cell 的后端尝试数据');
});

test('UI：console/index.html 内联脚本语法通过 node --check', () => {
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((code) => code.trim());
  assert.ok(scripts.length > 0);
  const dir = mkdtempSync(path.join(tmpdir(), 'lx-ui-check-'));
  try {
    scripts.forEach((code, i) => {
      const file = path.join(dir, 'inline-' + i + '.mjs');
      writeFileSync(file, code, 'utf8');
      const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(res.status, 0, '内联脚本 ' + i + ' 语法检查失败：' + (res.stderr || ''));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
