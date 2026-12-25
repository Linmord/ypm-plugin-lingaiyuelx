// 控制台动态后端路由冒烟测试：本地起 console/server.mjs（临时数据目录 + 随机端口），
// 只访问 127.0.0.1，不访问真实外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('控制台 /api/sources/backends 列表、策略设置与重置路由冒烟', { timeout: 15000 }, async (t) => {
  const root = path.resolve(import.meta.dirname, '..');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lx-backend-route-'));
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
  const exitPromise = new Promise((resolve) => {
    child.on('exit', () => { exited = true; resolve(); });
  });
  const cleanup = async () => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };
  t.after(cleanup);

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
  const post = (p, body) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const listRes = await fetch(base + '/api/sources/backends');
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.ok, true);
  assert.ok(Array.isArray(listJson.sources));

  for (const route of ['/api/sources/luoxue', '/api/sources/subscription']) {
    const res = await fetch(base + route);
    assert.equal(res.status, 200, route + ' 应返回 200');
    const json = await res.json();
    assert.ok(Array.isArray(json.scripts), route + ' 应返回 scripts 数组');
  }

  const key = 'api.route-smoke.test/music/url';
  const setRes = await post('/api/sources/backends', {
    name: 'route-smoke',
    backendKey: key,
    patch: { enabled: false, priority: 5 },
  });
  assert.equal(setRes.status, 200);
  const setJson = await setRes.json();
  assert.equal(setJson.ok, true);
  assert.equal(setJson.backend.enabled, false);
  assert.equal(setJson.backend.priority, 5);

  const singleRes = await fetch(base + '/api/sources/backends?name=route-smoke');
  assert.equal(singleRes.status, 200);
  const singleJson = await singleRes.json();
  assert.equal(singleJson.ok, true);
  assert.equal(singleJson.backends.length, 1);
  assert.equal(singleJson.backends[0].key, key);
  assert.equal(singleJson.backends[0].enabled, false);

  const bulkZero = await post('/api/sources/backends/bulk', {
    name: 'route-smoke',
    action: 'disable-zero-ok',
  });
  assert.equal(bulkZero.status, 200);
  const bulkZeroJson = await bulkZero.json();
  assert.equal(bulkZeroJson.ok, true);
  assert.equal(bulkZeroJson.matched, 0, '从未调用的后端不应被一键禁用');
  assert.equal(bulkZeroJson.changed, 0);

  const bulkEnable = await post('/api/sources/backends/bulk', {
    name: 'route-smoke',
    action: 'enable-all',
  });
  assert.equal(bulkEnable.status, 200);
  const bulkEnableJson = await bulkEnable.json();
  assert.equal(bulkEnableJson.ok, true);
  assert.equal(bulkEnableJson.changed, 1, '全部启用应恢复被禁用的 route-smoke 后端');
  assert.equal(bulkEnableJson.source.backends[0].enabled, true);

  const resetRes = await post('/api/sources/backends/reset', {
    name: 'route-smoke',
    backendKey: key,
    mode: 'stats',
  });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.ok, true);
  assert.equal(resetJson.source.backends[0].enabled, true);
  assert.equal(resetJson.source.backends[0].calls, 0);

  // 全局一键禁用/全部启用路由冒烟：未调用后端不被禁用；显式禁用后可全局恢复
  const disableOne = await post('/api/sources/backends', { name: 'route-smoke', backendKey: key, patch: { enabled: false } });
  assert.equal(disableOne.status, 200);
  const bulkAllEnable = await post('/api/sources/backends/bulk-all', { action: 'enable-all' });
  assert.equal(bulkAllEnable.status, 200);
  const bulkAllEnableJson = await bulkAllEnable.json();
  assert.equal(bulkAllEnableJson.ok, true);
  assert.ok(bulkAllEnableJson.changed >= 1, '全局全部启用应恢复 route-smoke 被禁后端');
  assert.ok(bulkAllEnableJson.changedSources >= 1);
  const bulkAllZero = await post('/api/sources/backends/bulk-all', { action: 'disable-zero-ok' });
  assert.equal(bulkAllZero.status, 200);
  const bulkAllZeroJson = await bulkAllZero.json();
  assert.equal(bulkAllZeroJson.ok, true);
  assert.equal(bulkAllZeroJson.matched, 0, 'route-smoke 未调用后端不应进入全局失败后端');
  const bulkAllBad = await post('/api/sources/backends/bulk-all', { action: 'nope' });
  assert.equal(bulkAllBad.status, 400);

  const badRes = await post('/api/sources/backends', { name: 'route-smoke' });
  assert.equal(badRes.status, 400);
  assert.ok((await badRes.json()).error);

  // 跨源去重汇总与跨源批量路由冒烟
  const keepKey = 'api.route-smoke.test/music/keep';
  const secondSet = await post('/api/sources/backends', {
    name: 'route-smoke-2',
    backendKey: key,
    patch: { enabled: false },
  });
  assert.equal(secondSet.status, 200);
  const secondKeep = await post('/api/sources/backends', {
    name: 'route-smoke-2',
    backendKey: keepKey,
    patch: { enabled: true },
  });
  assert.equal(secondKeep.status, 200);

  const sharedRes = await fetch(base + '/api/sources/backends/shared');
  assert.equal(sharedRes.status, 200);
  const sharedJson = await sharedRes.json();
  assert.equal(sharedJson.ok, true);
  assert.ok(Array.isArray(sharedJson.backends));
  const sharedEntry = sharedJson.backends.find((item) => item.key === key);
  assert.ok(sharedEntry, '共享 key 应出现在跨源去重汇总中');
  assert.equal(sharedEntry.shared, true);
  assert.ok(sharedEntry.sourceCount >= 2);
  assert.ok(sharedEntry.sources.some((item) => item.name === 'route-smoke'));
  assert.ok(sharedEntry.sources.some((item) => item.name === 'route-smoke-2'));
  assert.equal(sharedEntry.mixed, true, 'route-smoke 启用/route-smoke-2 禁用应为混合');
  const keepEntry = sharedJson.backends.find((item) => item.key === keepKey);
  assert.ok(keepEntry);
  assert.equal(keepEntry.sourceCount, 1);

  const stateRes = await fetch(base + '/api/sources/luoxue');
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  assert.ok(Array.isArray(stateJson.sharedBackends));
  assert.ok(stateJson.sharedBackends.some((item) => item.key === key));

  const crossDisable = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'disable', keys: [key],
  });
  assert.equal(crossDisable.status, 200);
  const crossDisableJson = await crossDisable.json();
  assert.equal(crossDisableJson.ok, true);
  assert.equal(crossDisableJson.scope, 'all-sources');
  assert.equal(crossDisableJson.action, 'disable');
  assert.ok(crossDisableJson.changed >= 2, '应同时作用到包含该 key 的所有源');
  assert.ok(crossDisableJson.changedSources >= 2);
  assert.deepEqual(crossDisableJson.keys, [key]);
  const afterDisable2 = await (await fetch(base + '/api/sources/backends?name=route-smoke-2')).json();
  assert.equal(afterDisable2.backends.find((b) => b.key === key).enabled, false);
  assert.equal(afterDisable2.backends.find((b) => b.key === keepKey).enabled, true, '未选中的 key 不应被修改');

  const crossEnable = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'enable', keys: [key],
  });
  assert.equal(crossEnable.status, 200);
  assert.equal((await crossEnable.json()).ok, true);

  const crossToggle = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'toggle-auto-skip', keys: [key],
  });
  assert.equal(crossToggle.status, 200);
  assert.equal((await crossToggle.json()).ok, true);

  const crossResetStats = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'reset-stats', keys: [key],
  });
  assert.equal(crossResetStats.status, 200);
  assert.equal((await crossResetStats.json()).ok, true);

  const crossResetCooldown = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'reset-cooldown', keys: [key],
  });
  assert.equal(crossResetCooldown.status, 200);
  assert.equal((await crossResetCooldown.json()).ok, true);

  const crossBadAction = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'nope', keys: [key],
  });
  assert.equal(crossBadAction.status, 400);
  const crossNoKeys = await post('/api/sources/backends/bulk', {
    scope: 'all-sources', action: 'disable', keys: [],
  });
  assert.equal(crossNoKeys.status, 400);
  assert.ok((await crossNoKeys.json()).error);
});
