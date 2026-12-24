// QQ 音乐自建歌单 mine 识别与歌单增删改回归测试。
// 运行：node --test tests/qq-playlist-crud.test.mjs
// 按 URL 分发 mock：musics.fcg = cgi 读，musicu.fcg = playlistWriteCgi 写，c.y.qq.com = webGet。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as accounts from '../shared/accounts.js';
import { credSet } from '../shared/credential-store.js';
import { switchAccount } from '../providers/qq/login.js';
import { epoch } from '../providers/qq/client.js';
import * as model from '../providers/qq/models.js';
import {
  playlist, playlists, movePlaylistTrack, createPlaylist, renamePlaylist,
  deletePlaylist, addToPlaylist, removeFromPlaylist,
} from '../providers/qq/api.js';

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
    call = { channel: 'write', url: u, module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param };
  } else if (u.includes('/cgi-bin/musics.fcg')) {
    const body = JSON.parse(options.body || '{}');
    call = { channel: 'cgi', url: u, module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param };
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
const writeResult = (data = { retCode: 0 }) => ({ code: 0, req_0: { code: 0, data } });
const seedAccount = (userId) => accounts.upsert('qq', {
  id: String(userId), name: 'u' + userId, imageUrl: '',
  credential: { uin: String(userId), musickey: 'key-' + userId, loginType: 6 },
});
let epochSeq = 9000;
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

const TID = 9826775557;
const DIR_ID = 1;
const OWNER = '100';
const createdPlaylists = (extra = []) => [
  { tid: 201, dirid: 201, title: '我喜欢', dirName: '我喜欢' },
  { tid: TID, dirid: DIR_ID, title: '自建歌单', dirName: '自建歌单', picUrl: 'https://y.qq.com/music/photo_new/self.jpg', songNum: 3 },
  ...extra,
];
const makeRows = (mids, types = []) => mids.map((mid, i) => ({
  id: 100000 + i, mid, type: types[i] ?? 0, title: 'song-' + mid,
}));
const writes = () => calls.filter((c) => c.channel === 'write');
const writesOf = (method) => writes().filter((c) => c.method === method);

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

await runCase('playlist() 识别 webPlaylist owndir:0/dirid:1 的自建歌单为 mine:true、fixed:false', async () => {
  reset(OWNER);
  const rows = makeRows(['mA', 'mB']);
  handler = async (call) => {
    if (call.channel === 'web') {
      const disstid = String(call.query.get('disstid'));
      return {
        code: 0,
        cdlist: [{
          disstid,
          dirinfo: { dirid: disstid === '201' ? 201 : DIR_ID, owndir: disstid === '201' ? 1 : 0, title: '自建歌单', nick: '愛月' },
          total_song_num: rows.length,
          songlist: rows,
        }],
      };
    }
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    return cgiResult({});
  };
  const opened = await playlist({ id: String(TID) });
  assert.equal(opened.id, String(TID));
  assert.equal(opened.mine, true, '自建歌单必须 mine=true，宿主才会开放拖拽与编辑入口');
  assert.equal(opened.fixed, false);
  assert.deepEqual(opened.tracks.map((x) => x.id), ['mA', 'mB']);

  // 收藏别人的公开歌单不在自建列表，仍为 mine:false。
  const foreign = await playlist({ id: '888888' });
  assert.equal(foreign.mine, false);
  assert.equal(foreign.fixed, false);

  // 201「我喜欢」为 mine:true + fixed:true。
  const liked = await playlist({ id: '201' });
  assert.equal(liked.mine, true);
  assert.equal(liked.fixed, true);

  // playlists() 的封面应识别 GetPlaylistByUin 的 picUrl 字段。
  const mine = await playlists();
  const self = mine.find((item) => item.id === String(TID));
  assert.ok(self && self.mine === true && self.fixed === false);
  assert.match(decodeURIComponent(self.imageUrl || ''), /photo_new\/self\.jpg/);
});

await runCase('tid/dirid 撞号：按精确 tid 优先匹配，写入 dirId:333（P1-1）', async () => {
  reset(OWNER);
  const rows = makeRows(['mA', 'mB', 'mC']);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: [
        { tid: 111, dirid: 222, title: 'P1' },
        { tid: 222, dirid: 333, title: 'P2' },
      ] });
    }
    if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
      return cgiResult({ cdlist: [{
        dirinfo: { id: 222, dirid: 333 },
        total_song_num: rows.length,
        songlist: rows,
      }] });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await movePlaylistTrack({ id: '222', from: 0, to: 1 });
  const seq = writesOf('SeqSonglist');
  assert.equal(seq.length, 1);
  assert.equal(seq[0].param.dirId, 333, '必须写到 P2 的 dirId=333，而不是 P1 的 222');
  assert.equal(seq[0].param.tid, 0, 'SeqSonglist 真机约定 tid=0');
  assert.deepEqual(seq[0].param.v_songPair.map((x) => x.songId), [100001, 100000, 100002]);
});

await runCase('CgiGetDiss 首页 dirinfo.dirid / id / disstid 与目标不符 → unavailable，零写请求（P1-2）', async () => {
  for (const bad of [
    { dirinfo: { id: TID, dirid: 99999 } },
    { dirinfo: { id: 888888, dirid: DIR_ID } },
    { disstid: '888888', dirinfo: { id: TID, dirid: DIR_ID } },
    { dirinfo: {} }, // 归属标识全无 → fail-closed
  ]) {
    reset(OWNER);
    handler = async (call) => {
      if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
        return cgiResult({ v_playlist: createdPlaylists() });
      }
      if (call.channel === 'cgi' && call.method === 'CgiGetDiss') {
        return cgiResult({ cdlist: [{ ...bad, total_song_num: 2, songlist: makeRows(['mA', 'mB']) }] });
      }
      if (call.channel === 'write') return writeResult();
      return cgiResult({});
    };
    await assert.rejects(
      () => movePlaylistTrack({ id: String(TID), from: 0, to: 1 }),
      (e) => e.code === 'unavailable' && /与目标不一致/.test(e.message),
    );
    assert.equal(writes().length, 0, '归属校验失败不得发送写请求');
  }
});

await runCase('createPlaylist：空名拒绝、成功返回干净名字与裸 tid、缺 tid 回读兜底', async () => {
  reset(OWNER);
  let created = createdPlaylists();
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'write' && call.method === 'AddPlaylist') {
      return writeResult({ result: { dirId: 2, tid: 9826775936, dirName: '乱码ÃÎÒÃ' }, retCode: 0 });
    }
    return cgiResult({});
  };
  await assert.rejects(() => createPlaylist({ name: '   ' }), (e) => e.code === 'unavailable' && /名称不能为空/.test(e.message));
  assert.equal(writes().length, 0);

  const fresh = await createPlaylist({ name: '  我的新歌单  ' });
  assert.deepEqual(fresh, {
    id: '9826775936', name: '我的新歌单', mine: true, saved: false, fixed: false, trackCount: 0,
  });
  assert.equal(writesOf('AddPlaylist')[0].param.dirName, '我的新歌单');
  assert.ok(invalidated.some((x) => x.includes('library/playlists')));

  // 响应缺 tid 时回读自建列表找同名歌单。
  calls.length = 0;
  created = createdPlaylists([{ tid: 9826776000, dirid: 3, dirName: '回读歌单' }]);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: created });
    if (call.channel === 'write' && call.method === 'AddPlaylist') return writeResult();
    return cgiResult({});
  };
  const recovered = await createPlaylist({ name: '回读歌单' });
  assert.equal(recovered.id, '9826776000');
  assert.equal(recovered.name, '回读歌单');

  // 回读也找不到则不编造 id。
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') return cgiResult({ v_playlist: createdPlaylists() });
    if (call.channel === 'write' && call.method === 'AddPlaylist') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(() => createPlaylist({ name: '不存在歌单' }), (e) => e.code === 'unavailable' && /没建成/.test(e.message));
});

await runCase('renamePlaylist：非自建/201 拒绝、读不到原资料中止、只发 mask:1 改名不动资料', async () => {
  reset(OWNER);
  let dirinfo = null;
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi' && call.method === 'uniform_get_Dissinfo') {
      return cgiResult(dirinfo ? { dirinfo } : {});
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  for (const id of ['201', '888888']) {
    await assert.rejects(() => renamePlaylist({ id, name: '新名' }), (e) => e.code === 'unsupported');
  }
  assert.equal(writes().length, 0, '201 与收藏歌单不得发起写请求');

  await assert.rejects(
    () => renamePlaylist({ id: String(TID), name: '新名' }),
    (e) => e.code === 'unavailable' && /未返回这个歌单/.test(e.message),
  );
  assert.equal(writes().length, 0, '读不到原 dirinfo 时禁止 EditPlaylist 覆盖资料');

  // dir_show:0（私密）时只发名字 mask:1，绝不携带 dirShow 把私密改成公开，也不动封面/简介/标签。
  dirinfo = {
    dirid: DIR_ID, title: '旧名', desc: '原简介', picurl: 'https://y.qq.com/old.jpg',
    picurl2: 'https://y.qq.com/old2.jpg', dir_show: 0, tag: [{ id: 3 }, { id: 0 }],
  };
  await renamePlaylist({ id: String(TID), name: '新名' });
  const edit = writesOf('EditPlaylist');
  assert.equal(edit.length, 1);
  assert.deepEqual(edit[0].param, {
    dirId: DIR_ID,
    mask: 1,
    dirNewName: '新名',
  });
  assert.ok(invalidated.some((x) => x.includes('library/playlists')));
});

await runCase('写路径严格只按 tid 匹配：等于另一歌单 dirid 的陈旧 id 必须拒绝且零写请求（P1-1b）', async () => {
  reset(OWNER);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi' && call.method === 'uniform_get_Dissinfo') {
      return cgiResult({ dirinfo: { dirid: DIR_ID } });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  // DIR_ID=1 是自建歌单的 dirid，但不是任何歌单的 tid。
  await assert.rejects(() => deletePlaylist({ id: String(DIR_ID) }), (e) => e.code === 'unsupported');
  await assert.rejects(() => renamePlaylist({ id: String(DIR_ID), name: '新名' }), (e) => e.code === 'unsupported');
  await assert.rejects(() => movePlaylistTrack({ id: String(DIR_ID), from: 0, to: 1 }), (e) => e.code === 'unsupported');
  await assert.rejects(() => addToPlaylist({ id: String(DIR_ID), trackIds: ['nA'] }), (e) => e.code === 'unsupported');
  await assert.rejects(() => removeFromPlaylist({ id: String(DIR_ID), trackIds: ['nA'] }), (e) => e.code === 'unsupported');
  assert.equal(writes().length, 0, '按 dirid 撞号不得发出任何写请求');
});

await runCase('deletePlaylist：201 与收藏歌单拒绝零写，自建发送 DelPlaylist { dirId }', async () => {
  reset(OWNER);
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  for (const id of ['201', '888888']) {
    await assert.rejects(() => deletePlaylist({ id }), (e) => e.code === 'unsupported');
  }
  assert.equal(writes().length, 0);
  await deletePlaylist({ id: String(TID) });
  const del = writesOf('DelPlaylist');
  assert.equal(del.length, 1);
  assert.deepEqual(del[0].param, { dirId: DIR_ID });
  assert.ok(invalidated.some((x) => x.includes('library/playlists')));
});

await runCase('addToPlaylist/removeFromPlaylist：MID→{songId,songType}、201 允许、非自建拒绝', async () => {
  reset(OWNER);
  model.songCache.set('nA', { id: 100000, mid: 'nA', type: 1 });
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'cgi' && call.method === 'get_song_detail_yqq') {
      return cgiResult({ track_info: { id: 100001, mid: 'nB', type: 5 } });
    }
    if (call.channel === 'write') return writeResult();
    return cgiResult({});
  };
  await assert.rejects(
    () => addToPlaylist({ id: '888888', trackIds: ['nA'] }),
    (e) => e.code === 'unsupported',
  );
  assert.equal(writes().length, 0);

  await addToPlaylist({ id: String(TID), trackIds: ['nA', 'nB', 'nA'] });
  const add = writesOf('AddSonglist');
  assert.equal(add.length, 1);
  assert.deepEqual(add[0].param, {
    dirId: DIR_ID, tid: 0, bFmtUtf8: true,
    v_songInfo: [{ songId: 100000, songType: 0 }, { songId: 100001, songType: 5 }],
  });
  await removeFromPlaylist({ id: String(TID), trackIds: ['nA'] });
  assert.deepEqual(writesOf('DelSonglist')[0].param.v_songInfo, [{ songId: 100000, songType: 0 }]);

  invalidated.length = 0;
  await addToPlaylist({ id: '201', trackIds: ['nA'] });
  assert.equal(writesOf('AddSonglist').at(-1).param.dirId, 201);
  assert.equal(storage.has('p:qq:likedTracks'), false);
  assert.ok(invalidated.some((x) => x.includes('liked')));
});

await runCase('addToPlaylist 写请求在途切号 → signIn，不污染新账号缓存', async () => {
  reset(OWNER);
  model.songCache.set('mA', { id: 100000, mid: 'mA', type: 1 });
  const gate = deferred();
  let writeStarted = false;
  handler = async (call) => {
    if (call.channel === 'cgi' && call.method === 'GetPlaylistByUin') {
      return cgiResult({ v_playlist: createdPlaylists() });
    }
    if (call.channel === 'write' && call.method === 'AddSonglist') {
      writeStarted = true;
      await gate.promise;
      return writeResult();
    }
    return cgiResult({});
  };
  const pending = addToPlaylist({ id: String(TID), trackIds: ['mA'] });
  await waitFor(() => writeStarted, 'AddSonglist 在途');
  invalidated.length = 0;
  calls.length = 0;
  switchAccount('200');
  gate.resolve();
  await assert.rejects(pending, (e) => e.code === 'signIn' && /账号已切换/.test(e.message));
  assert.equal(invalidated.length, 0, '切号后不得失效新账号的宿主缓存');
  assert.equal(calls.filter((c) => c.channel === 'write').length, 0, '切号后不得再发写请求');
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
