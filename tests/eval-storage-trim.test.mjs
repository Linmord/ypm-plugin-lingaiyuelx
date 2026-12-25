// 评测结果体积裁剪、轮询轻量快照与 health.json 剥离 attempts[].backends 的回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSourceManager,
  healthCellForStorage,
  trimEvaluationCellForSnapshot,
} from '../console/sources.mjs';

function makeBigCell() {
  const attempts = Array.from({ length: 12 }, (_, i) => ({
    sample: { title: '样曲 ' + i },
    state: 'ok',
    retried: i > 0,
    backends: Array.from({ length: 30 }, (_, j) => ({
      backendKey: 'api.trim.test/music/url',
      key: 'api.trim.test/music/url',
      host: 'api.trim.test',
      path: '/music/url',
      status: 'failed',
      statusCode: 500,
      durationMs: 5 + j,
      url: 'https://api.trim.test/music/url?mid=' + j + '&pad=' + 'u'.repeat(120),
      error: 'boom ' + j + ' ' + 'e'.repeat(120),
      responsePreview: 'p'.repeat(300),
      responseTruncated: false,
      route: { platform: 'wy', quality: 'flac' },
    })),
  }));
  return {
    ok: true,
    state: 'ok',
    requestUrl: 'https://api.trim.test/music/url?mid=1',
    finalUrl: 'https://cdn.example.test/trim.flac',
    responsePreview: 'response preview body',
    attempts,
    backendTrace: attempts[0].backends,
    backendAttempts: 30,
    backendSuccesses: 0,
    backendTraceTruncated: false,
  };
}

test('D：healthCellForStorage 保留检测字段但剥离 attempts[].backends；trimEvaluationCellForSnapshot 限制体积', () => {
  const cell = makeBigCell();
  const health = healthCellForStorage(cell);
  assert.equal(health.requestUrl, cell.requestUrl, 'health cell 仍保留 requestUrl 供检测详情使用');
  assert.equal(health.finalUrl, cell.finalUrl);
  assert.equal(health.responsePreview, cell.responsePreview);
  assert.ok(Array.isArray(health.attempts) && health.attempts.length === 12);
  assert.ok(health.attempts.every((attempt) => !Object.prototype.hasOwnProperty.call(attempt, 'backends')));
  assert.equal(health.attempts[0].sample.title, '样曲 0');
  assert.equal(Object.prototype.hasOwnProperty.call(health, 'backendTrace'), false);
  assert.ok(JSON.stringify(health).length < JSON.stringify(cell).length / 10);

  const trimmed = trimEvaluationCellForSnapshot(cell);
  assert.equal(trimmed.attempts.length, 8, '持久化 attempts 上限 8');
  assert.equal(trimmed.attempts[0].backends.length, 16, '每 attempt 后端摘要上限 16');
  const backend = trimmed.attempts[0].backends[0];
  assert.equal(backend.responsePreview.length, 120, '响应预览裁剪到 120 字');
  assert.equal(backend.responseTruncated, true);
  assert.ok(backend.url.length <= 360);
  assert.ok(backend.error.length <= 200);
  assert.equal(trimmed.requestUrl, cell.requestUrl);
  assert.equal(Object.prototype.hasOwnProperty.call(trimmed, 'backendTrace'), false);
});

test('D/P2-2：评测落盘 evaluation.json 保持裁剪后的后端摘要；health.json 不含 attempts[].backends；轮询返回更轻量', async () => {
  const entryName = '评测裁剪模拟源';
  const entry = {
    name: entryName,
    infoName: entryName,
    hash: 'hash-eval-trim',
    sources: ['wy'],
    qualities: { wy: ['flac'] },
    multiBackend: false,
    dynamicMultiBackend: false,
    backendCount: 1,
    backendStatus: () => ({ observedCount: 1, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 0, backendCount: 1 }),
    async request(source, quality, info, options = {}) {
      const list = Array.from({ length: 30 }, (_, i) => ({
        backendKey: 'api.trim.test/music/url',
        key: 'api.trim.test/music/url',
        host: 'api.trim.test',
        path: '/music/url',
        method: 'GET',
        url: 'https://api.trim.test/music/url?mid=' + i,
        status: 'failed',
        label: '失败',
        statusCode: 500,
        durationMs: 7,
        error: 'boom',
        responsePreview: 'x'.repeat(300),
        responseTruncated: false,
        route: { platform: source, quality },
        phase: '',
      }));
      if (options && typeof options.onTrace === 'function') options.onTrace(list);
      throw new Error('评测失败用于裁剪测试');
    },
  };
  const api = {
    getLoadedSourcesForHealth: async () => [entry],
    listSources: () => [entry],
    listSourceBackends: () => ({ name: entryName, backends: [] }),
  };
  const files = new Map();
  const manager = createSourceManager({
    getApi: async () => api,
    files: {
      readText: (name) => files.get(name) || '',
      write: (name, text) => files.set(name, text),
    },
    log: () => {},
    getSettings: () => ({}),
  });
  const track = {
    key: 'trim-track',
    provider: 'netease',
    id: 'trim-1',
    platform: 'wy',
    title: '裁剪测试曲',
    artist: '测试',
    album: '',
    durationSec: 120,
    musicInfo: { id: 'trim-1', name: '裁剪测试曲', artist: '测试' },
  };
  const started = await manager.startEvaluation({
    track,
    platform: 'wy',
    qualities: ['flac'],
    sources: [entryName],
  });
  assert.equal(started.started, true);
  let job = null;
  for (let i = 0; i < 80; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    job = manager.getLastEvaluation();
    if (job && job.status !== 'running') break;
  }
  assert.ok(job && job.status === 'done', '评测应在预算内完成');

  const healthRaw = files.get('luoxue/health.json') || '';
  assert.ok(healthRaw, '应写入 health.json');
  const health = JSON.parse(healthRaw);
  const healthCell = health.sources[entryName].routes.wy.qualities.flac;
  assert.ok(healthCell, 'health.json 应包含评测档位');
  assert.ok(healthCell.state || healthCell.requestedQuality !== undefined, 'health cell 仍保留健康检查/详情字段');
  assert.equal(healthRaw.includes('"backends"'), false, 'health.json 不应包含 attempts[].backends 调试载荷');
  assert.equal(Object.prototype.hasOwnProperty.call(healthCell, 'backendTrace'), false);
  assert.ok(healthRaw.length < 30000, 'health.json 体积应受限，实际 ' + healthRaw.length);

  const evalRaw = files.get('luoxue/evaluation.json') || '';
  assert.ok(evalRaw, '应写入 evaluation.json');
  assert.ok(Buffer.byteLength(evalRaw, 'utf8') <= 900 * 1024, 'evaluation.json 不应超过持久化体积上限');
  const saved = JSON.parse(evalRaw);
  const savedCell = saved.results[0].cells.flac;
  assert.ok(Array.isArray(savedCell.attempts) && savedCell.attempts.length >= 1, 'evaluation.json 保留 attempts 摘要');
  const savedBackends = savedCell.attempts.flatMap((attempt) => attempt.backends || []);
  assert.ok(savedBackends.length >= 1, 'evaluation.json 保留识别出的 backend 摘要');
  assert.ok(savedBackends.length <= 16, '单 attempt 后端摘要裁剪到 16 条');
  assert.ok(savedBackends.every((item) => String(item.responsePreview || '').length <= 120));
  assert.equal(savedCell.backendTrace, undefined, '不重复持久化 backendTrace 大字段');

  assert.ok(job.results[0].cells.flac.attempts, '轮询快照仍包含 attempts 供详情展示');
  const pollBackends = job.results[0].cells.flac.attempts.flatMap((attempt) => attempt.backends || []);
  assert.ok(pollBackends.length <= 16, '轮询与持久化使用同一结构上限（≤16），不截掉已保存后端');
  assert.ok(pollBackends.every((item) => String(item.responsePreview || '').length <= 120), '轮询响应预览与持久化同上限（120 字）');
  assert.ok(pollBackends.length === savedBackends.length, '详情轮询不应比已保存 attempts 更少后端摘要');
});
