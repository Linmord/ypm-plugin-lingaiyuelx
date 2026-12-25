// 预取命中提示开播观察器：宿主不回调 playback/nowPlaying 时轮询当前曲目兜底补发。
// 运行：node --test tests/notice-prefetch-watch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const settings = { noticeMode: 'every', officialBridge: 'off', quality: 'high', fallback: 'false', sourceMode: 'auto', sourceName: '' };
const files = new Map();
const storage = new Map();
const toasts = [];
const warns = [];
let currentState = { track: { id: 'qq:current' }, playing: true };
let currentCalls = 0;
let currentThrows = false;

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-notice-watch',
  platform: process.platform,
  t: (m) => String(m),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: {
    get: (k) => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: (k) => storage.delete(k),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (t) => 'md5:' + String(t).length, aesEcbEncrypt: () => '00' },
  player: {
    current: async () => {
      currentCalls++;
      if (currentThrows) throw new Error('player state denied');
      return currentState;
    },
  },
  ui: { toast: (message) => { toasts.push(String(message)); } },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('127.0.0.1:47800')) {
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}', headers: new Map() };
  }
  throw new Error('未预期 fetch ' + u);
};

const originalWarn = console.warn;
console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
test.after(() => { console.warn = originalWarn; });

const { playback } = await import('../index.js');
const notice = await import('../shared/notice.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(5);
  }
  return Boolean(predicate());
}
function toastsWith(text) {
  return toasts.filter((item) => item.includes(text));
}
function reset(track = 'qq:current') {
  toasts.length = 0;
  warns.length = 0;
  currentCalls = 0;
  currentThrows = false;
  currentState = { track: { id: track }, playing: true };
  settings.noticeMode = 'every';
  notice.stopNoticeWatch();
  notice.configureNoticeWatch({ intervalMs: 5 });
}

test.after(() => {
  notice.stopNoticeWatch();
  notice.configureNoticeWatch({ intervalMs: 800, now: null, setTimeout: null, clearTimeout: null });
});

test('预取提示不依赖 playback 事件：当前曲变为目标时轮询补发一次，清空后停止轮询', async () => {
  reset('qq:current');
  const track = 'qq:watch-next-1';
  const text = '来自测试源:320k（QQ·HQ 高品质）·320kbps';
  notice.deferNotice(track, 'luoxue', text);
  await wait(30);
  assert.equal(toastsWith(text).length, 0, '当前曲仍是旧曲时不提示');
  assert.ok(currentCalls > 0, '存在 pending 时应轮询 host.player.current');

  currentState = { track: { id: track }, playing: true };
  assert.ok(await waitUntil(() => toastsWith(text).length === 1), '当前曲匹配后应补发提示');
  assert.equal(toastsWith(text).length, 1, '只提示一次');
  assert.ok(warns.some((line) => line.includes('[luoxue] 命中提示已补发') && line.includes(text)),
    '应输出与 handleTrackStart 相同的补发日志');
  assert.equal(notice.hasAnyPendingNotice(), false, 'pending 已消费');

  const callsAfterConsume = currentCalls;
  await wait(40);
  assert.equal(currentCalls, callsAfterConsume, 'pending 清空后停止轮询');
});

test('官方提示 deferred 也走同一观察器补发；快照 playing:false 时暂不消费', async () => {
  reset('qq:current');
  const track = 'netease:watch-next-2';
  const text = '来自官方音源·网易云音乐·愛月·无损 SQ';
  notice.deferNotice(track, 'official', text);
  currentState = { track: { id: track }, playing: false };
  await wait(40);
  assert.equal(toastsWith(text).length, 0, 'playing:false 时不应消费');
  assert.equal(notice.hasAnyPendingNotice(), true);

  currentState = { track: { id: track } }; // 无 playing 字段时按当前曲匹配
  assert.ok(await waitUntil(() => toastsWith(text).length === 1));
  assert.ok(warns.some((line) => line.includes('[official-bridge] 提示已补发') && line.includes(text)));
});

test('轮询匹配与 playback 事件同时发生时不重复 toast', async () => {
  reset('qq:current');
  const track = 'qq:watch-race-3';
  const text = '来自测试源:无损（QQ·SQ 无损）';
  notice.deferNotice(track, 'luoxue', text);
  currentState = { track: { id: track }, playing: true };
  playback({ track: { id: track }, playing: true });
  await wait(50);
  assert.equal(toastsWith(text).length, 1, '轮询与事件路径去重后只弹一次');
  assert.equal(notice.hasAnyPendingNotice(), false);
});

test('多首连续预取只提示真正成为当前曲的那首；剩余 pending 继续观察', async () => {
  reset('qq:current');
  const first = 'qq:watch-multi-a';
  const second = 'qq:watch-multi-b';
  const textA = '来自测试源:第一首';
  const textB = '来自测试源:第二首';
  notice.deferNotice(first, 'luoxue', textA);
  notice.deferNotice(second, 'luoxue', textB);

  currentState = { track: { id: second }, playing: true };
  assert.ok(await waitUntil(() => toastsWith(textB).length === 1));
  await wait(30);
  assert.equal(toastsWith(textA).length, 0, '未开播的曲目不得误弹');
  assert.equal(notice.hasPendingNotice(first), true, '另一首仍保留 pending');
  assert.equal(notice.hasPendingNotice(second), false);
  assert.equal(notice.hasAnyPendingNotice(), true, '仍有剩余 pending 时观察器继续运行');

  currentState = { track: { id: first }, playing: true };
  assert.ok(await waitUntil(() => toastsWith(textA).length === 1));
  assert.equal(toastsWith(textB).length, 1, '已提示曲目不再重复');
  assert.equal(notice.hasAnyPendingNotice(), false);
});

test('noticeMode off 不提示；unique 已提示过曲目不重复；读取当前曲失败静默', async () => {
  reset('qq:current');
  settings.noticeMode = 'off';
  const offTrack = 'qq:watch-off-4';
  assert.equal(notice.deferNotice(offTrack, 'luoxue', 'off 文本'), false);
  currentState = { track: { id: offTrack }, playing: true };
  await wait(30);
  assert.equal(toasts.length, 0, 'off 模式不提示');

  reset('qq:current');
  settings.noticeMode = 'unique';
  const uniqueTrack = 'qq:watch-unique-5';
  const uniqueText = '来自测试源:unique 文本';
  assert.equal(notice.deferNotice(uniqueTrack, 'luoxue', uniqueText), true);
  currentThrows = true;
  await wait(30);
  assert.equal(toastsWith(uniqueText).length, 0, '读取当前曲失败时静默不弹');
  assert.equal(notice.hasAnyPendingNotice(uniqueTrack), true, '失败时保留 pending 等下一轮');
  currentThrows = false;
  currentState = { track: { id: uniqueTrack }, playing: true };
  assert.ok(await waitUntil(() => toastsWith(uniqueText).length === 1));
  assert.equal(notice.noticeSeen(uniqueTrack), true);
  assert.equal(notice.deferNotice(uniqueTrack, 'luoxue', uniqueText), false, 'unique 已提示过不再暂存');
  await wait(30);
  assert.equal(toastsWith(uniqueText).length, 1, 'unique 不重复提示');
});
