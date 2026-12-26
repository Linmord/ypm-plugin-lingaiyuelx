// 控制台接入方式与内置音源选中反馈回归测试（离线；控制台仅访问 127.0.0.1）
// 运行：node --test tests/lx-builtin-source-console-ux.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
const server = readFileSync(path.join(root, 'console', 'server.mjs'), 'utf8');
const plugin = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const sourceModeSetting = plugin.settings.find((item) => item.key === 'sourceMode');

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

function extractPanelApi() {
  const start = html.indexOf('const LX_DEFAULT_SOURCE_MODE');
  const end = html.indexOf('function lxBackendLastFailed', start);
  assert.ok(start > 0 && end > start, '应能提取接入方式面板源码');
  const code = html.slice(start, end);
  const lxView = { sourceOpen: false, sourceFilter: '' };
  const sourceOptionHtml = (script) => '<button data-act="source-option" data-name="' + esc(script.name) + '">' + esc(script.name) + '</button>';
  return new Function(
    'esc', 'ico', 'CORE_QUALITIES', 'lxRouteScoreInfo', 'lxStateLabel', 'sourceOptionHtml', 'lxView',
    code + '\nreturn { lxCleanSourceMode, lxResolveSourceMode, lxSourceModeOptionsHtml, lxBuiltinSourceById, lxBuiltinSourceDisplayName, sourceAccessPanel };',
  )(
    esc,
    () => '',
    ['128k', '320k', 'flac'],
    () => ({ score: null, cells: 0 }),
    () => '已检查',
    sourceOptionHtml,
    lxView,
  );
}

function optionValues(htmlText) {
  return [...htmlText.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)].map((match) => ({
    attrs: match[1],
    text: match[2].replace(/<[^>]+>/g, ''),
  }));
}

test('控制台面板：fresh 缺省 sourceMode 反映 plugin.json 默认自动，不误显内置', () => {
  const api = extractPanelApi();
  assert.equal(sourceModeSetting.default, 'auto');
  assert.equal(api.lxResolveSourceMode({}), 'auto');
  assert.equal(api.lxResolveSourceMode(null), 'auto');
  assert.equal(api.lxResolveSourceMode({ activeProvider: 'netease' }), 'auto');
  assert.equal(api.lxResolveSourceMode({ sourceMode: 'builtin:hebijunge/musicfree-plugins' }), 'builtin:hebijunge/musicfree-plugins');
  assert.equal(api.lxResolveSourceMode({ sourceMode: 'auto' }), 'auto');
  assert.equal(api.lxResolveSourceMode({ sourceMode: 'manual' }), 'manual');
  assert.equal(api.lxResolveSourceMode({ sourceMode: '手动' }), 'manual');
  assert.equal(api.lxResolveSourceMode({ sourceMode: '' }), 'auto');
  assert.equal(api.lxResolveSourceMode({ sourceMode: 'bogus' }), 'auto');

  const panel = api.sourceAccessPanel([], {}, {});
  assert.match(panel, /<span class="badge info">自动<\/span>/);
  assert.doesNotMatch(panel, /内置：六源合一<\/span>/);
  assert.match(panel, /自动模式不使用指定音源/);
  assert.match(panel, /source-picker disabled/);
  assert.match(panel, /aria-disabled="true"/);
});

test('控制台面板：下拉只保留自动/控制台指定平台，内置模式仅展示当前禁用项且不能切其他内置', () => {
  const api = extractPanelApi();
  const builtins = [
    ['builtin:hebijunge/musicfree-plugins', '六源合一'],
    ['builtin:dialen2/lx-music-source', 'Dialen音源'],
    ['builtin:Miao-moe/Lumen-Music-Source', '拾光音源'],
    ['builtin:liuyunss/LX-source', 'liuyunss/LX-source'],
    ['builtin:pdone/lx-music-source', 'pdone/lx-music-source'],
  ];
  assert.equal(api.lxSourceModeOptionsHtml('auto').match(/<option\b/g).length, 2);
  assert.equal(api.lxSourceModeOptionsHtml('manual').match(/<option\b/g).length, 2);

  for (const [value, label] of builtins) {
    const options = optionValues(api.lxSourceModeOptionsHtml(value));
    assert.equal(options.length, 3, value + ' 时应只显示当前内置项 + auto + manual');
    assert.match(options[0].text, new RegExp('内置：' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(options[0].text, /请在插件设置中切换/);
    assert.match(options[0].attrs, /\bselected\b/);
    assert.match(options[0].attrs, /\bdisabled\b/);
    assert.deepEqual(options.slice(1).map((item) => item.text), ['自动', '控制台指定平台']);
    for (const [otherValue] of builtins) {
      if (otherValue === value) continue;
      assert.ok(!api.lxSourceModeOptionsHtml(value).includes(otherValue), '不应在控制台列出其他内置项 ' + otherValue);
    }
  }
});

test('控制台面板：5 个内置源 picker 均禁用置灰并显示对应标签，多脚本组标注内置多源', () => {
  const api = extractPanelApi();
  const scripts = [{ name: '多源聚合音源', sources: ['tx', 'wy'], qualities: {} }];
  const cases = [
    ['builtin:hebijunge/musicfree-plugins', '六源合一'],
    ['builtin:dialen2/lx-music-source', 'Dialen音源'],
    ['builtin:Miao-moe/Lumen-Music-Source', '拾光音源'],
    ['builtin:liuyunss/LX-source', 'liuyunss/LX-source（内置多源）'],
    ['builtin:pdone/lx-music-source', 'pdone/lx-music-source（内置多源）'],
  ];
  for (const [sourceMode, display] of cases) {
    const panel = api.sourceAccessPanel(scripts, { sourceMode, sourceName: '多源聚合音源' }, {});
    assert.match(panel, /class="source-picker disabled"/);
    assert.match(panel, /<button class="source-picker-trigger"[^>]*\bdisabled\b[^>]*aria-disabled="true"/);
    assert.ok(panel.includes(display), '应显示 ' + display);
    assert.match(panel, /由插件设置指定 · 在插件设置中切换/);
    assert.ok(!panel.includes('id="source-picker-menu"'), '内置模式不渲染可展开菜单');
    assert.ok(!panel.includes('data-act="source-option"'), '内置模式不渲染可选音源');
  }
});

test('控制台面板：auto 时 picker 置灰显示自动文案；manual 时保持可用并显示指定源', () => {
  const api = extractPanelApi();
  const scripts = [{ name: '源A', sources: ['tx', 'wy'], qualities: {} }];
  const autoPanel = api.sourceAccessPanel(scripts, { sourceMode: 'auto', sourceName: '源A' }, {});
  assert.match(autoPanel, /<span class="badge info">自动<\/span>/);
  assert.match(autoPanel, /自动模式不使用指定音源/);
  assert.match(autoPanel, /class="source-picker disabled"/);
  assert.match(autoPanel, /<button class="source-picker-trigger"[^>]*\bdisabled\b[^>]*aria-disabled="true"/);
  assert.ok(!autoPanel.includes('id="source-picker-menu"'));
  assert.ok(!autoPanel.includes('data-act="source-option"'));

  const manualPanel = api.sourceAccessPanel(scripts, { sourceMode: 'manual', sourceName: '源A' }, {});
  assert.match(manualPanel, /<span class="badge on">控制台指定平台：源A<\/span>/);
  assert.match(manualPanel, /<strong>源A<\/strong>/);
  assert.match(manualPanel, /id="source-picker-menu"/);
  assert.match(manualPanel, /data-act="source-option"/);
  assert.doesNotMatch(manualPanel, /aria-disabled="true"/);
  assert.doesNotMatch(manualPanel, /class="source-picker[^"]*disabled/);

  const legacyPanel = api.sourceAccessPanel(scripts, { sourceMode: '手动', sourceName: '源A' }, {});
  assert.match(legacyPanel, /控制台指定平台：源A/);
  assert.match(legacyPanel, /id="source-picker-menu"/);
});

test('控制台交互：非 manual 模式点击 picker/selectSourceName 不展开、不 POST settings；manual 正常可用', async () => {
  const start = html.indexOf('function applySourcePickerOpen');
  const end = html.indexOf('const LX_DEFAULT_SOURCE_MODE', start);
  assert.ok(start > 0 && end > start, '应能提取 picker 交互函数');
  const code = html.slice(start, end);
  let mode = 'builtin:hebijunge/musicfree-plugins';
  let postCount = 0;
  let toastCount = 0;
  let refreshCount = 0;
  let filterCount = 0;
  const picker = { classList: { toggle() {} }, querySelector: () => ({ setAttribute() {} }) };
  const menu = { hidden: false };
  const $ = (selector) => selector === '#source-picker' ? picker : (selector === '#source-picker-menu' ? menu : null);
  const refresh = async () => { refreshCount++; };
  const lxView = { sourceOpen: false, sourceFilter: '' };
  const api = new Function(
    'lxView', 'lxCurrentSourceMode', '$', 'filterSourcePicker', 'api', 'toast',
    'invalidateRefresh', 'refresh', 'clearTimeout', 'timer',
    code + '\nreturn { applySourcePickerOpen, toggleSourcePicker, selectSourceName };',
  )(
    lxView,
    () => mode,
    $,
    () => { filterCount++; },
    async () => { postCount++; },
    () => { toastCount++; },
    () => {},
    refresh,
    () => {},
    null,
  );

  lxView.sourceOpen = true;
  await api.selectSourceName('源A');
  assert.equal(postCount, 0, '内置模式直接调用 selectSourceName 不应 POST settings');
  assert.equal(lxView.sourceOpen, false, '内置模式应关闭残留展开状态');
  api.toggleSourcePicker();
  assert.equal(lxView.sourceOpen, false, '内置模式点击 picker 不应展开');

  mode = 'auto';
  lxView.sourceOpen = true;
  await api.selectSourceName('源A');
  assert.equal(postCount, 0, 'auto 模式直接调用 selectSourceName 不应 POST settings');
  assert.equal(lxView.sourceOpen, false);
  api.toggleSourcePicker();
  assert.equal(lxView.sourceOpen, false, 'auto 模式点击 picker 不应展开');

  mode = 'manual';
  api.toggleSourcePicker();
  assert.equal(lxView.sourceOpen, true, 'manual 模式应可展开 picker');
  await api.selectSourceName('源A');
  assert.equal(postCount, 1, 'manual 模式应正常 POST sourceName');
  assert.equal(toastCount, 1);
  assert.equal(refreshCount, 1);
  assert.equal(lxView.sourceOpen, false);

  const htmlLf = html.replace(/\r\n/g, '\n');
  assert.ok(htmlLf.includes("if (act === 'source-picker-toggle') {\n    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;"));
  assert.ok(htmlLf.includes("if (act === 'source-option') {\n    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;"));
  assert.ok(htmlLf.includes("if (select.dataset.set === 'sourceMode') {\n      if (select.value !== 'auto' && select.value !== 'manual') return;"));
});

test('控制台后端：fresh 数据目录 /api/status 合并 plugin.json 默认值；显式保存 auto/manual 被尊重', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lx-builtin-console-ux-'));
  const port = 20000 + Math.floor(Math.random() * 30000);
  const child = spawn(process.execPath, [
    path.join(root, 'console', 'server.mjs'),
    '--plugin-dir', root,
    '--data-dir', dataDir,
  ], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  const exitPromise = new Promise((resolve) => { child.on('exit', () => { exited = true; resolve(); }); });
  t.after(async () => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
      await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 500))]);
    }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('控制台启动超时：' + output.slice(0, 500))), 8000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('管理控制台已启动')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  const base = 'http://127.0.0.1:' + port;
  const settingsFile = path.join(dataDir, 'settings.json');
  assert.equal(existsSync(settingsFile), false, 'fresh 数据目录不应已有 settings.json');

  const fresh = await fetch(base + '/api/status').then((res) => res.json());
  assert.equal(fresh.settings.sourceMode, 'auto');
  assert.equal(existsSync(settingsFile), false, '读取 status 不应把默认值写入 settings.json');

  const postSettings = (patch) => fetch(base + '/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
  }).then((res) => res.json());
  const builtinSaved = await postSettings({ sourceMode: 'builtin:hebijunge/musicfree-plugins' });
  assert.equal(builtinSaved.ok, true);
  assert.equal(builtinSaved.settings.sourceMode, 'builtin:hebijunge/musicfree-plugins');
  const builtinStatus = await fetch(base + '/api/status').then((res) => res.json());
  assert.equal(builtinStatus.settings.sourceMode, 'builtin:hebijunge/musicfree-plugins', '显式保存内置音源应被尊重');
  const autoSaved = await postSettings({ sourceMode: 'auto' });
  assert.equal(autoSaved.ok, true);
  assert.equal(autoSaved.settings.sourceMode, 'auto');
  const autoStatus = await fetch(base + '/api/status').then((res) => res.json());
  assert.equal(autoStatus.settings.sourceMode, 'auto', '显式保存 auto 应被尊重');
  const rawAuto = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(rawAuto.sourceMode, 'auto');
  assert.equal(Object.prototype.hasOwnProperty.call(rawAuto, 'quality'), false, '保存 sourceMode 不应把其他默认值写死进 settings.json');

  const manualSaved = await postSettings({ sourceMode: 'manual', sourceName: '源A' });
  assert.equal(manualSaved.settings.sourceMode, 'manual');
  assert.equal(manualSaved.settings.sourceName, '源A');
  const manualStatus = await fetch(base + '/api/status').then((res) => res.json());
  assert.equal(manualStatus.settings.sourceMode, 'manual', '显式保存 manual 应被尊重');
  assert.match(server, /readPluginSettingDefaults/);
  assert.match(server, /sourceMode: 'auto'/);
});
