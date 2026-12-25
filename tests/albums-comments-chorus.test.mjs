// 专辑列表分页 + 评论增强 + 副歌高亮回归测试（全部 mock，不访问网络）。
// 运行：node --test tests/albums-comments-chorus.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as netease from '../providers/netease/api.js';
import * as qq from '../providers/qq/api.js';
import * as neteaseModels from '../providers/netease/models.js';
import * as qqModels from '../providers/qq/models.js';

const storage = new Map();
const files = new Map();
const toasts = [];
const calls = [];
let handler = async () => ({});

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
  cache: { invalidate: () => {} },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: (text) => toasts.push(String(text)) },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('y.qq.com')) {
    const body = JSON.parse(options.body || '{}');
    const call = {
      channel: 'qq',
      module: body.req_0?.module,
      method: body.req_0?.method,
      param: body.req_0?.param,
    };
    calls.push(call);
    const response = await handler(call);
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [] },
      json: async () => response,
    };
  }
  const params = new URLSearchParams(options.body || '').get('params') || '';
  const decoded = Buffer.from(params, 'base64url').toString('utf8');
  const parts = decoded.split('-36cd479b6b5-');
  const path = parts[0].replace(/^\/eapi\//, '/api/');
  let data = {};
  try { data = JSON.parse(parts[1] || '{}'); } catch { /* 非 eapi */ }
  const call = { channel: 'netease', path, data };
  calls.push(call);
  const body = await handler(call);
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  };
};

let root;
try {
  root = await import('../index.js');
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

const cgiOk = (data) => ({ code: 0, req_0: { code: 0, data } });
const qqRoute = async (call) => cgiOk({});
const neteaseRoute = async () => ({ code: 200 });
const reset = (route = neteaseRoute) => {
  storage.clear();
  files.clear();
  toasts.length = 0;
  calls.length = 0;
  qqModels.songCache.clear();
  handler = route;
};
const neteaseCall = (path) => calls.filter((c) => c.channel === 'netease' && c.path === path).at(-1);
const qqCalls = (method) => calls.filter((c) => c.channel === 'qq' && c.method === method);

const album = (id, extra = {}) => ({
  id,
  name: `专辑${id}`,
  picUrl: `https://img.example/${id}.jpg`,
  picId: id,
  type: 'album',
  size: 10,
  publishTime: 1700000000000,
  description: `简介${id}`,
  artists: [{ id: 7, name: '歌手A' }],
  ...extra,
});
const artistMain = {
  artist: { id: 7, name: '歌手A', picUrl: 'https://img.example/artist.jpg', briefDesc: '歌手简介' },
  hotSongs: [],
};
const albumsPage = (offset, ids, total, extra = {}) => ({
  hotAlbums: ids.map((id) => album(id)),
  total,
  more: offset + ids.length < total,
  ...extra,
});
const range = (start, count) => Array.from({ length: count }, (_, i) => start + i);

runCase('网易云歌手专辑：250 张翻 3 页，字段与简介保留', async () => {
  reset(async (call) => {
    if (call.path === '/api/v1/artist/7') return artistMain;
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/7') {
      const { offset, limit } = call.data;
      assert.equal(limit, 100);
      if (offset === 0) return albumsPage(0, range(1, 100), 250);
      if (offset === 100) return albumsPage(100, range(101, 100), 250);
      if (offset === 200) return albumsPage(200, range(201, 50), 250);
    }
    assert.fail(`意外请求 ${call.path}`);
  });
  const result = await netease.artist({ id: '7' });
  assert.equal(result.albums.length, 250);
  assert.deepEqual(result.albums.map((a) => a.id), range(1, 250).map(String));
  assert.equal(result.albums[0].name, '专辑1');
  assert.equal(result.albums[0].description, '简介1');
  assert.equal(result.albums[0].imageUrl, 'https://img.example/1.jpg');
  assert.equal(result.albums[0].artists[0].name, '歌手A');
  assert.equal(result.artist.description, '歌手简介');
  const offsets = calls
    .filter((c) => c.path === '/api/artist/albums/7')
    .map((c) => c.data.offset);
  assert.deepEqual(offsets, [0, 100, 200]);
});

runCase('网易云歌手专辑：封顶 500 张、重复页/空页/报错均早停', async () => {
  reset(async (call) => {
    if (call.path === '/api/v1/artist/8') return { artist: { id: 8, name: '歌手B' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/8') {
      const { offset } = call.data;
      return albumsPage(offset, range(offset + 1, 100), 900);
    }
    return { code: 200 };
  });
  const capped = await netease.artist({ id: '8' });
  assert.equal(capped.albums.length, 500);
  assert.deepEqual(
    calls.filter((c) => c.path === '/api/artist/albums/8').map((c) => c.data.offset),
    [0, 100, 200, 300, 400],
  );

  // 重复页：第二页只有重复 id，不应继续请求第三页。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/9') return { artist: { id: 9, name: '歌手C' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/9') {
      const { offset } = call.data;
      return albumsPage(offset, offset === 0 ? range(1, 100) : range(1, 100), 300);
    }
    return { code: 200 };
  });
  const dup = await netease.artist({ id: '9' });
  assert.equal(dup.albums.length, 100);
  assert.equal(calls.filter((c) => c.path === '/api/artist/albums/9').length, 2);

  // 空页停止；报错保留已拿到的第一页。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/10') return { artist: { id: 10, name: '歌手D' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/10') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 100), 300);
      return { hotAlbums: [], more: true, total: 300 };
    }
    return { code: 200 };
  });
  const emptyPage = await netease.artist({ id: '10' });
  assert.equal(emptyPage.albums.length, 100);
  assert.equal(calls.filter((c) => c.path === '/api/artist/albums/10').length, 2);

  reset(async (call) => {
    if (call.path === '/api/v1/artist/11') return { artist: { id: 11, name: '歌手E' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/11') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 100), 300);
      return { code: 500, message: 'boom' };
    }
    return { code: 200 };
  });
  const partial = await netease.artist({ id: '11' });
  assert.equal(partial.albums.length, 100);

  // 不足页：首页只返回 40 张，下一页 offset 必须按实际返回数推进。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/12') return { artist: { id: 12, name: '歌手F' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/12') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 40), 70);
      if (call.data.offset === 40) return albumsPage(40, range(41, 30), 70);
    }
    assert.fail(`意外请求 ${call.path} offset=${call.data?.offset}`);
  });
  const shortPages = await netease.artist({ id: '12' });
  assert.equal(shortPages.albums.length, 70);
  assert.deepEqual(
    calls.filter((c) => c.path === '/api/artist/albums/12').map((c) => c.data.offset),
    [0, 40],
  );
});

const qqAlbum = (id) => ({
  albumMid: `mid${id}`,
  albumName: `QQ专辑${id}`,
  totalNum: 5,
  publishDate: '2024-01-01',
  desc: `QQ简介${id}`,
  singer_list: [{ mid: 'singer1', name: '歌手A' }],
});

runCase('QQ 歌手专辑：250 张翻页并保留字段/简介', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') {
      return cgiOk({ singer_list: [{ basic_info: { mid: 'art1', name: '歌手A' }, ex_info: { desc: 'QQ歌手简介' } }] });
    }
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin, number } = call.param;
      assert.equal(number, 100);
      const count = begin === 200 ? 50 : 100;
      return cgiOk({
        albumList: range(begin + 1, count).map(qqAlbum),
        total: 250,
      });
    }
    return cgiOk({});
  });
  const result = await qq.artist({ id: 'art1' });
  assert.equal(result.albums.length, 250);
  assert.deepEqual(result.albums.map((a) => a.id), range(1, 250).map((x) => `mid${x}`));
  assert.equal(result.albums[0].name, 'QQ专辑1');
  assert.equal(result.albums[0].description, 'QQ简介1');
  assert.equal(result.albums[0].trackCount, 5);
  assert.equal(result.artist.description, 'QQ歌手简介');
  assert.deepEqual(qqCalls('GetAlbumList').map((c) => c.param.begin), [0, 100, 200]);
});

runCase('QQ 歌手专辑：封顶 500 张，重复页/失败不无限翻页', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art2', name: '歌手B' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin } = call.param;
      return cgiOk({ albumList: range(begin + 1, 100).map(qqAlbum), totalNum: 900 });
    }
    return cgiOk({});
  });
  const capped = await qq.artist({ id: 'art2' });
  assert.equal(capped.albums.length, 500);
  assert.deepEqual(qqCalls('GetAlbumList').map((c) => c.param.begin), [0, 100, 200, 300, 400]);

  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art3', name: '歌手C' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      return cgiOk({ albumList: range(1, 100).map(qqAlbum), totalNum: 300 });
    }
    return cgiOk({});
  });
  const dup = await qq.artist({ id: 'art3' });
  assert.equal(dup.albums.length, 100);
  assert.equal(qqCalls('GetAlbumList').length, 2);

  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art4', name: '歌手D' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      if (call.param.begin === 0) return cgiOk({ albumList: range(1, 100).map(qqAlbum), totalNum: 300 });
      return { code: 500, req_0: { code: 500, data: {} } };
    }
    return cgiOk({});
  });
  const partial = await qq.artist({ id: 'art4' });
  assert.equal(partial.albums.length, 100);
});

const neteaseComment = (id, extra = {}) => ({
  commentId: id,
  content: `评论${id}`,
  user: { userId: id, nickname: `用户${id}`, avatarUrl: 'https://img.example/u.jpg' },
  time: 1700000000000 + id,
  likedCount: 3,
  liked: false,
  ipLocation: '广东',
  showFloorComment: {
    replyCount: 2,
    comments: [
      {
        commentId: id * 10 + 1,
        content: `楼中楼${id}`,
        user: { userId: 99, nickname: '回复者' },
        time: 1700000001000,
        likedCount: 1,
        beReplied: [{ beRepliedCommentId: id, user: { nickname: `用户${id}` }, content: `评论${id}` }],
      },
    ],
  },
  ...extra,
});

runCase('网易云评论：默认 hot、offset 兼容、cursor 翻页、排序与字段', async () => {
  reset(async (call) => {
    if (call.path === '/api/v2/resource/comments') {
      const { pageNo, sortType, cursor } = call.data;
      return {
        data: {
          comments: [neteaseComment(pageNo * 100 + sortType)],
          totalCount: 45,
          hasMore: pageNo < 3,
          cursor: `server-${pageNo}-${sortType}-${cursor || ''}`,
        },
      };
    }
    return { code: 200 };
  });

  // index 默认 sort = hot，默认走 sortType=2。
  const first = await root.comments({ id: '1001' });
  assert.equal(first.comments.length, 1);
  const firstCall = neteaseCall('/api/v2/resource/comments');
  assert.equal(firstCall.data.sortType, 2);
  assert.equal(firstCall.data.pageNo, 1);
  assert.equal(firstCall.data.pageSize, 20);
  assert.equal(firstCall.data.threadId, 'R_SO_4_1001');
  assert.equal(firstCall.data.cursor, undefined);
  assert.equal(first.more, true);
  assert.equal(first.cursor, '2:server-1-2-');
  assert.deepEqual(first.sorts, ['recommend', 'hot', 'new']);

  const c = first.comments[0];
  assert.equal(c.replyCount, 2);
  assert.equal(c.location, '广东');
  assert.equal(c.replies.length, 1);
  assert.equal(c.replies[0].replyTo.text, '评论102');
  assert.equal(c.replies[0].replyTo.user.name, '用户102');

  // 热门 cursor 续页：pageNo=2，继续 sortType=2。
  calls.length = 0;
  const second = await netease.comments({ id: '1001', sort: 'hot', cursor: first.cursor });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.pageNo, 2);
  assert.equal(neteaseCall('/api/v2/resource/comments').data.sortType, 2);
  assert.equal(second.cursor, '3:server-2-2-');

  // offset 兼容：offset=20 -> pageNo=2。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'hot', offset: 20 });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.pageNo, 2);

  // 推荐排序 sortType=99。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'recommend' });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.sortType, 99);

  // 最新排序 sortType=3，第二页带服务端 cursor。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'new', cursor: '2:new-cursor' });
  const newest = neteaseCall('/api/v2/resource/comments');
  assert.equal(newest.data.sortType, 3);
  assert.equal(newest.data.pageNo, 2);
  assert.equal(newest.data.cursor, 'new-cursor');
});

runCase('网易云评论：楼中楼、专辑评论与曲目统计', async () => {
  reset(async (call) => {
    if (call.path === '/api/v1/comment/floor') {
      const { threadId, parentCommentId, time } = call.data;
      return {
        data: {
          comments: [neteaseComment(200 + (time > 0 ? 1 : 0))],
          totalCount: 40,
          hasMore: time < 0,
          time: 1777777777,
          threadId,
          parentCommentId,
        },
      };
    }
    if (call.path === '/api/v2/resource/comments') {
      return {
        data: {
          comments: [neteaseComment(300)],
          totalCount: 88,
          hasMore: false,
          cursor: '',
        },
      };
    }
    if (call.path === '/api/song/red/count') return { data: { count: 1234 } };
    return { code: 200 };
  });

  const floor1 = await netease.commentReplies({ id: '1001', commentId: '501', context: 'song' });
  assert.equal(floor1.comments.length, 1);
  assert.equal(floor1.cursor, '1777777777');
  assert.equal(floor1.more, true);
  const floorCall = neteaseCall('/api/v1/comment/floor');
  assert.equal(floorCall.data.parentCommentId, '501');
  assert.equal(floorCall.data.threadId, 'R_SO_4_1001');
  assert.equal(floorCall.data.limit, 20);
  assert.equal(floorCall.data.time, -1);

  const floor2 = await netease.commentReplies({ id: '1001', commentId: '501', cursor: floor1.cursor });
  assert.equal(neteaseCall('/api/v1/comment/floor').data.time, 1777777777);
  assert.equal(floor2.more, false);
  assert.equal(floor2.cursor, '');

  calls.length = 0;
  const alg = await netease.albumComments({ id: '456' });
  assert.equal(alg.total, 88);
  assert.equal(neteaseCall('/api/v2/resource/comments').data.threadId, 'R_AL_3_456');

  calls.length = 0;
  await netease.albumCommentReplies({ id: '456', commentId: '777' });
  assert.equal(neteaseCall('/api/v1/comment/floor').data.threadId, 'R_AL_3_456');
  assert.equal(neteaseCall('/api/v1/comment/floor').data.parentCommentId, '777');

  calls.length = 0;
  const stats = await netease.trackStats({ id: '1001' });
  assert.deepEqual(stats, { likes: 1234, comments: 88 });
  assert.equal(neteaseCall('/api/song/red/count').data.songId, '1001');
});

runCase('网易云评论：接口失败/未登录错误语义明确，统计单边失败回退 0', async () => {
  reset(async (call) => {
    if (call.path === '/api/v2/resource/comments') {
      if (call.data.threadId === 'R_SO_4_301') return { code: 301, message: '需要登录' };
      if (call.data.threadId === 'R_SO_4_500') return { code: 500, message: 'boom' };
      return { data: { comments: [], totalCount: 0, hasMore: false } };
    }
    if (call.path === '/api/song/red/count') return { code: 500 };
    return { code: 200 };
  });
  await assert.rejects(() => netease.comments({ id: '301' }), (e) => e.code === 'signIn');
  await assert.rejects(() => netease.comments({ id: '500' }), (e) => e.code === 'failed');
  const stats = await netease.trackStats({ id: '500' });
  assert.deepEqual(stats, { likes: 0, comments: 0 });
});

const qqComment = (id, extra = {}) => ({
  CmId: String(id),
  SeqNo: `seq${id}`,
  Content: `QQ评论${id}`,
  Nick: `QQ用户${id}`,
  EncryptUin: `uin${id}`,
  PubTime: 1700000000 + id,
  PraiseNum: 5,
  IsPraised: 0,
  Location: '上海',
  ReplyCnt: 2,
  SubComments: [
    {
      CmId: String(id * 10 + 1),
      Content: `QQ楼中楼${id}`,
      Nick: '回复者',
      PubTime: 1700000100 + id,
      PraiseNum: 1,
    },
  ],
  ...extra,
});
const qqCommentData = (rows, extra = {}) => ({
  CommentList: { Comments: rows, HasMore: 1, Total: 45 },
  TotalCmNum: 45,
  ...extra,
});

runCase('QQ 评论：默认 hot、cursor/offset 翻页、new/recommend 排序', async () => {
  reset(async (call) => {
    if (call.module === 'music.globalComment.CommentRead') {
      const { method, param } = call;
      if (method === 'GetHotCommentList') {
        if (param.LastCommentSeqNo === 'seq20') {
          return cgiOk(qqCommentData(range(21, 5).map((id) => qqComment(id)), {
            CommentList: { Comments: range(21, 5).map((id) => qqComment(id)), HasMore: 0, Total: 45 },
          }));
        }
        return cgiOk(qqCommentData(range(1, 20).map((id) => qqComment(id))));
      }
      if (method === 'GetNewCommentList') return cgiOk(qqCommentData([qqComment(901)]));
      if (method === 'GetRecCommentList') return cgiOk(qqCommentData([qqComment(902)]));
    }
    return cgiOk({});
  });

  const first = await root.comments({ id: 'qq:123456' });
  assert.equal(first.comments.length, 20);
  assert.equal(first.more, true);
  assert.equal(first.cursor, '1:seq20');
  assert.deepEqual(first.sorts, ['recommend', 'hot', 'new']);
  let call = qqCalls('GetHotCommentList')[0];
  assert.equal(call.param.BizType, 1);
  assert.equal(call.param.BizId, '123456');
  assert.equal(call.param.PageNum, 0);
  assert.equal(call.param.PageSize, 20);
  assert.equal(call.param.LastCommentSeqNo, '');
  const c = first.comments[0];
  assert.equal(c.replyCount, 2);
  assert.equal(c.location, '上海');
  assert.equal(c.replies.length, 1);
  assert.equal(c.replies[0].text, 'QQ楼中楼1');

  const second = await qq.comments({ id: '123456', sort: 'hot', cursor: first.cursor });
  assert.equal(second.comments.length, 5);
  assert.equal(second.more, false);
  assert.equal(second.cursor, '');
  call = qqCalls('GetHotCommentList')[1];
  assert.equal(call.param.PageNum, 1);
  assert.equal(call.param.LastCommentSeqNo, 'seq20');

  // 冷缓存 offset 兼容：先走到 page0 再取 page1。
  calls.length = 0;
  const offsetFirst = await qq.comments({ id: '654321', sort: 'hot', offset: 0 });
  assert.equal(offsetFirst.cursor, '1:seq20');
  calls.length = 0;
  await qq.comments({ id: '654321', sort: 'hot', offset: 20 });
  const offsetCalls = qqCalls('GetHotCommentList');
  assert.equal(offsetCalls.length, 1);
  assert.equal(offsetCalls[0].param.PageNum, 1);
  assert.equal(offsetCalls[0].param.LastCommentSeqNo, 'seq20');

  // 无缓存时直接 offset=20：必须先走第一页拿到 SeqNo。
  calls.length = 0;
  await qq.comments({ id: '111222', sort: 'hot', offset: 20 });
  const walked = qqCalls('GetHotCommentList');
  assert.equal(walked.length, 2);
  assert.equal(walked[0].param.PageNum, 0);
  assert.equal(walked[1].param.PageNum, 1);
  assert.equal(walked[1].param.LastCommentSeqNo, 'seq20');

  calls.length = 0;
  const newest = await qq.comments({ id: '123456', sort: 'new' });
  assert.equal(newest.comments[0].text, 'QQ评论901');
  assert.equal(qqCalls('GetNewCommentList')[0].param.SelfSeeEnable, 1);

  calls.length = 0;
  const rec = await qq.comments({ id: '123456', sort: 'recommend' });
  assert.equal(rec.comments[0].text, 'QQ评论902');
  assert.equal(qqCalls('GetRecCommentList')[0].param.WithAirborne, 0);
});

runCase('QQ 评论：楼中楼分页、专辑评论与专辑楼中楼', async () => {
  reset(async (call) => {
    if (call.module === 'music.musichallAlbum.AlbumInfoServer' && call.method === 'GetAlbumDetail') {
      assert.equal(call.param.albumMId, 'albMid99');
      return cgiOk({ basicInfo: { albumID: 987654 } });
    }
    if (call.module === 'music.globalComment.CommentRead') {
      if (call.method === 'GetReplyCommentList') {
        const { RootCmId, LastCommentSeqNo, PageNum } = call.param;
        if (LastCommentSeqNo === 'seq11') {
          return cgiOk({
            CommentList: { Comments: [qqComment(12)], HasMore: 0, Total: 2 },
            TotalCmNum: 2,
          });
        }
        return cgiOk({
          CommentList: { Comments: [qqComment(11)], HasMore: 1, Total: 2 },
          TotalCmNum: 2,
        });
      }
      if (call.method === 'GetHotCommentList') {
        return cgiOk(qqCommentData([qqComment(31)], {
          CommentList: { Comments: [qqComment(31)], HasMore: 0, Total: 1 },
        }));
      }
    }
    return cgiOk({});
  });

  const first = await qq.commentReplies({ id: '123456', commentId: '777' });
  assert.equal(first.comments[0].id, '11');
  assert.equal(first.more, true);
  assert.equal(first.cursor, '1:seq11');
  let replyCall = qqCalls('GetReplyCommentList')[0];
  assert.equal(replyCall.param.BizType, 1);
  assert.equal(replyCall.param.BizId, '123456');
  assert.equal(replyCall.param.RootCmId, '777');
  assert.equal(replyCall.param.PageNum, 0);

  const second = await qq.commentReplies({ id: '123456', commentId: '777', cursor: first.cursor });
  assert.equal(second.comments[0].id, '12');
  assert.equal(second.more, false);
  replyCall = qqCalls('GetReplyCommentList')[1];
  assert.equal(replyCall.param.PageNum, 1);
  assert.equal(replyCall.param.LastCommentSeqNo, 'seq11');

  calls.length = 0;
  const albumComments = await qq.albumComments({ id: 'albMid99' });
  assert.equal(albumComments.comments[0].id, '31');
  assert.equal(qqCalls('GetAlbumDetail').length, 1);
  const hotCall = qqCalls('GetHotCommentList')[0];
  assert.equal(hotCall.param.BizType, 2);
  assert.equal(hotCall.param.BizId, '987654');

  // 数字专辑 ID 不再解析，直接用。
  calls.length = 0;
  await qq.albumComments({ id: '5555' });
  assert.equal(qqCalls('GetAlbumDetail').length, 0);
  assert.equal(qqCalls('GetHotCommentList')[0].param.BizId, '5555');

  calls.length = 0;
  await qq.albumCommentReplies({ id: 'albMid99', commentId: '888' });
  const albumReply = qqCalls('GetReplyCommentList')[0];
  assert.equal(albumReply.param.BizType, 2);
  assert.equal(albumReply.param.BizId, '987654');
  assert.equal(albumReply.param.RootCmId, '888');
});

runCase('QQ 推荐评论接口失败时回落现有热门接口', async () => {
  reset(async (call) => {
    if (call.method === 'GetRecCommentList') return { code: 500, req_0: { code: 500, data: {} } };
    if (call.method === 'GetHotCommentList') {
      return cgiOk({
        CommentList: { Comments: [qqComment(55)], HasMore: 0, Total: 1 },
        TotalCmNum: 1,
      });
    }
    return cgiOk({});
  });
  const result = await qq.comments({ id: '123456', sort: 'recommend' });
  assert.equal(result.comments[0].id, '55');
  assert.equal(result.more, false);
  assert.equal(qqCalls('GetRecCommentList').length, 1);
  assert.equal(qqCalls('GetHotCommentList').length, 1);
});

runCase('QQ 评论：曲目统计与无登录/接口失败语义', async () => {
  reset(async (call) => {
    if (call.method === 'GetCommentCount') {
      const item = call.param.request_list[0];
      if (item.biz_id === '500') return { code: 500, req_0: { code: 500, data: {} } };
      return cgiOk({ response_list: [{ count: 42 }] });
    }
    if (call.method === 'GetHotCommentList') return { code: 301, req_0: { code: 301, data: {} } };
    return cgiOk({});
  });
  const stats = await qq.trackStats({ id: '123456' });
  assert.deepEqual(stats, { likes: 0, comments: 42 });
  assert.deepEqual(qqCalls('GetCommentCount')[0].param.request_list, [{ biz_type: 1, biz_id: '123456' }]);

  const failedStats = await qq.trackStats({ id: '500' });
  assert.deepEqual(failedStats, { likes: 0, comments: 0 });

  await assert.rejects(() => qq.comments({ id: '123456' }), (e) => e.code === 'signIn');
});

const chorusSong = (extra = {}) => ({
  track_info: {
    id: 97773,
    mid: '0039MnYb0qxYhV',
    name: '测试歌',
    interval: 240,
    singer: [{ mid: 's1', name: '测试歌手' }],
    album: { mid: 'a1', name: '测试专辑' },
    file: { media_mid: '0039MnYb0qxYhV', try_begin: 30000, try_end: 60000 },
    ...extra,
  },
});
const neteaseSearchResult = (tracks) => ({
  code: 200,
  result: {
    songCount: tracks.length,
    songs: tracks.map((t) => ({
      id: t.id,
      name: t.name,
      ar: t.artists,
      al: { id: 1, name: '专辑', picUrl: '' },
      dt: t.duration,
    })),
  },
});

runCase('网易云副歌：合法区间/空响应/网络失败', async () => {
  reset(async (call) => {
    if (call.path === '/api/song/chorus') {
      const ids = JSON.parse(call.data.ids);
      if (ids[0] === 1) {
        return {
          code: 200,
          chorus: [
            { startTime: 50000, endTime: 80000 },
            { startTime: 10000, endTime: 30000 },
            { startTime: 90000, endTime: 90000 },
            { startTime: -1, endTime: 1000 },
            { startTime: 'x', endTime: 1000 },
          ],
        };
      }
      if (ids[0] === 2) return { code: 200, data: [{ startTime: 1000, endTime: 2000 }] };
      if (ids[0] === 3) return { code: 200, chorus: [] };
      if (ids[0] === 4) throw new Error('network down');
    }
    return { code: 200 };
  });
  assert.deepEqual(await netease.chorus({ id: '1' }), [
    { startTime: 10000, endTime: 30000 },
    { startTime: 50000, endTime: 80000 },
  ]);
  assert.equal(neteaseCall('/api/song/chorus').data.ids, '[1]');
  assert.deepEqual(await netease.chorus({ id: '2' }), [{ startTime: 1000, endTime: 2000 }]);
  assert.deepEqual(await netease.chorus({ id: '3' }), []);
  assert.deepEqual(await netease.chorus({ id: '4' }), []);
});

runCase('QQ 副歌：绝不把 try_begin/try_end 当副歌，时长不匹配回退 []', async () => {
  reset(async (call) => {
    if (call.channel === 'qq' && call.method === 'get_song_detail_yqq') return cgiOk(chorusSong());
    if (call.channel === 'netease' && call.path === '/api/cloudsearch/pc') {
      return neteaseSearchResult([{
        id: 555, name: '测试歌', duration: 300000,
        artists: [{ id: 1, name: '测试歌手' }],
      }]);
    }
    assert.fail(`不应请求 ${call.path || call.method}`);
  });
  const result = await qq.chorus({ id: '0039MnYb0qxYhV' });
  assert.deepEqual(result, []);
  assert.equal(neteaseCall('/api/song/chorus'), undefined);
  assert.equal(qqCalls('get_song_detail_yqq').length, 1);

  // 歌名/歌手不匹配也不取副歌。
  reset(async (call) => {
    if (call.channel === 'qq' && call.method === 'get_song_detail_yqq') return cgiOk(chorusSong());
    if (call.channel === 'netease' && call.path === '/api/cloudsearch/pc') {
      return neteaseSearchResult([{
        id: 556, name: '另一首歌', duration: 240000,
        artists: [{ id: 1, name: '别的歌手' }],
      }]);
    }
    assert.fail(`不应请求 ${call.path || call.method}`);
  });
  assert.deepEqual(await qq.chorus({ id: '0039MnYb0qxYhV' }), []);
});

runCase('QQ 副歌：跨平台匹配成功取网易云副歌时间戳', async () => {
  reset(async (call) => {
    if (call.channel === 'qq' && call.method === 'get_song_detail_yqq') return cgiOk(chorusSong());
    if (call.channel === 'netease' && call.path === '/api/cloudsearch/pc') {
      return neteaseSearchResult([
        { id: 700, name: '测试歌 (Live)', duration: 240000, artists: [{ id: 1, name: '测试歌手' }] },
        { id: 701, name: '测试歌', duration: 241500, artists: [{ id: 1, name: '测试歌手' }] },
      ]);
    }
    if (call.channel === 'netease' && call.path === '/api/song/chorus') {
      assert.equal(call.data.ids, '[701]');
      return { code: 200, chorus: [{ startTime: 50000, endTime: 80000 }] };
    }
    assert.fail(`不应请求 ${call.path || call.method}`);
  });
  const result = await root.chorus({ id: 'qq:0039MnYb0qxYhV' });
  assert.deepEqual(result, [{ startTime: 50000, endTime: 80000 }]);
});

runCase('评论/歌手/专辑 model 向后兼容字段', () => {
  const naive = neteaseModels.comment({
    commentId: 1,
    content: '普通评论',
    user: { userId: 2, nickname: '甲' },
    time: 1000,
    likedCount: 9,
  });
  assert.equal(naive.replyCount, 0);
  assert.equal(naive.location, '');
  assert.equal('replies' in naive, false);
  assert.equal(naive.text, '普通评论');

  const neteaseArtist = neteaseModels.artist({ id: 1, name: 'A', briefDesc: '简介' });
  assert.equal(neteaseArtist.description, '简介');
  assert.equal('description' in neteaseModels.artist({ id: 1, name: 'A' }), false);
  assert.equal(neteaseModels.album({ id: 2, name: 'B', description: '专辑简介' }).description, '专辑简介');

  const qqPlain = qqModels.comment({ CmId: '1', Content: '普通', Nick: '乙', PubTime: 100 });
  assert.equal(qqPlain.replyCount, 0);
  assert.equal(qqPlain.location, '');
  assert.equal('replies' in qqPlain, false);
  const qqReply = qqModels.comment({
    CmId: '2', Content: '回复', Nick: '丙', ParentComment: { CmId: '1', Nick: '乙', Content: '普通' },
  });
  assert.equal(qqReply.replyTo.id, '1');
  assert.equal(qqReply.replyTo.user.name, '乙');
  assert.equal(qqModels.artist({ name: 'A', ex_info: { desc: 'QQ简介' } }).description, 'QQ简介');
  assert.equal(qqModels.album({ mid: 'm1', name: 'B', desc: '专辑简介' }).description, '专辑简介');
  for (const name of ['commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'chorus']) {
    assert.equal(typeof root[name], 'function', `index.js 应导出 ${name}`);
  }
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
