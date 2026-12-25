import * as accountStore from '../../shared/accounts.js';
import { cgi, webGet, fail, guid, requireAccount, resourceId, playlistWriteCgi, session, epoch } from './client.js';
import { scoped, qualityOf } from '../../shared/storage.js';
const store = scoped('qq');
import { t } from './i18n.js';
import * as model from './models.js';
import { lyricText } from './lyrics.js';
import { hash33 } from './crypto.js';
import { detectTrialUrl } from '../../shared/audio-probe.js';
import { remainingMs } from '../../shared/deadline.js';
import { cleanErrorText } from '../../shared/error-text.js';
import { credGet } from '../../shared/credential-store.js';
import { markQQSignInInvalid } from './login.js';
import * as neteaseApi from '../netease/api.js';
// 显式导出，便于宿主安装前静态识别能力。
export { account, signIn, signOut, clearAll, accounts_, switchAccount, removeAccount, verifyAccounts } from './login.js';

/**
 * 歌单一次最多载入多少首：与网易云一致设为 10000，超过时载入前 10000 首并标 truncated，
 * trackCount 仍显示真实总数，禁止拖拽排序以免只提交前 10000 首打乱远端顺序。
 * 旧宿主（mygo 3.2.0 之前）一次给 1240 首 / 575 KB 会渲染到内存耗尽闪退；
 * 新宿主实测 5000 首约 0.3 s 正常，但超出 10000 首有 128 MB QuickJS OOM 风险，故设硬顶。
 */
const PLAYLIST_MAX = 10000;
const ORDER_PAGE_SIZE = 1000;
const DISPLAY_PAGE_SIZE = 1000;
const ORDER_MAX_PAGES = Math.ceil(PLAYLIST_MAX / ORDER_PAGE_SIZE) + 5;
const DISPLAY_MAX_PAGES = Math.ceil(PLAYLIST_MAX / 500) + 10;
const ORDER_TOO_LONG_KEY = '这个歌单共 {count} 首，超过一万首暂不支持拖拽排序以免打乱顺序';
const orderTooLong = (count) => t(ORDER_TOO_LONG_KEY, { count: Number(count) || PLAYLIST_MAX });
/** 服务端 filtered_song / invalid_song 剔除的曲目数：数组取长度，仅接受非负整数，其余为 0。 */
const filteredCount = (value) => {
  if (Array.isArray(value)) return value.length;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};
const hasNextPage = (detail) => {
  const more = detail.hasmore ?? detail.has_more;
  return more !== 0 && more !== false;
};

const PAGE = 30;
const LIKED_PAGE = 50;
const ALBUM_PAGE = 100;
const ALBUM_MAX = 2000;
const ARTIST_ALBUM_PAGE = 100;
const ARTIST_ALBUM_MAX = 500;
const ARTIST_ALBUM_MAX_PAGES = 15;
const RECENT_MAX = 100;
const RADIO_ID = 99;
const RADIO_BATCH = 5;
const RADIO_BATCH_GAP = 120;
const DAILY_PLAYLIST = 'daily30';
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAILY_PLAYLIST_TTL = 5 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
const numeric = (value) => { const id = resourceId(value); if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) fail('unavailable', '无效的 QQ 音乐资源编号'); return Number(id); };
/** 当前账号的凭据：多账号改造后 session 不再使用，统一从账号表取 */
function currentCredential() {
  const saved = accountStore.current('qq');
  if (saved && saved.credential) return saved.credential;
  return session();
}

const signedIn = () => {
  const saved = accountStore.current('qq');
  if (saved?.invalid) return false;
  return Boolean(currentCredential().musickey);
};
const specialDir = (id) => Number(id) >= 201 && Number(id) <= 206;
const mapTracks = (items) => model.list(items).map(model.track).filter((item) => item.id);
const mapAlbums = (items) => model.list(items).map(model.album).filter((item) => item.id);
const mapArtists = (items) => model.list(items).map(model.artist).filter((item) => item.id);
const mapPlaylists = (items) => model.list(items).map((item) => model.playlist(item)).filter((item) => item.id);
async function quiet(promise, label) {
  try { return await promise; } catch (error) {
    if (error?.code === 'signIn') markQQSignInInvalid(error);
    console.warn(`[qq] ${label}: ${error?.message || error}`);
    return null;
  }
}

const encryptedUin = () => { requireAccount(); const id = currentCredential().encryptUin; if (!id) fail('signIn', '登录缺少音乐库授权信息，请重新使用 QQ 音乐 App 扫码'); return id; };

function searchItems(body, kind) {
  const keys = {
    tracks: ['item_song', 'song'],
    artists: ['singer', 'item_singer'],
    albums: ['item_album', 'album'],
    playlists: ['item_songlist', 'songlist'],
  }[kind] || [];
  for (const key of keys) {
    const value = body?.[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      for (const name of ['items', 'list', 'itemlist', 'data']) {
        if (Array.isArray(value[name])) return value[name];
      }
    }
  }
  return [];
}

async function searchOnce({ query = '', kind = 'tracks', offset = 0, deadline }) {
  const types = { tracks: 0, artists: 1, albums: 2, playlists: 3 };
  if (!(kind in types)) fail('unsupported', '不支持这种搜索类型');
  if (!query.trim()) return { [kind]: [], more: false };
  const start = offsetOf(offset);
  const data = await cgi('music.search.SearchCgiService', 'DoSearchForQQMusicMobile', { query: query.trim(), search_type: types[kind], num_per_page: PAGE, page_num: Math.floor(start / PAGE) + 1, search_id: String(Date.now()) + '0', highlight: 0 }, { platform: 'desktop', timeoutMs: remainingMs(deadline) });
  const body = data.body || data;
  const items = searchItems(body, kind);
  const map = { tracks: mapTracks, albums: mapAlbums, artists: mapArtists, playlists: mapPlaylists }[kind];
  const total = Number(data.meta?.sum ?? data.meta?.estimate_sum ?? items.length);
  const mapped = map(items);
  return { [kind]: mapped, total, more: start + mapped.length < total && mapped.length > 0 };
}

export async function search({ query = '', kind = 'tracks', offset = 0, deadline } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await searchOnce({ query, kind, offset, deadline });
    } catch (error) {
      if (attempt >= 4 || error?.businessCode !== 2001) throw error;
      await sleep(300);
    }
  }
}

export async function suggest({ query = '' } = {}) {
  const text = String(query ?? '').trim();
  if (!text) return [];
  const data = await webGet('/splcloud/fcgi-bin/smartbox_new.fcg', { key: text, p: '0' });
  const found = [];
  const seen = new Set();
  for (const group of ['song', 'singer', 'album', 'mv', 'playlist', 'user']) {
    for (const item of model.list(data?.[group]?.itemlist)) {
      const name = model.clean(item.name || item.title);
      if (name && !seen.has(name)) {
        seen.add(name);
        found.push(name);
      }
    }
  }
  return found.slice(0, 10);
}

export async function hotSearches() {
  const data = await cgi('music.musicsearch.HotkeyService', 'GetHotkeyForQQMusicMobile', {
    search_id: String(Date.now()) + String(Math.floor(Math.random() * 1000)),
  });
  return model.list(data?.vec_hotkey).map((item) => model.clean(item.query)).filter(Boolean);
}

async function fetchAlbumSongs(id) {
  const rows = [];
  for (let begin = 0; begin < ALBUM_MAX; begin += ALBUM_PAGE) {
    const params = /^\d+$/.test(id)
      ? { albumId: numeric(id), begin, num: ALBUM_PAGE, order: 2 }
      : { albumMid: id, begin, num: ALBUM_PAGE, order: 2 };
    const data = await cgi('music.musichallAlbum.AlbumSongList', 'GetAlbumSongList', params);
    const songs = model.list(data.songList || data.list);
    rows.push(...songs);
    const total = Number(data.totalNum || 0);
    if (!songs.length || songs.length < ALBUM_PAGE || (total > 0 && rows.length >= total)) break;
  }
  return rows;
}

export async function album({ id }) {
  id = resourceId(id);
  const [detail, songs] = await Promise.all([
    cgi('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', /^\d+$/.test(id) ? { albumId: numeric(id) } : { albumMId: id }),
    fetchAlbumSongs(id),
  ]);
  const meta = detail.basicInfo || detail.album || detail;
  const singers = detail.singer?.singerList || detail.singer?.singer_list || meta.singers;
  const al = model.album({ ...meta, singers });
  if (!al.id) fail('unavailable', '找不到这张专辑');
  al.trackCount = songs.length || al.trackCount;
  return { album: al, tracks: mapTracks(songs).map((x) => ({ ...x, album: al })) };
}

async function resolveArtistId(id) {
  const value = String(id ?? '');
  if (value.startsWith('sid:') || value.startsWith('sname:')) {
    let numericId = '';
    let encoded = value.slice(value.startsWith('sid:') ? 4 : 6);
    if (value.startsWith('sid:')) {
      const at = encoded.indexOf(':');
      numericId = at >= 0 ? encoded.slice(0, at) : '';
      encoded = at >= 0 ? encoded.slice(at + 1) : '';
    }
    let name = '';
    try { name = decodeURIComponent(encoded); } catch (_) { name = ''; }
    if (name) {
      const data = await cgi('music.search.SearchCgiService', 'DoSearchForQQMusicMobile', {
        query: name, search_type: 1, num_per_page: 10, page_num: 1,
        search_id: String(Date.now()) + '0', highlight: 0,
      }, { platform: 'desktop' });
      const items = searchItems(data.body || data || {}, 'artists');
      const ofMid = (item) => String(item.singerMID || item.singerMid || item.mid || '');
      const sameName = (item) => model.clean(item.singerName || item.name || item.title) === name;
      const sameNumeric = (item) => numericId && String(item.singerID || item.id || '') === numericId;
      const match = items.find((item) => ofMid(item) && sameNumeric(item)) ||
        items.find((item) => ofMid(item) && sameName(item)) ||
        items.find((item) => ofMid(item));
      if (match) return ofMid(match);
    }
    fail('unavailable', '找不到这位歌手');
  }
  return resourceId(value);
}

export async function artist({ id }) {
  id = await resolveArtistId(id);
  const [detail, songs, firstAlbums] = await Promise.all([
    cgi('music.musichallSinger.SingerInfoInter', 'GetSingerDetail', { singer_mids: [id], group_singer: 1, wiki_singer: 1, ex_singer: 1, pic: 1, photos: 0 }),
    cgi('musichall.song_list_server', 'GetSingerSongList', { singerMid: id, order: 1, number: 50, begin: 0 }),
    cgi('music.musichallAlbum.AlbumListServer', 'GetAlbumList', { singerMid: id, order: 1, number: ARTIST_ALBUM_PAGE, begin: 0 }),
  ]);
  const entry = detail.singer_list?.[0] || detail.singerList?.[0] || detail;
  const singer = entry?.basic_info || entry?.basicInfo || entry;
  if (!singer || typeof singer !== 'object') fail('unavailable', '找不到这位歌手');
  const info = model.artist({ ...singer, mid: id, ex_info: entry?.ex_info || detail.ex_info, wiki: entry?.wiki || detail.wiki });
  if (signedIn()) {
    try {
      const credential = currentCredential();
      const gTk = hash33(credential.musickey || '', 5381);
      const st = await cgi('Concern.ConcernSystemServer', 'cgi_qry_concern_status', { vec_userinfo: [{ usertype: 1, userid: id }], opertype: 5, encrypt_singerid: 1 }, { session: credential, comm: { ct: 20, cv: 2276, platform: 'wk_v17', g_tk: gTk, g_tk_new_20200303: gTk, needNewCode: 1, notice: 0 } });
      const v = st?.map_singer_status?.[id];
      if (typeof v === 'number') info.following = v === 1;
    } catch (e) {
      if (e?.code === 'signIn') markQQSignInInvalid(e);
      console.warn('[qq] 读取歌手关注状态失败：' + cleanErrorText(e));
    }
  }
  const rawAlbums = [...model.list(firstAlbums.albumList || firstAlbums.list)];
  const totalAlbums = Number(firstAlbums.total ?? firstAlbums.totalNum ?? 0) || 0;
  const albumKey = (item) => String(item?.albumMid || item?.albumMID || item?.mid || item?.albumID || item?.id || '');
  const seenAlbums = new Set(rawAlbums.map(albumKey));
  const hasMoreAlbums = (page, offset, count) => {
    if (page?.hasMore != null) return Boolean(page.hasMore);
    if (totalAlbums > 0) return offset + count < totalAlbums;
    return count >= ARTIST_ALBUM_PAGE;
  };
  let moreAlbums = rawAlbums.length > 0 && hasMoreAlbums(firstAlbums, 0, rawAlbums.length);
  let begin = rawAlbums.length;
  for (let page = 1; moreAlbums && rawAlbums.length < ARTIST_ALBUM_MAX && page < ARTIST_ALBUM_MAX_PAGES; page++) {
    if (totalAlbums > 0 && begin >= totalAlbums) break;
    let next;
    try {
      next = await cgi('music.musichallAlbum.AlbumListServer', 'GetAlbumList', { singerMid: id, order: 1, number: ARTIST_ALBUM_PAGE, begin });
    } catch (e) {
      if (e?.code === 'signIn') markQQSignInInvalid(e);
      console.warn('[qq] 读取歌手专辑分页失败：' + cleanErrorText(e));
      break;
    }
    const items = model.list(next.albumList || next.list);
    if (!items.length) break;
    let added = 0;
    for (const item of items) {
      if (rawAlbums.length >= ARTIST_ALBUM_MAX) break;
      const aid = albumKey(item);
      if (aid && seenAlbums.has(aid)) continue;
      if (aid) seenAlbums.add(aid);
      rawAlbums.push(item);
      added++;
    }
    begin += items.length;
    if (added === 0) break;
    moreAlbums = hasMoreAlbums(next, begin - items.length, items.length);
  }
  const artistAlbums = mapAlbums(rawAlbums).map((album) =>
    album.artists?.length ? album : { ...album, artists: [{ id: info.id, name: info.name, imageUrl: info.imageUrl }] });
  return {
    artist: info,
    tracks: mapTracks(songs.songList || songs.songlist),
    albums: artistAlbums,
    related: [],
  };
}

/** 歌单内容缓存：同一个歌单 5 分钟内重复打开不再请求服务端 */
const PLAYLIST_TTL = 5 * 60 * 1000;
const playlistCache = new Map();
// 缓存键带 epoch，切号/会话切换后绝不命中上一代的歌单快照。
const playlistCacheKey = (raw) => 'pl:' + (accountStore.activeId('qq') || '-') + ':' + epoch() + ':' + raw;
const DISSINFO_COOLDOWN = 2 * 60 * 1000;
let dissInfoBlockedUntil = 0;

function cacheGet(key) {
  const hit = playlistCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > PLAYLIST_TTL) { playlistCache.delete(key); return null; }
  return hit.value;
}

function cacheSet(key, value) {
  // 只留最近 30 个，避免内存无限增长
  if (playlistCache.size > 30) playlistCache.delete(playlistCache.keys().next().value);
  playlistCache.set(key, { at: Date.now(), value });
}

function invalidateCache(...paths) {
  try {
    const fn = typeof host !== 'undefined' && host.cache && host.cache.invalidate;
    if (typeof fn !== 'function') return;
    if (!paths.length) fn();
    else fn(paths.length === 1 ? paths[0] : paths);
  } catch (_) { /* 老宿主没有缓存失效接口时忽略 */ }
}

// 会话键带账号与 epoch，A→B→A 也能识别旧一代在途请求。
const sessionKey = () => `${accountStore.activeId('qq') || '-'}:${epoch()}`;
const SWITCHED_MESSAGE = 'QQ 音乐账号已切换，请重新操作';
// 自建歌单列表短缓存：playlist() 判定 mine 时复用，避免每次打开都请求 GetPlaylistByUin。
const CREATED_TTL = 30 * 1000;
const createdCache = new Map();

function invalidateCreatedPlaylists() {
  createdCache.clear();
}

// 删除该歌单在所有代次下的歌单内容缓存，并失效宿主缓存。
function invalidatePlaylistData(rawId) {
  for (const key of [...playlistCache.keys()]) {
    if (key.endsWith(':' + rawId)) playlistCache.delete(key);
  }
  invalidateCreatedPlaylists();
  invalidateCache('library/playlists', `playlist/${rawId}`);
}

// 从 GetPlaylistByUin 结果中按 tid 精确匹配；读路径可再按 dirid 兜底，
// 写路径（tidOnly）严禁按 dirid 匹配，避免外部传入的陈旧 tid 撞上另一歌单的 dirid。
function findCreatedPlaylist(created, raw, { tidOnly = false } = {}) {
  const rawId = String(raw ?? '');
  const byTid = created.find((item) => [item.tid, item.disstid, item.dissid]
    .some((candidate) => String(candidate ?? '') === rawId));
  if (byTid || tidOnly) return byTid || null;
  return created.find((item) => String(item.dirid ?? item.dirId ?? '') === rawId) || null;
}
// 打开歌单时记下远端曲目 MID 顺序，排序前据此校验顺序是否被别处改动。
const playlistOrders = new Map();
// 同一歌单的拖拽串行队列（键为 orderKey），防止并发拖拽基于同一旧顺序互相覆盖。
const moveQueues = new Map();

function rememberPlaylistOrder(orderKey, ids) {
  playlistOrders.delete(orderKey);
  // 超上限只淘汰最旧基线（Map 保持插入序），不连带清掉其它歌单刚更新的基线。
  if (playlistOrders.size >= 100) {
    const oldest = playlistOrders.keys().next().value;
    playlistOrders.delete(oldest);
  }
  playlistOrders.set(orderKey, ids);
}

function recordPlaylistOrder(raw, info, { onlyIfAbsent = false } = {}) {
  if (!info || info.fixed || info.truncated) return;
  const orderKey = `${sessionKey()}:${raw}`;
  // 命中旧缓存时不用旧快照覆盖队列里已更新的基线。
  if (onlyIfAbsent && playlistOrders.has(orderKey)) return;
  const ids = (info.tracks || []).map((track) => String(track?.id || ''));
  if (!ids.length || ids.some((id) => !id)) return;
  // 脏基线保护：游标错位重复命中同一批曲目时绝不记基线，避免放行后续脏写。
  if (ids.length >= 20 && new Set(ids).size < ids.length * 0.95) {
    playlistOrders.delete(orderKey);
    return;
  }
  rememberPlaylistOrder(orderKey, ids);
}

// 前一次任务无论成功或抛错，队列链都继续，后续拖拽不会被卡死。
function serializeMove(orderKey, task) {
  const prev = moveQueues.get(orderKey) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => {});
  moveQueues.set(orderKey, tail);
  tail.finally(() => {
    if (moveQueues.get(orderKey) === tail) moveQueues.delete(orderKey);
  });
  return run;
}

// 原始歌曲行可能是裸 song 对象，也可能被 songInfo/musicData 包裹。
const songRow = (row) => row?.songInfo || row?.song_info || row?.musicData || row?.track || row || {};
// 与 models.track 的 id 取值顺序保持一致，基线比对用的是 MID 而非数字 songId。
const rowTrackId = (row) => {
  const song = songRow(row);
  return String(song.mid || song.songmid || song.songMid || song.song_mid || song.id || song.songid || song.songId || '');
};
// QQMusicApi to_songlist_write_type：0/1 → 0，5/111/112/113 → 原值，其它 → 1。
const toSonglistType = (value) => {
  const type = Number(value);
  if (type === 0 || type === 1) return 0;
  if (type === 5 || type === 111 || type === 112 || type === 113) return type;
  return 1;
};
// 写路径每页即时瘦身为 { mid, songId, songType }，避免 1 万首原始 ~2KB 行驻留 QuickJS 内存。
const toSongPairRow = (row) => {
  const song = songRow(row);
  const songId = Number(song.id ?? song.songid ?? song.songId);
  if (!Number.isSafeInteger(songId) || songId <= 0) {
    fail('unavailable', 'QQ 音乐没有返回完整的歌曲编号，无法排序');
  }
  return {
    mid: rowTrackId(row),
    songId,
    songType: toSonglistType(song.type ?? song.songtype ?? song.songType),
  };
};

const dissRejected = (e) => Boolean(e && e.code === 'failed' && /500003|500020/.test(String(e.message || '')));

function playlistPage(data) {
  const page = data?.cdlist?.[0] || data;
  if (!page) return null;
  const dirinfo = page.dirinfo || {};
  const rows = model.list(page.songlist);
  return {
    info: { ...page, ...dirinfo },
    rows,
    total: Number(page.total_song_num ?? page.songnum ?? dirinfo.songnum ?? rows.length) || rows.length,
  };
}

async function webPlaylist(id) {
  const data = await webGet('/qzone-music/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg', {
    type: '1', json: '1', utf8: '1', onlysong: '0', disstid: String(id),
    format: 'json', g_tk: '5381', loginUin: '0', hostUin: '0',
  });
  const page = playlistPage(data);
  if (!page || !Array.isArray(data?.cdlist?.[0]?.songlist)) fail('unavailable', 'QQ 音乐未返回这个歌单');
  return page;
}

async function dissInfoPlaylist(id, start = 0, size = 1000) {
  const data = await cgi('music.srfDissInfo.DissInfo', 'CgiGetDiss', {
    disstid: id, dirid: 0, tag: 1, userinfo: 1, orderlist: 1,
    song_begin: start, song_num: size, onlysonglist: 0,
  });
  const page = playlistPage(data);
  if (!page) fail('unavailable', 'QQ 音乐未返回这个歌单');
  return page;
}

async function aiDissInfoPlaylist(id, start = 0, size = 1000) {
  const data = await cgi('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
    disstid: id, userinfo: 1, tag: 1, orderlist: 1,
    song_begin: start, song_num: size, onlysonglist: 0,
  });
  const page = playlistPage(data);
  if (!page) fail('unavailable', 'QQ 音乐未返回这个歌单');
  return page;
}

/**
 * 通用分页拉取：游标按 batch.length + filteredCount 前进，兼容服务端 filtered_song 剔除曲目。
 * display 路径允许 total > limit 时只拉前 limit 首；verifyOwner 写路径额外做归属 fail-closed。
 */
async function fetchPlaylistPages({
  id, dirId, credential, sameSession,
  limit = PLAYLIST_MAX, maxPages, pageSize = DISPLAY_PAGE_SIZE,
  verifyOwner = false, cooldownOnRateLimit = false, mapRow = null,
  switchedMessage = 'QQ 音乐账号已切换，请重新操作',
  incompleteMessage = 'QQ 音乐没有返回完整的歌单曲目，无法排序',
  mismatchMessage = 'QQ 音乐返回的歌单与目标不一致',
}) {
  const rows = [];
  let total = 0;
  let cursor = 0;
  let page = 0;
  let mode = (cooldownOnRateLimit && Date.now() < dissInfoBlockedUntil)
    ? 'uniform_get_Dissinfo' : 'CgiGetDiss';
  let fallbackUsed = mode !== 'CgiGetDiss';
  let info = null;
  const restartWithFallback = () => {
    // 连续高频分页限流（500003/500020）或非末页缺口无法解释时，整次回退备用接口重拉，
    // 清空已拉行与游标归零避免游标错位；回退失败仍 fail-closed（0 写请求）。
    fallbackUsed = true;
    mode = 'uniform_get_Dissinfo';
    rows.length = 0;
    total = 0;
    cursor = 0;
    page = 0;
    info = null;
    if (cooldownOnRateLimit) {
      dissInfoBlockedUntil = Date.now() + DISSINFO_COOLDOWN;
      console.warn('[qq] DissInfo 触发临时限流或窗口缺口，接下来 2 分钟直接走备用歌单接口');
    }
  };
  for (;;) {
    if (page >= maxPages) fail('unavailable', incompleteMessage);
    const [module, method, extra] = mode === 'CgiGetDiss'
      ? ['music.srfDissInfo.DissInfo', 'CgiGetDiss', { dirid: 0 }]
      : ['music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {}];
    let detail;
    try {
      const data = await cgi(module, method, {
        disstid: id, tag: 1, userinfo: 1, orderlist: 1, onlysonglist: 0,
        ...extra, song_begin: cursor, song_num: pageSize,
      }, { session: credential });
      if (!sameSession()) fail('signIn', switchedMessage);
      detail = data?.cdlist?.[0] || data || {};
    } catch (e) {
      if (!fallbackUsed && mode === 'CgiGetDiss' && dissRejected(e)) {
        restartWithFallback();
        continue;
      }
      throw e;
    }
    if (verifyOwner) {
      // P1-2：核对返回体归属，避免 dirid/disstid 解析落到别的歌单时把曲目顺序写到目标目录。
      const dirinfo = detail.dirinfo || {};
      const hasDirId = dirinfo.dirid !== undefined;
      const hasTid = dirinfo.id !== undefined || detail.disstid !== undefined;
      if (!page && !hasDirId && !hasTid) fail('unavailable', mismatchMessage);
      if (hasDirId && Number(dirinfo.dirid) !== dirId) fail('unavailable', mismatchMessage);
      const returnedTid = dirinfo.id ?? detail.disstid;
      if (returnedTid !== undefined && String(returnedTid) !== String(id)) fail('unavailable', mismatchMessage);
      if (detail.disstid !== undefined && String(detail.disstid) !== String(id)) fail('unavailable', mismatchMessage);
    }
    const pageTotal = Number(detail.total_song_num ?? detail.songnum ?? detail.total_num ?? 0) || 0;
    if (!page) {
      total = pageTotal;
      // 只保留歌单元信息，剔除首页 songlist 等重型数组，避免 1000 条原始行被 info 长期引用。
      const { songlist: _songs, filtered_song: _filtered, invalid_song: _invalid, ...light } = detail;
      info = { ...light, ...(detail.dirinfo || {}) };
      if (!Number.isSafeInteger(total) || total <= 0) {
        if (!verifyOwner) return { rows: [], total: 0, info };
        fail('unavailable', incompleteMessage);
      }
      // 展示路径超限不报错，仅拉满 limit 首；写路径 fail-closed 拒绝，绝不提交部分 v_songPair。
      if (verifyOwner && total > limit) fail('unsupported', orderTooLong(total));
    } else if (pageTotal && Math.abs(pageTotal - total) > Math.max(50, total * 0.05)) {
      // 非首页总数大幅漂移（>5% 且 >50）说明拉取途中歌单被外部大幅改动，fail-closed。
      fail('unavailable', incompleteMessage);
    }
    // 立即在当页映射成精简行，绝不把 ~2KB/条 的原始歌曲对象累积进长期数组（QuickJS 128MB OOM 根因）。
    const rawBatch = model.list(detail.songlist);
    const batch = mapRow ? rawBatch.map(mapRow).filter(Boolean) : rawBatch;
    // 服务端会把过滤歌曲从 songlist 剔除并放进 filtered_song / invalid_song，
    // 因此游标必须按「原始可见条数 + 过滤条数」推进，否则会重复拉回已过滤位置。
    const filtered = filteredCount(detail.filtered_song) + filteredCount(detail.invalid_song);
    if (!rawBatch.length && !filtered) fail('unavailable', incompleteMessage);
    const advance = rawBatch.length + filtered;
    const cursorAfter = cursor + advance;
    const moreFlag = detail.hasmore ?? detail.has_more;
    const hasMoreFlagTrue = moreFlag === true || Number(moreFlag) === 1;
    const hasMoreFlagFalse = moreFlag === false || Number(moreFlag) === 0;
    // 窗口缺口 fail-closed：非末页返回少于 song_num 时，必须满足 rawBatch.length + filtered === song_num，
    // 既拦截过滤字段缺省（游标少推进→重复拉回上一页尾部），也拦截过滤数多报（游标多推进→跳步漏曲）。
    // 回退备用接口一次，回退仍不符则直接中止，绝不把脏列表写进展示缓存/基线/SeqSonglist。
    const nonLast = !hasMoreFlagFalse && (hasMoreFlagTrue || (total > 0 && cursorAfter < total));
    const unexplainedGap = nonLast && rawBatch.length < pageSize && rawBatch.length + filtered !== pageSize;
    if (unexplainedGap) {
      if (!fallbackUsed) {
        restartWithFallback();
        continue;
      }
      fail('unavailable', incompleteMessage);
    }
    const target = Math.min(total || limit, limit);
    if (target > rows.length) rows.push(...batch.slice(0, target - rows.length));
    if (cursorAfter <= cursor) fail('unavailable', incompleteMessage);
    cursor = cursorAfter;
    page++;
    // 每页结束让出一次微任务，便于 QuickJS 回收上一页已脱离引用的 ~2MB 原始对象。
    await Promise.resolve();
    if (rows.length >= target) break;
    if (!hasNextPage(detail)) break;
    if (total && cursor >= total + filtered) break;
  }
  return { rows, total, info };
}

/** 登录态 CGI 展示分页：webPlaylist 失效时流式拉满 min(total, PLAYLIST_MAX) 首精简 track。 */
async function cgiPlaylist(id, sameSession = () => true) {
  const { rows, total, info } = await fetchPlaylistPages({
    id, credential: currentCredential(), sameSession,
    limit: PLAYLIST_MAX, maxPages: DISPLAY_MAX_PAGES, pageSize: DISPLAY_PAGE_SIZE,
    verifyOwner: false, cooldownOnRateLimit: true, mapRow: model.playlistTrack,
    incompleteMessage: 'QQ 音乐未返回这个歌单',
  });
  return { info, rows, total, slim: true };
}

async function fetchDailyPage(id, start, size) {
  const errors = [];
  if (Date.now() >= dissInfoBlockedUntil) {
    try {
      return await dissInfoPlaylist(id, start, size);
    } catch (error) {
      errors.push(error);
      if (dissRejected(error)) {
        dissInfoBlockedUntil = Date.now() + DISSINFO_COOLDOWN;
      } else if (error.code === 'signIn') {
        throw error;
      }
    }
  }
  try {
    return await aiDissInfoPlaylist(id, start, size);
  } catch (error) {
    throw errors[0] || error;
  }
}

const shanghaiDayKey = (ms = Date.now()) => new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);

let daily30Cache = null;
let radioQueue = Promise.resolve();

function radioCgi(param, credential) {
  const request = radioQueue.then(() => cgi(
    'music.radioProxy.MbTrackRadioSvr',
    'get_radio_track',
    param,
    { session: credential },
  ));
  radioQueue = request.catch(() => { /* 队列只负责保序；错误仍由返回的 request 抛给调用方 */ });
  return request;
}

function collectDailyCards(root) {
  const cards = [];
  const visited = new Set();
  const visit = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 8 || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (Number(value.subtype) === 510) cards.push(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === 'abt' || key === 'tjreport' || key === 'trace') continue;
      visit(child, depth + 1);
    }
  };
  visit(root);
  return cards;
}

function dailyPlaylistId(dayKey, tracks) {
  let hash = 2166136261;
  for (const track of tracks) {
    const text = String(track.id || '');
    for (let index = 0; index < text.length; index++) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${DAILY_PLAYLIST}:${dayKey}:${(hash >>> 0).toString(36)}`;
}

function daily30Record(dayKey, tracks, meta = {}) {
  const list = Array.isArray(tracks) ? tracks.filter((track) => track && typeof track === 'object' && String(track.id || '').trim()).slice(0, 30) : [];
  const fallbackCover = list.find((track) => track?.album?.imageUrl)?.album?.imageUrl || '';
  return {
    id: DAILY_PLAYLIST,
    playlistId: dailyPlaylistId(dayKey, list),
    dateKey: dayKey,
    title: String(meta.title || '').trim() || t('每日30首'),
    description: String(meta.description || '').trim() || t('根据你的喜好每日更新'),
    coverUrl: model.pickUrl(meta.coverUrl) || fallbackCover,
    tracks: list,
  };
}

export async function daily30() {
  requireAccount();
  return fetchDaily30();
}

async function fetchDaily30() {
  requireAccount();
  const credential = currentCredential();
  const today = shanghaiDayKey();
  const cacheKey = `${credential.uin || ''}:${today}`;
  if (daily30Cache && daily30Cache.key === cacheKey && Date.now() - daily30Cache.at < DAILY_PLAYLIST_TTL) {
    return daily30Cache.value;
  }
  const feed = await cgi('music.recommend.RecommendFeed', 'get_recommend_feed', {
    direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0,
  }, { session: credential });
  const cards = collectDailyCards(feed);
  const ids = [...new Set(cards
    .filter((card) => {
      const id = String(card.id ?? '');
      const seconds = Number(card.time ?? card.miscellany?.readtime ?? 0);
      return /^\d+$/.test(id) && Number.isFinite(seconds) && seconds > 0 && shanghaiDayKey(seconds * 1000) === today;
    })
    .map((card) => String(card.id)))];
  if (ids.length !== 1) fail('unavailable', 'QQ 音乐未返回今天的每日30首，请稍后重试', true);
  const rows = [];
  const seenRows = new Set();
  let page = null;
  for (let start = 0; rows.length < 30 && start < 90; ) {
    const part = await fetchDailyPage(Number(ids[0]), start, Math.max(30 - rows.length, 30));
    if (!page) page = part;
    const batch = part.rows || [];
    if (!batch.length) break;
    let added = 0;
    for (const row of batch) {
      const key = String(row?.mid ?? row?.songmid ?? row?.id ?? '');
      if (!key || seenRows.has(key)) continue;
      seenRows.add(key);
      rows.push(row);
      added++;
      if (rows.length >= 30) break;
    }
    start += batch.length;
    if (!added) break;
  }
  const tracks = mapTracks(rows);
  if (!tracks.length) fail('unavailable', 'QQ 音乐未返回今天的每日30首，请稍后重试', true);
  const card = cards.find((item) => String(item.id) === ids[0]);
  const direct = daily30Record(today, tracks, {
    description: model.clean(page.info?.desc || '') || t('根据你的喜好每日更新'),
    coverUrl: model.pickUrl(page.info?.picurl || page.info?.picurl2 || page.info?.logo || card?.cover),
  });
  daily30Cache = { key: cacheKey, at: Date.now(), value: direct };
  return direct;
}

export async function playlist({ id }) {
  const raw = String(id ?? '');
  if (raw === DAILY_PLAYLIST || raw.startsWith(DAILY_PLAYLIST + ':')) {
    const daily = await fetchDaily30();
    return {
      id: raw,
      name: daily.title,
      subtitle: daily.description,
      description: daily.description,
      imageUrl: daily.coverUrl,
      trackCount: daily.tracks.length,
      tracks: daily.tracks,
      mine: false,
      saved: false,
      fixed: true,
    };
  }
  if (raw.startsWith('top:')) {
    const detail = await fetchTopDetail(numeric(raw.slice(4)));
    if (!detail.tracks.length) fail('unavailable', '这个排行榜暂时没有歌曲');
    return topPagePlaylist(raw, detail.info, detail.tracks);
  }
  const cacheKey = playlistCacheKey(raw);
  const cached = cacheGet(cacheKey);
  if (cached) {
    recordPlaylistOrder(raw, cached, { onlyIfAbsent: true });
    return cached;
  }
  const sessionAtStart = sessionKey();
  const sameSession = () => sessionKey() === sessionAtStart;
  const switchedMessage = 'QQ 音乐账号已切换，请重新操作';

  const playlistId = numeric(raw);
  let page = null;
  let webError = null;
  try {
    page = await webPlaylist(playlistId);
  } catch (e) {
    webError = e;
  }
  if (!sameSession()) fail('signIn', switchedMessage);
  // 公开歌单优先走网页版接口；网页版失败、返回空列表或条数不足时，
  // 走登录态 CGI 分页拉满 min(total, PLAYLIST_MAX) 首（大歌单网页接口常返回空列表）。
  const expected = Math.min(page?.total || 0, PLAYLIST_MAX);
  if (!page || page.rows.length === 0 || page.rows.length < expected) {
    try {
      const fallback = await cgiPlaylist(playlistId, sameSession);
      if (!page || fallback.rows.length > page.rows.length) page = fallback;
    } catch (e) {
      if (e.code === 'signIn') throw e;
      if (!page) throw webError?.code === 'signIn' ? webError : e;
    }
  }
  if (!sameSession()) fail('signIn', switchedMessage);
  if (!page) throw webError || fail('unavailable', 'QQ 音乐未返回这个歌单');
  // 到上限就停，不再继续翻页：超 10000 首标 truncated 禁拖拽，trackCount 保留真实总数。
  const total = Number(page.total) || page.rows.length;
  const capped = page.rows.slice(0, PLAYLIST_MAX);
  const info = page.info || {};
  // 网页版 webPlaylist 的自建歌单顶层字段是 dirid:1 / owndir:0，且没有 creator.musicid；
  // 因此以当前账号的 GetPlaylistByUin 自建列表为 mine 的主要依据，避免宿主 ownPlaylist
  // 误判为 false 而隐藏拖拽/编辑入口。
  let createdMatch = null;
  if (signedIn()) {
    try {
      createdMatch = findCreatedPlaylist(await fetchCreatedPlaylists(currentCredential()), raw);
    } catch (e) {
      if (e?.code === 'signIn') markQQSignInInvalid(e);
      // 自建列表拉取失败时保守判非自建，写入口还有 GetPlaylistByUin 二次白名单。
    }
  }
  const createdDirId = createdMatch ? Number(createdMatch.dirid ?? createdMatch.dirId) : NaN;
  const effectiveDirId = Number(info.dirid) || createdDirId || 0;
  const mine = Boolean(createdMatch) || effectiveDirId === 201;
  const fixed = specialDir(effectiveDirId);
  const displayId = createdMatch?.tid && String(createdMatch.tid) !== String(playlistId)
    ? String(createdMatch.tid) : String(playlistId);
  const base = model.playlist({ ...info, id: displayId }, {
    id: displayId,
    mine,
    fixed,
    saved: Number(info.accessed_byfav) === 1,
  });
  // 超过 PLAYLIST_MAX 一定标 truncated 禁拖拽；服务端 filtered_song 让可见条数少几条属正常过滤，
  // 仅异常短缺（>5% 且 >20 首）才额外标 truncated。
  const displayTarget = Math.min(total, PLAYLIST_MAX);
  const truncated = total > PLAYLIST_MAX || capped.length < displayTarget - Math.max(20, displayTarget * 0.05);
  // 所有歌单展示行统一用精简 playlistTrack，webPlaylist 一次给 10000 首也不会触发 128 MB OOM。
  const result = {
    ...base,
    tracks: page.slim ? capped : capped.map(model.playlistTrack).filter(Boolean),
    trackCount: total || capped.length,
    truncated,
  };
  if (!sameSession()) fail('signIn', switchedMessage);
  cacheSet(cacheKey, result);
  recordPlaylistOrder(raw, result);
  return result;
}

/** 解析当前账号自建歌单的 dirId/tid，供排序、重命名、删除、加歌、删歌共用。 */
async function resolveOwnedPlaylist(value, credential, { allowLiked = false, unsupportedMessage = '这个歌单不支持这个操作' } = {}) {
  const rawId = String(numeric(value));
  const created = await fetchCreatedPlaylists(credential, { cache: false });
  // 五个写入口对外 id 统一是 tid，严格只按 tid 匹配，禁止 dirid 回退。
  const match = findCreatedPlaylist(created, rawId, { tidOnly: true });
  if (!match && allowLiked && rawId === '201') {
    return { rawId, dirId: 201, tid: 0, liked: true };
  }
  if (!match) fail('unsupported', unsupportedMessage);
  const dirId = Number(match.dirid ?? match.dirId);
  const tid = Number(match.tid ?? match.disstid ?? match.dissid);
  if (!Number.isSafeInteger(dirId) || dirId <= 0 || !Number.isSafeInteger(tid) || tid <= 0) {
    fail('unavailable', 'QQ 音乐没有返回有效的歌单目录编号');
  }
  const liked = allowLiked && dirId === 201;
  if (specialDir(dirId) && !liked) fail('unsupported', unsupportedMessage);
  if (model.playlist(match, { mine: true }).fixed && !liked) fail('unsupported', unsupportedMessage);
  return { rawId, dirId, tid, liked };
}

/** 分页拉全量精简写回行：容忍服务端 filtered_song 少量剔除，但 fail-closed 防半截/游标错位写回。 */
async function fetchFullPlaylistRows({ dirId, tid, credential, sameSession }) {
  const SWITCHED = 'QQ 音乐账号已切换，请重新打开歌单后再排序';
  const INCOMPLETE = 'QQ 音乐没有返回完整的歌单曲目，无法排序';
  const { rows, total } = await fetchPlaylistPages({
    id: tid, dirId, credential, sameSession,
    limit: PLAYLIST_MAX, maxPages: ORDER_MAX_PAGES, pageSize: ORDER_PAGE_SIZE,
    verifyOwner: true, switchedMessage: SWITCHED, incompleteMessage: INCOMPLETE,
    mapRow: toSongPairRow,
  });
  // 服务端 filtered_song 剔除的曲目不计入可见行；只接受小幅缺失（≤10%），
  // 防止中途被大量删歌或游标错位导致部分排序打乱远端顺序。
  if (rows.length > total || rows.length < total * 0.9) fail('unavailable', INCOMPLETE);
  const ids = rows.map((row) => row.mid);
  if (ids.some((id) => !id)) fail('unavailable', INCOMPLETE);
  // 游标错位会把同一批曲目重复拉回；≥20 首时要求 MID 唯一率 ≥99%（容忍 100 首中 1 首真重复）。
  if (ids.length >= 20 && new Set(ids).size < ids.length * 0.99) fail('unavailable', INCOMPLETE);
  return rows;
}

/** 拖拽排序：to 是移除 from 后的最终插入位置，与网易云版语义一致。 */
export async function movePlaylistTrack({ id: value, from, to } = {}) {
  // 整数/非负基本校验与恒等短路放在入队前，省一次无效排队和远端请求。
  if (![from, to].every((pos) => Number.isInteger(pos) && pos >= 0)) {
    fail('failed', '歌单曲目位置无效');
  }
  if (from === to) return;
  requireAccount();
  const playlistId = numeric(value);
  const rawId = String(playlistId);
  const key = sessionKey();
  const sameSession = () => sessionKey() === key;
  const orderKey = `${key}:${rawId}`;
  const cacheKey = playlistCacheKey(rawId);

  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail('signIn', 'QQ 音乐账号已切换，请重新打开歌单后再排序');
    // 打开时已被截断（超过 PLAYLIST_MAX）的歌单直接拒绝：
    // 只提交部分曲目会让服务端打乱未提交曲目的顺序，宁可不支持也不冒丢序风险。
    const opened = cacheGet(cacheKey);
    if (opened?.truncated) fail('unsupported', orderTooLong(opened.trackCount));
    const credential = currentCredential();
    if (!credential.musickey) fail('signIn', '请先登录 QQ 音乐');
    // 只允许当前账号自建非 fixed 歌单：先按 tid 精确匹配，再按 dirid 兜底，杜绝撞号写错歌单。
    const { dirId, tid } = await resolveOwnedPlaylist(rawId, credential, {
      unsupportedMessage: '这个歌单不支持排序',
    });
    if (!sameSession()) fail('signIn', 'QQ 音乐账号已切换，请重新打开歌单后再排序');

    // SeqSonglist 必须提交歌单内全部曲目：分页拉取完整原始行数组，绝不拿缓存凑数。
    const rows = await fetchFullPlaylistRows({ dirId, tid, credential, sameSession });

    const ids = rows.map((row) => row.mid);
    if (ids.some((id) => !id)) fail('unavailable', 'QQ 音乐没有返回完整的歌单曲目，无法排序');
    const expected = playlistOrders.get(orderKey);
    if (expected && (ids.length !== expected.length || ids.some((itemId, idx) => itemId !== expected[idx]))) {
      playlistOrders.delete(orderKey);
      playlistCache.delete(cacheKey);
      invalidateCache(`playlist/${rawId}`, 'library/playlists');
      fail('failed', '歌单顺序已变化，请重新打开后再排序');
    }
    if (![from, to].every((pos) => Number.isInteger(pos) && pos >= 0 && pos < ids.length)) {
      fail('failed', '歌单曲目位置无效');
    }
    const reordered = rows.slice();
    const [moved] = reordered.splice(from, 1);
    reordered.splice(to, 0, moved);
    // 按位置映射，不按 mid 去重：歌单内可能包含重复歌曲，漏掉任何一首都会打乱远端顺序。
    const v_songPair = reordered.map(({ songId, songType }) => ({ songId, songType }));
    // 真机验证：普通自建歌单 SeqSonglist 传 tid:0 + dirId 即可；若报 80095 再带真实 tid 重试一次。
    try {
      await playlistWriteCgi('music.musicasset.PlaylistDetailWrite', 'SeqSonglist', { dirId, tid: 0, v_songPair }, credential);
    } catch (e) {
      if (e?.businessCode !== 80095 && !/80095/.test(String(e?.message || ''))) throw e;
      await playlistWriteCgi('music.musicasset.PlaylistDetailWrite', 'SeqSonglist', { dirId, tid, v_songPair }, credential);
    }
    // 远端写请求已带旧账号身份发出；此时若已切号则抛错并停止写缓存。
    if (!sameSession()) fail('signIn', 'QQ 音乐账号已切换，请重新打开歌单后再排序');
    rememberPlaylistOrder(orderKey, reordered.map((row) => row.mid));
    invalidatePlaylistData(rawId);
  });
}

export async function createPlaylist({ name } = {}) {
  requireAccount();
  const title = String(name ?? '').trim().slice(0, 100);
  if (!title) fail('unavailable', '歌单名称不能为空');
  const key = sessionKey();
  const sameSession = () => sessionKey() === key;
  const credential = currentCredential();
  const data = await playlistWriteCgi('music.musicasset.PlaylistBaseWrite', 'AddPlaylist', { dirName: title }, credential);
  if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
  const result = data?.result && typeof data.result === 'object' ? data.result : data;
  let tid = Number(result?.tid ?? result?.disstid ?? result?.id);
  if (!Number.isSafeInteger(tid) || tid <= 0) {
    // 部分响应不带 tid：回读自建列表找同名歌单，绝不凭空编造编号。
    const created = await fetchCreatedPlaylists(credential, { cache: false });
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const found = created.find((item) => model.clean(item.dirName || item.title || item.name) === title);
    tid = Number(found?.tid ?? found?.disstid);
  }
  if (!Number.isSafeInteger(tid) || tid <= 0) fail('unavailable', '歌单没建成');
  invalidatePlaylistData(String(tid));
  return { id: String(tid), name: title, mine: true, saved: false, fixed: false, trackCount: 0 };
}

export async function renamePlaylist({ id: value, name } = {}) {
  requireAccount();
  const title = String(name ?? '').trim().slice(0, 100);
  if (!title) fail('unavailable', '歌单名称不能为空');
  const rawId = String(numeric(value));
  const key = sessionKey();
  const sameSession = () => sessionKey() === key;
  const orderKey = `${key}:${rawId}`;
  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const credential = currentCredential();
    const { dirId } = await resolveOwnedPlaylist(rawId, credential);
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    // EditPlaylist 只改名字（mask:1，真机实测 retCode:0）：不提交封面/简介/标签/公开状态，
    // 避免字段名不匹配或 dir_show=0 被吞成公开；仍先读详情核对归属防止写错歌单。
    const detail = await cgi('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
      dirid: dirId, optype: 3, tag: 1, userinfo: 0, pic_dpi: 300,
    }, { session: credential });
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const dirinfo = detail?.dirinfo || detail;
    if (!dirinfo || Number(dirinfo.dirid) !== dirId) fail('unavailable', 'QQ 音乐未返回这个歌单');
    await playlistWriteCgi('music.musicasset.PlaylistBaseWrite', 'EditPlaylist', {
      dirId,
      mask: 1,
      dirNewName: title,
    }, credential);
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    invalidatePlaylistData(rawId);
  });
}

export async function deletePlaylist({ id: value } = {}) {
  requireAccount();
  const rawId = String(numeric(value));
  const key = sessionKey();
  const sameSession = () => sessionKey() === key;
  const orderKey = `${key}:${rawId}`;
  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const credential = currentCredential();
    const { dirId } = await resolveOwnedPlaylist(rawId, credential);
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    await playlistWriteCgi('music.musicasset.PlaylistBaseWrite', 'DelPlaylist', { dirId }, credential);
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    playlistOrders.delete(orderKey);
    invalidatePlaylistData(rawId);
  });
}

async function manipulatePlaylistTracks(method, value, trackIds) {
  requireAccount();
  const rawId = String(numeric(value));
  const ids = [...new Set((Array.isArray(trackIds) ? trackIds : []).map((x) => resourceId(x)))];
  if (!ids.length) return;
  const key = sessionKey();
  const sameSession = () => sessionKey() === key;
  const orderKey = `${key}:${rawId}`;
  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const credential = currentCredential();
    // 自建非 fixed 歌单与「我喜欢」(201) 允许增删；其它收藏歌单/系统目录一律拒绝。
    const { dirId, liked } = await resolveOwnedPlaylist(rawId, credential, { allowLiked: true });
    if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    const v_songInfo = [];
    for (const mid of ids) {
      let song = model.songCache.get(mid);
      if (!song || !Number.isSafeInteger(Number(song.id)) || Number(song.id) <= 0) {
        song = await songDetail(mid);
        if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
      }
      const songId = Number(song?.id);
      if (!Number.isSafeInteger(songId) || songId <= 0) fail('unavailable', 'QQ 音乐未返回歌曲的数字编号');
      v_songInfo.push({ songId, songType: toSonglistType(song.type ?? song.songtype ?? song.songType) });
    }
    for (let at = 0; at < v_songInfo.length; at += 100) {
      await playlistWriteCgi('music.musicasset.PlaylistDetailWrite', method, {
        dirId, tid: 0, bFmtUtf8: true, v_songInfo: v_songInfo.slice(at, at + 100),
      }, credential);
      if (!sameSession()) fail('signIn', SWITCHED_MESSAGE);
    }
    playlistOrders.delete(orderKey);
    invalidatePlaylistData(rawId);
    if (liked || dirId === 201) {
      store.remove('likedTracks');
      invalidateCache('liked');
    }
  });
}

export async function addToPlaylist({ id: value, trackIds = [] } = {}) {
  return manipulatePlaylistTracks('AddSonglist', value, trackIds);
}

export async function removeFromPlaylist({ id: value, trackIds = [] } = {}) {
  return manipulatePlaylistTracks('DelSonglist', value, trackIds);
}

async function fetchCreatedPlaylists(credential = currentCredential(), { cache = true } = {}) {
  const uin = String(credential?.uin || requireAccount().id);
  const key = sessionKey();
  const cacheKey = `${key}:${uin}`;
  if (cache) {
    const hit = createdCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CREATED_TTL) return hit.value;
  }
  const data = await cgi('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin }, { session: credential });
  const rows = model.list(data.v_playlist || data.playlists || data.list);
  if (sessionKey() === key) createdCache.set(cacheKey, { at: Date.now(), value: rows });
  return rows;
}

async function fetchFavoritePlaylists(euin, credential = currentCredential()) {
  const rows = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const data = await cgi('music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset, size: 100 }, { session: credential });
    const items = model.list(data.v_list || data.list || data.playlists);
    rows.push(...items);
    const total = Number(data.total || 0);
    if (!items.length || items.length < 100 || (total > 0 && rows.length >= total)) break;
  }
  return rows;
}

export async function playlists() {
  requireAccount();
  const credential = currentCredential();
  const created = await fetchCreatedPlaylists(credential);
  const result = created
    .filter((item) => !specialDir(item.dirid ?? item.dirId))
    .map((item) => model.playlist(item, { mine: true }));
  const euin = credential.encryptUin || credential.euin;
  if (euin) {
    const saved = await fetchFavoritePlaylists(euin, credential);
    const ids = new Set(result.map((x) => x.id));
    for (const item of saved) {
      const p = model.playlist(item, { saved: true });
      if (p.id && !ids.has(p.id)) { result.push(p); ids.add(p.id); }
    }
  }
  return result;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const credential = currentCredential();
  const data = await cgi('music.srfDissInfo.DissInfo', 'CgiGetDiss', {
    disstid: 0, dirid: 201, enc_host_uin: encryptedUin(), tag: 1, userinfo: 1, orderlist: 1,
    song_begin: start, song_num: LIKED_PAGE,
  }, { session: credential });
  const page = data.cdlist?.[0] || data || {};
  const tracks = mapTracks(page.songlist);
  const total = Number(page.total_song_num ?? page.songnum ?? page.total_num ?? 0) || 0;
  const hasMore = page.hasmore ?? page.has_more;
  const more = tracks.length > 0 && (total > 0 ? start + tracks.length < total : Boolean(Number(hasMore || 0)));
  return { tracks, more };
}

export async function savedAlbums({ offset = 0 }) {
  const credential = currentCredential();
  const data = await cgi('music.musicasset.AlbumFavRead', 'CgiGetAlbumFavInfo', { euin: encryptedUin(), offset: offsetOf(offset), size: PAGE }, { session: credential });
  const albums = mapAlbums(data.v_list || data.list || data.albums).map((x) => ({ ...x, saved: true }));
  // 收藏专辑必须直接返回数组，兼容 YesPlayMusic 3.0 的音乐库读取路径。
  albums.more = albums.length === PAGE;
  return albums;
}

export async function saveAlbum({ id: value, on } = {}) {
  requireAccount();
  const credential = currentCredential();
  const rawId = resourceId(value);
  let albumId = null;
  let detailError = null;
  if (/^\d+$/.test(rawId)) {
    try { albumId = numeric(rawId); } catch (_) { /* 数字 ID 转换失败时继续按专辑 MID 查详情 */ }
  }
  if (albumId == null) {
    try {
      const detail = await cgi('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMId: rawId }, { session: credential });
      const meta = detail?.basicInfo || detail?.album || detail;
      const candidate = meta?.albumID ?? meta?.albumId ?? meta?.id ?? meta?.album_id;
      const num = Number(candidate);
      if (Number.isSafeInteger(num) && num > 0) albumId = num;
    } catch (e) {
      // 主动操作遇到登录失效时保留 signIn 错误交给宿主提示，同时标记当前账号失效。
      if (e?.code === 'signIn') { markQQSignInInvalid(e); throw e; }
      detailError = e;
    }
  }
  if (albumId == null || !Number.isSafeInteger(albumId) || albumId <= 0) {
    fail('unavailable', detailError ? `QQ 音乐专辑信息获取失败（mid=${String(rawId).slice(0, 20)}）：${String(detailError.message || '').slice(0, 120)}` : 'QQ 音乐未返回有效的专辑编号，请稍后重试');
  }
  const method = on ? 'FavAlbum' : 'CancelFavAlbum';
  const data = await playlistWriteCgi('music.musicasset.AlbumFavWrite', method, { v_albumId: [albumId] }, credential);
  const result = Number(data?.result ?? data?.code ?? 0);
  const failed = data?.v_failedAlbumId || data?.failed_album_id || [];
  if (result !== 0 || (Array.isArray(failed) && failed.length)) {
    const msg = String(data?.msg || data?.message || '').slice(0, 120);
    fail('failed', msg ? `QQ音乐收藏专辑失败：${msg}` : 'QQ音乐收藏专辑失败，请稍后重试');
  }
}

export async function savePlaylist({ id: value, on } = {}) {
  requireAccount();
  const credential = currentCredential();
  const playlistId = numeric(value);
  const euin = encryptedUin();
  const method = on ? 'FavPlaylist' : 'CancelFavPlaylist';
  const data = await playlistWriteCgi('music.musicasset.PlaylistFavWrite', method, { uin: euin, v_playlistId: [playlistId] }, credential);
  const result = Number(data?.result ?? data?.code ?? 0);
  const failed = data?.v_failedPlaylistId || data?.v_failedPlaylist || [];
  if (result !== 0 || (Array.isArray(failed) && failed.includes(playlistId))) {
    const msg = String(data?.msg || data?.message || '').slice(0, 120);
    fail('failed', msg ? `QQ音乐收藏歌单失败：${msg}` : 'QQ音乐收藏歌单失败，请稍后重试');
  }
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  requireAccount();
  const credential = currentCredential();
  const euin = encryptedUin();
  const size = Math.max(1, Math.min(100, Number(limit) || 50));
  const data = await cgi('music.concern.RelationList', 'GetFollowSingerList', { HostUin: euin, From: offsetOf(offset), Size: size }, { session: credential });
  const rawUsers = data?.List || data?.list || data?.userList || data?.data?.userList || data?.users || [];
  const artists = model.list(rawUsers).map((entry) => {
    const base = entry?.SingerInfo || entry?.singer || entry;
    const mid = String(entry?.MID || base?.singerMid || base?.mid || entry?.mid || '').trim();
    const id = String(mid || base?.singerId || entry?.singerId || entry?.id || entry?.OtherInfo?.SingerID || '').trim();
    if (!id) return null;
    return { ...model.artist({ mid: id, name: model.clean(entry?.Name || base?.singerName || base?.name || entry?.name), pic: entry?.AvatarUrl || base?.pic || base?.avatar || entry?.avatar }), following: true };
  }).filter(Boolean);
  const total = Number(data?.Total ?? data?.total ?? 0);
  const more = total ? offsetOf(offset)+artists.length < total : artists.length === size;
  return { artists, more };
}

export async function followArtist({ id: value, on } = {}) {
  requireAccount();
  const credential = currentCredential();
  const raw = resourceId(value);
  let mid = raw;
  if (raw.startsWith('sid:')) {
    mid = raw.split(':')[1] || '';
  } else if (raw.startsWith('sname:')) {
    fail('unavailable', '该歌手缺少可识别的ID，无法关注');
  }
  if (/^\d+$/.test(mid)) {
    try {
      const info = await cgi('music.UnifiedHomepage.UnifiedHomepageSrv', 'GetHomepageHeader', { SingerMid: mid }, { session: credential, platform: 'android' }).catch((e) => {
        if (e?.code === 'signIn') markQQSignInInvalid(e);
        console.warn('[qq] 查询歌手 MID 失败，使用原始 ID：' + cleanErrorText(e));
        return null;
      });
      if (info?.SingerMid) mid = String(info.SingerMid);
    } catch (e) {
      if (e?.code === 'signIn') markQQSignInInvalid(e);
      console.warn('[qq] 处理歌手 MID 失败：' + cleanErrorText(e));
    }
  }
  mid = String(mid).trim();
  if (!mid) fail('unavailable', '无法识别歌手ID');
  const gTk = hash33(credential.musickey || '', 5381);
  const data = await cgi('Concern.ConcernSystemServer', 'cgi_concern_user_v2', {
    opertype: on ? 0 : 1,
    userinfo: { usertype: 1, userid: mid },
    source: 0,
    encrypt_singerid: 1,
  }, { comm: { ct: 20, cv: 2276, platform: 'wk_v17', g_tk: gTk, g_tk_new_20200303: gTk, needNewCode: 1, notice: 0 } });
  if (Number(data?.code) !== 0) {
    fail('failed', `QQ音乐关注歌手失败（${data?.code ?? '无响应码'}），请稍后重试`);
  }
}


async function favoriteStates(ids, credential = currentCredential()) {
  const unique = [...new Set(model.list(ids).map((id) => String(id)).filter(Boolean))];
  if (!unique.length) return {};
  if (!credential.musickey) fail('signIn', '请先登录 QQ 音乐');
  const states = {};
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const data = await cgi('music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: chunk }, {
      session: credential,
      comm: { authst: credential.musickey, qq: credential.uin },
    });
    const fans = data.m_fan || data.data?.m_fan || {};
    for (let at = 0; at < chunk.length; at++) {
      const id = chunk[at];
      const value = Array.isArray(fans) ? fans[at] : fans?.[id];
      if (typeof value === 'boolean') states[id] = value;
      else if (value === 1 || value === '1' || value === 'true') states[id] = true;
      else if (value === 0 || value === '0' || value === 'false') states[id] = false;
      else if (value && typeof value === 'object') {
        const raw = value.isFan ?? value.is_fan ?? value.fan ?? value.status ?? value.value;
        if (raw !== undefined) states[id] = raw === true || raw === 1 || raw === '1' || raw === 'true';
      }
    }
  }
  return states;
}

export async function isLiked({ ids = [] } = {}) {
  const list = model.list(ids);
  if (!list.length) return {};
  const credential = currentCredential();
  if (!credential.musickey) fail('signIn', '请先登录 QQ 音乐');
  return favoriteStates(list, credential);
}

export async function like({ id, on } = {}) {
  requireAccount();
  const value = resourceId(id);
  const desired = Boolean(on);
  const raw = await songDetail(value);
  const requestedMid = /^\d+$/.test(value) ? '' : value;
  const mid = String(raw?.mid || requestedMid || '');
  if (!mid) fail('unavailable', 'QQ 音乐未返回歌曲的 MID');
  if (requestedMid && raw?.mid && String(raw.mid) !== requestedMid) {
    fail('unavailable', 'QQ 音乐返回的歌曲与请求不一致');
  }
  const songId = Number(raw?.id);
  if (!Number.isSafeInteger(songId) || songId <= 0) {
    fail('unavailable', 'QQ 音乐未返回歌曲的数字编号，无法修改红心');
  }
  const songType = Number(raw?.type ?? raw?.songtype ?? raw?.songType ?? 0);
  if (!Number.isSafeInteger(songType) || songType < 0) {
    fail('unavailable', 'QQ 音乐未返回有效的歌曲类型，无法修改红心');
  }
  const credential = currentCredential();
  const before = await favoriteStates([mid], credential);
  if (typeof before[mid] !== 'boolean') {
    fail('failed', 'QQ 音乐未返回完整的红心状态，请稍后重试', true);
  }
  if (before[mid] === desired) return;
  await playlistWriteCgi(
    'music.musicasset.PlaylistDetailWrite',
    desired ? 'AddSonglist' : 'DelSonglist',
    { dirId: 201, v_songInfo: [{ songId, songType }] },
    credential,
  );
  // 写接口返回成功不等于已入库：以回读状态为准，避免假成功。
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(attempt === 1 ? 250 : 700);
    const after = await favoriteStates([mid], credential);
    if (after[mid] === desired) {
      store.remove('likedTracks');
      return;
    }
  }
  fail('failed', 'QQ 音乐尚未确认红心变更，请稍后刷新重试');
}

const COMMENT_PAGE = 20;
const COMMENT_CURSOR_TTL = 2 * 60 * 1000;
const commentCursors = new Map();

async function commentSongId(value) {
  const raw = resourceId(value);
  if (/^\d+$/.test(raw)) return numeric(raw);
  const song = await songDetail(raw);
  const songId = Number(song?.id);
  if (!Number.isSafeInteger(songId) || songId <= 0) fail('unavailable', 'QQ 音乐未返回歌曲的数字编号');
  return songId;
}

const qqAlbumNumericIdCache = new Map();

async function commentAlbumId(value) {
  const raw = resourceId(value);
  if (/^\d+$/.test(raw)) return numeric(raw);
  if (qqAlbumNumericIdCache.has(raw)) return qqAlbumNumericIdCache.get(raw);
  const detail = await cgi('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMId: raw });
  const meta = detail?.basicInfo || detail?.album || detail;
  const albumId = Number(meta?.albumID ?? meta?.albumId ?? meta?.id ?? meta?.album_id);
  if (!Number.isSafeInteger(albumId) || albumId <= 0) fail('unavailable', 'QQ 音乐未返回专辑的数字编号');
  if (qqAlbumNumericIdCache.size > 200) qqAlbumNumericIdCache.clear();
  qqAlbumNumericIdCache.set(raw, albumId);
  return albumId;
}

function encodeQQCommentCursor(pageNo, seqNo) {
  return `${pageNo}:${seqNo || ''}`;
}

function decodeQQCommentCursor(cursor, offset) {
  const raw = String(cursor || '').trim();
  const sep = raw.indexOf(':');
  if (sep > 0 && /^\d+$/.test(raw.slice(0, sep))) {
    return { page: Number(raw.slice(0, sep)), seqNo: raw.slice(sep + 1) };
  }
  return { page: Math.floor(offsetOf(offset) / COMMENT_PAGE), seqNo: raw };
}

function clearQQCommentCaches(bizType, bizId) {
  const prefix = `${bizType}:`;
  const suffix = `:${bizId}`;
  for (const key of [...commentCursors.keys()]) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) commentCursors.delete(key);
  }
}

// QQ 评论只认游标（上一页最后一条 SeqNo），单传 PageNum 会返回第一页。
// 这里用 page 缓存把宿主传入的 offset 兼容为逐页游标；cursor 为 "下一页页码:SeqNo"。
async function fetchQQComments(bizType, bizId, { sort = 'hot', offset = 0, cursor = '' } = {}) {
  const mode = sort === 'recommend' ? 'recommend' : sort === 'new' ? 'new' : 'hot';
  const decoded = decodeQQCommentCursor(cursor, offset);
  const page = Math.max(0, decoded.page);
  const credential = currentCredential();
  const fetchPageFor = async (modeToUse, pageNo, seqNo) => {
    if (modeToUse === 'recommend') {
      return cgi('music.globalComment.CommentRead', 'GetRecCommentList', {
        BizType: bizType, BizId: String(bizId), LastCommentSeqNo: seqNo,
        PageSize: COMMENT_PAGE, PageNum: pageNo, WithAirborne: 0, PicEnable: 1,
      }, { session: credential });
    }
    if (modeToUse === 'hot') {
      return cgi('music.globalComment.CommentRead', 'GetHotCommentList', {
        BizType: bizType, BizId: String(bizId), LastCommentSeqNo: seqNo,
        PageSize: COMMENT_PAGE, PageNum: pageNo, HotType: 1, WithAirborne: 0, PicEnable: 1,
      }, { session: credential });
    }
    return cgi('music.globalComment.CommentRead', 'GetNewCommentList', {
      PageSize: COMMENT_PAGE, PageNum: pageNo, HashTagID: '', BizType: bizType,
      PicEnable: 1, LastCommentSeqNo: seqNo, SelfSeeEnable: 1, BizId: String(bizId), AudioEnable: 1,
    }, { session: credential });
  };
  const fetchPage = async (pageNo, seqNo) => {
    if (mode !== 'recommend') return fetchPageFor(mode, pageNo, seqNo);
    try {
      return await fetchPageFor('recommend', pageNo, seqNo);
    } catch (e) {
      // 推荐接口不可用时回落现有热门接口，不中断评论加载；登录失效仍交给上层处理。
      if (e?.code === 'signIn') throw e;
      return fetchPageFor('hot', pageNo, seqNo);
    }
  };
  let seqNo = decoded.seqNo;
  const cacheKey = `${bizType}:${mode}:${bizId}`;
  let cache = commentCursors.get(cacheKey);
  if (!cache || page === 0 || Date.now() - cache.at > COMMENT_CURSOR_TTL) {
    cache = { cursors: new Map(), at: Date.now() };
    commentCursors.set(cacheKey, cache);
  }
  cache.at = Date.now();
  if (!seqNo && page > 0) {
    seqNo = cache.cursors.get(page);
    if (seqNo === undefined) {
      let p = 0;
      let walk = '';
      while (p < page) {
        const walked = await fetchPage(p, walk);
        const rows = model.list(walked?.CommentList?.Comments);
        const last = rows[rows.length - 1];
        walk = last ? String(last.SeqNo || last.CmId || '') : '';
        if (!walk) break;
        cache.cursors.set(p + 1, walk);
        p++;
      }
      seqNo = cache.cursors.get(page) ?? '';
    }
  }
  const data = await fetchPage(page, seqNo || '');
  const rows = model.list(data?.CommentList?.Comments);
  const last = rows[rows.length - 1];
  const nextSeq = last ? String(last.SeqNo || last.CmId || '') : '';
  if (nextSeq) cache.cursors.set(page + 1, nextSeq);
  const total = Math.max(0, Number(data?.TotalCmNum ?? data?.CommentList?.Total ?? 0) || 0);
  const hasMoreField = data?.CommentList?.HasMore;
  const more = rows.length > 0 && (hasMoreField !== undefined && hasMoreField !== null
    ? Number(hasMoreField) === 1
    : (total > 0 ? (page + 1) * COMMENT_PAGE < total : rows.length >= COMMENT_PAGE));
  return {
    comments: rows.map(model.comment).filter((item) => item.id),
    total,
    more,
    cursor: more && nextSeq ? encodeQQCommentCursor(page + 1, nextSeq) : '',
    sorts: ['recommend', 'hot', 'new'],
  };
}

async function fetchQQCommentReplies(bizType, bizId, { commentId, offset = 0, cursor = '', context = '' } = {}) {
  const rootId = String(commentId || '').trim();
  if (!rootId) return { comments: [], total: 0, more: false, cursor: '' };
  const decoded = decodeQQCommentCursor(cursor, offset);
  const page = Math.max(0, decoded.page);
  const fetchPage = async (pageNo, seqNo) => cgi('music.globalComment.CommentRead', 'GetReplyCommentList', {
    BizType: bizType,
    BizId: String(bizId),
    RootCmId: rootId,
    PageSize: COMMENT_PAGE,
    PageNum: pageNo,
    LastCommentSeqNo: seqNo || '',
  }, { session: currentCredential() });
  let seqNo = decoded.seqNo;
  const cacheKey = `${bizType}:reply:${bizId}:${rootId}`;
  let cache = commentCursors.get(cacheKey);
  if (!cache || page === 0 || Date.now() - cache.at > COMMENT_CURSOR_TTL) {
    cache = { cursors: new Map(), at: Date.now() };
    commentCursors.set(cacheKey, cache);
  }
  cache.at = Date.now();
  if (!seqNo && page > 0) {
    seqNo = cache.cursors.get(page);
    if (seqNo === undefined) {
      let p = 0;
      let walk = '';
      while (p < page) {
        const walked = await fetchPage(p, walk);
        const rows = model.list(walked?.CommentList?.Comments);
        const last = rows[rows.length - 1];
        walk = last ? String(last.SeqNo || last.CmId || '') : '';
        if (!walk) break;
        cache.cursors.set(p + 1, walk);
        p++;
      }
      seqNo = cache.cursors.get(page) ?? '';
    }
  }
  const data = await fetchPage(page, seqNo || '');
  const rows = model.list(data?.CommentList?.Comments);
  const last = rows[rows.length - 1];
  const nextSeq = last ? String(last.SeqNo || last.CmId || '') : '';
  if (nextSeq) cache.cursors.set(page + 1, nextSeq);
  const total = Math.max(0, Number(data?.TotalCmNum ?? data?.CommentList?.Total ?? 0) || 0) || rows.length;
  const hasMoreField = data?.CommentList?.HasMore;
  const more = rows.length > 0 && (hasMoreField !== undefined && hasMoreField !== null
    ? Number(hasMoreField) === 1
    : (total > 0 ? (page + 1) * COMMENT_PAGE < total : rows.length >= COMMENT_PAGE));
  return {
    comments: rows.map(model.comment).filter((item) => item.id),
    total,
    more,
    cursor: more && nextSeq ? encodeQQCommentCursor(page + 1, nextSeq) : '',
  };
}

export async function comments({ id: value, sort = 'hot', offset = 0, cursor = '' } = {}) {
  const songId = await commentSongId(value);
  return fetchQQComments(1, songId, { sort, offset, cursor });
}

export async function commentReplies({ id: value, commentId, offset = 0, cursor = '', context = '' } = {}) {
  const songId = await commentSongId(value);
  return fetchQQCommentReplies(1, songId, { commentId, offset, cursor, context });
}

export async function albumComments({ id: value, sort = 'hot', offset = 0, cursor = '' } = {}) {
  const albumId = await commentAlbumId(value);
  return fetchQQComments(2, albumId, { sort, offset, cursor });
}

export async function albumCommentReplies({ id: value, commentId, offset = 0, cursor = '', context = '' } = {}) {
  const albumId = await commentAlbumId(value);
  return fetchQQCommentReplies(2, albumId, { commentId, offset, cursor, context });
}

export async function trackStats({ id: value } = {}) {
  try {
    const songId = await commentSongId(value);
    const data = await cgi('music.globalComment.CommentRead', 'GetCommentCount', {
      request_list: [{ biz_type: 1, biz_id: String(songId) }],
    }).catch(() => null);
    const count = Number(data?.response_list?.[0]?.count || 0);
    return { likes: 0, comments: Math.max(0, Number.isFinite(count) ? count : 0) };
  } catch {
    return { likes: 0, comments: 0 };
  }
}

function normalizeQQSongText(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * QQ 官方接口没有可用的副歌时间戳（GetSongChorus/GetChorus 未开放），
 * file.try_begin/try_end 只是试听片段，不能当副歌。
 * 这里用歌名/歌手/时长到网易云搜索同一首歌：时长差必须 ≤2 秒，
 * 歌名需完全一致（或包含且歌手匹配），再取网易云 /api/song/chorus。
 * 匹配置信度不足或任何一步失败都返回 []，不报错、不给假数据。
 */
async function matchNeteaseChorus(song) {
  const title = model.clean(song?.name || song?.title);
  const qqTitle = normalizeQQSongText(title);
  const durationSec = Number(song?.interval);
  if (!title || !qqTitle || !Number.isFinite(durationSec) || durationSec <= 0) return [];
  const artistNames = model.list(song?.singer).map((x) => model.clean(x?.name || '')).filter(Boolean);
  const qqArtists = artistNames.map(normalizeQQSongText).filter(Boolean);
  const query = [title, artistNames.slice(0, 2).join(' ')].filter(Boolean).join(' ').trim();
  let result;
  try {
    result = await neteaseApi.search({ query, kind: 'tracks', offset: 0, deadline: Date.now() + 6000 });
  } catch {
    return [];
  }
  let best = null;
  let bestScore = -Infinity;
  for (const item of model.list(result?.tracks)) {
    const candTitle = normalizeQQSongText(item?.name);
    const candDurationSec = Number(item?.duration) > 0 ? Number(item.duration) / 1000 : 0;
    if (!candTitle || !candDurationSec) continue;
    const diff = Math.abs(candDurationSec - durationSec);
    if (diff > 2) continue;
    let score = 0;
    if (candTitle === qqTitle) score += 3;
    else if (candTitle.includes(qqTitle) || qqTitle.includes(candTitle)) score += 1;
    else continue;
    const candArtists = model.list(item?.artists).map((a) => normalizeQQSongText(a?.name)).filter(Boolean);
    const artistHit = qqArtists.some((q) => candArtists.some((a) => a === q || a.includes(q) || q.includes(a)));
    if (artistHit) score += 2;
    // 歌名完全一致（3 分）或包含且歌手匹配（3 分）才接受；仅歌名包含且歌手不明（1 分）放弃。
    if (score < 2) continue;
    const rank = score - diff * 0.1;
    if (rank > bestScore) {
      bestScore = rank;
      best = item;
    }
  }
  if (!best?.id) return [];
  const timestamps = await neteaseApi.chorus({ id: best.id }).catch(() => []);
  return Array.isArray(timestamps) ? timestamps : [];
}

export async function chorus({ id: value } = {}) {
  let song;
  try {
    song = await songDetail(value);
  } catch {
    return [];
  }
  if (!song) return [];
  try {
    return await matchNeteaseChorus(song);
  } catch {
    return [];
  }
}

export async function postComment({ id: value, text, replyTo } = {}) {
  requireAccount();
  const songId = await commentSongId(value);
  const content = String(text ?? '').trim();
  if (!content) fail('unavailable', '评论内容不能为空');
  const param = { Content: content, BizType: 1, BizId: String(songId), BizSubType: 2 };
  const target = String(replyTo ?? '').trim();
  if (target) param.RepliedCmId = target;
  let data;
  try {
    data = await cgi('music.globalComment.CommentWriteServer', 'AddComment', param, { session: currentCredential() });
  } catch (error) {
    if (Number(error?.businessCode) === 10009) {
      const url = error?.data?.VerifyUrl || error?.data?.data?.VerifyUrl || '';
      if (url) host.openURL(url);
      fail('failed', 'QQ 音乐要求完成安全验证后才能发表评论，请在打开的页面完成验证后重试');
    }
    throw error;
  }
  const subCode = Number(data?.SubCode ?? data?.subcode ?? 0);
  if (subCode !== 0) {
    if (subCode === 10009) {
      const url = data?.VerifyUrl || data?.data?.VerifyUrl || '';
      if (url) host.openURL(url);
      fail('failed', 'QQ 音乐要求完成安全验证后才能发表评论，请在打开的页面完成验证后重试');
    }
    fail('failed', t('QQ 音乐发表评论失败（{code}）：{message}', {
      code: subCode,
      message: String(data?.Msg || data?.msg || t('请稍后重试')).slice(0, 120),
    }));
  }
  const addedId = String(data?.AddedCmId || data?.id || '');
  if (!addedId) fail('failed', 'QQ 音乐未返回评论编号，请刷新后确认评论是否已发表');
  clearQQCommentCaches(1, songId);
  const account = accountStore.current('qq') || credGet('p:qq:account') || {};
  return model.comment({
    CmId: addedId,
    Content: content,
    Nick: data?.Nick || account.name,
    Avatar: data?.Avatar || account.imageUrl,
    EncryptUin: data?.EncryptUin,
    PubTime: Math.floor(Date.now() / 1000),
    PraiseNum: 0,
    IsPraised: 0,
  });
}

export async function likeComment({ commentId, on } = {}) {
  requireAccount();
  const cmtId = String(commentId ?? '').trim();
  if (!cmtId) fail('unavailable', '无效的评论编号');
  const liked = Boolean(on);
  const data = await cgi('music.globalComment.CommentWrite', 'PraiseComment', {
    new_: liked ? 1 : 0,
    CmId: cmtId,
    Type: liked ? 1 : 2,
    IMEI: '',
    Ext: '',
  }, { session: currentCredential() });
  const subCode = Number(data?.SubCode ?? data?.subcode ?? 0);
  if (subCode !== 0) {
    fail('failed', t('QQ 音乐评论点赞失败（{code}）：{message}', {
      code: subCode,
      message: String(data?.Msg || data?.msg || t('请稍后重试')).slice(0, 120),
    }));
  }
}

export async function deleteComment({ commentId } = {}) {
  requireAccount();
  const cmtId = String(commentId ?? '').trim();
  if (!cmtId) fail('unavailable', '无效的评论编号');
  const data = await cgi('music.globalComment.CommentWriteServer', 'DelComment', {
    CommentId: cmtId,
  }, { session: currentCredential() });
  const subCode = Number(data?.Subcode ?? data?.SubCode ?? data?.subcode ?? 0);
  if (subCode !== 0) {
    fail('failed', t('QQ 音乐删除评论失败（{code}）：{message}', {
      code: subCode,
      message: String(data?.Msg || data?.msg || t('请稍后重试')).slice(0, 120),
    }));
  }
}

async function fetchRadioTracks(limit = 20, maxBatches = 6) {
  const size = Math.max(1, Math.min(30, Math.floor(Number(limit) || 20)));
  const batches = Math.max(1, Math.min(8, Math.floor(Number(maxBatches) || 1)));
  const credential = currentCredential();
  if (!credential.musickey) fail('signIn', '请先登录QQ音乐');
  const tracks = [];
  const seen = new Set();
  let noGrowth = 0;
  let lastError = null;
  for (let batch = 0; batch < batches && tracks.length < size; batch++) {
    if (batch) await sleep(RADIO_BATCH_GAP);
    const before = tracks.length;
    let data;
    try {
      data = await radioCgi({
        id: RADIO_ID,
        num: RADIO_BATCH,
        from: 0,
        scene: 0,
        song_ids: [],
        ext: { bluetooth: '' },
        should_count_down: 1,
      }, credential);
    } catch (error) {
      lastError = error;
      if (tracks.length) break;
      throw error;
    }
    const rows = data?.tracks || data?.track || data?.track_list || data?.songlist ||
      data?.songList || data?.vec_song || data?.list || data?.data?.tracks ||
      data?.data?.track_list || data?.data?.songlist || data?.data?.list;
    for (const raw of model.list(rows)) {
      const track = model.track(raw);
      if (!track?.id || seen.has(track.id)) continue;
      seen.add(track.id);
      tracks.push(track);
      if (tracks.length >= size) return tracks;
    }
    noGrowth = tracks.length === before ? noGrowth + 1 : 0;
    if (noGrowth >= 2) break;
  }
  if (!tracks.length && lastError) throw lastError;
  return tracks;
}

export async function guessYouLike({ limit = 20 } = {}) {
  const tracks = await fetchRadioTracks(limit, 6);
  if (!tracks.length) fail('unavailable', '猜你喜欢暂时没有推荐歌曲，请稍后重试', true);
  return tracks;
}

export async function station({ id: value = '', seed = '' } = {}) {
  const kind = String(value || '').split(':').pop();
  if (kind !== 'guess' && kind !== 'fm') fail('unsupported', '不支持的操作');
  const tracks = await fetchRadioTracks(RADIO_BATCH, 1);
  if (!tracks.length) fail('unavailable', '猜你喜欢暂时没有推荐歌曲，请稍后重试', true);
  return { tracks, more: true };
}

async function fetchRecommended(from = 0, size = 24) {
  const data = await cgi('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: from, Size: size });
  return model.list(data.List || data.list).map(model.feedPlaylist).filter((item) => item?.id);
}

async function fetchNewSongs(type = 5) {
  const data = await cgi('newsong.NewSongServer', 'get_new_song_info', { type });
  return mapTracks(data.songlist || data.song_list);
}

async function fetchNewAlbums(area = 1, num = 20, start = 0) {
  const data = await cgi('newalbum.NewAlbumServer', 'get_new_album_info', { area, num, start });
  return mapAlbums(data.albums || data.album);
}

async function fetchRecent(limit = RECENT_MAX, credential = currentCredential()) {
  const data = await cgi('music.musicasset.PlayRecentlyRead', 'GetPlayRecentlyInfo', {
    requestCnt: 2500, type: 2, updateTime: 0, lastTime: 0,
  }, { session: credential });
  const innerCode = Number(data?.code ?? 0);
  if (innerCode && innerCode !== -300) {
    fail('failed', t('QQ音乐请求失败（{code}）：{message}', {
      code: innerCode,
      message: String(data?.msg || data?.message || t('请稍后重试')).slice(0, 120),
    }));
  }
  const rows = data?.data?.songList || data?.songList || data?.songlist || data?.data?.list || [];
  const result = [];
  const seen = new Set();
  for (const row of model.list(rows)) {
    const raw = row?.track || row?.songInfo || row;
    const track = model.track(raw || {});
    if (!track.id || seen.has(track.id)) continue;
    seen.add(track.id);
    result.push(track);
    if (result.length >= limit) break;
  }
  return result;
}

export async function recent() {
  requireAccount();
  return fetchRecent(RECENT_MAX, currentCredential());
}

const qqNumericIdCache = new Map();
let lastQQReport = { mid: '', at: 0 };
// QQ 播放上报：开始播放时记一次（PlayRecentlyWrite），与读侧 PlayRecentlyRead 同一份云端记录。
async function reportQQPlay(midValue) {
  try {
    // 当前账号已标记失效：后台播放上报直接跳过，避免每首歌重复请求/日志/提示；
    // 重新登录清除 invalid 后自动恢复。
    if (accountStore.current('qq')?.invalid) return;
    const credential = currentCredential();
    if (!credential?.musickey) return;
    const mid = String(midValue || '').trim();
    if (!mid) return;
    const now = Date.now();
    if (lastQQReport.mid === mid && now - lastQQReport.at < 60000) return;
    let numId = qqNumericIdCache.get(mid);
    if (!numId) {
      const song = await songDetail(mid).catch((e) => {
        if (e?.code === 'signIn') markQQSignInInvalid(e);
        console.warn('[qq] 播放上报查询歌曲 ID 失败：' + cleanErrorText(e));
        return null;
      });
      numId = Number(song?.id);
      if (!Number.isSafeInteger(numId) || numId <= 0) return;
      qqNumericIdCache.set(mid, numId);
    }
    lastQQReport = { mid, at: now };
    await cgi('music.musicasset.PlayRecentlyWrite', 'ReportPlayRecentlyInfo', { data: [{ id: String(numId), type: 2, lastTime: Math.floor(now / 1000), listenCnt: 1, auxillaryID: mid }] }, { session: credential });
  } catch (e) {
    if (e?.code === 'signIn') markQQSignInInvalid(e);
    console.warn('[qq] 播放上报失败：' + cleanErrorText(e));
  }
}

export async function nowPlaying({ track } = {}) {
  await reportQQPlay(track?.id);
}

export async function playEnded({ track } = {}) {
  await reportQQPlay(track?.id);
}

function firstText(...values) {
  for (const value of values) {
    const text = model.clean(value);
    if (text) return text;
  }
  return '';
}

export async function profile() {
  const saved = accountStore.current('qq');
  const credential = currentCredential();
  if (!saved || !credential?.musickey) fail('signIn', '请先登录QQ音乐');
  const user = { id: String(saved.id || credential.uin), name: saved.name || t('QQ音乐用户'), imageUrl: saved.imageUrl || '' };
  const euin = String(credential.encryptUin || credential.euin || '');
  const safe = (promise) => Promise.resolve(promise).then((value) => value || null).catch((e) => {
    if (e?.code === 'signIn') markQQSignInInvalid(e);
    console.warn('[qq] 个人资料分段读取失败：' + cleanErrorText(e));
    return null;
  });
  const [homepage, loginInfo, vip, power, gene, created, albums, recentTracks] = await Promise.all([
    euin ? safe(cgi('music.UnifiedHomepage.UnifiedHomepageSrv', 'GetHomepageHeader', { uin: euin, IsQueryTabDetail: 1 }, { session: credential, platform: 'android' })) : null,
    safe(cgi('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, { session: credential })),
    safe(cgi('VipLogin.VipLoginInter', 'vip_login_base', {}, { session: credential })),
    safe(cgi('music.soundPower.SoundPowerSvr', 'QueryLevelDetailPage', {}, { session: credential })),
    euin ? safe(cgi('music.recommend.UserProfileSettingSvr', 'GetProfileReport', { VisitAccount: euin }, { session: credential })) : null,
    safe(fetchCreatedPlaylists(credential)),
    euin ? safe(cgi('music.musicasset.AlbumFavRead', 'CgiGetAlbumFavInfo', { euin, offset: 0, size: 1 }, { session: credential })) : null,
    safe(fetchRecent(12, credential)),
  ]);

  const info = homepage?.Info || {};
  const baseInfo = info.BaseInfo || {};
  const playlists = model.list(created)
    .filter((item) => !specialDir(item.dirid ?? item.dirId))
    .map((item) => model.playlist(item, { mine: true }));

  const badges = [];
  const vipIdentity = vip?.identity || {};
  if (Number(vip?.svip || vipIdentity.HugeVip || vipIdentity.hugeVip || 0) > 0) badges.push(t('超级会员'));
  else if (Number(vipIdentity.vip || 0) > 0) badges.push(t('绿钻会员'));
  const powerName = model.clean(power?.powerInfo?.name || '');
  if (powerName) badges.push(powerName);

  const facts = [];
  const follow = Number(info.FollowNum?.Num);
  const fans = Number(info.FansNum?.Num);
  const friends = Number(info.FriendsNum?.Num);
  if (Number.isFinite(follow)) facts.push({ label: t('关注'), value: String(follow) });
  if (Number.isFinite(fans)) facts.push({ label: t('粉丝'), value: String(fans) });
  if (Number.isFinite(friends) && friends > 0) facts.push({ label: t('好友'), value: String(friends) });

  const stats = [];
  if (power) {
    const seconds = Math.max(0, Number(power.todayLT) || 0);
    stats.push({
      label: t('今日听歌'),
      value: seconds >= 60 ? Math.round(seconds / 60) : seconds,
      unit: seconds >= 60 ? t('分钟') : t('秒'),
    });
  }
  const albumCount = Number(albums?.total ?? (Array.isArray(albums?.v_list) ? albums.v_list.length : 0)) || 0;
  stats.push({ label: t('收藏专辑'), value: albumCount, link: 'albums' });
  stats.push({ label: t('我的歌单'), value: playlists.length, link: 'playlists' });

  const topArtists = model.list(gene?.Singers).map((entry) => {
    const base = entry?.Base || {};
    const name = model.clean(base.TypeTitle || base.KeyWord);
    if (!name) return null;
    return { artist: model.artist({ id: base.Id, name, pic: base.Pic }), plays: 0 };
  }).filter(Boolean).slice(0, 5);

  const recentList = model.list(recentTracks);
  const result = {
    name: firstText(baseInfo.Name, loginInfo?.info?.nick, user.name) || t('QQ音乐用户'),
    imageUrl: model.pickUrl(baseInfo.Avatar || gene?.UserInfoCard?.HeadUrl || user.imageUrl) || undefined,
    signature: firstText(loginInfo?.info?.intro, gene?.UserInfoCard?.Signature) || undefined,
    badges,
    facts,
    stats,
    playlists,
  };
  if (topArtists.length) result.topArtists = topArtists;
  if (recentList.length) {
    result.topTracks = {
      title: t('最近播放'),
      tracks: recentList.slice(0, 12).map((track) => ({ ...track, plays: 0 })),
    };
  }
  return result;
}

async function homeChartCard(item) {
  const base = topPlaylist(item);
  if (!base) return null;
  try {
    const detail = await fetchTopDetail(numeric(String(item?.topId ?? item?.id ?? "")), 3);
    return detail.tracks.length ? { ...base, tracks: detail.tracks.slice(0, 3) } : base;
  } catch (e) {
    if (e?.code === 'signIn') markQQSignInInvalid(e);
    return base;
  }
}

export async function home() {
  const chartsRequest = quiet(fetchTopGroups().then((groups) => {
    const items = groups.flatMap((group) => model.list(group.toplist)).filter((item) => item?.topId || item?.id).slice(0, 4);
    return Promise.all(items.map(homeChartCard));
  }), 'home charts');
  const [recentTracks, likedPage, recommended, fresh, charts, daily] = await Promise.all([
    signedIn() ? quiet(recent(), 'home recent') : null,
    signedIn() ? quiet(liked({ offset: 0 }), 'home liked') : null,
    quiet(fetchRecommended(0, 24), 'home recommended playlists'),
    quiet(fetchNewSongs(5), 'home new songs'),
    chartsRequest,
    signedIn() ? quiet(fetchDaily30(), 'home daily 30') : null,
  ]);
  const sections = [];
  const modes = [];
  if (daily?.tracks?.length) {
    modes.push({
      title: daily.title,
      subtitle: t('根据你的喜好每日更新'),
      imageUrl: daily.coverUrl,
      playlist: daily.playlistId,
      tracks: daily.tracks.slice(0, 3),
    });
  }
  if (signedIn()) {
    modes.push({
      title: t('猜你喜欢'),
      subtitle: t('按你的口味连续推荐'),
      station: 'qq:guess',
    });
  }
  const likedTracks = likedPage?.tracks?.slice(0, 3) || [];
  if (likedTracks.length) {
    modes.push({
      title: t('我喜欢的音乐'),
      subtitle: t('从你收藏的歌曲继续'),
      tracks: likedTracks,
    });
  }
  if (recentTracks?.length) {
    modes.push({
      title: t('最近播放'),
      subtitle: t('继续上次听到的地方'),
      imageUrl: recentTracks[0]?.album?.imageUrl || undefined,
      tracks: recentTracks.slice(0, 12),
    });
  }
  if (modes.length) sections.push({ style: 'modes', modes });
  const chartCards = (charts || []).filter(Boolean);
  if (chartCards.length) sections.push({ title: t('排行榜'), style: 'charts', playlists: chartCards });
  if (fresh?.length) sections.push({ title: t('新歌速递'), style: 'songs', tracks: fresh.slice(0, 36) });
  if (recommended?.length) sections.push({ title: t('推荐歌单'), style: 'shelf', playlists: recommended });
  if (!sections.length) fail('unavailable', 'QQ 音乐暂时没有返回内容，请稍后重试', true);
  return { title: t('QQ音乐'), sections };
}

const CATEGORY_TABS = [
  ['', '推荐歌单'],
  ['charts', '排行榜'],
  ['new-albums', '新碟上架'],
  ['cat:165:0', '国语'],
  ['cat:167:0', '英语'],
  ['cat:168:0', '韩语'],
  ['cat:166:0', '粤语'],
  ['cat:169:0', '日语'],
  ['cat:6:0', '流行'],
  ['cat:11:0', '摇滚'],
  ['cat:28:0', '民谣'],
  ['cat:9:0', '电子'],
  ['cat:15:0', '轻音乐'],
  ['cat:39:0', 'ACG'],
];

function tabsFor(page) {
  const category = /^cat:([^:]+)/.exec(page);
  const selected = page.startsWith('top:') ? 'charts'
    : page.startsWith('guess') ? 'guess'
    : page === 'daily' || page.startsWith('daily:') ? 'daily'
    : category ? `cat:${category[1]}:0` : page;
  return CATEGORY_TABS.map(([target, label]) => ({
    title: t(label), page: target, selected: target === selected,
  }));
}

async function fetchTopGroups() {
  const data = await cgi('music.musicToplist.Toplist', 'GetAll', {});
  return model.list(data.group || data.groups);
}

async function fetchTopDetail(topId, num = 100) {
  const data = await cgi('music.musicToplist.Toplist', 'GetDetail', {
    topId, offset: 0, num, withTags: true,
  });
  const info = data.data || data.info || {};
  return {
    info,
    tracks: mapTracks(data.songInfoList || data.song || data.songList || data.songs),
  };
}

function topPlaylist(item) {
  const topId = String(item?.topId ?? item?.id ?? '');
  if (!topId) return null;
  return {
    id: 'top:' + topId,
    name: model.clean(item.title || item.name) || t('排行榜'),
    imageUrl: model.pickUrl(
      item.mbFrontPicUrl || item.frontPicUrl || item.headPicUrl || item.mbHeadPicUrl ||
      item.mbFrontLogoUrl || item.mbHeadLogoUrl
    ),
    description: model.clean(item.titleDetail || item.intro) || undefined,
    trackCount: Number(item.totalNum || 0) || undefined,
    mine: false, saved: false, fixed: false,
  };
}

function topPagePlaylist(id, info, tracks) {
  return {
    id,
    name: model.clean(info.title || info.name) || t('排行榜'),
    imageUrl: model.pickUrl(
      info.mbFrontPicUrl || info.frontPicUrl || info.headPicUrl || info.mbHeadPicUrl ||
      info.mbFrontLogoUrl || info.mbHeadLogoUrl
    ),
    description: model.clean(info.intro || info.titleDetail) || undefined,
    trackCount: tracks.length,
    mine: false, saved: false, fixed: false,
    tracks,
  };
}

function categoryPlaylist(item) {
  return model.playlist({
    ...item,
    creator: item.creator || { name: item.creator?.name },
  }, { mine: false, saved: false });
}

async function fetchCategory(categoryId, pageNo) {
  const size = 60;
  const sin = pageNo * size;
  const data = await webGet('/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg', {
    categoryId: String(categoryId), sortId: '5', tagId: '0',
    sin: String(sin), ein: String(sin + size - 1), rnd: String(Math.random()),
  });
  return model.list(data?.list).map(categoryPlaylist).filter((item) => item.id);
}

export async function browse({ page = '' } = {}) {
  const current = String(page ?? '');
  if (current === 'daily') {
    const daily = await fetchDaily30();
    return {
      title: daily.title,
      subtitle: daily.description,
      tabs: tabsFor('daily'),
      sections: [{ style: 'songs', tracks: daily.tracks }],
    };
  }
  if (current === 'guess' || current.startsWith('guess:')) {
    const tracks = await guessYouLike({ limit: 20 });
    if (!tracks.length) fail('unavailable', '猜你喜欢暂时没有推荐歌曲，请稍后重试');
    return {
      title: t('猜你喜欢'),
      tabs: tabsFor('guess'),
      sections: [
        { style: 'songs', tracks },
        { links: [{ title: t('换一批'), page: 'guess:' + Date.now() }] },
      ],
    };
  }
  if (current === '') {
    const lists = await fetchRecommended(0, 36);
    if (!lists.length) fail('unavailable', 'QQ 音乐暂时没有返回推荐歌单，请稍后重试');
    return {
      title: t('发现'),
      tabs: tabsFor(''),
      sections: [{ title: t('推荐歌单'), style: 'grid', playlists: lists }],
    };
  }
  if (current === 'new-songs') {
    const tracks = await fetchNewSongs(5);
    return {
      title: t('新歌速递'),
      tabs: tabsFor(current),
      sections: [{ style: 'songs', tracks: tracks.slice(0, 36) }],
    };
  }
  if (current === 'new-albums') {
    const albums = await fetchNewAlbums(1, 50, 0);
    return {
      title: t('新碟上架'),
      tabs: tabsFor(current),
      sections: [{ style: 'grid', albums }],
    };
  }
  if (current === 'charts') {
    const groups = await fetchTopGroups();
    const sections = groups.map((group) => ({
      title: model.clean(group.groupName),
      style: 'grid',
      playlists: model.list(group.toplist).map(topPlaylist).filter((item) => item?.id),
    })).filter((section) => section.playlists.length);
    if (!sections.length) fail('unavailable', 'QQ 音乐暂时没有返回排行榜，请稍后重试');
    return { title: t('排行榜'), tabs: tabsFor(current), sections };
  }
  if (current.startsWith('top:')) {
    const detail = await fetchTopDetail(numeric(current.slice(4)));
    if (!detail.tracks.length) fail('unavailable', '这个排行榜暂时没有歌曲');
    return {
      title: model.clean(detail.info.title) || t('排行榜'),
      tabs: tabsFor('charts'),
      sections: [{ style: 'songs', tracks: detail.tracks }],
    };
  }
  if (current.startsWith('cat:')) {
    const match = /^cat:([^:]+)(?::(\d+))?$/.exec(current);
    if (!match) fail('unsupported', '不支持这个发现页面');
    const lists = await fetchCategory(match[1], Number(match[2] || 0));
    if (!lists.length) fail('unavailable', '这个分类下暂时没有歌单');
    return {
      title: t('分类歌单'),
      tabs: tabsFor(current),
      sections: [{ style: 'grid', playlists: lists }],
    };
  }
  fail('unsupported', '不支持这个发现页面');
}

async function songDetail(id, options = {}) {
  id = resourceId(id);
  const existing = model.songCache.get(id);
  if (existing?.file?.media_mid) return existing;
  const j = await cgi('music.pf_song_detail_svr', 'get_song_detail_yqq', /^\d+$/.test(id) ? { song_id: numeric(id) } : { song_mid: id }, { timeoutMs: remainingMs(options.deadline) });
  const song = j.track_info;
  if (!song) fail('unavailable', '歌曲暂不可用');
  model.track(song);
  return song;
}

const QQ_PROBE_TIMEOUT_MS = 2500;

function parseFlacInfo(bytes) {
  if (bytes.length < 42) return null;
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) return null;
  let offset = 4;
  while (offset + 4 <= bytes.length) {
    const header = bytes[offset];
    const type = header & 0x7f;
    const last = Boolean(header & 0x80);
    const length = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    if (type === 0 && length >= 34 && offset + 34 <= bytes.length) {
      const sampleRate = (bytes[offset + 10] << 12) | (bytes[offset + 11] << 4) | (bytes[offset + 12] >> 4);
      const channels = ((bytes[offset + 12] >> 1) & 0x07) + 1;
      const bitsPerSample = (((bytes[offset + 12] & 0x01) << 4) | (bytes[offset + 13] >> 4)) + 1;
      const totalSamples = (bytes[offset + 13] & 0x0f) * 0x100000000 +
        bytes[offset + 14] * 0x1000000 + (bytes[offset + 15] << 16) + (bytes[offset + 16] << 8) + bytes[offset + 17];
      return {
        sampleRate,
        channels,
        bitsPerSample,
        duration: sampleRate ? totalSamples / sampleRate : 0,
      };
    }
    offset += length;
    if (last) break;
  }
  return null;
}

async function verifyQQAudio(url, deadline) {
  const remaining = remainingMs(deadline);
  const timeout = remaining == null ? QQ_PROBE_TIMEOUT_MS : Math.max(300, Math.min(QQ_PROBE_TIMEOUT_MS, remaining));
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-2047' },
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status !== 200 && response.status !== 206) return { ok: false, status: response.status };
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    if (type.includes('json') || type.includes('html')) return { ok: false, status: response.status };
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length) return { ok: false, status: response.status };
    for (let i = 0; i < Math.min(bytes.length, 32); i++) {
      const byte = bytes[i];
      if ([0x20, 0x09, 0x0a, 0x0d].includes(byte)) continue;
      if (byte === 0x7b || byte === 0x3c) return { ok: false, status: response.status };
      break;
    }
    return { ok: true, status: response.status, info: parseFlacInfo(bytes) };
  } catch (e) {
    return { ok: false, error: e?.name || 'fetch' };
  }
}

const QQ_FORMATS = [
  { code: 'AI00', ext: '.flac', quality: 'lossless', level: 'master', bitRate: 9216000 },
  { code: 'RS01', ext: '.flac', quality: 'lossless', level: 'hires', bitRate: 4608000 },
  { code: 'Q000', ext: '.flac', quality: 'lossless', level: 'atmos2', bitRate: 920000 },
  { code: 'F000', ext: '.flac', quality: 'lossless', level: 'lossless', bitRate: 1411200 },
  { code: 'M800', ext: '.mp3', quality: 'high', level: 'high', bitRate: 320000 },
  { code: 'M500', ext: '.mp3', quality: 'standard', level: 'standard', bitRate: 128000 },
];

const QQ_MODE_FORMATS = {
  auto_best: ['master', 'hires', 'atmos2', 'lossless', 'high', 'standard'],
  master: ['master'],
  hires: ['master', 'hires'],
  lossless: ['master', 'hires', 'lossless'],
  high: ['high'],
  standard: ['standard'],
};

export async function stream({ id, quality = 'high', deadline, credential: suppliedCredential }) {
  const mode = qualityOf('qq');
  const wanted = QQ_MODE_FORMATS[mode] || QQ_MODE_FORMATS.auto_best;
  if (remainingMs(deadline) === 0) fail('failed', 'QQ音乐取址超时，请稍后重试', true);
  const song = await songDetail(id, { deadline });
  const mid = resourceId(song.mid || id), media = song.file?.media_mid;
  const tail = media ? resourceId(media) : mid + mid;
  const credential = suppliedCredential?.musickey ? suppliedCredential : currentCredential();
  if (remainingMs(deadline) === 0) fail('failed', 'QQ音乐取址超时，请稍后重试', true);
  let unsupportedAddress = false;
  for (const format of QQ_FORMATS) {
    if (!wanted.includes(format.level)) continue;
    const isMaster = format.level === 'master';
    const mappedPath = isMaster || format.level === 'atmos2';
    if (remainingMs(deadline) === 0) fail('failed', 'QQ音乐取址超时，请稍后重试', true);
    const filename = format.code + tail + format.ext;
    const data = await cgi('music.vkey.GetVkey', 'UrlGetVkey', {
      filename: [filename], guid: guid(), songmid: [mid], songtype: [song.type || 0],
      uin: credential.uin || '0', loginflag: credential.musickey ? 1 : 0, platform: '20', ctx: 0,
    }, { session: credential, timeoutMs: remainingMs(deadline) });
    const items = model.list(data.midurlinfo);
    const item = items.find((entry) => entry?.filename === filename) || items[0] || {};
    if (!item.purl || Number(item.result || 0) !== 0 || item.isTry || item.is_try || item.trial || /(?:^|\/)RS02|(?:^|[?&])(?:fromtag=preview|trial=1)/i.test(item.purl)) continue;
    unsupportedAddress = true;
    const bases = model.list(data.sip).filter((x) => /^https?:\/\//.test(x));
    if (!bases.length) bases.push('https://isure.stream.qqmusic.qq.com/');
    for (const base of bases) {
      let url;
      try { url = new URL(item.purl, base.replace(/^http:/, 'https:')); } catch (_) { continue; }
      // aqqmusic 是官方返回的独立 CDN 名称，并非 qqmusic.tc.qq.com 的子域名。
      const official = url.hostname === 'aqqmusic.tc.qq.com' || url.hostname.endsWith('.qqmusic.qq.com') || url.hostname.endsWith('.qqmusic.tc.qq.com');
      if (url.protocol !== 'https:' || !official || url.username || url.password || (url.port && url.port !== '443')) continue;
      if (!mappedPath && url.pathname.split('/').pop() !== filename) continue;
      if (detectTrialUrl(url.href)) continue;
      const probe = await verifyQQAudio(url.href, deadline);
      if (!probe.ok) {
        console.warn('[qq] 跳过不可用音质 ' + format.level + '：' + (probe.status || probe.error || '不可访问'));
        if (probe.status === 404 || probe.status === 410) break;
        continue;
      }
      if (mappedPath) {
        const expected = Number(song.interval) || 0;
        if (!probe.info) {
          console.warn('[qq] 跳过无法识别的 ' + format.level + ' 音频：' + url.pathname);
          continue;
        }
        if (expected > 10 && Math.abs(probe.info.duration - expected) > Math.max(3, expected * 0.03)) {
          console.warn('[qq] 跳过时长不符的 ' + format.level + ' 音频：' + probe.info.duration.toFixed(1) + 's / 期望 ' + expected + 's');
          continue;
        }
      }
      return {
        url: url.href,
        type: format.ext.slice(1),
        quality: format.quality,
        bitRate: format.bitRate,
        level: format.level,
      };
    }
  }
  if (unsupportedAddress) fail('failed', 'QQ音乐返回了暂不支持的音频地址，请更新插件或稍后重试');
  fail('unavailable', credential.musickey ? '此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲' : '此歌曲需要登录或相应会员权限，请先扫码登录QQ音乐');
}

/** 回落取址需要歌名、歌手和时长；失败返回 null，由调用方决定是否放弃 */
export async function detail(value, options = {}) {
  try {
    const song = await songDetail(value, options);
    const names = model.list(song.singer).map((x) => x.name).filter(Boolean);
    return {
      title: model.clean(song.name || song.title),
      artist: names.join(' / '),
      duration: Math.round((song.interval || 0)),
    };
  } catch (e) {
    if (e?.code === 'signIn') markQQSignInInvalid(e);
    return null;
  }
}

export async function lyrics({ id }) {
  id = resourceId(id);
  const data = await cgi('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { ...(/^\d+$/.test(id) ? { songId: numeric(id) } : { songMid: id }), crypt: 1, lrc_t: 0, qrc: 0, qrc_t: 0, trans: 1, trans_t: 0, roma: 0, type: 1 });
  return { lrc: lyricText(data.lyric), translation: lyricText(data.trans) };
}

export async function similar({ id: value } = {}) {
  const raw = resourceId(value);
  const seed = await songDetail(raw);
  const seedMid = String(seed?.mid || raw);
  const songId = Number(seed?.id);
  if (!Number.isSafeInteger(songId) || songId <= 0) {
    fail('unavailable', 'QQ 音乐未返回歌曲的数字编号');
  }
  const options = signedIn()
    ? { session: currentCredential(), platform: 'android' }
    : {};
  const data = await cgi('music.recommend.TrackRelationServer', 'GetSimilarSongs', {
    songid: songId,
  }, options);
  const rawTracks = [];
  for (const item of model.list(data?.vecSong)) {
    const track = item?.track || item;
    if (track && typeof track === 'object') rawTracks.push(track);
  }
  for (const group of model.list(data?.vecSongNew)) {
    for (const item of model.list(group?.songs)) {
      const track = item?.track || item;
      if (track && typeof track === 'object') rawTracks.push(track);
    }
  }
  const tracks = [];
  const seen = new Set([seedMid]);
  for (const item of rawTracks) {
    const track = model.track(item);
    if (!track?.id || seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
    if (tracks.length >= 20) break;
  }
  return tracks;
}

export function trackMenu({ track } = {}) {
  if (!track?.id) return [];
  return [{ id: 'open-qqmusic', title: t('在 QQ 音乐网页打开') }];
}
export function menuAction({ id, track }) {
  if (id !== 'open-qqmusic') fail('unsupported', '未知菜单操作');
  host.openURL(`https://y.qq.com/n/ryqq/songDetail/${encodeURIComponent(resourceId(track.id))}`);
  return {};
}
