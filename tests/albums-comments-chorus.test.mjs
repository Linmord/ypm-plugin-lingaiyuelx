// 专辑列表分页 + 热门评论分页加载下一页回归测试（全部 mock，不访问网络）。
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
  beReplied: [{ beRepliedCommentId: id - 1, user: { nickname: `用户${id - 1}` }, content: `评论${id - 1}` }],
  ...extra,
});

runCase('网易云评论：默认 hot、offset 兼容、cursor 翻页、new 排序与字段', async () => {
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
  assert.deepEqual(first.sorts, ['hot', 'new']);

  const c = first.comments[0];
  assert.equal(c.id, '102');
  assert.equal(c.text, '评论102');
  assert.equal(c.user.name, '用户102');
  assert.equal(c.likes, 3);
  assert.equal(c.replyTo.id, '101');
  assert.equal(c.replyTo.user.name, '用户101');
  assert.equal('replyCount' in c, false, '不再返回宿主不使用的 replyCount');
  assert.equal('location' in c, false, '不再返回宿主不使用的 location');
  assert.equal('replies' in c, false, '不再返回嵌套 replies');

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

  // 推荐排序不再支持，回落热门 sortType=2。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'recommend' });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.sortType, 2);

  // 最新排序 sortType=3，第二页带服务端 cursor。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'new', cursor: '2:new-cursor' });
  const newest = neteaseCall('/api/v2/resource/comments');
  assert.equal(newest.data.sortType, 3);
  assert.equal(newest.data.pageNo, 2);
  assert.equal(newest.data.cursor, 'new-cursor');

  // 最新第一页不带 cursor。
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'new' });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.pageNo, 1);
  assert.equal(neteaseCall('/api/v2/resource/comments').data.cursor, undefined);
});

runCase('网易云评论：接口失败/未登录错误语义明确', async () => {
  reset(async (call) => {
    if (call.path === '/api/v2/resource/comments') {
      if (call.data.threadId === 'R_SO_4_301') return { code: 301, message: '需要登录' };
      if (call.data.threadId === 'R_SO_4_500') return { code: 500, message: 'boom' };
      return { data: { comments: [], totalCount: 0, hasMore: false } };
    }
    return { code: 200 };
  });
  await assert.rejects(() => netease.comments({ id: '301' }), (e) => e.code === 'signIn');
  await assert.rejects(() => netease.comments({ id: '500' }), (e) => e.code === 'failed');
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

runCase('QQ 评论：默认 hot、cursor/offset 翻页、new 排序', async () => {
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
    }
    return cgiOk({});
  });

  const first = await root.comments({ id: 'qq:123456' });
  assert.equal(first.comments.length, 20);
  assert.equal(first.more, true);
  assert.equal(first.cursor, '1:seq20');
  assert.deepEqual(first.sorts, ['hot', 'new']);
  let call = qqCalls('GetHotCommentList')[0];
  assert.equal(call.param.BizType, 1);
  assert.equal(call.param.BizId, '123456');
  assert.equal(call.param.PageNum, 0);
  assert.equal(call.param.PageSize, 20);
  assert.equal(call.param.LastCommentSeqNo, '');
  const c = first.comments[0];
  assert.equal(c.text, 'QQ评论1');
  assert.equal(c.user.name, 'QQ用户1');
  assert.equal('replyCount' in c, false, '不再返回宿主不使用的 replyCount');
  assert.equal('location' in c, false, '不再返回宿主不使用的 location');
  assert.equal('replies' in c, false, '不再返回嵌套 replies');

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

  // 推荐排序不再请求推荐接口，回落热门接口。
  calls.length = 0;
  const rec = await qq.comments({ id: '123456', sort: 'recommend' });
  assert.equal(rec.comments[0].text, 'QQ评论1');
  assert.equal(qqCalls('GetRecCommentList').length, 0);
  assert.equal(qqCalls('GetHotCommentList').length, 1);
});

runCase('评论/歌手/专辑 model 向后兼容字段；未支持扩展不再导出', () => {
  const naive = neteaseModels.comment({
    commentId: 1,
    content: '普通评论',
    user: { userId: 2, nickname: '甲' },
    time: 1000,
    likedCount: 9,
  });
  assert.equal('replyCount' in naive, false);
  assert.equal('location' in naive, false);
  assert.equal('replies' in naive, false);
  assert.equal(naive.text, '普通评论');
  const neteaseReply = neteaseModels.comment({
    commentId: 2,
    content: '回复内容',
    user: { userId: 3, nickname: '乙' },
    beReplied: [{ beRepliedCommentId: 1, user: { nickname: '甲' }, content: '普通评论' }],
  });
  assert.equal(neteaseReply.replyTo.id, '1');
  assert.equal(neteaseReply.replyTo.user.name, '甲');

  const neteaseArtist = neteaseModels.artist({ id: 1, name: 'A', briefDesc: '简介' });
  assert.equal(neteaseArtist.description, '简介');
  assert.equal('description' in neteaseModels.artist({ id: 1, name: 'A' }), false);
  assert.equal(neteaseModels.album({ id: 2, name: 'B', description: '专辑简介' }).description, '专辑简介');

  const qqPlain = qqModels.comment({ CmId: '1', Content: '普通', Nick: '乙', PubTime: 100 });
  assert.equal('replyCount' in qqPlain, false);
  assert.equal('location' in qqPlain, false);
  assert.equal('replies' in qqPlain, false);
  const qqReply = qqModels.comment({
    CmId: '2', Content: '回复', Nick: '丙', ParentComment: { CmId: '1', Nick: '乙', Content: '普通' },
  });
  assert.equal(qqReply.replyTo.id, '1');
  assert.equal(qqReply.replyTo.user.name, '乙');
  assert.equal(qqModels.artist({ name: 'A', ex_info: { desc: 'QQ简介' } }).description, 'QQ简介');
  assert.equal(qqModels.album({ mid: 'm1', name: 'B', desc: '专辑简介' }).description, '专辑简介');

  for (const name of ['commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'chorus']) {
    assert.equal(typeof root[name], 'undefined', `index.js 不应再导出 ${name}`);
  }
  for (const name of ['commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'chorus']) {
    assert.equal(typeof netease[name], 'undefined', `netease api 不应再导出 ${name}`);
  }
  for (const name of ['commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'chorus']) {
    assert.equal(typeof qq[name], 'undefined', `qq api 不应再导出 ${name}`);
  }
});

runCase('QQ 歌手专辑：首页重复 key 去重展示但仍按服务端原始条数推进 begin', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'artDup', name: '歌手Dup' }, ex_info: { desc: '简介' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin, number } = call.param;
      assert.equal(number, 100);
      if (begin === 0) {
        const items = range(1, 100).map(qqAlbum);
        // 首页原始返回 100 条，其中尾部 4 条与前面重复（唯一 96 个 key）
        return cgiOk({ albumList: items.slice(0, 96).concat(items.slice(0, 4)), total: 250 });
      }
      if (begin === 100) return cgiOk({ albumList: range(101, 100).map(qqAlbum), total: 250 });
      return cgiOk({ albumList: [], total: 250 });
    }
    return cgiOk({});
  });
  const result = await qq.artist({ id: 'artDup' });
  const begins = qqCalls('GetAlbumList').map((c) => c.param.begin);
  assert.deepEqual(begins.slice(0, 2), [0, 100], '下一页 begin 必须按首页服务端原始返回 100 条推进，而非去重后的 96');
  const ids = result.albums.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, '展示列表不应包含重复专辑');
  assert.equal(ids.length, 196, '首页去重后 96 + 第二页 100');
});

runCase('QQ 评论：offset/cursor 取不到 SeqNo 时返回空页，不重复第一页', async () => {
  reset(async (call) => {
    if (call.method === 'GetHotCommentList') {
      return cgiOk({ CommentList: { Comments: [], HasMore: 1, Total: 45 }, TotalCmNum: 45 });
    }
    return cgiOk({});
  });
  const res = await qq.comments({ id: '555666', sort: 'hot', offset: 20 });
  assert.equal(res.comments.length, 0);
  assert.equal(res.more, false);
  assert.equal(res.cursor, '');
  assert.equal(res.total, 45);
  let hotCalls = qqCalls('GetHotCommentList');
  assert.equal(hotCalls.length, 1, '只应请求 page0 尝试取 SeqNo，不得再用空 SeqNo 请求 page1');
  assert.equal(hotCalls[0].param.PageNum, 0);
  assert.equal(hotCalls[0].param.LastCommentSeqNo, '');

  calls.length = 0;
  const stale = await qq.comments({ id: '555666', sort: 'hot', cursor: '2:' });
  assert.equal(stale.comments.length, 0);
  assert.equal(stale.more, false);
  assert.equal(stale.cursor, '');
  hotCalls = qqCalls('GetHotCommentList');
  assert.equal(hotCalls.length, 1, 'stale cursor 缺 SeqNo 同样只走 walk，不得请求 page2');
  assert.equal(hotCalls[0].param.PageNum, 0);
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
