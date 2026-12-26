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
  notice.configureNoticeWatch({ intervalMs: 5, now: null, setTimeout: null, clearTimeout: null });
}

test.after(() => {
  notice.stopNoticeWatch();
  notice.configureNoticeWatch({ intervalMs: 800, now: null, setTimeout: null, clearTimeout: null });
});

test('预取提示不依赖 playback 事件：当前曲变为目标时轮询补发一次；消费后保留 memory 继续低频观察且不重复', async () => {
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
  assert.ok(currentCalls > callsAfterConsume, '消费 pending 后仍有 memory，观察器继续轮询以覆盖重启/缓存/无事件开播');
  assert.equal(toastsWith(text).length, 1, '同一首持续播放不能重复提示');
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

test('仅有 memory 无 pending：重启/缓存开播也能补发，同曲不重复、暂停恢复不重复、手动重播 every 再提示、unique 不重复', async () => {
  let clock = 10000;
  reset('qq:current');
  notice.configureNoticeWatch({ intervalMs: 5, now: () => clock });
  const track = 'qq:memory-only-1';
  const text = '来自测试123:酷我·无损·44.1kHz/16bit';
  currentState = { track: { id: track }, playing: true };
  notice.deferNotice(track, 'luoxue', text);
  assert.ok(await waitUntil(() => toastsWith(text).length === 1));
  assert.equal(notice.hasPendingNotice(track), false);
  await wait(30);
  assert.equal(toastsWith(text).length, 1, 'memory 持续播放不重复');

  // 模拟重启/缓存直接播放：切换离开并重置观察态（等同重启），无 pending 只有 memory
  currentState = { track: { id: 'qq:other-mem' }, playing: true };
  await wait(20);
  clock += 5000;
  currentState = { track: { id: track }, playing: true };
  notice.configureNoticeWatch({ intervalMs: 5, now: () => clock });
  assert.ok(await waitUntil(() => toastsWith(text).length === 2), '重启/缓存无 pending 时应从 memory 补发');
  assert.ok(warns.some((line) => line.includes('命中提示已补发(开播)') && line.includes('酷我')), 'memory 补发日志带平台名');

  // 暂停恢复同曲不重复
  currentState = { track: { id: track }, playing: false, position: 30 };
  await wait(20);
  currentState = { track: { id: track }, playing: true, position: 30.2 };
  await wait(30);
  assert.equal(toastsWith(text).length, 2, '暂停恢复同曲不重复');

  // 手动重播（进度归零）every 再次提示，需超过 startAt 去重窗
  clock += 5000;
  currentState = { track: { id: track }, playing: false, position: 30 };
  await wait(20);
  currentState = { track: { id: track }, playing: true, position: 0 };
  assert.ok(await waitUntil(() => toastsWith(text).length === 3), '进度归零重播应再次提示');

  // unique 模式重播同曲不重复
  settings.noticeMode = 'unique';
  currentState = { track: { id: 'qq:unique-mem' }, playing: true };
  const uniqueTrack = 'qq:unique-mem';
  const uniqueText = '来自测试123:咪咕·无损·44.1kHz/16bit';
  notice.deferNotice(uniqueTrack, 'luoxue', uniqueText);
  assert.ok(await waitUntil(() => toastsWith(uniqueText).length === 1));
  clock += 5000;
  currentState = { track: { id: 'qq:unique-other' }, playing: true };
  await wait(20);
  currentState = { track: { id: uniqueTrack }, playing: true };
  await wait(40);
  assert.equal(toastsWith(uniqueText).length, 1, 'unique 模式重播同曲不再提示');
});

test('快速连切：未观测到的 pending 不误发给下一首，切回原曲可补发；停留 ≥300ms 能提示', async () => {
  reset('qq:current');
  settings.noticeMode = 'every';
  notice.configureNoticeWatch({ intervalMs: 30 });
  const a = 'qq:fast-a';
  const b = 'qq:fast-b';
  const textA = '来自测试123:酷我·快速A';
  notice.deferNotice(a, 'luoxue', textA);
  currentState = { track: { id: b }, playing: true };
  await wait(90);
  assert.equal(toastsWith(textA).length, 0, '未观测到的 pending 不得误发给下一首');
  assert.equal(notice.hasPendingNotice(a), true, '未观测曲 pending 保留');
  currentState = { track: { id: a }, playing: true };
  assert.ok(await waitUntil(() => toastsWith(textA).length === 1), '切回原曲应补发 pending');
  assert.equal(notice.hasPendingNotice(a), false);

  // 250ms 默认轮询：切到有 pending 的曲目并停留 320ms，至少命中一次并提示
  reset('qq:current');
  settings.noticeMode = 'every';
  notice.configureNoticeWatch({ intervalMs: 250 });
  const slow = 'qq:dwell-300';
  const textSlow = '来自测试123:网易云·停留300ms';
  notice.deferNotice(slow, 'luoxue', textSlow);
  currentState = { track: { id: slow }, playing: true };
  await wait(320);
  assert.ok(await waitUntil(() => toastsWith(textSlow).length === 1, 200), '停留 ≥300ms 应被观察并提示');
});

test('live showLiveNotice 成功后 watcher 不重复；track 切换/stop 不产生重复调用与泄漏', async () => {
  let clock = 30000;
  reset('qq:live-dedupe');
  settings.noticeMode = 'every';
  notice.configureNoticeWatch({ intervalMs: 5, now: () => clock });
  currentState = { track: { id: 'qq:live-dedupe' }, playing: true };
  const text = '来自测试123:酷我·无损·44.1kHz/16bit';
  assert.equal(notice.showLiveNotice('qq:live-dedupe', 'luoxue', text), true);
  assert.equal(toastsWith(text).length, 1);
  await wait(40);
  assert.equal(toastsWith(text).length, 1, 'live 成功后 watcher 不重复');
  playback({ track: { id: 'qq:live-dedupe' }, playing: true });
  await wait(30);
  assert.equal(toastsWith(text).length, 1, 'playback 事件二次调用也不重复');

  currentState = { track: { id: 'qq:live-other' }, playing: true };
  await wait(30);
  assert.equal(toasts.length, 1, '切换到其它无提示曲目不重复');
  notice.stopNoticeWatch();
  const calls = currentCalls;
  await wait(30);
  assert.equal(currentCalls, calls, 'stopNoticeWatch 后不再轮询');

  // noticeMode off 完全不 toast 且不启动观察
  reset('qq:off-memory');
  settings.noticeMode = 'off';
  currentState = { track: { id: 'qq:off-memory-target' }, playing: true };
  notice.configureNoticeWatch({ intervalMs: 5 });
  const offCalls = currentCalls;
  await wait(40);
  assert.equal(toasts.length, 0, 'off 模式完全不 toast');
  assert.equal(currentCalls, offCalls, 'off 模式不轮询');

  // 读取 current 报错时静默等待，恢复后 memory-only 仍可补发
  reset('qq:current');
  settings.noticeMode = 'every';
  let clock2 = 50000;
  notice.configureNoticeWatch({ intervalMs: 5, now: () => clock2 });
  const memTrack = 'qq:err-memory';
  const memText = '来自测试123:酷狗·错误恢复';
  currentState = { track: { id: memTrack }, playing: true };
  notice.deferNotice(memTrack, 'luoxue', memText);
  assert.ok(await waitUntil(() => toastsWith(memText).length === 1));
  clock2 += 5000;
  currentState = { track: { id: 'qq:err-other' }, playing: true };
  await wait(20);
  currentThrows = true;
  currentState = { track: { id: memTrack }, playing: true };
  await wait(40);
  assert.equal(toastsWith(memText).length, 1, '读取 current 报错时静默等待');
  currentThrows = false;
  assert.ok(await waitUntil(() => toastsWith(memText).length === 2), '恢复后切回 memory 曲目仍能补发');
});
