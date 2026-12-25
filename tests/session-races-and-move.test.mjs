// 多账号在途会话校验 / likedSnapshot 像失效代次 / movePlaylistTrack 回归测试。
// 运行：node --test tests/session-races-and-move.test.mjs
// mock host.crypto.aesEcbEncrypt 为可逆编码，使 fetch stub 能直接读出 eapi 路径与参数。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { credSet } from '../shared/credential-store.js';
import * as accounts from '../shared/accounts.js';
import { applyActiveNeteaseSession } from '../providers/netease/client.js';
import { switchAccount, home, liked, like, playlist } from '../providers/netease/api.js';

const storage = new Map();
const files = new Map();
const invalidated = [];
const calls = [];
let handler = async () => ({ code: 200 });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  cache: { invalidate: (...args) => invalidated.push(args.flat()) },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('y.qq.com')) {
    const body = JSON.parse(options.body || '{}');
    const call = {
      channel: u.includes('musicu.fcg') ? 'write' : 'cgi', url: u,
      module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param,
      path: '', data: body,
    };
    calls.push(call);
    const response = await handler(call);
    return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => response };
  }
  const params = new URLSearchParams(options.body || '').get('params') || '';
  const decoded = Buffer.from(params, 'base64url').toString('utf8');
  const parts = decoded.split('-36cd479b6b5-');
  const path = parts[0].replace(/^\/eapi\//, '/api/');
  let data = {};
  try { data = JSON.parse(parts[1] || '{}'); } catch (_) { /* 非 eapi 请求 */ }
  const call = { path, data, url: String(url) };
  calls.push(call);
  const body = await handler(call);
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  };
};

// index.js 导入时启动轮询定时器，测试结束必须显式退出。
let root;
try {
  root = await import('../index.js');
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('等待超时：' + label);
};
const seedAccount = (userId) => {
  const account = { id: String(userId), name: 'user' + userId, imageUrl: '' };
  const cookies = { MUSIC_U: 'token-' + userId, __csrf: 'csrf-' + userId };
  accounts.upsert('netease', { ...account, credential: { cookies, account } });
  applyActiveNeteaseSession();
};
let epochSeq = 1000;
const reset = (userId = '100') => {
  storage.clear();
  files.clear();
  invalidated.length = 0;
  calls.length = 0;
  accounts.clear('netease');
  // 每个用例使用递增的 sessionEpoch，避免模块级 likedPlaylistCache 跨用例复用。
  credSet('p:netease:sessionEpoch', ++epochSeq);
  seedAccount('100');
  seedAccount('200');
  switchAccount(userId);
  invalidated.length = 0;
  calls.length = 0;
};
const baseHome = (overrides = {}) => ({
  '/api/personalized/playlist': { result: [{ id: 900, name: 'A推荐', creator: { userId: 100 } }] },
  '/api/toplist': { list: [] },
  '/api/personalized/newsong': { result: [{ id: 901, name: 'A新歌' }] },
  '/api/play-record/song/list': { data: { list: [] } },
  ...overrides,
});
const likedListResponse = (userId) => ({
  playlist: [{ id: 111, name: 'A喜欢', specialType: 5, creator: { userId } }],
  more: false,
});
const likedDetailResponse = (cover = 'https://a.example/cover.jpg', trackId = 555) => ({
  playlist: {
    id: 111,
    coverImgUrl: cover,
    trackIds: [{ id: trackId, at: 1700000000000 }],
    tracks: [{ id: trackId, name: 'A曲目', al: { picUrl: 'https://a.example/album.jpg' } }],
  },
});

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

await runCase('home()：likedPlaylistId 在途时切号，旧账号 listId/封面/推荐结果全部丢弃', async () => {
  reset('100');
  const gate = deferred();
  let likedRequested = false;
  const routes = baseHome({
    '/api/user/playlist': async () => {
      likedRequested = true;
      await gate.promise;
      return likedListResponse(100);
    },
    '/api/v6/playlist/detail': likedDetailResponse(),
  });
  handler = async ({ path }) => (typeof routes[path] === 'function' ? routes[path]() : routes[path] || { code: 200 });
  const homePromise = home();
  await waitFor(() => likedRequested, 'likedPlaylistId 请求');
  switchAccount('200');
  gate.resolve();
  const result = await homePromise;
  const text = JSON.stringify(result);
  assert.equal(text.includes('111'), false, '不能出现 A 的歌单编号');
  assert.equal(text.includes('https://a.example'), false, '不能出现 A 的封面/曲目');
  assert.equal(text.includes('A推荐'), false, '不能出现 A 的推荐歌单');
  assert.equal(text.includes('A新歌'), false, '不能出现 A 的新歌');
});

await runCase('home()：/api/v6/playlist/detail 在途时切号，旧账号封面与 sample 不进 modes', async () => {
  reset('100');
  const gate = deferred();
  let detailRequested = false;
  const routes = baseHome({
    '/api/user/playlist': likedListResponse(100),
    '/api/v6/playlist/detail': async () => {
      detailRequested = true;
      await gate.promise;
      return likedDetailResponse();
    },
  });
  handler = async ({ path }) => (typeof routes[path] === 'function' ? routes[path]() : routes[path] || { code: 200 });
  const homePromise = home();
  await waitFor(() => detailRequested, '歌单详情请求');
  switchAccount('200');
  gate.resolve();
  const result = await homePromise;
  const modes = result.sections.find((s) => s.style === 'modes')?.modes || [];
  assert.equal(modes.some((m) => String(m.playlist) === '111'), false);
  assert.equal(JSON.stringify(result).includes('https://a.example'), false);
});

await runCase('likedSnapshot：在途时 like() 使缓存失效，旧快照不写内存/持久缓存', async () => {
  reset('100');
  const gate = deferred();
  let detailStarted = false;
  let detailCalls = 0;
  handler = async ({ path }) => {
    if (path === '/api/user/playlist') return likedListResponse(100);
    if (path === '/api/v6/playlist/detail') {
      detailCalls++;
      detailStarted = true;
      await gate.promise;
      return likedDetailResponse('https://a.example/cover.jpg', 777);
    }
    if (path === '/api/radio/like') return { code: 200 };
    return { code: 200 };
  };
  const stalePromise = liked({ offset: 0 });
  await waitFor(() => detailStarted, 'likedSnapshot 详情请求');
  await like({ id: '888', on: true });
  gate.resolve();
  // 发起者仍拿到本次请求的结果，但缓存不得被过期快照污染。
  const stale = await stalePromise;
  assert.deepEqual(stale.tracks.map((x) => x.id), ['777']);
  assert.equal(storage.get('p:netease:likedIds'), undefined);
  assert.equal(storage.get('p:netease:likedAt'), undefined);

  handler = async ({ path }) => {
    if (path === '/api/user/playlist') return likedListResponse(100);
    if (path === '/api/v6/playlist/detail') {
      detailCalls++;
      return {
        playlist: {
          id: 111,
          trackIds: [{ id: 999, at: 1700000000001 }],
          tracks: [{ id: 999, name: '新快照' }],
        },
      };
    }
    return { code: 200 };
  };
  const fresh = await liked({ offset: 0 });
  assert.equal(detailCalls, 2, '必须重新拉取，而不是命中旧缓存');
  assert.deepEqual(fresh.tracks.map((x) => x.id), ['999']);
  assert.deepEqual(storage.get('p:netease:likedIds'), ['999']);
});

await runCase('movePlaylistTrack：命名空间 id 还原，正确端点/参数并失效缓存，顺序变化拒绝', async () => {
  reset('100');
  const detail = (trackIds) => ({
    playlist: { id: 222, creator: { userId: 100 }, specialType: 0, trackIds: trackIds.map((id) => ({ id })) },
  });
  let remoteIds = [1, 2, 3, 4];
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      return { playlist: { ...detail(remoteIds).playlist, tracks: remoteIds.map((id) => ({ id, name: 't' + id })) } };
    }
    if (path === '/api/playlist/manipulate/tracks') return { code: 200 };
    assert.fail('意外请求：' + path + ' ' + JSON.stringify(data));
  };
  const opened = await root.playlist({ id: 'netease:222' });
  assert.equal(opened.id, 'netease:222');
  await root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 2 });
  const move = calls.find((c) => c.path === '/api/playlist/manipulate/tracks');
  assert.ok(move, '必须调用曲目调整端点');
  assert.equal(move.data.pid, '222');
  assert.equal(move.data.op, 'update');
  assert.equal(move.data.trackIds, JSON.stringify(['2', '3', '1', '4']));
  assert.ok(invalidated.some((paths) => paths.includes('playlist/222')));
  assert.ok(invalidated.some((paths) => paths.includes('library/playlists')));

  // 打开歌单后远端顺序被别处改动：拒绝按旧顺序覆盖。
  remoteIds = [4, 3, 2, 1];
  invalidated.length = 0;
  calls.length = 0;
  await assert.rejects(
    () => root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 1 }),
    (e) => e.code === 'failed' && /顺序已变化/.test(e.message),
  );
  assert.equal(calls.some((c) => c.path === '/api/playlist/manipulate/tracks'), false);
  assert.ok(invalidated.some((paths) => paths.includes('playlist/222')));
});

await runCase('movePlaylistTrack：非本人歌单与 fixed 歌单拒绝，且不调用调整端点', async () => {
  reset('100');
  for (const playlistInfo of [
    { id: 333, creator: { userId: 999 }, specialType: 0 },
    { id: 444, creator: { userId: 100 }, specialType: 5 },
  ]) {
    calls.length = 0;
    handler = async ({ path }) => {
      if (path === '/api/v6/playlist/detail') return { playlist: { ...playlistInfo, trackIds: [{ id: 1 }, { id: 2 }] } };
      return { code: 200 };
    };
    await assert.rejects(
      () => root.movePlaylistTrack({ id: 'netease:' + playlistInfo.id, from: 0, to: 1 }),
      (e) => e.code === 'unsupported' && /不支持排序/.test(e.message),
    );
    assert.equal(calls.some((c) => c.path === '/api/playlist/manipulate/tracks'), false);
  }
});

await runCase('movePlaylistTrack：QQ 音源未登录返回 signIn，不发起远端请求', async () => {
  reset('100');
  calls.length = 0;
  handler = async () => assert.fail('QQ 排序不应发起请求');
  await assert.rejects(
    () => root.movePlaylistTrack({ id: 'qq:0039MnYb0qxYhV', from: 0, to: 1 }),
    (e) => e.code === 'signIn',
  );
  assert.equal(calls.length, 0);
});

await runCase('movePlaylistTrack：详情在途时切号，拒绝写回新会话', async () => {
  reset('100');
  const gate = deferred();
  let detailStarted = false;
  handler = async ({ path }) => {
    if (path === '/api/v6/playlist/detail') {
      detailStarted = true;
      await gate.promise;
      return { playlist: { id: 555, creator: { userId: 100 }, specialType: 0, trackIds: [{ id: 1 }, { id: 2 }] } };
    }
    return { code: 200 };
  };
  const movePromise = root.movePlaylistTrack({ id: 'netease:555', from: 0, to: 1 });
  await waitFor(() => detailStarted, 'movePlaylistTrack 详情请求');
  switchAccount('200');
  gate.resolve();
  await assert.rejects(movePromise, (e) => e.code === 'signIn');
  assert.equal(calls.some((c) => c.path === '/api/playlist/manipulate/tracks'), false);
});

await runCase('movePlaylistTrack：manipulate 在途切号抛 signIn 且不写顺序缓存/不报成功', async () => {
  reset('100');
  const gate = deferred();
  let remoteIds = [1, 2, 3, 4];
  let manipulateStarted = false;
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      return { playlist: { id: 222, creator: { userId: 100 }, specialType: 0, trackIds: remoteIds.map((id) => ({ id })) } };
    }
    if (path === '/api/playlist/manipulate/tracks') {
      manipulateStarted = true;
      await gate.promise;
      return { code: 200 };
    }
    return { code: 200 };
  };
  await root.playlist({ id: 'netease:222' });
  invalidated.length = 0;
  const movePromise = root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 2 });
  await waitFor(() => manipulateStarted, 'movePlaylistTrack 曲目调整请求');
  switchAccount('200');
  invalidated.length = 0;
  gate.resolve();
  await assert.rejects(movePromise, (e) => e.code === 'signIn' && /账号已切换/.test(e.message));
  assert.equal(calls.filter((c) => c.path === '/api/playlist/manipulate/tracks').length, 1);
  assert.equal(invalidated.length, 0, '切号后不得再写顺序缓存或触发缓存失效');
});

await runCase('home()：A→B→A 切回同一账号（sessionEpoch 变化）旧 home 结果仍丢弃', async () => {
  reset('100');
  const gate = deferred();
  let likedRequested = false;
  const routes = baseHome({
    '/api/user/playlist': async () => {
      likedRequested = true;
      await gate.promise;
      return likedListResponse(100);
    },
    '/api/v6/playlist/detail': likedDetailResponse(),
  });
  handler = async ({ path }) => (typeof routes[path] === 'function' ? routes[path]() : routes[path] || { code: 200 });
  const homePromise = home();
  await waitFor(() => likedRequested, 'likedPlaylistId 请求');
  switchAccount('200');
  switchAccount('100');
  gate.resolve();
  const result = await homePromise;
  const text = JSON.stringify(result);
  assert.equal(text.includes('111'), false, 'A→B→A 后不能复用旧 listId');
  assert.equal(text.includes('https://a.example'), false, '不能出现旧封面/曲目');
  assert.equal(text.includes('A推荐'), false, '不能出现旧推荐歌单');
  assert.equal(text.includes('A新歌'), false, '不能出现旧新歌');
});

await runCase('movePlaylistTrack：并发两次拖拽串行执行，不基于同一旧顺序互相覆盖', async () => {
  reset('100');
  const gate = deferred();
  let remoteIds = [1, 2, 3, 4];
  let detailCalls = 0;
  let manipulateCalls = 0;
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      detailCalls++;
      return { playlist: { id: 222, creator: { userId: 100 }, specialType: 0, trackIds: remoteIds.map((id) => ({ id })) } };
    }
    if (path === '/api/playlist/manipulate/tracks') {
      manipulateCalls++;
      if (manipulateCalls === 1) await gate.promise;
      remoteIds = JSON.parse(data.trackIds).map(Number);
      return { code: 200 };
    }
    return { code: 200 };
  };
  await root.playlist({ id: 'netease:222' });
  calls.length = 0;
  detailCalls = 0;
  const first = root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 3 });
  await waitFor(() => manipulateCalls === 1, '第一次拖拽的曲目调整请求');
  const second = root.movePlaylistTrack({ id: 'netease:222', from: 3, to: 0 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(detailCalls, 1, '第二次拖拽必须等待前一次完成后才重新取顺序');
  gate.resolve();
  await Promise.all([first, second]);
  const moves = calls.filter((c) => c.path === '/api/playlist/manipulate/tracks');
  assert.equal(moves.length, 2);
  assert.equal(moves[0].data.trackIds, JSON.stringify(['2', '3', '4', '1']));
  assert.equal(moves[1].data.trackIds, JSON.stringify(['1', '2', '3', '4']));
  assert.deepEqual(calls.map((c) => c.path), [
    '/api/v6/playlist/detail',
    '/api/playlist/manipulate/tracks',
    '/api/v6/playlist/detail',
    '/api/playlist/manipulate/tracks',
  ]);
});

await runCase('manipulatePlaylist：增删曲目后顺序基线失效，随后拖拽不被误判顺序变化', async () => {
  reset('100');
  let remoteIds = [1, 2, 3, 4];
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      return { playlist: { id: 222, creator: { userId: 100 }, specialType: 0, trackIds: remoteIds.map((id) => ({ id })) } };
    }
    if (path === '/api/playlist/manipulate/tracks') {
      const ids = JSON.parse(data.trackIds);
      if (data.op === 'add') remoteIds = [...remoteIds, ...ids.map(Number)];
      else if (data.op === 'del') remoteIds = remoteIds.filter((x) => !ids.includes(String(x)));
      else if (data.op === 'update') remoteIds = ids.map(Number);
      return { code: 200 };
    }
    return { code: 200 };
  };
  await root.playlist({ id: 'netease:222' });
  await root.addToPlaylist({ id: 'netease:222', trackIds: ['5'] });
  assert.deepEqual(remoteIds, [1, 2, 3, 4, 5]);
  await root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 2 });
  const moves = calls.filter((c) => c.path === '/api/playlist/manipulate/tracks' && c.data.op === 'update');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].data.trackIds, JSON.stringify(['2', '3', '1', '4', '5']));
});

await runCase('home()：榜单 detail 在途切号，旧榜单/新歌/推荐歌单全部丢弃', async () => {
  reset('100');
  const gate = deferred();
  let chartStarted = false;
  const routes = baseHome({
    '/api/toplist': { list: [{ id: 8801, name: 'A榜单', coverImgUrl: 'https://a.example/chart.jpg' }] },
    // 不返回红心歌单，避免 liked detail 干扰榜单 detail 的 gate。
    '/api/user/playlist': { playlist: [], more: false },
    '/api/v6/playlist/detail': async () => {
      chartStarted = true;
      await gate.promise;
      return { playlist: { id: 8801, tracks: [{ id: 777, name: 'A榜首', al: { picUrl: 'https://a.example/album.jpg' } }] } };
    },
  });
  handler = async ({ path }) => (typeof routes[path] === 'function' ? routes[path]() : routes[path] || { code: 200 });
  const homePromise = home();
  await waitFor(() => chartStarted, '榜单详情请求');
  switchAccount('200');
  gate.resolve();
  const result = await homePromise;
  const text = JSON.stringify(result);
  assert.equal(text.includes('A榜单'), false, '不能出现旧账号榜单');
  assert.equal(text.includes('A推荐'), false, '不能出现旧账号推荐歌单');
  assert.equal(text.includes('A新歌'), false, '不能出现旧账号新歌');
  assert.equal(text.includes('https://a.example'), false, '不能出现旧账号封面/曲目');
});

const bLikedRoutes = async ({ path }) => {
  if (path === '/api/user/playlist') {
    return { playlist: [{ id: 2222, name: 'B喜欢', specialType: 5, creator: { userId: 200 } }], more: false };
  }
  if (path === '/api/v6/playlist/detail') {
    return { playlist: { id: 2222, trackIds: [{ id: 901, at: 1700000000000 }], tracks: [{ id: 901, name: 'B曲目' }] } };
  }
  return { code: 200 };
};
const assertBLikedCacheIntact = async () => {
  assert.deepEqual(storage.get('p:netease:likedIds'), ['901'], '不得删除 B 的 likedIds');
  assert.ok(storage.get('p:netease:likedAt'), '不得删除 B 的 likedAt');
  handler = async () => assert.fail('B 的内存 likedCache 不应被清空');
  const cached = await liked({ offset: 0 });
  assert.deepEqual(cached.tracks.map((x) => x.id), ['901']);
};

await runCase('manipulatePlaylist：在途切号抛 signIn 且不误删新账号 B 的喜欢缓存', async () => {
  reset('100');
  const gate = deferred();
  let manipulateStarted = false;
  handler = async ({ path }) => {
    if (path === '/api/playlist/manipulate/tracks') {
      manipulateStarted = true;
      await gate.promise;
      return { code: 200 };
    }
    return { code: 200 };
  };
  const addPromise = root.addToPlaylist({ id: 'netease:222', trackIds: ['5'] });
  await waitFor(() => manipulateStarted, 'addToPlaylist 远端写请求');
  switchAccount('200');
  handler = bLikedRoutes;
  const bLiked = await liked({ offset: 0 });
  assert.deepEqual(bLiked.tracks.map((x) => x.id), ['901']);
  gate.resolve();
  await assert.rejects(addPromise, (e) => e.code === 'signIn' && /账号已切换/.test(e.message));
  await assertBLikedCacheIntact();
});

await runCase('manipulatePlaylist 与 movePlaylistTrack 并发同歌单串行执行，不丢歌也不误报顺序变化', async () => {
  reset('100');
  const gate = deferred();
  let remoteIds = [1, 2, 3, 4];
  let manipulateCalls = 0;
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      return { playlist: { id: 222, creator: { userId: 100 }, specialType: 0, trackIds: remoteIds.map((id) => ({ id })) } };
    }
    if (path === '/api/playlist/manipulate/tracks') {
      manipulateCalls++;
      const ids = JSON.parse(data.trackIds);
      if (manipulateCalls === 1) await gate.promise;
      if (data.op === 'add') remoteIds = [...remoteIds, ...ids.map(Number)];
      else if (data.op === 'del') remoteIds = remoteIds.filter((x) => !ids.includes(String(x)));
      else if (data.op === 'update') remoteIds = ids.map(Number);
      return { code: 200 };
    }
    return { code: 200 };
  };
  await root.playlist({ id: 'netease:222' });
  calls.length = 0;
  const movePromise = root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 2 });
  await waitFor(() => manipulateCalls === 1, 'move 的曲目调整请求');
  const addPromise = root.addToPlaylist({ id: 'netease:222', trackIds: ['5'] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manipulateCalls, 1, 'add 必须等待在途 move 完成');
  gate.resolve();
  await Promise.all([movePromise, addPromise]);
  assert.deepEqual(remoteIds, [2, 3, 1, 4, 5], '不能丢掉并发添加的曲目');
  assert.deepEqual(
    calls.filter((c) => c.path === '/api/playlist/manipulate/tracks').map((c) => c.data.op),
    ['update', 'add'],
  );
  // 串行完成后基线已失效，紧接着再拖拽应以实时顺序为准，不误报「顺序已变化」。
  await root.movePlaylistTrack({ id: 'netease:222', from: 0, to: 1 });
  assert.deepEqual(remoteIds, [3, 2, 1, 4, 5]);
});

await runCase('movePlaylistTrack：from === to 短路在入队前，不发详情和调整请求', async () => {
  reset('100');
  calls.length = 0;
  handler = async () => assert.fail('from===to 不应发起任何远端请求');
  await root.movePlaylistTrack({ id: 'netease:222', from: 1, to: 1 });
  assert.equal(calls.length, 0);
});

await runCase('playlistOrders 超上限只淘汰最旧基线，不清空其它歌单基线', async () => {
  reset('100');
  const remote = new Map();
  handler = async ({ path, data }) => {
    if (path === '/api/v6/playlist/detail') {
      const pid = String(data.id);
      const ids = remote.get(pid) || [1, 2];
      return {
        playlist: {
          id: pid, creator: { userId: 100 }, specialType: 0,
          trackIds: ids.map((x) => ({ id: x })),
          tracks: ids.map((x) => ({ id: x, name: 't' + x })),
        },
      };
    }
    if (path === '/api/playlist/manipulate/tracks') {
      if (data.op === 'update') remote.set(String(data.pid), JSON.parse(data.trackIds).map(Number));
      return { code: 200 };
    }
    return { code: 200 };
  };
  for (let n = 1; n <= 101; n++) {
    remote.set(String(n), [1, 2]);
    await root.playlist({ id: 'netease:' + n });
  }
  await root.movePlaylistTrack({ id: 'netease:101', from: 0, to: 1 });
  // 若实现为全量 clear()，playlist 2 会失去基线而静默通过；保留基线则应拒绝顺序变化。
  remote.set('2', [2, 1]);
  await assert.rejects(
    () => root.movePlaylistTrack({ id: 'netease:2', from: 0, to: 1 }),
    (e) => e.code === 'failed' && /顺序已变化/.test(e.message),
  );
});

await runCase('like()：在途切号后不误删新账号 B 的喜欢缓存', async () => {
  reset('100');
  const gate = deferred();
  let likeStarted = false;
  handler = async ({ path }) => {
    if (path === '/api/radio/like') {
      likeStarted = true;
      await gate.promise;
      return { code: 200 };
    }
    return { code: 200 };
  };
  const likePromise = like({ id: '888', on: true });
  await waitFor(() => likeStarted, 'like 请求');
  switchAccount('200');
  handler = bLikedRoutes;
  const bLiked = await liked({ offset: 0 });
  assert.deepEqual(bLiked.tracks.map((x) => x.id), ['901']);
  gate.resolve();
  await likePromise;
  await assertBLikedCacheIntact();
});

await runCase('根路由集成：QQ 已登录、非自建歌单调 movePlaylistTrack → unsupported，零写请求', async () => {
  reset('100');
  accounts.upsert('qq', {
    id: '100', name: 'q100', imageUrl: '',
    credential: { uin: '100', musickey: 'key-100', loginType: 6 },
  });
  credSet('p:qq:sessionEpoch', ++epochSeq);
  accounts.setActive('qq', '100');
  calls.length = 0;
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return { code: 0, req_0: { code: 0, data: { v_playlist: [{ tid: 9826775557, dirid: 1, dirName: '自建歌单' }] } } };
    }
    return { code: 0, req_0: { code: 0, data: {} } };
  };
  await assert.rejects(
    () => root.movePlaylistTrack({ id: 'qq:888888', from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /不支持排序/.test(e.message),
  );
  assert.equal(calls.filter((c) => c.channel === 'write').length, 0);
});

await runCase('根路由集成：QQ 超一万首歌单 playlist() 展示前 10000 首并标 truncated，零 CGI 分页', async () => {
  reset('100');
  accounts.upsert('qq', {
    id: '100', name: 'q100', imageUrl: '',
    credential: { uin: '100', musickey: 'key-100', loginType: 6 },
  });
  credSet('p:qq:sessionEpoch', ++epochSeq);
  accounts.setActive('qq', '100');
  calls.length = 0;
  handler = async (call) => {
    if (call.channel === 'cgi' && !call.method) {
      return { code: 0, cdlist: [{ disstid: '9129143173', total_song_num: 10001, songlist: [] }] };
    }
    return { code: 0, req_0: { code: 0, data: {} } };
  };
  const opened = await root.playlist({ id: 'qq:9129143173' });
  assert.equal(opened.trackCount, 10001);
  assert.equal(opened.truncated, true);
  assert.equal(opened.tracks.length, 0);
  assert.equal(calls.filter((c) => c.method === 'CgiGetDiss').length, 1, '网页版为空时仅补拉一次 CGI，不翻整页');
});

await runCase('网易云超一万首歌单：载入前 10000 首标 truncated，绝不拉超限详情且禁拖拽', async () => {
  reset('100');
  const TOTAL = 15000;
  const requestedDetailIds = [];
  const writes = [];
  handler = async (call) => {
    if (call.path === '/api/v6/playlist/detail') {
      return {
        playlist: {
          id: 777, name: '网易云大歌单', trackCount: TOTAL, creator: { userId: 100 },
          trackIds: Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, at: 1700000000000 + i })),
        },
        privileges: [],
      };
    }
    if (call.path === '/api/v3/song/detail') {
      const ids = (call.data.c ? JSON.parse(call.data.c) : []).map((x) => String(x.id));
      requestedDetailIds.push(...ids);
      return {
        songs: ids.map((id) => ({
          id, name: 'song-' + id,
          ar: [{ id: 1, name: '歌手甲' }],
          al: { id: 2, name: '专辑乙', picUrl: 'https://a.example/album.jpg' },
          dt: 180000,
        })),
        privileges: [],
      };
    }
    if (call.path === '/api/playlist/manipulate/tracks') { writes.push(call); return { code: 200 }; }
    return { code: 200 };
  };
  const opened = await playlist({ id: '777' });
  assert.equal(opened.tracks.length, 10000);
  assert.equal(opened.trackCount, TOTAL);
  assert.equal(opened.truncated, true);
  assert.equal(opened.tracks[0].id, '1');
  assert.equal(opened.tracks[9999].id, '10000');
  assert.ok(opened.tracks[0].added, '保留加入时间 added');
  assert.ok(requestedDetailIds.every((x) => Number(x) <= 10000), '绝不请求第 10001～15000 首详情');
  const bytes = JSON.stringify(opened).length;
  assert.ok(bytes <= 6 * 1024 * 1024, '1 万首歌单整包 JSON 不超 6 MB，实际 ' + bytes);
  assert.ok(bytes / 10000 <= 550, '平均每首不超 550 字节，实际 ' + (bytes / 10000).toFixed(1));
  await assert.rejects(
    () => root.movePlaylistTrack({ id: 'netease:777', from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /一万首/.test(e.message),
  );
  assert.equal(writes.length, 0, '超 1 万首歌单禁拖拽，0 远端写');
});

await runCase('网易云小歌单：added 与重复 trackId 按位置映射不变；并发详情结果顺序与请求一致', async () => {
  reset('100');
  const makeSong = (id) => ({
    id, name: 'song-' + id,
    ar: [{ id: 8, name: '歌手' }],
    al: { id: 9, name: '专辑', picUrl: 'https://a.example/cover.jpg' },
    dt: 200000,
  });
  // 50 首含 1 个重复 trackId（位置 10 重复位置 3）。
  const ids50 = Array.from({ length: 50 }, (_, i) => (i === 10 ? 4 : i + 1));
  // 1200 首分 3 批并发拉取，故意让后面的批次先返回以验证顺序。
  const ids1200 = Array.from({ length: 1200 }, (_, i) => 10000 + i);
  let currentIds = ids50;
  handler = async (call) => {
    if (call.path === '/api/v6/playlist/detail') {
      return {
        playlist: {
          id: 888, name: '小歌单', trackCount: currentIds.length, creator: { userId: 100 },
          trackIds: currentIds.map((id, i) => ({ id, at: 1700000000000 + i * 1000 })),
        },
        privileges: [],
      };
    }
    if (call.path === '/api/v3/song/detail') {
      const ids = (call.data.c ? JSON.parse(call.data.c) : []).map((x) => String(x.id));
      // 越靠后的批次越先返回，验证并发结果严格按输入顺序归并。
      await new Promise((r) => setTimeout(r, ids.length > 250 ? 5 : 20));
      return { songs: ids.map(makeSong), privileges: [] };
    }
    return { code: 200 };
  };
  const small = await playlist({ id: '888' });
  assert.equal(small.tracks.length, 50);
  assert.equal(small.truncated, false);
  assert.equal(small.trackCount, 50);
  assert.equal(small.tracks[10].id, small.tracks[3].id, '重复 trackId 按位置映射，不去重');
  assert.equal(small.tracks[10].added, new Date(1700000010000).toISOString(), 'added 按加入时间附加');
  assert.equal(small.tracks[3].added, small.tracks[10].added, '同 ID 重复出现时与原实现一致按最后一次 added 附加');
  assert.deepEqual(small.tracks.map((x) => x.id), ids50.map(String));

  currentIds = ids1200;
  const ordered = await playlist({ id: '888' });
  assert.equal(ordered.tracks.length, 1200);
  assert.equal(ordered.truncated, false);
  assert.deepEqual(ordered.tracks.map((x) => x.id), ids1200.map(String), '并发详情结果顺序与请求 ID 一致');
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
