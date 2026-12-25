// 后端 autoSkip 持久化软隔离 / 退避阶梯 / 防误伤 回归测试（全部本地 mock，不访问外网）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBackendManager,
  BACKEND_STATS_FILE,
  BACKENDS_FILE,
  AUTO_SKIP_FIRST_TTL_MS,
  AUTO_SKIP_CAP_TTL_MS,
} from '../shared/lx-backends.js';

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    readText(name) { return map.has(name) ? map.get(name) : ''; },
    write(name, text) { map.set(name, String(text)); },
  };
}
function makeClock(start = 1_000_000) {
  return { value: start };
}
function makeManager(files, clock, extra = {}) {
  return createBackendManager({ files, now: () => clock.value, persistDebounceMs: 0, ...extra });
}
function backendOf(listed, key) {
  return listed.backends.find((b) => b.key === key || b.backendKey === key);
}
function savedStats(files) {
  return JSON.parse(files.map.get(BACKEND_STATS_FILE));
}
function savedPolicy(files) {
  const raw = files.map.get(BACKENDS_FILE);
  return raw ? JSON.parse(raw) : null;
}
/**
 * 在一个 trace 里按顺序执行若干后端请求（模拟串行回退链），最后统一归因。
 * steps: [{ url, status?, body?, contentType?, error?, timedOut?, prefetch? }]
 */
function runTrace(manager, { source, platform = 'tx', quality = '320k', steps, resultUrl, abandoned = false, retryBypass = false, prefetch = false }) {
  const trace = manager.beginTrace({ source, platform, quality, retryBypass, prefetch });
  const results = [];
  for (const step of steps) {
    const plan = manager.beginRequest({ source, method: 'GET', url: step.url, trace });
    const ran = { value: false };
    if (plan.action === 'run') {
      manager.scheduleRequest(plan, () => {
        ran.value = true;
        if (step.error) {
          manager.finishHttp(plan, { status: 0, error: step.error, timedOut: step.timedOut === true });
        } else {
          manager.finishHttp(plan, {
            status: step.status === undefined ? 200 : step.status,
            body: step.body === undefined ? '' : step.body,
            contentType: step.contentType || 'application/json',
          });
        }
      });
    }
    results.push({ plan, ran });
  }
  if (abandoned) manager.finishTrace(trace, { ok: false, error: new Error('request abandoned'), abandoned: true });
  else if (resultUrl) manager.finishTrace(trace, { ok: true, url: resultUrl });
  else manager.finishTrace(trace, { ok: false, error: new Error('trace failed') });
  return { trace, results };
}

const BAD = 'https://api.persist-bad.test/music/url';
const BAD_KEY = 'api.persist-bad.test/music/url';
const GOOD = 'https://api.persist-good.test/music/url';
const GOOD_KEY = 'api.persist-good.test/music/url';
const AUX = 'https://api.token-helper.test/music/token';
const AUX_KEY = 'api.token-helper.test/music/token';
const CDN = 'https://cdn.example.test/autoskip.flac';

test('持久化软隔离：失败写 stats，重启后未到期仍 BACKEND_AUTO_SKIPPED，到期探针放行，成功清除，不写 enabled=false', () => {
  const files = makeFiles();
  const clock = makeClock(1_000_000);
  const source = '持久软隔离源';
  const m1 = makeManager(files, clock);
  m1.setPolicy(source, BAD_KEY, { enabled: true, autoSkip: true, priority: 2 });
  const policyBefore = files.map.get(BACKENDS_FILE);
  assert.ok(savedPolicy(files).sources[source][BAD_KEY].enabled, '手动策略初始 enabled=true');

  // 第一次失败：坏后端 500，好后端接管成功（串行链）
  runTrace(m1, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad upstream' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  const bad1 = backendOf(m1.listSource(source), BAD_KEY);
  const cell1 = bad1.routes.tx['320k'];
  assert.equal(bad1.enabled, true, '自动软隔离不得改手动 enabled');
  assert.equal(bad1.softQuarantined, true);
  assert.equal(bad1.autoSkipping, true);
  assert.equal(bad1.autoSkipStage, 1);
  assert.equal(bad1.autoSkipFailures, 1);
  assert.equal(bad1.autoSkipLastFailureKind, 'http');
  assert.equal(cell1.autoSkipStage, 1);
  assert.equal(cell1.autoSkipFailures, 1);
  assert.equal(cell1.autoSkipUntil, clock.value + AUTO_SKIP_FIRST_TTL_MS);
  assert.equal(files.map.get(BACKENDS_FILE), policyBefore, '自动软隔离不得改写 backends.json 手动策略');

  // stats 落盘包含软隔离字段
  m1.flushStats();
  const saved = savedStats(files);
  const savedCell = saved.sources[source][BAD_KEY].routes.tx['320k'];
  assert.equal(savedCell.autoSkipUntil, clock.value + AUTO_SKIP_FIRST_TTL_MS);
  assert.equal(savedCell.autoSkipStage, 1);
  assert.equal(savedCell.autoSkipFailures, 1);
  assert.equal(savedCell.autoSkipLastFailureKind, 'http');
  assert.equal(saved.sources[source][GOOD_KEY].autoSkipUntil, undefined, '未软隔离后端不应写入 autoSkipUntil');

  // 重启（新 manager 从同一 stats 文件 hydrate）：未到期仍快速失败，不发网络
  const m2 = makeManager(files, clock);
  const bad2 = backendOf(m2.listSource(source), BAD_KEY);
  assert.equal(bad2.softQuarantined, true);
  assert.equal(bad2.autoSkipping, true);
  assert.equal(bad2.autoSkipStage, 1);
  assert.equal(bad2.enabled, true);
  const blocked = runTrace(m2, {
    source,
    steps: [{ url: BAD, status: 200, body: JSON.stringify({ url: CDN }) }],
    resultUrl: CDN,
  });
  const blockedRes = blocked.results[0];
  assert.equal(blockedRes.plan.action, 'block');
  assert.equal(blockedRes.plan.error.code, 'BACKEND_AUTO_SKIPPED');
  assert.equal(blockedRes.ran.value, false, '软隔离期间不得执行 rawHandler/网络');
  const badAfterBlock = backendOf(m2.listSource(source), BAD_KEY);
  assert.equal(badAfterBlock.autoSkipped, 1);
  assert.equal(badAfterBlock.routes.tx['320k'].calls, 2);
  assert.equal(badAfterBlock.routes.tx['320k'].fail, 1, '快速失败不增加真实失败');

  // 到期后放行一次探针；探针成功清除持久软隔离
  const until = badAfterBlock.autoSkipUntil;
  clock.value = until + 1;
  const probeTrace = runTrace(m2, {
    source,
    steps: [{ url: BAD, status: 200, body: JSON.stringify({ url: CDN }) }],
    resultUrl: CDN,
  });
  assert.equal(probeTrace.results[0].plan.action, 'run');
  assert.equal(probeTrace.results[0].plan.record.autoSkipProbe, true);
  assert.equal(probeTrace.results[0].ran.value, true);
  const badRecovered = backendOf(m2.listSource(source), BAD_KEY);
  assert.equal(badRecovered.autoSkipping, false);
  assert.equal(badRecovered.softQuarantined, false);
  assert.equal(badRecovered.autoSkipStage, 0);
  assert.equal(badRecovered.autoSkipFailures, 0);
  assert.equal(badRecovered.routes.tx['320k'].autoSkipUntil, 0);
  assert.equal(badRecovered.routes.tx['320k'].ok, 1);
  assert.equal(badRecovered.enabled, true);
  m2.flushStats();
  const savedAfter = savedStats(files);
  assert.equal(savedAfter.sources[source][BAD_KEY].routes.tx['320k'].autoSkipUntil, undefined);
  assert.equal(savedAfter.sources[source][BAD_KEY].routes.tx['320k'].autoSkipStage, undefined);
  assert.equal(files.map.get(BACKENDS_FILE), policyBefore, '成功恢复后 backends.json 仍保持原手动策略');
});

test('退避阶梯：确认失败 60s → 10m → 60m 封顶；窗口内失败不重复升级；手动重置后回到第 1 档', () => {
  const files = makeFiles();
  const clock = makeClock(2_000_000);
  const source = '退避阶梯源';
  const m = makeManager(files, clock);
  // 默认 autoSkipTtlMs=10m
  const first = runTrace(m, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  assert.equal(first.results[0].ran.value, true);
  let cell = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 1);
  assert.equal(cell.autoSkipFailures, 1);
  assert.equal(cell.autoSkipUntil, clock.value + AUTO_SKIP_FIRST_TTL_MS, '第 1 档短 TTL=60s');

  // 窗口内 retryBypass 再次失败：不得升级、不得延长窗口
  const untilStage1 = cell.autoSkipUntil;
  clock.value += 10_000;
  runTrace(m, {
    source,
    retryBypass: true,
    steps: [{ url: BAD, status: 500, body: 'bad again' }],
  });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 1, '窗口内重复失败不升级');
  assert.equal(cell.autoSkipFailures, 1, '窗口内重复失败不计入连续确认失败');
  assert.equal(cell.autoSkipUntil, untilStage1, '窗口内重复失败不延长 until');

  // 第 1 档到期探针失败 → 第 2 档 10 分钟
  clock.value = untilStage1;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'stage2' }] });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 2);
  assert.equal(cell.autoSkipFailures, 2);
  assert.equal(cell.autoSkipUntil, clock.value + 10 * 60 * 1000, '第 2 档 TTL=policy.autoSkipTtlMs=10m');

  // 第 2 档到期探针失败 → 第 3 档 60 分钟封顶
  clock.value = cell.autoSkipUntil;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'stage3' }] });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 3);
  assert.equal(cell.autoSkipFailures, 3);
  assert.equal(cell.autoSkipUntil, clock.value + AUTO_SKIP_CAP_TTL_MS, '第 3 档 TTL=60m 封顶');

  // 第 3 档到期探针再失败 → 仍第 3 档 60 分钟封顶，不继续膨胀
  clock.value = cell.autoSkipUntil;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'stage3 again' }] });
  cell = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 3);
  assert.equal(cell.autoSkipFailures, 4);
  assert.equal(cell.autoSkipUntil, clock.value + AUTO_SKIP_CAP_TTL_MS);

  // 手动重置冷却：清软隔离/阶段并落盘；下一次确认失败从第 1 档重新开始
  m.resetAllCooldowns(source, BAD_KEY);
  m.flushStats();
  let bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.autoSkipping, false);
  assert.equal(bad.autoSkipStage, 0);
  assert.equal(bad.autoSkipFailures, 0);
  assert.equal(savedStats(files).sources[source][BAD_KEY].routes.tx['320k'].autoSkipStage, undefined);
  clock.value += 1000;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'fresh fail' }] });
  bad = backendOf(m.listSource(source), BAD_KEY);
  cell = bad.routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 1, '手动重置后下一次失败从第 1 档开始');
  assert.equal(cell.autoSkipFailures, 1);
  assert.equal(cell.autoSkipUntil, clock.value + AUTO_SKIP_FIRST_TTL_MS);
  assert.equal(bad.enabled, true);
});

test('成功与手动启用清除持久软隔离；resetStats 清空统计与软隔离；策略 autoSkip=false 时不得软隔离', () => {
  const files = makeFiles();
  const clock = makeClock(3_000_000);
  const source = '清除软隔离源';
  const m = makeManager(files, clock);
  // 制造第 2 档软隔离
  runTrace(m, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  clock.value += AUTO_SKIP_FIRST_TTL_MS;
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'bad2' }] });
  assert.equal(backendOf(m.listSource(source), BAD_KEY).autoSkipStage, 2);
  m.flushStats();
  assert.equal(savedStats(files).sources[source][BAD_KEY].routes.tx['320k'].autoSkipStage, 2);

  // 手动禁用 + reenableBackend（复检探针成功）清除全部软隔离字段并落盘
  m.setPolicy(source, BAD_KEY, { enabled: false });
  m.reenableBackend(source, BAD_KEY);
  m.flushStats();
  let bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.enabled, true);
  assert.equal(bad.autoSkipping, false);
  assert.equal(bad.autoSkipStage, 0);
  assert.equal(bad.autoSkipFailures, 0);
  assert.equal(bad.routes.tx['320k'].autoSkipUntil, 0);
  assert.equal(savedStats(files).sources[source][BAD_KEY].routes.tx['320k'].autoSkipUntil, undefined);

  // 重新制造第 1 档软隔离后 resetStats 清空统计与软隔离
  runTrace(m, { source, steps: [{ url: BAD, status: 500, body: 'bad3' }] });
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.autoSkipping, true);
  m.resetStats(source, BAD_KEY);
  m.flushStats();
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.calls, 0);
  assert.equal(bad.autoSkipping, false);
  assert.equal(bad.autoSkipStage, 0);
  assert.equal(savedStats(files).sources[source] && savedStats(files).sources[source][BAD_KEY], undefined);

  // autoSkip=false：即使确认失败也不得写入软隔离；开启后清除既有状态
  runTrace(m, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  assert.equal(backendOf(m.listSource(source), BAD_KEY).autoSkipping, true);
  m.setPolicy(source, BAD_KEY, { autoSkip: false });
  m.flushStats();
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.autoSkipping, false);
  assert.equal(bad.autoSkipStage, 0);
  assert.equal(bad.enabled, true, '关闭 autoSkip 不得改变 enabled');
  // 再次确认失败 + 好后端成功，不应软隔离
  runTrace(m, {
    source,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.autoSkipping, false);
  assert.equal(bad.softQuarantined, false);
  assert.equal(bad.autoSkipStage, 0);
  assert.equal(bad.autoSkipFailures, 0);
  assert.equal(bad.routes.tx['320k'].autoSkipUntil, 0);
});

test('防误伤：429/超时/abort/abandoned/HTTP 200 无音频/辅助令牌接口不升级长档、不软隔离；真实成功清除', () => {
  const files = makeFiles();
  const clock = makeClock(4_000_000);
  const source = '防误伤源';
  const m = makeManager(files, clock);
  // 先建立“多后端”观测：好后端先成功一次
  runTrace(m, {
    source,
    steps: [{ url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) }],
    resultUrl: CDN,
  });
  const assertNotIsolated = (key, label) => {
    const b = backendOf(m.listSource(source), key);
    assert.ok(b, label + ' 后端应存在');
    assert.equal(b.softQuarantined, false, label + ' 不应软隔离');
    assert.equal(b.autoSkipping, false, label + ' autoSkipping 应为 false');
    assert.equal(b.autoSkipStage, 0, label + ' 不应进入退避阶段');
    assert.equal(b.autoSkipFailures, 0, label + ' 不应累计确认失败');
    assert.equal(b.enabled, true, label + ' 不应被自动禁用');
    for (const table of Object.values(b.routes || {})) {
      for (const cell of Object.values(table || {})) {
        assert.equal(cell.autoSkipUntil || 0, 0, label + ' 路由不应有 autoSkipUntil');
        assert.equal(cell.autoSkipStage || 0, 0, label + ' 路由不应有 autoSkipStage');
      }
    }
  };

  // 429 限流
  runTrace(m, { source, steps: [{ url: BAD, status: 429, body: 'rate limited' }] });
  assertNotIsolated(BAD_KEY, '429');
  assert.equal(backendOf(m.listSource(source), BAD_KEY).autoSkipLastFailureKind, 'rate_limit');

  // 单纯超时
  const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  runTrace(m, { source, steps: [{ url: BAD, error: timeoutErr }] });
  assertNotIsolated(BAD_KEY, 'timeout');
  assert.equal(backendOf(m.listSource(source), BAD_KEY).autoSkipLastFailureKind, 'timeout');

  // 用户取消 / abort：完全不惩罚（不增加 fail/route.fail，也不软隔离）
  const failBeforeAbort = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'].fail;
  const abortErr = new DOMException('The operation was aborted', 'AbortError');
  const abortTrace = runTrace(m, { source, steps: [{ url: BAD, error: abortErr }] });
  assert.equal(abortTrace.results[0].ran.value, true);
  assertNotIsolated(BAD_KEY, 'abort');
  const badAfterAbort = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(badAfterAbort.routes.tx['320k'].fail, failBeforeAbort, 'abort 不得写 route.fail');

  // abandoned / 迟到完成：不写 route.fail、不软隔离
  const failBeforeAbandon = backendOf(m.listSource(source), BAD_KEY).routes.tx['320k'].fail;
  const abandonedTrace = m.beginTrace({ source, platform: 'tx', quality: '320k' });
  const slowPlan = m.beginRequest({ source, method: 'GET', url: BAD, trace: abandonedTrace });
  assert.equal(slowPlan.action, 'run');
  m.scheduleRequest(slowPlan, () => { /* 保持未完成 */ });
  m.finishTrace(abandonedTrace, { ok: false, error: new Error('caller timeout'), abandoned: true });
  m.finishHttp(slowPlan, { status: 500, body: 'late failure' });
  assertNotIsolated(BAD_KEY, 'abandoned');
  const badAfterAbandon = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(badAfterAbandon.lateCompletions, 1);
  assert.equal(badAfterAbandon.routes.tx['320k'].fail, failBeforeAbandon, 'abandoned/迟到不得写 route.fail');

  // HTTP 200 但无音频产出（候选后端整体失败）：不软隔离/不升级
  runTrace(m, { source, steps: [{ url: BAD, status: 200, body: JSON.stringify({ code: 1, msg: 'no url' }) }] });
  assertNotIsolated(BAD_KEY, '200-no-audio');
  const badNoAudio = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(badNoAudio.autoSkipLastFailureKind, 'no_audio');
  assert.ok(badNoAudio.routes.tx['320k'].fail >= 1, 'HTTP 200 无音频仍保留既有失败统计语义');

  // 辅助/令牌接口（musicCandidate=false）500 后恢复 200：不软隔离、不计入多后端
  const aux = AUX;
  runTrace(m, {
    source,
    steps: [
      { url: aux, status: 500, body: 'token 500' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  const auxB = backendOf(m.listSource(source), AUX_KEY);
  assert.equal(auxB.musicCandidate, false);
  assert.equal(auxB.softQuarantined, false);
  assert.equal(auxB.autoSkipStage, 0);
  runTrace(m, {
    source,
    steps: [
      { url: aux, status: 200, body: JSON.stringify({ token: 'ok' }) },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  const auxAfter = backendOf(m.listSource(source), AUX_KEY);
  assert.equal(auxAfter.autoSkipping, false);
  assert.equal(auxAfter.softQuarantined, false);
  assert.equal(auxAfter.autoSkipStage, 0);
  assert.equal(auxAfter.lastRequestOk, true, '令牌接口恢复 200 后 lastRequestOk 恢复为 true');
  assert.equal(auxAfter.fail, 1, '历史 500 失败计数保留，但不升级软隔离');

  // 真实成功清除持久软隔离（同一路由 cell）
  const clearSource = '成功清除源';
  runTrace(m, {
    source: clearSource,
    steps: [
      { url: BAD, status: 500, body: 'bad' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  assert.equal(backendOf(m.listSource(clearSource), BAD_KEY).softQuarantined, true);
  clock.value = backendOf(m.listSource(clearSource), BAD_KEY).autoSkipUntil + 1;
  runTrace(m, {
    source: clearSource,
    steps: [{ url: BAD, status: 200, body: JSON.stringify({ url: CDN }) }],
    resultUrl: CDN,
  });
  const cleared = backendOf(m.listSource(clearSource), BAD_KEY);
  assert.equal(cleared.softQuarantined, false);
  assert.equal(cleared.autoSkipStage, 0);
  assert.equal(cleared.autoSkipFailures, 0);
  assert.equal(cleared.autoSkipLastFailureKind, '');
  assert.equal(cleared.autoSkipLastFailureAt, 0);
  m.flushStats();
  const clearedSaved = savedStats(files).sources[clearSource][BAD_KEY].routes.tx['320k'];
  assert.equal(clearedSaved.autoSkipUntil, undefined);
  assert.equal(clearedSaved.autoSkipStage, undefined);
  assert.equal(clearedSaved.autoSkipFailures, undefined);
  // 全程自动路径不得写 backends.json enabled=false
  const policies = savedPolicy(files);
  for (const table of Object.values((policies && policies.sources) || {})) {
    for (const pol of Object.values(table || {})) {
      if (pol && pol.enabled === false) assert.fail('自动软隔离不得写 enabled=false');
    }
  }
});

test('平台/档位隔离与多源同 key 状态独立，持久化后仍互不串扰', () => {
  const files = makeFiles();
  const clock = makeClock(5_000_000);
  const source = '平台隔离源';
  const m = makeManager(files, clock);
  // tx·320k 失败软隔离
  runTrace(m, {
    source,
    platform: 'tx',
    quality: '320k',
    steps: [
      { url: BAD, status: 500, body: 'bad tx' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  let bad = backendOf(m.listSource(source), BAD_KEY);
  const txUntil = bad.routes.tx['320k'].autoSkipUntil;
  assert.equal(bad.routes.tx['320k'].autoSkipStage, 1);
  assert.equal(bad.routes.wy, undefined, '不应产生其他平台路由状态');

  // 同后端其他档位 tx·128k 不受影响，可真实请求并独立软隔离
  clock.value += 1000;
  runTrace(m, {
    source,
    platform: 'tx',
    quality: '128k',
    steps: [
      { url: BAD, status: 500, body: 'bad 128k' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.routes.tx['320k'].autoSkipUntil, txUntil, '其他档位失败不应改 320k until');
  assert.ok(bad.routes.tx['128k'].autoSkipUntil > txUntil, '128k 独立软隔离');

  // 同后端 wy·320k 也不受影响，可真实请求并独立软隔离
  clock.value += 1000;
  runTrace(m, {
    source,
    platform: 'wy',
    quality: '320k',
    steps: [
      { url: BAD, status: 500, body: 'bad wy' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  bad = backendOf(m.listSource(source), BAD_KEY);
  assert.equal(bad.routes.tx['320k'].autoSkipUntil, txUntil);
  assert.ok(bad.routes.wy['320k'].autoSkipUntil > bad.routes.tx['128k'].autoSkipUntil);
  assert.equal(bad.routes.wy['320k'].autoSkipStage, 1);

  // 平台隔离：wy 上已软隔离不影响 tx 新档位；tx 已软隔离也不影响 wy 新档位
  clock.value = txUntil + 1;
  const wyCell = bad.routes.wy['320k'];
  clock.value = wyCell.autoSkipUntil + 1;
  // 让 tx 320k 已过期，wy 320k 也已过期；用新的平台? 直接用质量档位隔离验证即可
  // 多源同 key：A、B 两源共用 BAD/GOOD，状态独立
  const sourceA = '多源A';
  const sourceB = '多源B';
  const base = clock.value + 10_000;
  clock.value = base;
  runTrace(m, {
    source: sourceA,
    steps: [
      { url: BAD, status: 500, body: 'bad A' },
      { url: GOOD, status: 200, body: JSON.stringify({ url: CDN }) },
    ],
    resultUrl: CDN,
  });
  const aUntil = backendOf(m.listSource(sourceA), BAD_KEY).routes.tx['320k'].autoSkipUntil;
  assert.equal(backendOf(m.listSource(sourceA), BAD_KEY).softQuarantined, true);
  // B 源同 key 未失败过：应允许真实请求
  const bFirst = runTrace(m, {
    source: sourceB,
    steps: [{ url: BAD, status: 200, body: JSON.stringify({ url: CDN }) }],
    resultUrl: CDN,
  });
  assert.equal(bFirst.results[0].plan.action, 'run', '多源同 key 不应共享软隔离状态');
  assert.equal(bFirst.results[0].ran.value, true);
  assert.equal(backendOf(m.listSource(sourceB), BAD_KEY).softQuarantined, false);

  // 重启后多源状态仍各自独立
  m.flushStats();
  const m2 = makeManager(files, clock);
  assert.equal(backendOf(m2.listSource(sourceA), BAD_KEY).softQuarantined, true);
  assert.equal(backendOf(m2.listSource(sourceB), BAD_KEY).softQuarantined, false);
  const aBlocked = m2.beginRequest({ source: sourceA, method: 'GET', url: BAD, trace: m2.beginTrace({ source: sourceA, platform: 'tx', quality: '320k' }) });
  assert.equal(aBlocked.action, 'block');
  assert.equal(aBlocked.error.code, 'BACKEND_AUTO_SKIPPED');
  const bAllowed = m2.beginRequest({ source: sourceB, method: 'GET', url: BAD, trace: m2.beginTrace({ source: sourceB, platform: 'tx', quality: '320k' }) });
  assert.equal(bAllowed.action, 'run');

  // 手动重置 A 源不影响 B 源
  m2.resetAllCooldowns(sourceA, BAD_KEY);
  m2.flushStats();
  assert.equal(backendOf(m2.listSource(sourceA), BAD_KEY).softQuarantined, false);
  assert.equal(backendOf(m2.listSource(sourceB), BAD_KEY).softQuarantined, false);
});

test('stats 脏数据校验：异常 autoSkip 字段被钳制/丢弃，损坏文件安全降级', () => {
  const files = makeFiles();
  const clock = makeClock(6_000_000);
  files.map.set(BACKEND_STATS_FILE, JSON.stringify({
    version: 1,
    sources: {
      脏软隔离源: {
        'api.dirty-autoskip.test/music/url': {
          calls: 2, ok: 0, fail: 2, lastSeen: 6000000,
          musicCandidate: true,
          routes: {
            tx: {
              '320k': {
                calls: 2, ok: 0, fail: 2,
                autoSkipUntil: 6_000_000 + 1234,
                autoSkipStage: 999,
                autoSkipFailures: -5,
                autoSkipLastFailureKind: 'not-a-kind',
                autoSkipLastFailureAt: 'bad',
              },
              '128k': {
                calls: 0, ok: 0, fail: 0,
                autoSkipUntil: 'bad',
                autoSkipStage: 'oops',
                autoSkipFailures: 'x',
              },
            },
          },
        },
      },
    },
  }));
  const m = makeManager(files, clock);
  const bad = backendOf(m.listSource('脏软隔离源'), 'api.dirty-autoskip.test/music/url');
  assert.ok(bad);
  const cell = bad.routes.tx['320k'];
  assert.equal(cell.autoSkipStage, 3, '阶段应钳制到 3 档封顶');
  assert.equal(cell.autoSkipFailures, 0, '负数失败计数应归零');
  assert.equal(cell.autoSkipLastFailureKind, '', '未知失败分类应丢弃');
  assert.equal(cell.autoSkipLastFailureAt, 0);
  assert.equal(cell.autoSkipUntil, 6_000_000 + 1234);
  assert.equal(bad.routes.tx['128k'], undefined, '空/脏 cell 应丢弃');
  // 损坏 JSON 安全降级
  files.map.set(BACKEND_STATS_FILE, '{bad json');
  const broken = makeManager(files, clock);
  assert.deepEqual(broken.listSource('任意源').backends, []);
});
