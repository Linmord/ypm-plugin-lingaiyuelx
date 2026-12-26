// 内置订阅源 hebijunge/musicfree-plugins（六源合一）direct-script 规格一致性测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-builtin',
  platform: process.platform,
  t: (m) => String(m),
  setting: () => '',
  storage: { get: () => undefined, set: () => {}, remove: () => {} },
  files: { readText: () => '', write: () => {} },
  crypto: { md5: (t) => 'md5:' + String(t).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

const { allSubscriptionSpecs, directScriptUrls } = await import('../console/sources.mjs');
const { listBootstrapRepos, directScriptUrls: lxDirectScriptUrls } = await import('../shared/luoxue.js');

const EXPECTED = {
  id: 'hebijunge/musicfree-plugins',
  repo: 'https://github.com/hebijunge/musicfree-plugins',
  slug: 'hebijunge/musicfree-plugins',
  branch: 'master',
  detection: 'direct-script',
  file: 'plugins/lx.plugin.js',
  label: '六源合一',
  priority: 4,
};

test('内置订阅规格：console 与播放器 BOOTSTRAP 都包含 hebijunge 六源合一且字段一致、排最后', () => {
  const specs = allSubscriptionSpecs(null);
  assert.equal(specs.length, 5, '应有 5 个内置订阅（不含自定义）');
  const builtins = specs.filter((item) => item.custom === false);
  assert.equal(builtins.length, 5);
  assert.deepEqual(builtins.map((item) => item.priority), [0, 1, 2, 3, 4]);
  assert.equal(new Set(specs.map((item) => item.id)).size, specs.length, '不得有重复 id');
  const last = builtins[builtins.length - 1];
  for (const [key, value] of Object.entries(EXPECTED)) {
    assert.equal(last[key], value, 'console spec.' + key);
  }

  const bootstrap = listBootstrapRepos();
  assert.equal(bootstrap.length, 5);
  assert.deepEqual(bootstrap.map((item) => item.priority), [0, 1, 2, 3, 4]);
  const boot = bootstrap.find((item) => item.id === EXPECTED.id);
  assert.ok(boot, '播放器 BOOTSTRAP_REPOS 应包含六源合一');
  for (const [key, value] of Object.entries(EXPECTED)) {
    if (key === 'repo') continue; // BOOTSTRAP 沿用现有精简字段，不含 repo
    assert.equal(boot[key], value, 'bootstrap spec.' + key);
  }
});

test('六源合一 direct-script 镜像链：包含 raw/jsDelivr/gh-proxy 等且路径为 plugins/lx.plugin.js', () => {
  for (const urls of [directScriptUrls(EXPECTED, EXPECTED.file), lxDirectScriptUrls(EXPECTED, EXPECTED.file)]) {
    assert.ok(Array.isArray(urls) && urls.length >= 6);
    assert.ok(urls.includes('https://raw.githubusercontent.com/hebijunge/musicfree-plugins/master/plugins/lx.plugin.js'));
    assert.ok(urls.includes('https://fastly.jsdelivr.net/gh/hebijunge/musicfree-plugins@master/plugins/lx.plugin.js'));
    assert.ok(urls.includes('https://gcore.jsdelivr.net/gh/hebijunge/musicfree-plugins@master/plugins/lx.plugin.js'));
    assert.ok(urls.includes('https://testingcf.jsdelivr.net/gh/hebijunge/musicfree-plugins@master/plugins/lx.plugin.js'));
    assert.ok(urls.includes('https://gh-proxy.com/https://raw.githubusercontent.com/hebijunge/musicfree-plugins/master/plugins/lx.plugin.js'));
    assert.ok(urls.some((u) => u.startsWith('https://gh-proxy.org/raw.githubusercontent.com/hebijunge/musicfree-plugins/master/plugins/lx.plugin.js')));
    assert.ok(urls.some((u) => u.startsWith('https://ghproxy.net/raw.githubusercontent.com/hebijunge/musicfree-plugins/master/plugins/lx.plugin.js')));
  }
});

test('文档/注释同步列出入内置六源合一（不复制脚本源码）', () => {
  const consoleReadme = readFileSync(path.join(root, 'console', 'README.md'), 'utf8');
  assert.match(consoleReadme, /内置五个订阅仓库/);
  assert.match(consoleReadme, /hebijunge\/musicfree-plugins/);
  assert.match(consoleReadme, /六源合一/);
  assert.match(consoleReadme, /plugins\/lx\.plugin\.js/);
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /hebijunge\/musicfree-plugins/);
  assert.match(readme, /六源合一/);
  const sources = readFileSync(path.join(root, 'console', 'sources.mjs'), 'utf8');
  assert.match(sources, /hebijunge\/musicfree-plugins/);
  assert.match(sources, /plugins\/lx\.plugin\.js/);
});
