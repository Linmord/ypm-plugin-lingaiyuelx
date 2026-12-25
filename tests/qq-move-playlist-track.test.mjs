// QQ 音乐歌单曲目拖拽排序（movePlaylistTrack）回归测试。
// 运行：node --test tests/qq-move-playlist-track.test.mjs
// 按 URL 分发 mock：musics.fcg = cgi 读，musicu.fcg = playlistWriteCgi 写，c.y.qq.com = webGet。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as accounts from '../shared/accounts.js';
import { credSet } from '../shared/credential-store.js';
import { switchAccount } from '../providers/qq/login.js';
import { epoch } from '../providers/qq/client.js';
import * as model from '../providers/qq/models.js';
import { playlist, movePlaylistTrack } from '../providers/qq/api.js';

const storage = new Map();
const files = new Map();
const invalidated = [];
const calls = [];
let handler = async () => ({ code: 0, req_0: { code: 0, data: {} } });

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
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  let call;
  if (u.includes('/cgi-bin/musicu.fcg')) {
    const body = JSON.parse(options.body || '{}');
    call = {
      channel: 'write', url: u,
      module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param,
    };
  } else if (u.includes('/cgi-bin/musics.fcg')) {
    const body = JSON.parse(options.body || '{}');
    call = {
      channel: 'cgi', url: u,
      module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param,
    };
  } else if (u.includes('c.y.qq.com')) {
    call = { channel: 'web', url: u, query: new URL(u).searchParams };
  } else {
    throw new Error('未预期的请求地址：' + u);
  }
  calls.push(call);
  const body = await handler(call);
  return { ok: true, status: 200, json: async () => body };
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('等待超时：' + label);
};
const cgiResult = (data) => ({ code: 0, req_0: { code: 0, data } });
const writeResult = () => ({ code: 0, req_0: { code: 0, data: { retCode: 0 } } });
const seedAccount = (userId) => accounts.upsert('qq', {
  id: String(userId), name: 'u' + userId, imageUrl: '',
  credential: { uin: String(userId), musickey: 'key-' + userId, loginType: 6 },
});
let epochSeq = 5000;
const reset = (userId = '100') => {
  storage.clear();
  files.clear();
  invalidated.length = 0;
  calls.length = 0;
  accounts.clear('qq');
  credSet('p:qq:sessionEpoch', ++epochSeq);
  seedAccount('100');
  seedAccount('200');
  switchAccount(userId);
  invalidated.length = 0;
  calls.length = 0;
};

const PLAYLIST_ID = '777002';
const DIR_ID = 50002;
const TID = 777002;
const OWNER = '100';
const createdPlaylists = () => [
  { tid: 201, dirid: 201, title: '我喜欢' },
  { tid: TID, dirid: DIR_ID, title: '自建歌单' },
];
// mid 与数字 songId 刻意不同，确保写参数用的是数字 songId 而不是 mid。
const makeRows = (mids, types = []) => mids.map((mid, i) => ({
  id: 100000 + i,
  mid,
  type: types[i] ?? 0,
  title: 'song-' + mid,
}));
const midsOf = (rows) => rows.map((row) => row.mid);
const writes = () => calls.filter((c) => c.channel === 'write');

function installRoutes({ rows, created = createdPlaylists(), total = rows.length, onWrite } = {}) {
  const state = { rows: rows.slice(), created, total, songBeginCalls: 0, dissCalls: [] };
  handler = async (call) => {
    if (call.channel === 'web') {
      const visible = state.rows.slice(0, 10000);
      return {
        code: 0,
        cdlist: [{
          disstid: String(call.query.get('disstid')),
          dirinfo: { dirid: DIR_ID },
          total_song_num: state.total,
          songlist: visible,
        }],
      };
    }
    if (call.channel === 'cgi' && call.module === 'music.musicasset.PlaylistBaseRead' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: state.created });
    }
    if (call.channel === 'cgi' && call.module === 'music.srfDissInfo.DissInfo' && call.method === 'CgiGetDiss') {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      state.dissCalls.push({ begin, size });
      if (begin === 0) state.songBeginCalls++;
      const requestedTid = Number(call.param?.disstid);
      const matched = state.created.find((item) => Number(item.tid) === requestedTid);
      return cgiResult({
        cdlist: [{
          disstid: String(requestedTid),
          dirinfo: { id: requestedTid, dirid: Number(matched?.dirid ?? matched?.dirId ?? DIR_ID) },
          total_song_num: state.total,
          songlist: state.rows.slice(begin, begin + size),
        }],
      });
    }
    if (call.channel === 'write' && call.method === 'SeqSonglist') {
      if (onWrite) await onWrite(call, state);
      else {
        const byId = new Map(state.rows.map((row) => [row.id, row]));
        state.rows = call.param.v_songPair.map((pair) => ({ ...byId.get(pair.songId), id: pair.songId, type: pair.songType }));
      }
      return writeResult();
    }
    return cgiResult({});
  };
  return state;
}

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

await runCase('他人收藏歌单与 dirid=201 fixed 歌单均返回 unsupported，且零写请求', async () => {
  reset(OWNER);
  const state = installRoutes({ rows: makeRows(['mA', 'mB']) });
  await playlist({ id: '888888' });
  await assert.rejects(
    () => movePlaylistTrack({ id: '888888', from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /不支持排序/.test(e.message),
  );
  await playlist({ id: '201' });
  await assert.rejects(
    () => movePlaylistTrack({ id: '201', from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /不支持排序/.test(e.message),
  );
  assert.equal(writes().length, 0);
  assert.equal(state.songBeginCalls, 0);
});

await runCase('from===to 短路、负数/非整数位置、越界 to 均零写请求', async () => {
  reset(OWNER);
  installRoutes({ rows: makeRows(['mA', 'mB', 'mC']) });
  calls.length = 0;
  await movePlaylistTrack({ id: PLAYLIST_ID, from: 1, to: 1 });
  assert.equal(calls.length, 0, 'from===to 不应发起任何远端请求');
  for (const [from, to] of [[-1, 1], [0, 1.5], ['0', 1], [0, -2]]) {
    await assert.rejects(
      () => movePlaylistTrack({ id: PLAYLIST_ID, from, to }),
      (e) => e.code === 'failed' && /位置无效/.test(e.message),
    );
  }
  assert.equal(writes().length, 0);
  await assert.rejects(
    () => movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 3 }),
    (e) => e.code === 'failed' && /位置无效/.test(e.message),
  );
  assert.equal(writes().length, 0, '越界 to 不得发送写请求');
});

await runCase('正常拖拽：完整 v_songPair、dirId/tid、songType 映射，连续两次拖拽基于新顺序', async () => {
  reset(OWNER);
  // A: type 0→0, B: type 5→5, C: type 99→1
  // to 语义与网易云一致：移除 from 后的最终插入位置（splice(from,1) + splice(to,0,moved)）。
  const state = installRoutes({ rows: makeRows(['mA', 'mB', 'mC'], [0, 5, 99]) });
  await playlist({ id: PLAYLIST_ID });
  calls.length = 0;
  invalidated.length = 0;
  // [A,B,C] from=0,to=1 → [B,A,C]
  await movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
  assert.equal(writes().length, 1);
  const first = writes()[0];
  assert.equal(first.module, 'music.musicasset.PlaylistDetailWrite');
  assert.equal(first.method, 'SeqSonglist');
  assert.equal(first.param.dirId, DIR_ID);
  // 真机已确认 SeqSonglist 传 tid:0 + dirId（若报 80095 再用真实 tid 兜底重试）。
  assert.equal(first.param.tid, 0);
  assert.deepEqual(first.param.v_songPair, [
    { songId: 100001, songType: 5 }, // mB
    { songId: 100000, songType: 0 }, // mA
    { songId: 100002, songType: 1 }, // mC
  ]);
  assert.deepEqual(midsOf(state.rows), ['mB', 'mA', 'mC']);
  assert.ok(invalidated.some((x) => x.includes('playlist/' + PLAYLIST_ID)), '写后应失效歌单缓存');
  const webReads = () => calls.filter((c) => c.channel === 'web').length;
  assert.equal(webReads(), 0, '写后 playlistCache 应被删除');

  // 紧接着基于新顺序再拖一次：from=0,to=2 → [mA,mC,mB]
  calls.length = 0;
  await movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 2 });
  assert.equal(writes().length, 1);
  assert.deepEqual(writes()[0].param.v_songPair.map((x) => x.songId), [100000, 100002, 100001]);
  assert.deepEqual(midsOf(state.rows), ['mA', 'mC', 'mB']);
});

await runCase('打开歌单后远端顺序被外部改动 → failed「歌单顺序已变化」，不发写请求', async () => {
  reset(OWNER);
  const state = installRoutes({ rows: makeRows(['mA', 'mB', 'mC']) });
  await playlist({ id: PLAYLIST_ID });
  // 第二次打开命中 playlistCache，也应刷新/保持打开时看到的基线。
  await playlist({ id: PLAYLIST_ID });
  state.rows = makeRows(['mC', 'mA', 'mB']);
  calls.length = 0;
  await assert.rejects(
    () => movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 }),
    (e) => e.code === 'failed' && /顺序已变化/.test(e.message),
  );
  assert.equal(writes().length, 0);
  const webReads = calls.filter((c) => c.channel === 'web').length;
  assert.equal(webReads, 0, '顺序校验失败时应同时删除 playlistCache');
});

await runCase('CgiGetDiss 在途切号 → signIn，不写新账号缓存；A→B→A 代次同样拒绝', async () => {
  for (const finalAccount of ['200', '100']) {
    reset('100');
    const gate = deferred();
    let dissStarted = false;
    let writeCount = 0;
    handler = async (call) => {
      if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
        return cgiResult({ v_playlist: createdPlaylists() });
      }
      if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
        dissStarted = true;
        await gate.promise;
        return cgiResult({ cdlist: [{ total_song_num: 3, songlist: makeRows(['mA', 'mB', 'mC']) }] });
      }
      if (call.channel === 'write') { writeCount++; return writeResult(); }
      return cgiResult({});
    };
    const moving = movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
    await waitFor(() => dissStarted, 'CgiGetDiss 在途');
    switchAccount('200');
    if (finalAccount === '100') switchAccount('100');
    gate.resolve();
    await assert.rejects(moving, (e) => e.code === 'signIn' && /账号已切换/.test(e.message));
    assert.equal(writeCount, 0, '切号后不得发送 SeqSonglist');
    assert.equal(calls.filter((c) => c.channel === 'write').length, 0);
    // 切到 B 打开同一编号歌单应读到自己的数据，不被旧账号缓存污染。
    switchAccount('200');
    const bRows = makeRows(['mB1', 'mB2']);
    handler = async (call) => {
      if (call.channel === 'web') {
        return { code: 0, cdlist: [{ disstid: PLAYLIST_ID, total_song_num: bRows.length, songlist: bRows }] };
      }
      return cgiResult({});
    };
    const opened = await playlist({ id: PLAYLIST_ID });
    assert.deepEqual(opened.tracks.map((x) => x.id), ['mB1', 'mB2'], `代次 ${finalAccount} 不得写新账号缓存`);
  }
});

await runCase('并发两次 movePlaylistTrack 串行执行，第二次读取发生在第一次写完之后', async () => {
  reset(OWNER);
  const gate = deferred();
  let writeStarted = false;
  let dissAfterWrite = 0;
  let writesDone = 0;
  const allRows = makeRows(['mA', 'mB', 'mC']);
  let state = allRows.slice();
  handler = async (call) => {
    if (call.channel === 'web') {
      return { code: 0, cdlist: [{ disstid: PLAYLIST_ID, total_song_num: state.length, songlist: state }] };
    }
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
      if (writesDone > 0) dissAfterWrite++;
      const begin = Number(call.param?.song_begin || 0);
      return cgiResult({ cdlist: [{
        disstid: PLAYLIST_ID,
        dirinfo: { id: TID, dirid: DIR_ID },
        total_song_num: state.length,
        songlist: state.slice(begin, begin + 1000),
      }] });
    }
    if (call.channel === 'write' && call.method === 'SeqSonglist') {
      writeStarted = true;
      await gate.promise;
      writesDone++;
      state = call.param.v_songPair.map((pair) => allRows.find((row) => row.id === pair.songId));
      return writeResult();
    }
    return cgiResult({});
  };
  await playlist({ id: PLAYLIST_ID });
  calls.length = 0;
  const first = movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 2 });
  await waitFor(() => writeStarted, '第一次写请求');
  const second = movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(dissAfterWrite, 0, '第二次读取必须等待第一次写完');
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(dissAfterWrite, 1);
  const allWrites = writes();
  assert.equal(allWrites.length, 2);
  assert.deepEqual(allWrites[0].param.v_songPair.map((x) => x.songId), [100001, 100002, 100000]);
  assert.deepEqual(allWrites[1].param.v_songPair.map((x) => x.songId), [100002, 100001, 100000]);
});

await runCase('超过 10000 首歌单只展示已返回曲目并标 truncated（禁拖拽）与分页读取不全均拒绝写入', async () => {
  reset(OWNER);
  // 1) 网页版给出 total > 10000：不抛错，展示已有曲目、trackCount 为真实总数、truncated 禁拖拽。
  const bigRows = makeRows(Array.from({ length: 300 }, (_, i) => 'm' + i));
  installRoutes({ rows: bigRows, total: 10001 });
  calls.length = 0;
  const opened = await playlist({ id: PLAYLIST_ID });
  assert.equal(opened.tracks.length, 300);
  assert.equal(opened.trackCount, 10001);
  assert.equal(opened.truncated, true);
  assert.ok(calls.filter((c) => c.channel === 'cgi' && c.method === 'CgiGetDiss').length <= 1, '网页版不足 10000 首时最多补拉一次 CGI，不翻整页');
  assert.equal(writes().length, 0);

  // 1b) 截断歌单调拖拽仍 fail-closed 拒绝（双保险）。
  await assert.rejects(
    () => movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /一万首/.test(e.message) && /10001/.test(e.message),
  );
  assert.equal(writes().length, 0);

  // 2) 无截断缓存时远端 total 与实际返回行数不一致（分页读取不全）
  reset(OWNER);
  const partialId = '777003';
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: [...createdPlaylists(), { tid: 777003, dirid: 50003, title: '分页不全歌单' }] });
    }
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      return cgiResult({ cdlist: [{
        disstid: String(call.param?.disstid),
        dirinfo: { id: Number(call.param?.disstid), dirid: 50003 },
        total_song_num: 6,
        songlist: makeRows(['mA', 'mB', 'mC']).slice(begin, begin + 3),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(
    () => movePlaylistTrack({ id: partialId, from: 0, to: 1 }),
    (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(writes().length, 0, '不得发送不完整的 v_songPair');
});

await runCase('5000 首歌单跨 5 页拉全量并写回完整 v_songPair（不受旧 10 页上限误杀）', async () => {
  reset(OWNER);
  const all = makeRows(Array.from({ length: 5000 }, (_, i) => 'm' + i));
  const state = installRoutes({ rows: all });
  const opened = await playlist({ id: PLAYLIST_ID });
  assert.equal(opened.truncated, false);
  assert.equal(opened.tracks.length, 5000);
  calls.length = 0;
  await movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
  assert.deepEqual(state.dissCalls, [
    { begin: 0, size: 1000 }, { begin: 1000, size: 1000 }, { begin: 2000, size: 1000 },
    { begin: 3000, size: 1000 }, { begin: 4000, size: 1000 },
  ]);
  assert.equal(writes().length, 1);
  const write = writes()[0];
  assert.equal(write.param.dirId, DIR_ID);
  assert.equal(write.param.tid, 0);
  assert.equal(write.param.v_songPair.length, 5000);
  assert.equal(write.param.v_songPair[0].songId, all[1].id);
  assert.equal(write.param.v_songPair[1].songId, all[0].id);
  assert.equal(write.param.v_songPair[4999].songId, all[4999].id);
  assert.equal(new Set(write.param.v_songPair.map((x) => x.songId)).size, 5000);
});

await runCase('分页中途空页 fail-closed 零写；超出 total 的页被安全截断', async () => {
  for (const mode of ['empty', 'overflow']) {
    reset(OWNER);
    const rows = makeRows(Array.from({ length: 3000 }, (_, i) => 'm' + i));
    const total = mode === 'overflow' ? 2500 : rows.length;
    handler = async (call) => {
      if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
        return cgiResult({ v_playlist: createdPlaylists() });
      }
      if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
        const begin = Number(call.param?.song_begin || 0);
        const size = Number(call.param?.song_num || 1000);
        let slice = rows.slice(begin, begin + size);
        if (mode === 'empty' && begin === 1000) slice = [];
        if (mode === 'overflow' && begin === 1000) slice = rows.slice(begin, begin + size + 600);
        return cgiResult({ cdlist: [{
          disstid: String(TID), dirinfo: { id: TID, dirid: DIR_ID },
          total_song_num: total, songlist: slice,
        }] });
      }
      if (call.channel === 'write') return writeResult();
      return cgiResult({});
    };
    if (mode === 'empty') {
      await assert.rejects(
        () => movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 }),
        (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
        mode,
      );
      assert.equal(writes().length, 0, `${mode} 不得发送任何 SeqSonglist`);
    } else {
      await movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
      assert.equal(writes().length, 1);
      assert.equal(writes()[0].param.v_songPair.length, total, '超出 total 的页应被截断到 total');
      assert.equal(new Set(writes()[0].param.v_songPair.map((x) => x.songId)).size, total);
    }
  }
});

await runCase('CgiGetDiss 报 500003 回退 uniform_get_Dissinfo 拉全量成功；回退也失败则 0 写', async () => {
  const rows = makeRows(['mA', 'mB', 'mC']);
  reset(OWNER);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
      return { code: 500003, req_0: { code: 500003, data: {} } };
    }
    if (call.channel === 'cgi' && call.method === 'uniform_get_Dissinfo') {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      return cgiResult({ cdlist: [{
        disstid: String(TID), dirinfo: { id: TID, dirid: DIR_ID },
        total_song_num: rows.length, songlist: rows.slice(begin, begin + size),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await playlist({ id: PLAYLIST_ID });
  calls.length = 0;
  await movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 });
  assert.ok(calls.some((c) => c.method === 'uniform_get_Dissinfo'), '应回退备用接口');
  assert.equal(writes().length, 1);
  assert.deepEqual(writes()[0].param.v_songPair.map((x) => x.songId), [100001, 100000, 100002]);

  reset(OWNER);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi') return { code: 500003, req_0: { code: 500003, data: {} } };
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(
    () => movePlaylistTrack({ id: PLAYLIST_ID, from: 0, to: 1 }),
    (e) => e.code === 'failed' && /500003/.test(e.message),
  );
  assert.equal(writes().length, 0, '回退仍失败时 fail-closed');
});

await runCase('webPlaylist 失效的 38770 首歌单：展示前 10000 首并标 truncated，拖拽禁写', async () => {
  reset(OWNER);
  const HUGE_ID = '9129143173';
  const HUGE_TOTAL = 38770;
  const rowAt = (i) => ({ id: 500000 + i, mid: 'h' + i, type: 0, title: 'song-' + i });
  const created = [...createdPlaylists(), { tid: 9129143173, dirid: 50099, title: '欧美精选｜近万首的歌单' }];
  handler = async (call) => {
    if (call.channel === 'web') {
      // 真机现象：某些大歌单网页接口拿不到任何曲目。
      return { code: -1, msg: 'web empty', cdlist: [{ disstid: HUGE_ID, total_song_num: 0, songlist: [] }] };
    }
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      const len = Math.min(size, Math.max(0, HUGE_TOTAL - begin));
      return cgiResult({ cdlist: [{
        disstid: HUGE_ID, dirinfo: { id: 9129143173, dirid: 50099 },
        total_song_num: HUGE_TOTAL, hasmore: begin + len < HUGE_TOTAL ? 1 : 0,
        songlist: Array.from({ length: len }, (_, k) => rowAt(begin + k)),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  calls.length = 0;
  const opened = await playlist({ id: HUGE_ID });
  assert.equal(opened.tracks.length, 10000, '38770 首歌单载入前 10000 首');
  assert.equal(opened.trackCount, HUGE_TOTAL, 'trackCount 显示真实总数');
  assert.equal(opened.truncated, true);
  assert.ok(JSON.stringify(opened).length <= 5.5 * 1024 * 1024, '精简 track 整包 JSON 不超 5.5 MB');
  const diss = () => calls.filter((c) => c.channel === 'cgi' && (c.method === 'CgiGetDiss' || c.method === 'uniform_get_Dissinfo'));
  assert.equal(diss().length, 10, '38770 首歌单分页拉满 10000 首即停，不再继续翻页');
  calls.length = 0;
  await playlist({ id: HUGE_ID });
  assert.equal(diss().length, 0, '结果应写入 playlistCache，重复打开不重拉');
  await assert.rejects(
    () => movePlaylistTrack({ id: HUGE_ID, from: 0, to: 1 }),
    (e) => e.code === 'unsupported' && /一万首/.test(e.message) && /38770/.test(e.message),
  );
  assert.equal(writes().length, 0, '超过 10000 首时禁止提交部分 v_songPair');
});

await runCase('webPlaylist 失效的 5000 首歌单（含 filtered_song）完整展示且可排序，游标按过滤数推进', async () => {
  reset(OWNER);
  const BIG_ID = '777009';
  const TOTAL = 5000;
  const rowAt = (i) => ({ id: 300000 + i, mid: 'g' + i, type: 0, title: 'song-' + i });
  const created = [...createdPlaylists(), { tid: 777009, dirid: 50009, title: '带过滤曲目的大歌单' }];
  // 第 1~4 页各剔除 1 首，游标必须按 batch.length + 1 推进，否则会重复拉回已过滤位置。
  const filteredOnPage = (page) => (page < 4 ? 1 : 0);
  handler = async (call) => {
    if (call.channel === 'web') throw new Error('web playlist unavailable');
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      const page = Math.floor(begin / size);
      const filtered = filteredOnPage(page);
      const len = Math.max(0, Math.min(size - filtered, TOTAL - begin));
      return cgiResult({ cdlist: [{
        disstid: BIG_ID, dirinfo: { id: 777009, dirid: 50009 },
        total_song_num: TOTAL - page * filtered,
        hasmore: begin + len + filtered < TOTAL ? 1 : 0,
        filtered_song: filtered ? Array.from({ length: filtered }, (_, k) => ({ songid: 900000 + page * 10 + k, songtype: 13 })) : [],
        songlist: Array.from({ length: len }, (_, k) => rowAt(begin + k)),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  const opened = await playlist({ id: BIG_ID });
  assert.equal(opened.tracks.length, 4996, '4 首服务端过滤曲目不计入可见列表');
  assert.equal(opened.truncated, false);
  calls.length = 0;
  await movePlaylistTrack({ id: BIG_ID, from: 0, to: 1 });
  const dissCalls = calls.filter((c) => c.channel === 'cgi' && (c.method === 'CgiGetDiss' || c.method === 'uniform_get_Dissinfo'));
  assert.deepEqual(dissCalls.map((c) => c.param.song_begin), [0, 1000, 2000, 3000, 4000], '游标须含 filtered_song 偏移');
  assert.equal(writes().length, 1);
  const pair = writes()[0].param.v_songPair;
  assert.equal(pair.length, opened.tracks.length);
  assert.equal(pair[0].songId, rowAt(1).id);
  assert.equal(pair[1].songId, rowAt(0).id);
  assert.equal(new Set(pair.map((x) => x.songId)).size, pair.length, '不得重复拉回同一批曲目');
});

await runCase('展示分页在途切号 → signIn，不把旧账号曲目写进新会话缓存', async () => {
  reset('100');
  const gate = deferred();
  let secondPageStarted = false;
  handler = async (call) => {
    if (call.channel === 'web') throw new Error('web down');
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: createdPlaylists() });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      if (begin > 0) {
        secondPageStarted = true;
        await gate.promise;
      }
      return cgiResult({ cdlist: [{
        disstid: String(TID), dirinfo: { id: TID, dirid: DIR_ID },
        total_song_num: 2000, hasmore: begin + 1000 < 2000 ? 1 : 0,
        songlist: Array.from({ length: 1000 }, (_, k) => ({ id: 600000 + begin + k, mid: 's' + (begin + k), type: 0 })),
      }] });
    }
    return cgiResult({});
  };
  const opening = playlist({ id: PLAYLIST_ID });
  await waitFor(() => secondPageStarted, '展示分页第二页在途');
  switchAccount('200');
  gate.resolve();
  await assert.rejects(opening, (e) => e.code === 'signIn' && /账号已切换/.test(e.message));
  // 切到新账号后打开同一编号歌单，不应命中旧账号缓存。
  handler = async (call) => {
    if (call.channel === 'web') return { code: 0, cdlist: [{ disstid: PLAYLIST_ID, total_song_num: 2, songlist: makeRows(['bA', 'bB']) }] };
    return cgiResult({});
  };
  const opened = await playlist({ id: PLAYLIST_ID });
  assert.deepEqual(opened.tracks.map((x) => x.id), ['bA', 'bB']);
});

await runCase('filtered_song 真缺省导致非末页窗口缺口：回退一次后 fail-closed，0 写且不污染基线', async () => {
  reset(OWNER);
  const GAP_ID = '777020';
  const TOTAL = 2000;
  const created = [...createdPlaylists(), { tid: 777020, dirid: 50020, title: '隐藏过滤字段歌单' }];
  const rowAt = (i) => ({ id: 700000 + i, mid: 'p' + i, type: 1, title: 'song-' + i, interval: 200 });
  let broken = true;
  let cgiCalls = [];
  handler = async (call) => {
    if (call.channel === 'web') throw new Error('web down');
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      cgiCalls.push({ method: call.method, begin, size });
      // 服务端隐藏 4 首却完全不给 filtered_song 字段（delete 真缺省）。
      const hidden = broken && begin === 0 ? 4 : 0;
      const len = Math.max(0, Math.min(size - hidden, TOTAL - begin));
      const payload = {
        disstid: GAP_ID, dirinfo: { id: 777020, dirid: 50020 },
        total_song_num: TOTAL, hasmore: begin + len + hidden < TOTAL ? 1 : 0,
        songlist: Array.from({ length: len }, (_, k) => rowAt(begin + k)),
      };
      if (hidden) delete payload.filtered_song; // 明确不设该字段
      else payload.filtered_song = [];
      return cgiResult({ cdlist: [payload] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  // 展示路径同样必须 fail-closed，绝不把掺了重复曲目的列表写进缓存/基线。
  await assert.rejects(
    () => playlist({ id: GAP_ID }),
    (e) => e.code === 'unavailable' && /未返回这个歌单|没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(cgiCalls.filter((c) => c.method === 'uniform_get_Dissinfo').length, 1, '展示路径应回退备用接口一次');
  assert.equal(writes().length, 0);

  // 恢复服务端字段后正常打开，再制造同样的缺口：排序拒绝且 0 写。
  broken = false;
  cgiCalls = [];
  const opened = await playlist({ id: GAP_ID });
  assert.equal(opened.tracks.length, TOTAL);
  assert.equal(new Set(opened.tracks.map((x) => x.id)).size, TOTAL, '正常展示无重复');
  broken = true;
  cgiCalls = [];
  await assert.rejects(
    () => movePlaylistTrack({ id: GAP_ID, from: 0, to: 1 }),
    (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(cgiCalls.filter((c) => c.method === 'uniform_get_Dissinfo').length, 1, '写路径应回退备用接口一次');
  assert.equal(writes().length, 0, '窗口缺口不得发 SeqSonglist');

  // 基线未被脏数据污染，恢复后紧接着可以正常排序。
  broken = false;
  await movePlaylistTrack({ id: GAP_ID, from: 0, to: 2 });
  assert.equal(writes().length, 1);
  const pair = writes()[0].param.v_songPair;
  assert.equal(pair.length, TOTAL);
  assert.equal(new Set(pair.map((x) => x.songId)).size, TOTAL, '写回 2000 首唯一无重复');
  assert.equal(pair[0].songId, rowAt(1).id);
  assert.equal(pair[1].songId, rowAt(2).id);
  assert.equal(pair[2].songId, rowAt(0).id);
});

await runCase('非首页 total 漂移超过 5% 容差 → fail-closed，0 写', async () => {
  reset(OWNER);
  const DRIFT_ID = '777021';
  const created = [...createdPlaylists(), { tid: 777021, dirid: 50021, title: '总数漂移歌单' }];
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      const len = Math.min(1000, 2000 - begin);
      return cgiResult({ cdlist: [{
        disstid: DRIFT_ID, dirinfo: { id: 777021, dirid: 50021 },
        total_song_num: begin === 0 ? 2000 : 1000,
        hasmore: begin === 0 ? 1 : 0,
        filtered_song: [],
        songlist: Array.from({ length: len }, (_, k) => ({ id: 800000 + begin + k, mid: 'd' + (begin + k), type: 1 })),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(
    () => movePlaylistTrack({ id: DRIFT_ID, from: 0, to: 1 }),
    (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(writes().length, 0);
});

await runCase('展示路径精简 track：不带 album.images/artists[].images，也不写 songCache', async () => {
  reset(OWNER);
  const SLIM_ID = '777022';
  const created = [...createdPlaylists(), { tid: 777022, dirid: 50022, title: '精简展示歌单' }];
  const rawSong = {
    id: 900001, mid: 'slimAAA', type: 1, title: '精简曲目', interval: 185,
    albumid: 12345, albummid: '000albumMidAAA', albumname: '精简专辑',
    singer: [{ id: 88, mid: '000singerMidAAA', name: '歌手甲' }],
  };
  handler = async (call) => {
    if (call.channel === 'web') throw new Error('web down');
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      return cgiResult({ cdlist: [{
        disstid: SLIM_ID, dirinfo: { id: 777022, dirid: 50022 },
        total_song_num: 1, hasmore: 0, filtered_song: [], songlist: [rawSong],
      }] });
    }
    return cgiResult({});
  };
  model.songCache.delete('slimAAA');
  const opened = await playlist({ id: SLIM_ID });
  const t0 = opened.tracks[0];
  assert.equal(t0.id, 'slimAAA');
  assert.equal(t0.name, '精简曲目');
  assert.equal(t0.duration, 185000);
  assert.deepEqual(Object.keys(t0.album).sort(), ['id', 'imageUrl', 'name']);
  assert.equal(t0.album.name, '精简专辑');
  assert.match(t0.album.imageUrl, /T002R500x500M000000albumMidAAA/);
  assert.deepEqual(Object.keys(t0.artists[0]).sort(), ['id', 'imageUrl', 'name']);
  assert.match(t0.artists[0].imageUrl, /T001R500x500M000000singerMidAAA/);
  assert.equal(model.songCache.has('slimAAA'), false, '展示路径不应把原始 song 写入 songCache');
});

await runCase('filtered_song 报告数多于实际缺口（跳步漏曲）→ 回退一次后 fail-closed，0 写', async () => {
  reset(OWNER);
  const OVER_ID = '777023';
  const TOTAL = 2000;
  const created = [...createdPlaylists(), { tid: 777023, dirid: 50023, title: '过滤数多报歌单' }];
  const rowAt = (i) => ({ id: 710000 + i, mid: 'o' + i, type: 1 });
  let overReport = true;
  let fallbackCalls = 0;
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      if (call.method === 'uniform_get_Dissinfo') fallbackCalls++;
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      const over = overReport && begin === 0 ? 5 : 0; // 995 首 + 报 6 条过滤 = 1001 ≠ 1000
      const filtered = over ? 6 : 0;
      const len = Math.min(size - over, TOTAL - begin);
      return cgiResult({ cdlist: [{
        disstid: OVER_ID, dirinfo: { id: 777023, dirid: 50023 },
        total_song_num: TOTAL, hasmore: begin + len + filtered < TOTAL ? 1 : 0,
        filtered_song: Array.from({ length: filtered }, () => ({ songid: 1, songtype: 13 })),
        songlist: Array.from({ length: len }, (_, k) => rowAt(begin + k)),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(
    () => movePlaylistTrack({ id: OVER_ID, from: 0, to: 1 }),
    (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(fallbackCalls, 1, '多报缺口应回退一次');
  assert.equal(writes().length, 0, '跳步漏曲不得发 SeqSonglist');
  // 修正报告数后应可正常写回完整 2000 首，无重复无漏曲。
  overReport = false;
  await movePlaylistTrack({ id: OVER_ID, from: 0, to: 1 });
  assert.equal(writes().length, 1);
  assert.equal(writes()[0].param.v_songPair.length, TOTAL);
  assert.equal(new Set(writes()[0].param.v_songPair.map((x) => x.songId)).size, TOTAL);
});

await runCase('filtered_song 非整数（"1.5"）不产生小数游标，完整拉取 2000 首', async () => {
  reset(OWNER);
  const FRAC_ID = '777024';
  const TOTAL = 2000;
  const created = [...createdPlaylists(), { tid: 777024, dirid: 50024, title: '非整数过滤数歌单' }];
  const begins = [];
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const begin = Number(call.param?.song_begin || 0);
      const size = Number(call.param?.song_num || 1000);
      begins.push(begin);
      const len = Math.min(size, TOTAL - begin);
      return cgiResult({ cdlist: [{
        disstid: FRAC_ID, dirinfo: { id: 777024, dirid: 50024 },
        total_song_num: TOTAL, hasmore: begin + len < TOTAL ? 1 : 0,
        filtered_song: '1.5',
        songlist: Array.from({ length: len }, (_, k) => ({ id: 720000 + begin + k, mid: 'f' + (begin + k), type: 0 })),
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await movePlaylistTrack({ id: FRAC_ID, from: 0, to: 1 });
  assert.ok(begins.every((b) => Number.isInteger(b)), '游标必须是整数：' + begins.join(','));
  assert.deepEqual(begins, [0, 1000]);
  assert.equal(writes().length, 1);
  const pair = writes()[0].param.v_songPair;
  assert.equal(pair.length, TOTAL);
  assert.equal(new Set(pair.map((x) => x.songId)).size, TOTAL);
});

await runCase('MID 唯一率门槛：100 首含 1 首真重复可放行，大量重复则拦截', async () => {
  const DUP_ID = '777025';
  const created = [...createdPlaylists(), { tid: 777025, dirid: 50025, title: '重复收藏歌单' }];
  let dupCount = 1;
  const makeRowsN = (n, dups) => [
    ...Array.from({ length: n - dups }, (_, i) => ({ id: 730000 + i, mid: 'u' + i, type: 0 })),
    ...Array.from({ length: dups }, (_, i) => ({ id: 730000 + i, mid: 'u' + i, type: 0 })),
  ];
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'cgi' && (call.method === 'CgiGetDiss' || call.method === 'uniform_get_Dissinfo')) {
      const rows = makeRowsN(100, dupCount);
      return cgiResult({ cdlist: [{
        disstid: DUP_ID, dirinfo: { id: 777025, dirid: 50025 },
        total_song_num: rows.length, hasmore: 0, filtered_song: [], songlist: rows,
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  reset(OWNER);
  dupCount = 1;
  await movePlaylistTrack({ id: DUP_ID, from: 0, to: 1 });
  assert.equal(writes().length, 1, '100 首含 1 首真重复（99% 唯一率）应放行');
  assert.equal(writes()[0].param.v_songPair.length, 100);
  calls.length = 0;
  dupCount = 5;
  await assert.rejects(
    () => movePlaylistTrack({ id: DUP_ID, from: 0, to: 1 }),
    (e) => e.code === 'unavailable' && /没有返回完整的歌单曲目/.test(e.message),
  );
  assert.equal(writes().length, 0, '95% 唯一率应拦截');
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
