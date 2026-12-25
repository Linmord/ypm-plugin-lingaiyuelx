import { api, report, fail, id, hasSession, requireAccount, resetSession, verify, applyActiveNeteaseSession, ensureNeteaseMigrated } from "./client.js";
import { scoped, qualityOf } from '../../shared/storage.js';
const store = scoped('netease');
import * as model from "./models.js";
import { t } from "./i18n.js";
import { detectTrialUrl, normalizeCoreQuality, qualityModeBand, qualityRank } from "../../shared/audio-probe.js";
import { remainingMs } from "../../shared/deadline.js";
import { cleanErrorText } from "../../shared/error-text.js";
import { credGet, credSet } from "../../shared/credential-store.js";
import * as accounts from "../../shared/accounts.js";
import { createPodcasts, PODCASTS_PAGE, isPodcastPage, isPodcastPlaylist, isPodcastTrack } from "./podcasts.js";

const PAGE = 50;
// 歌单一次最多载入多少首：与 QQ 一致，超限只载入前 10000 首并标 truncated，禁拖拽排序防乱序。
const NETEASE_PLAYLIST_MAX = 10000;
const PLAYLIST_DETAIL_BUDGET_MS = 22000;
const ORDER_TOO_LONG_KEY = '这个歌单共 {count} 首，超过一万首暂不支持拖拽排序以免打乱顺序';
const orderTooLong = (count) => t(ORDER_TOO_LONG_KEY, { count: Number(count) || NETEASE_PLAYLIST_MAX });
// 评论一页 20 条，和宿主评论页滚动加载的节奏一致。
const COMMENT_PAGE = 20;
const DAILY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
const currentId = () => credGet('p:netease:account')?.id || "";
let loginSequence = 0;
// YesPlayMusic 3.2.0 按 images 选尺寸（≤256 用 small、≤512 用 medium、更大用 large）。
function sizedImages(url) {
  const value = String(url || "").trim();
  if (!value) return undefined;
  const at = (px) => `${value}${value.includes("?") ? "&" : "?"}param=${px}y${px}`;
  return { small: at(256), medium: at(512), large: at(1024) };
}
function withImages(artist) {
  const images = sizedImages(artist?.imageUrl);
  return images ? { ...artist, images } : artist;
}
function invalidateCache(...paths) {
  try {
    const fn = typeof host !== "undefined" && host.cache && host.cache.invalidate;
    if (typeof fn !== "function") return;
    if (!paths.length) fn();
    else fn(paths.length === 1 ? paths[0] : paths);
  } catch (_) { /* 老宿主没有缓存失效接口时忽略 */ }
}
const podcasts = createPodcasts({
  api,
  trackOf: model.track,
  playlistOf: model.playlist,
  t,
  openURL: (url) => host.openURL(url),
  sessionRevision: () => credGet('p:netease:sessionEpoch') || 0,
});

// 心动模式：接口只认「我喜欢的音乐」歌单作为上下文，seed 是接着哪首放。
const HEARTBEAT = "heartbeat";
// 「我喜欢的音乐」顺序与收藏时间来自歌单的 trackIds[].at，like/get 只给 id、没有顺序。
const LIKED_TTL = 30000;
const LIKED_PAGE_TTL = 5000;
const sessionKey = (userId) => `${userId}:${credGet('p:netease:sessionEpoch') || 0}`;
const attachAdded = (track, added) => (track && added ? { ...track, added } : track);
const isLikedPlaylist = (x, userId) => Boolean(userId) && String(x?.creator?.userId ?? x?.userId ?? "") === userId && Number(x?.specialType) === 5;
let likedPlaylistCache = null;
let likedCache = null;
// 「我喜欢的音乐」缓存失效代次：like()/歌单增删曲目清缓存时递增，
// 让在途的 likedSnapshot/likedIds 回来后识别过期结果，不再写回缓存。
let likedRevision = 0;
// 打开歌单时记下远端曲目顺序，拖拽排序前据此校验顺序是否被别处改动。
// 键带 sessionKey，切号后不会把上一个账号的顺序拿来比对。
const playlistOrders = new Map();
// 同一歌单的拖拽串行队列（键为 orderKey），防止并发拖拽基于同一旧顺序互相覆盖。
const moveQueues = new Map();

export async function account() {
  applyActiveNeteaseSession();
  if (!hasSession()) return null;
  try {
    const user = await verify();
    try {
      const cur = accounts.current('netease');
      if (cur && (cur.invalid || cur.invalidAt)) accounts.upsert('netease', { ...cur, invalid: false, invalidAt: 0 }, { keepActive: true });
    } catch (_) { /* 失效标记清理失败不影响返回 */ }
    return user;
  } catch (e) {
    // 网络错误保留会话，只有确实过期时才清掉。
    if (e.code !== "signIn") throw e;
    try {
      const cur = accounts.current('netease');
      if (cur) accounts.upsert('netease', { ...cur, invalid: true, invalidAt: Date.now() }, { keepActive: true });
    } catch (_) { /* 失效标记失败不影响退出 */ }
    resetSession();
    return null;
  }
}

export async function signIn() {
  // 生成新二维码时保留原会话；用户取消或网络失败不会登出已有账号。
  const original = credGet('p:netease:cookies');
  const originalAccount = credGet('p:netease:account');
  const epoch = credGet('p:netease:sessionEpoch') || 0;
  const sequence = ++loginSequence;
  const deadline = Date.now() + 8 * 60 * 1000;
  let succeeded = false;
  function current() {
    if (sequence !== loginSequence || (credGet('p:netease:sessionEpoch') || 0) !== epoch) {
      fail("signIn", "扫码登录已取消，请重新点击登录");
    }
    if (Date.now() >= deadline) fail("signIn", "扫码登录超时，请重新点击登录");
  }
  // 取新码或检查状态的短暂网络失败不能直接结束整个登录流程。
  async function request(path, data, options, qr = "") {
    for (let retry = 0; ; retry++) {
      current();
      try {
        const result = await api(path, data, options);
        current();
        return result;
      } catch (e) {
        current();
        if (!e.retryable || retry >= 2) throw e;
        host.signInPrompt({ qr, text: t("网络暂时不稳定，正在重试…") });
        await sleep(1500 * (retry + 1));
      }
    }
  }
  try {
    // 不限制只能刷新三次；在宿主十分钟时限前主动结束。
    while (Date.now() < deadline) {
      current();
      host.signInPrompt({ text: t("正在获取新的登录二维码…") });
      const keyResult = await request("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
      const key = keyResult.unikey;
      if (!key) fail("failed", "网易云未返回登录二维码，请稍后重试");
      const qr = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
      const created = Date.now();
      host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
      // 即使服务端一直返回等待状态，也提前轮换，避免展示已失效的旧码。
      // 次数限制还可应对系统时间被用户向后调整的情况。
      for (let poll = 0; poll < 60 && Date.now() - created < 120000; poll++) {
        await sleep(1800);
        current();
        if (Date.now() - created >= 120000) break;
        const { result, cookies } = await request("/api/login/qrcode/client/login", { key, type: 3 }, {
          cookies: {}, raw: true, persist: false, withCookies: true,
        }, qr);
        switch (Number(result.code)) {
          case 800:
            host.signInPrompt({ text: t("二维码已过期，正在刷新…") });
            poll = 60;
            break;
          case 801:
            host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
            break;
          case 802:
            host.signInPrompt({ qr, text: t("已扫码，请在手机上确认登录") });
            break;
          case 803: {
            const result = await verify(cookies, current);
            current();
            succeeded = true;
            try {
              const hadActive = !!accounts.current('netease');
              accounts.upsert('netease', {
                id: String(result.id),
                name: result.name,
                imageUrl: result.imageUrl || '',
                credential: { cookies: credGet('p:netease:cookies') || cookies, account: result },
              }, { keepActive: true });
              if (!hadActive) accounts.setActive('netease', String(result.id));
            } catch (_) { /* 入表失败不影响本次登录会话 */ }
            return result;
          }
          default:
            fail("failed", "网易云暂时无法完成扫码登录，请先在官方客户端完成安全验证后重试");
        }
      }
    }
    fail("signIn", "扫码登录超时，请重新点击登录");
  } finally {
    // 重新点登录后，旧调用的结果不能清掉新调用的二维码或覆盖其会话。
    if (sequence === loginSequence) host.signInPrompt();
    if (!succeeded && sequence === loginSequence && (credGet('p:netease:sessionEpoch') || 0) === epoch) {
      credSet('p:netease:cookies', original ?? null);
      credSet('p:netease:account', originalAccount ?? null);
    }
  }
}

export function cancelSignIn() {
  loginSequence++;
}

export function signOut() {
  // 仅退出本插件，避免使用户官方客户端的登录失效。
  loginSequence++;
  accounts.setActive('netease', '');
  resetSession();
}

export function accounts_() {
  ensureNeteaseMigrated();
  return accounts.publicView('netease');
}

export function switchAccount(id) {
  ensureNeteaseMigrated();
  const found = accounts.list('netease').find((a) => a.id === String(id));
  if (!found) fail('unavailable', '找不到这个账号');
  accounts.setActive('netease', found.id);
  applyActiveNeteaseSession();
  return accounts.publicView('netease');
}

/** 另一平台歌曲跨到网易云取址前，确保使用网易云当前账号，但不改变界面当前平台。 */
export function preparePlayback() {
  applyActiveNeteaseSession();
  return hasSession();
}

export function removeAccount(id) {
  ensureNeteaseMigrated();
  accounts.remove('netease', String(id));
  if (accounts.current('netease')) applyActiveNeteaseSession();
  else resetSession();
  return accounts.publicView('netease');
}

/** 逐个检查账号登录态（控制台「检查登录状态」用）；只有确实过期才标记失效，网络错误不动标记 */
export async function verifyAccounts() {
  ensureNeteaseMigrated();
  for (const saved of accounts.list('netease')) {
    const cookies = saved.credential?.cookies || {};
    if (!cookies.MUSIC_U) {
      accounts.upsert('netease', { ...saved, invalid: true, invalidAt: Date.now() }, { keepActive: true });
      continue;
    }
    try {
      const user = await verify(cookies);
      accounts.upsert('netease', { ...saved, name: user.name || saved.name, imageUrl: user.imageUrl || saved.imageUrl || '', invalid: false, invalidAt: 0 }, { keepActive: true });
    } catch (e) {
      if (e && e.code === 'signIn') {
        accounts.upsert('netease', { ...saved, invalid: true, invalidAt: Date.now() }, { keepActive: true });
      } else {
        console.warn('[netease] 检查账号「' + (saved.name || saved.id) + '」登录态失败：' + cleanErrorText(e));
      }
    }
  }
  // verify() 会把最后一个账号的 cookies 写进会话槽，检查完恢复当前账号会话
  if (accounts.current('netease')) applyActiveNeteaseSession();
  else resetSession();
  return accounts.publicView('netease');
}

/** 个人主页：等级、关注/粉丝、累计听歌、我的歌单与本周最常听。 */
export async function profile() {
  const user = requireAccount();
  const uid = id(user.id);
  const [detail, week, albums, ownLists] = await Promise.all([
    api(`/api/v1/user/detail/${uid}`),
    api("/api/v1/play/record", { uid, type: 1 }).catch((e) => {
      console.warn('[netease] 读取听歌排行失败：' + cleanErrorText(e));
      return null;
    }),
    api("/api/album/sublist", { limit: 1, offset: 0, total: true }).catch((e) => {
      console.warn('[netease] 读取收藏专辑概览失败：' + cleanErrorText(e));
      return null;
    }),
    playlists().catch((e) => {
      console.warn('[netease] 读取个人歌单失败：' + cleanErrorText(e));
      return [];
    }),
  ]);
  const p = detail.profile || {};
  const weekData = week?.weekData || [];
  const topTracks = [];
  const byArtist = new Map();
  for (const item of weekData) {
    const plays = Number(item.playCount) || 0;
    const song = item.song;
    if (!song?.id) continue;
    if (topTracks.length < 20) topTracks.push({ ...model.track(song), plays });
    for (const a of song.ar || []) {
      if (!a?.name) continue;
      const key = String(a.id || a.name);
      const current = byArtist.get(key) || { artist: model.artist(a), plays: 0 };
      current.plays += plays;
      byArtist.set(key, current);
    }
  }
  const topArtists = [...byArtist.values()].sort((a, b) => b.plays - a.plays).slice(0, 5);
  const mine = (Array.isArray(ownLists) ? ownLists : []).filter((x) => x.mine);
  const badges = [];
  if (detail.level) badges.push(`Lv.${detail.level}`);
  if (Number(p.vipType) > 0) badges.push(t("黑胶 VIP"));
  const facts = [
    { label: t("关注"), value: String(p.follows ?? 0) },
    { label: t("粉丝"), value: String(p.followeds ?? 0) },
  ];
  if (p.createTime) {
    const year = new Date(Number(p.createTime) + 8 * 3600 * 1000).getUTCFullYear();
    if (year) facts.push({ label: t("加入"), value: String(year) });
  }
  return {
    name: p.nickname || user.name,
    imageUrl: p.avatarUrl ? String(p.avatarUrl).replace(/^http:/, "https:") : undefined,
    signature: p.signature || undefined,
    badges,
    facts,
    stats: [
      { label: t("累计听歌"), value: Number(detail.listenSongs) || 0, unit: t("首"), link: "songs" },
      { label: t("收藏专辑"), value: Number(albums?.count) || 0, link: "albums" },
      { label: t("我的歌单"), value: mine.length, link: "playlists" },
    ],
    topArtists: topArtists.length ? topArtists : undefined,
    topTracks: topTracks.length ? { title: t("本周最常听"), tracks: topTracks } : undefined,
    playlists: mine,
  };
}

export async function search({ query = "", kind = "tracks", offset = 0, deadline }) {
  if (!query.trim()) return { [kind]: [], more: false };
  const types = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
  const names = { tracks: "songs", albums: "albums", artists: "artists", playlists: "playlists" };
  const counts = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };
  const mappers = { tracks: model.track, albums: model.album, artists: model.artist, playlists: (x) => model.playlist(x, currentId()) };
  if (!types[kind]) fail("unsupported", "不支持这种搜索类型");
  const start = offsetOf(offset);
  const j = await api("/api/cloudsearch/pc", { s: query.trim(), type: types[kind], limit: PAGE, offset: start, total: true }, { timeoutMs: remainingMs(deadline) });
  const r = j.result || {};
  const items = r[names[kind]] || [];
  // 不把 Array.map 的序号误传成 track 的 privilege 参数。
  const mapped = items.map((x) => mappers[kind](x));
  const total = r[counts[kind]];
  return { [kind]: mapped, more: typeof total === "number" ? start + items.length < total : Boolean(r.hasMore), ...(typeof total === "number" ? { total } : {}) };
}

export async function suggest({ query = "" }) {
  if (!query.trim()) return [];
  const j = await api("/api/search/suggest/web", { s: query.trim() });
  return [...new Set([
    ...(j.result?.songs || []).map((x) => x.name),
    ...(j.result?.artists || []).map((x) => x.name),
    ...(j.result?.albums || []).map((x) => x.name),
  ].filter(Boolean))].slice(0, 10);
}

export async function hotSearches() {
  const r = await api("/api/hotsearchlist/get");
  return (r.data || []).filter((x) => x.searchWord)
    .map((x) => (x.content ? { word: x.searchWord, hint: x.content } : x.searchWord));
}

async function details(ids) {
  if (!ids.length) return [];
  const result = [];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500).map(id);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
    const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
    const songs = new Map((j.songs || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    for (const value of batch) {
      result.push(songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  }
  return result;
}

/**
 * 歌单详情分批并发拉取（并发 4 批、软预算 22 秒）：按输入顺序返回与 ids 等长的数组。
 * 单批失败或未及发起的批次留 { id, name: t("歌曲暂不可用"), unavailable: true } 兜底，
 * 并在预算耗尽时标 incomplete，由 playlist() 标 truncated 防止半量拖拽。
 */
async function playlistDetails(ids, map = model.playlistTrack) {
  if (!ids.length) return { tracks: [], incomplete: false };
  const batches = [];
  for (let i = 0; i < ids.length; i += 500) batches.push(ids.slice(i, i + 500).map(id));
  const results = new Array(batches.length);
  const started = Date.now();
  let next = 0;
  let incomplete = false;
  const worker = async () => {
    while (true) {
      if (Date.now() - started > PLAYLIST_DETAIL_BUDGET_MS) { incomplete = true; break; }
      const index = next++;
      if (index >= batches.length) break;
      const batch = batches[index];
      let j;
      try {
        j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
      } catch (e) {
        if (e?.code === "signIn") throw e;
        incomplete = true;
        results[index] = batch.map((value) => ({ id: value, name: t("歌曲暂不可用"), unavailable: true }));
        continue;
      }
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      const songs = new Map((j.songs || []).map((x) => [String(x.id), map(x, privileges.get(String(x.id)))]));
      results[index] = batch.map((value) => songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, batches.length) }, worker));
  const tracks = [];
  for (let i = 0; i < batches.length; i++) {
    const part = results[i] || batches[i].map((value) => ({ id: value, name: t("歌曲暂不可用"), unavailable: true }));
    if (!results[i]) incomplete = true;
    tracks.push(...part);
  }
  return { tracks, incomplete };
}

export async function album({ id: value }) {
  const albumId = id(value);
  const key = sessionKey(currentId());
  const catalog = api(`/api/v1/album/${albumId}`);
  // 收藏状态是账号数据，不在曲库详情中。旁路读取失败不能挡住曲目加载。
  const status = hasSession()
    ? api("/api/album/detail/dynamic", { id: albumId }, { timeoutMs: 2500, persist: false }).catch(() => null)
    : null;
  const [j, dynamic] = await Promise.all([catalog, status]);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const album = model.album(j.album);
  if (hasSession() && sessionKey(currentId()) === key && typeof dynamic?.isSub === "boolean") {
    album.saved = dynamic.isSub;
  }
  return {
    album,
    tracks: (j.songs || []).map((x) => ({ ...model.track(x, privileges.get(String(x.id))), album })),
  };
}

const ALBUM_PAGE = 100;
const ALBUM_MAX = 500;
const ALBUM_MAX_PAGES = 10;

/**
 * 歌手专辑列表：每页 100 张，最多取 500 张（5 页）。
 * 接口报错时保留已拿到的页；空页、重复页或缺少 more 时及时停止，避免死循环与多余请求。
 */
export async function artist({ id: value }) {
  const artistId = id(value);
  const albumsAt = (offset) => api(`/api/artist/albums/${artistId}`, { limit: ALBUM_PAGE, offset, total: true }, { timeoutMs: 8000 }).catch((e) => {
    console.warn('[netease] 读取歌手专辑失败：' + cleanErrorText(e));
    return null;
  });
  const [j, first, similarArtists] = await Promise.all([
    api(`/api/v1/artist/${artistId}`),
    albumsAt(0),
    api("/api/discovery/simiArtist", { artistid: artistId }, { timeoutMs: 5000 }).catch((e) => {
      console.warn('[netease] 读取相似歌手失败：' + cleanErrorText(e));
      return {};
    }),
  ]);
  const albums = [];
  const seen = new Set();
  const pushAlbums = (items) => {
    let added = 0;
    for (const x of Array.isArray(items) ? items : []) {
      if (albums.length >= ALBUM_MAX) break;
      if (!x || !x.id || seen.has(String(x.id))) continue;
      seen.add(String(x.id));
      albums.push(model.album(x));
      added++;
    }
    return added;
  };
  const firstItems = Array.isArray(first?.hotAlbums) ? first.hotAlbums : [];
  pushAlbums(firstItems);
  const hasMore = (page, offset, count) => {
    if (page?.more != null) return Boolean(page.more);
    const total = Number(page?.total);
    if (Number.isFinite(total) && total > 0) return offset + count < total;
    return count >= ALBUM_PAGE;
  };
  let more = Boolean(first) && albums.length > 0 && hasMore(first, 0, firstItems.length);
  let offset = firstItems.length;
  for (let pageNo = 1; more && albums.length < ALBUM_MAX && pageNo < ALBUM_MAX_PAGES; pageNo++) {
    const next = await albumsAt(offset);
    if (!next) break;
    const items = Array.isArray(next.hotAlbums) ? next.hotAlbums : [];
    if (!items.length) break;
    const added = pushAlbums(items);
    if (albums.length >= ALBUM_MAX || added === 0) break;
    more = hasMore(next, offset, items.length);
    // 不足页（接口按版权过滤掉部分条目）时按实际返回数推进 offset，避免跳过后续专辑。
    offset += items.length;
  }
  return {
    artist: withImages(model.artist(j.artist)),
    tracks: (j.hotSongs || []).map((x) => model.track(x)),
    albums,
    related: (similarArtists.artists || []).map(model.artist),
  };
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  requireAccount();
  const start = offsetOf(offset);
  const size = Math.max(1, Math.min(100, Number(limit) || 50));
  const j = await api("/api/artist/sublist", { limit: size, offset: start, total: true });
  const artists = (j.data || []).map((x) => withImages(model.artist(x)));
  const total = Number(j.count) || 0;
  const more = j.hasMore == null
    ? (total ? start + artists.length < total : artists.length === size)
    : Boolean(j.hasMore);
  return { artists, more };
}

export async function followArtist({ id: value, on }) {
  requireAccount();
  const artistId = id(value);
  await api(`/api/artist/${on ? "sub" : "unsub"}`, { artistId, artistIds: `[${artistId}]` });
  invalidateCache("library/artists", `artist/${artistId}`);
}

async function dailyTracks() {
  const j = await api("/api/v3/discovery/recommend/songs", {});
  return (j.data?.dailySongs || []).map((x) => model.track(x));
}

export async function playlist({ id: value }) {
  if (isPodcastPlaylist(value)) return podcasts.playlist({ id: value });
  // 右键「歌曲信息」打开的伪歌单：一个页面装一首歌与可展开的文字信息。
  if (typeof value === "string" && value.startsWith(INFO_PREFIX)) {
    const info = await songInfo(value.slice(INFO_PREFIX.length));
    return {
      id: value,
      name: info.song.name || t("歌曲信息"),
      description: info.lines.join("\n"),
      owner: (info.song.ar || []).map((a) => a.name).filter(Boolean).join(" / "),
      imageUrl: info.track?.album?.imageUrl || "",
      trackCount: 1,
      mine: false,
      saved: false,
      fixed: true,
      tracks: info.track ? [info.track] : [],
    };
  }
  // 日推是插件内的只读列表，不是网易云歌单，不能传给普通歌单接口。
  if (typeof value === "string" && DAILY_PLAYLIST.test(value)) {
    requireAccount();
    const tracks = await dailyTracks();
    return {
      id: value, name: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"),
      imageUrl: tracks.find((track) => track.album?.imageUrl)?.album.imageUrl || "",
      fixed: true, mine: false, trackCount: tracks.length, tracks,
    };
  }
  const key = sessionKey(currentId());
  const playlistId = id(value);
  const j = await api("/api/v6/playlist/detail", { id: playlistId, n: 1000, s: 0 });
  if (!j.playlist) fail("unavailable", "歌单不存在，或没有访问权限");
  const p = j.playlist;
  const entries = (p.trackIds || []).map((x) => ({ id: String(x.id), added: model.timestamp(x.at) }));
  const ids = entries.map((x) => x.id);
  const truncatedByLimit = ids.length > NETEASE_PLAYLIST_MAX;
  // 与 QQ 一致：超 1 万首只载入前 10000 首，trackCount 保留真实总数，标 truncated 禁拖拽。
  const cappedEntries = truncatedByLimit ? entries.slice(0, NETEASE_PLAYLIST_MAX) : entries;
  const cappedIds = cappedEntries.map((x) => x.id);
  // 只给完整歌单记录可拖拽基线；截断歌单在 movePlaylistTrack 里直接拒绝，绝不放行部分重排。
  if (!truncatedByLimit && sessionKey(currentId()) === key) playlistOrders.set(`${key}:${playlistId}`, ids);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const known = new Map((p.tracks || []).map((x) => [String(x.id), model.playlistTrack(x, privileges.get(String(x.id)))]));
  // 只拉前 10000 首里缺失的详情，绝不请求被截断部分的 ID。
  const missing = cappedIds.filter((x) => !known.has(x));
  const { tracks: fetched, incomplete } = await playlistDetails(missing);
  for (const item of fetched) known.set(item.id, item);
  const added = new Map(cappedEntries.map((x) => [x.id, x.added]));
  const tracks = cappedIds.length ? cappedIds.map((x) => attachAdded(known.get(x), added.get(x))) : [...known.values()];
  return {
    ...model.playlist(p, currentId()),
    tracks,
    trackCount: p.trackCount ?? entries.length,
    truncated: truncatedByLimit || incomplete,
  };
}

export async function savePlaylist({ id: value, on }) {
  if (isPodcastPlaylist(value) || isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const playlistId = id(value);
  await api(`/api/playlist/${on ? "subscribe" : "unsubscribe"}`, { id: playlistId });
  invalidateCache("library/playlists", `playlist/${playlistId}`);
}

export async function createPlaylist({ name } = {}) {
  const user = requireAccount();
  const title = String(name || "").trim();
  if (!title) fail("unavailable", "歌单名称不能为空");
  const r = await api("/api/playlist/create", { name: title, privacy: 0, type: "NORMAL" });
  if (!r.playlist) fail("unavailable", r.message || "歌单没建成");
  invalidateCache("library/playlists", "profile");
  return { ...model.playlist(r.playlist, user.id), mine: true, saved: false, fixed: false };
}

export async function renamePlaylist({ id: value, name }) {
  if (isPodcastPlaylist(value) || isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const title = String(name || "").trim();
  if (!title) fail("unavailable", "歌单名称不能为空");
  const playlistId = id(value);
  await api("/api/playlist/update/name", { id: playlistId, name: title });
  invalidateCache("library/playlists", `playlist/${playlistId}`);
}

export async function deletePlaylist({ id: value }) {
  if (isPodcastPlaylist(value) || isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const playlistId = id(value);
  await api("/api/playlist/remove", { ids: `[${playlistId}]` });
  invalidateCache("library/playlists", "profile", `playlist/${playlistId}`);
}

async function manipulatePlaylist(op, value, trackIds) {
  if (isPodcastPlaylist(value) || isPodcastTrack(value) || (Array.isArray(trackIds) && trackIds.some(isPodcastTrack))) {
    fail("unsupported", "播客暂不支持此操作");
  }
  const user = requireAccount();
  const playlistId = id(value);
  const key = sessionKey(user.id);
  const sameSession = () => sessionKey(currentId()) === key;
  const orderKey = `${key}:${playlistId}`;
  const ids = [...new Set((Array.isArray(trackIds) ? trackIds : []).map((x) => id(x)))];
  if (!ids.length) return;
  // 与拖拽排序共用同一 orderKey 队列，避免增删与 move 交错覆盖远端曲目表。
  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail("signIn", "网易云账号已切换，请重新操作");
    await api("/api/playlist/manipulate/tracks", {
      op, pid: playlistId, trackIds: JSON.stringify(ids), imme: "true",
    });
    // 远端写请求已带旧账号身份发出、无法撤回；切号时停止写缓存并报 signIn，
    // 避免误删新账号 B 的喜欢列表/歌单缓存。
    if (!sameSession()) fail("signIn", "网易云账号已切换，请重新操作");
    // 红心歌单也可能被增删，清掉喜欢缓存让宿主下次刷新拿到最新顺序。
    likedRevision++;
    store.remove("likedIds");
    store.remove("likedAt");
    likedCache = null;
    // 增删改变了远端曲目顺序/集合，按当前会话的 orderKey 失效顺序基线，
    // 队列中后续的 move 会重新拉 detail 并以实时顺序为准，不会误判「顺序已变化」。
    playlistOrders.delete(orderKey);
    invalidateCache(`playlist/${playlistId}`, "library/playlists");
  });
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

/** YesPlayMusic 3.2.0 歌单曲目拖拽排序：to 是移除 from 后的最终位置。 */
export async function movePlaylistTrack({ id: value, from, to } = {}) {
  if (isPodcastPlaylist(value) || isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  const user = requireAccount();
  const playlistId = id(value);
  const key = sessionKey(user.id);
  const sameSession = () => sessionKey(currentId()) === key;
  const orderKey = `${key}:${playlistId}`;
  // 整数/非负基本校验与恒等短路放在入队前，省一次无效排队和 detail 请求。
  if (![from, to].every((pos) => Number.isInteger(pos) && pos >= 0)) {
    fail("failed", "歌单曲目位置无效");
  }
  if (from === to) return;
  // 按 orderKey 串行化；进入队列后再取最新顺序基线，两次连续拖拽按前一次写回的顺序计算。
  return serializeMove(orderKey, async () => {
    if (!sameSession()) fail("signIn", "网易云账号已切换，请重新打开歌单后再排序");
    const expected = playlistOrders.get(orderKey);
    const r = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 8 });
    if (!sameSession()) fail("signIn", "网易云账号已切换，请重新打开歌单后再排序");
    const p = r.playlist;
    if (!p) fail("unavailable", "找不到这个歌单");
    const info = model.playlist(p, user.id);
    if (!info.mine || info.fixed) fail("unsupported", "这个歌单不支持排序");
    const ids = (p.trackIds || []).map((x) => String(x.id));
    // 超 1 万首的歌单展示时被截断，禁止只提交部分曲目重排远端顺序。
    if (ids.length > NETEASE_PLAYLIST_MAX) fail("unsupported", orderTooLong(p.trackCount ?? ids.length));
    // 远端顺序与打开歌单时（或队列中前一次拖拽后）不一致（别的客户端改过），拒绝覆盖。
    if (expected && (ids.length !== expected.length || ids.some((itemId, idx) => itemId !== expected[idx]))) {
      playlistOrders.delete(orderKey);
      invalidateCache(`playlist/${playlistId}`);
      fail("failed", "歌单顺序已变化，请重新打开后再排序");
    }
    if (![from, to].every((pos) => Number.isInteger(pos) && pos >= 0 && pos < ids.length)) {
      fail("failed", "歌单曲目位置无效");
    }
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    await api("/api/playlist/manipulate/tracks", { pid: playlistId, trackIds: JSON.stringify(ids), op: "update" });
    // 远端写请求已带旧账号身份发出、无法撤回；此时若已切号则抛错并停止写缓存，
    // 避免把上一账号的排序结果报成新账号成功。
    if (!sameSession()) fail("signIn", "网易云账号已切换，请重新打开歌单后再排序");
    playlistOrders.delete(orderKey);
    // 超上限只淘汰最旧的基线（Map 保持插入序），不连带清掉其它歌单刚更新的基线。
    if (playlistOrders.size >= 100) {
      const oldest = playlistOrders.keys().next().value;
      playlistOrders.delete(oldest);
    }
    playlistOrders.set(orderKey, ids);
    invalidateCache(`playlist/${playlistId}`, "library/playlists");
  });
}

export async function addToPlaylist({ id: value, trackIds = [] } = {}) {
  return manipulatePlaylist("add", value, trackIds);
}

export async function removeFromPlaylist({ id: value, trackIds = [] } = {}) {
  return manipulatePlaylist("del", value, trackIds);
}

export async function playlists() {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const result = [];
  // API 最多 1000 条一页；按 more 取完，不能静默丢失后面的歌单。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    for (const item of items) {
      const mapped = model.playlist(item, user.id);
      if (mapped.fixed && mapped.id && sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: mapped.id };
        store.set("likedListId", mapped.id);
      }
      result.push(mapped);
    }
    if (!j.more || !items.length) return result;
  }
  fail("unsupported", "账号歌单数量超过插件当前支持范围");
}

/** 「我喜欢的音乐」歌单编号；带缓存，换账号或换会话时失效 */
async function likedPlaylistId(user) {
  const key = sessionKey(user.id);
  if (likedPlaylistCache?.key === key) return likedPlaylistCache.id;
  const stored = store.get("likedListId");
  if (stored) {
    if (sessionKey(currentId()) === key) likedPlaylistCache = { key, id: String(stored) };
    return String(stored);
  }
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    const found = items.find((x) => isLikedPlaylist(x, user.id));
    if (found?.id != null) {
      const value = String(found.id);
      if (sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: value };
        store.set("likedListId", value);
      }
      return value;
    }
    if (!j.more || !items.length) return "";
  }
  return "";
}

/**
 * 「我喜欢的音乐」快照：entries 是带收藏时间的编号顺序，known 是已拿到的曲目详情。
 * 找不到红心歌单或详情缺曲目编号时，回退到喜欢编号列表接口。
 */
async function likedSnapshot(refresh) {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const revision = likedRevision;
  const ttl = refresh ? LIKED_TTL : LIKED_PAGE_TTL;
  if (likedCache?.key === key && Date.now() - likedCache.fetchedAt < ttl) return likedCache;
  let entries = null;
  let known = new Map();
  const playlistId = await likedPlaylistId(user);
  if (playlistId) {
    // n=0 只取 trackIds 和收藏时间，歌曲详情按当前页再补。
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 });
    const pl = j.playlist;
    if (pl) {
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      known = new Map((pl.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
      if (Array.isArray(pl.trackIds) && pl.trackIds.length) {
        // 最新收藏在前；没有时间戳的条目排在最后，并保持接口原有顺序。
        entries = pl.trackIds
          .map((x) => ({ id: String(x.id), at: Number(x.at) || 0, added: model.timestamp(x.at) }))
          .sort((a, b) => b.at - a.at)
          .map(({ id: trackId, added }) => ({ id: trackId, added }));
      } else if (!Number(pl.trackCount) && Array.isArray(pl.trackIds)) {
        entries = [];
      } else if (known.size) {
        entries = [...known.keys()].map((trackId) => ({ id: trackId, added: "" }));
      }
    }
  }
  if (!entries) {
    entries = (await likedIds()).map((trackId) => ({ id: trackId, added: "" }));
    known = new Map();
  }
  const snapshot = { key, fetchedAt: Date.now(), entries, known };
  // 会话已切或 like()/歌单改动使缓存失效时，过期快照只返回给本次发起者，
  // 不写内存缓存也不写持久缓存，宿主下次请求会重新拉取。
  if (sessionKey(currentId()) === key && revision === likedRevision) {
    likedCache = snapshot;
    // likedIds 的短缓存跟着排序结果走，isLiked 不用重新打接口。
    store.set("likedIds", entries.map((x) => x.id));
    store.set("likedAt", Date.now());
  }
  return snapshot;
}

async function likedIds() {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const revision = likedRevision;
  const cached = store.get("likedIds");
  if (Array.isArray(cached) && Date.now() - (store.get("likedAt") || 0) < LIKED_TTL) return cached;
  const j = await api("/api/song/like/get", { uid: user.id });
  const ids = (j.ids || []).map(String);
  if (sessionKey(currentId()) === key && revision === likedRevision) {
    store.set("likedIds", ids);
    store.set("likedAt", Date.now());
  }
  return ids;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const snapshot = await likedSnapshot(start === 0);
  const slice = snapshot.entries.slice(start, start + PAGE);
  const missing = [...new Set(slice.map((x) => x.id).filter((x) => !snapshot.known.has(x)))];
  for (const track of await details(missing)) snapshot.known.set(track.id, track);
  return {
    tracks: slice.map(({ id: trackId, added }) => attachAdded(snapshot.known.get(trackId), added)),
    more: start + PAGE < snapshot.entries.length,
  };
}

export async function isLiked({ ids = [] }) {
  if (!hasSession()) return Object.fromEntries(ids.map((x) => [x, false]));
  const set = new Set(await likedIds());
  return Object.fromEntries(ids.map((x) => [x, set.has(String(x))]));
}

export async function like({ id: value, on }) {
  if (isPodcastTrack(value) || isPodcastPlaylist(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const key = sessionKey(currentId());
  await api("/api/radio/like", { alg: "itembased", trackId: id(value), like: Boolean(on), time: "3" });
  // 递增代次，使在途的 likedSnapshot 结果失效，不会写回旧快照。
  likedRevision++;
  // 仅在会话未变时清喜欢缓存，避免切号后误删新账号 B 刚建立的缓存。
  if (sessionKey(currentId()) === key) {
    store.remove("likedIds");
    store.remove("likedAt");
    likedCache = null;
  }
  invalidateCache("library/tracks", "library");
}

export async function savedAlbums({ offset = 0 }) {
  requireAccount();
  const j = await api("/api/album/sublist", { limit: PAGE, offset: offsetOf(offset), total: true });
  const albums = (j.data || []).map((x) => ({ ...model.album(x), saved: true }));
  // 音乐库的原始数据读取路径要求数组；返回空数组时结束分页。
  // 分页信号挂在数组属性上：宿主按数组读，内部按 .more 翻页。
  const total = Number(j.total || 0);
  albums.more = albums.length > 0 && (total > 0 ? offsetOf(offset) + albums.length < total : albums.length === PAGE);
  return albums;
}

export async function saveAlbum({ id: value, on }) {
  requireAccount();
  const albumId = id(value);
  await api(`/api/album/${on ? "sub" : "unsub"}`, { id: albumId });
  invalidateCache("library/albums", "library", `album/${albumId}`);
}

export async function recent() {
  requireAccount();
  const j = await api("/api/play-record/song/list", { limit: 50 });
  return (j.data?.list || []).filter((x) => x.data?.id).map((x) => model.track(x.data));
}

/** 心动模式的起点：优先接着最近播放，其次用第一首收藏 */
async function heartbeatSeed() {
  try {
    const [played] = await recent();
    if (played?.id) return String(played.id);
  } catch (e) {
    if (e.code === "signIn") throw e;
  }
  const [liked] = await likedIds();
  if (liked) return String(liked);
  fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
}

export async function station({ id: value = "", seed = "" }) {
  const kind = String(value || "").split(":")[0];
  if (kind === "fm") {
    requireAccount();
    const r = await api("/api/v1/radio/get");
    return { tracks: (r.data || []).map((x) => model.track(x)).filter(Boolean), more: true };
  }
  if (kind !== HEARTBEAT) fail("unsupported", "不支持这个电台");
  const user = requireAccount();
  const explicit = Boolean(seed);
  const start = seed ? id(seed) : await heartbeatSeed();
  const playlistId = await likedPlaylistId(user);
  if (!playlistId) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
  const j = await api("/api/playmode/intelligence/list", {
    songId: start, type: "fromPlayOne", playlistId, startMusicId: start, count: 100,
  });
  const seen = new Set([start]);
  const tracks = [];
  // seed 放队首：宿主换队列时看到队首正是正在播放的歌，会接着播完它而不是重新加载；
  // 续批时 seed 是队列最后一首，宿主追加时按 key 去重。
  if (explicit) {
    try {
      const [lead] = await details([start]);
      if (lead && !lead.unavailable) tracks.push(lead);
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
  }
  for (const item of j.data || []) {
    const song = item?.songInfo;
    if (!song?.id || seen.has(String(song.id))) continue;
    seen.add(String(song.id));
    tracks.push(model.track(song, song.privilege));
  }
  if (!tracks.length) fail("unavailable", "心动模式暂时没有可推荐的歌曲");
  return { tracks, more: true };
}

export async function dislike({ id: value } = {}) {
  requireAccount();
  await api("/api/radio/trash/add", { songId: id(value), alg: "RT", time: 25 });
}

export async function home() {
  // 记下进入首页时的会话（账号 + sessionEpoch）；请求在途时切号，旧会话的结果全部丢弃。
  const entryUserId = currentId();
  const key = sessionKey(entryUserId);
  const sameSession = () => sessionKey(currentId()) === key;
  const [j, chartList, fresh] = await Promise.all([
    api("/api/personalized/playlist", { limit: 24, total: true, n: 1000 }),
    api("/api/toplist").catch((e) => {
      console.warn('[netease] 读取榜单列表失败：' + cleanErrorText(e));
      return null;
    }),
    api("/api/personalized/newsong", { type: "recommend", limit: 12, areaId: 0 }).catch((e) => {
      console.warn('[netease] 读取推荐新歌失败：' + cleanErrorText(e));
      return null;
    }),
  ]);
  const chartRequest = Promise.all((chartList?.list || [])
    .filter((x) => x?.id)
    .slice(0, 4)
    .map((item) => chartWithTracks({
      id: String(item.id),
      name: item.name || t("未命名歌单"),
      imageUrl: coverUrl(item.coverImgUrl || item.coverUrl),
      description: item.updateFrequency || "",
      trackCount: item.trackCount ?? item.playCount ?? 0,
    }))).catch((e) => {
      console.warn('[netease] 读取榜单歌曲失败：' + cleanErrorText(e));
      return [];
    });
  const sections = [];
  if (sameSession() && hasSession()) {
    // 宿主把 modes 画成首页大卡/小行。心动模式放第一个，后面跟我喜欢的音乐和最近播放。
    const modes = [{ title: t("心动模式"), subtitle: t("接着当前歌曲继续推荐"), station: HEARTBEAT }];
    const account = credGet('p:netease:account');
    if (account?.id) {
      try {
        const listId = await likedPlaylistId(account);
        // 拿到歌单编号后复查会话：A 的 listId 不能拿去给 B 取封面。
        if (listId && sameSession()) {
          // 宿主大卡（_CoversHero）优先用 tracks 的封面：
          // 传前几首收藏的歌，封面跟着收藏变化，比静态歌单封面鲜活；
        // playlist 也要传——点卡片进歌单页，播放按钮播整个歌单。
          let cover = "";
          let sample = [];
          try {
            const d = await api("/api/v6/playlist/detail", { id: listId, n: 3 });
            // 封面/曲目返回后再次复查，切号则整行丢弃。
            if (sameSession()) {
              const pl = d.playlist || {};
              sample = (pl.tracks || []).slice(0, 3);
              cover = sample[0]?.al?.picUrl || pl.coverImgUrl || "";
            }
          } catch (_) { /* 拿不到就只传 playlist id */ }
          if (sameSession()) {
            modes.push({
              title: t("我喜欢的音乐"),
              subtitle: t("从你收藏的歌曲继续"),
              playlist: listId,
              ...(sample.length ? { tracks: sample.map(model.track) } : {}),
              ...(cover ? { imageUrl: cover } : {}),
            });
          }
        }
      } catch (_) { /* 取不到就不放这一项 */ }
    }
    try {
      const tracks = (await recent()).slice(0, 50);
      if (sameSession() && tracks.length) modes.push({ title: t("最近播放"), subtitle: t("接着上次的收听"), tracks });
    } catch (_) { /* 取不到就不放这一项 */ }
    if (sameSession()) {
      modes.push({ title: t("私人 FM"), subtitle: t("根据你的口味一直放下去"), station: "fm" });
      sections.push({ style: "modes", modes });
      sections.push({ title: t("每日推荐"), links: [{ title: t("每日推荐歌曲"), page: "daily", subtitle: t("根据你的听歌喜好更新") }] });
    }
  }
  // 先等榜单详情全部返回，再复查会话并同步构建三块，避免 await 期间切号混入旧会话内容。
  const top = (await chartRequest).filter((x) => x.tracks?.length);
  if (sameSession()) {
    if (top.length) sections.push({ title: t("排行榜"), style: "charts", playlists: top });
    const newTracks = (fresh?.result || [])
      .map((item) => item?.song || item)
      .filter((song) => song?.id != null)
      .slice(0, 12)
      .map((song) => model.track(song));
    if (newTracks.length) sections.push({ title: t("新歌速递"), style: "songs", tracks: newTracks });
    sections.push({ title: t("推荐歌单"), style: "shelf", playlists: (j.result || []).map((x) => model.playlist(x, entryUserId)) });
  }
  sections.push({ title: t("发现音乐"), links: [{ title: t("排行榜"), page: "charts" }, { title: t("新碟上架"), page: "new-albums" }, { title: t("热门歌单"), page: "playlists:全部:0" }] });
  return { title: t("网易云音乐"), sections };
}

function coverUrl(url, size = 512) {
  const value = String(url || "").replace(/^http:\/\//, "https://").split("?")[0];
  return /\.music\.126\.net\//.test(value) ? `${value}?param=${size}y${size}` : value;
}

function discoverTabs(selected = "") {
  return [
    [t("推荐歌单"), ""],
    [t("播客"), PODCASTS_PAGE],
    [t("新碟上架"), "new-albums"],
    [t("排行榜"), "charts"],
    [t("我的云盘"), "cloud"],
  ].map(([title, page]) => ({ title, page, selected: page === selected }));
}

async function chartWithTracks(playlist, limit = 3) {
  try {
    const j = await api("/api/v6/playlist/detail", { id: id(playlist.id), n: limit, s: 0 }, { timeoutMs: 8000 });
    const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
    const tracks = (j.playlist?.tracks || [])
      .slice(0, limit)
      .map((x) => model.track(x, privileges.get(String(x.id))));
    return tracks.length ? { ...playlist, tracks } : playlist;
  } catch (_) {
    return playlist;
  }
}

async function chartsPage() {
  const j = await api("/api/toplist/detail/v2");
  const sections = [];
  for (const group of j.data || []) {
    const list = (group.list || []).filter((item) => item.id && item.targetType === "PLAYLIST");
    if (!list.length) continue;
    if (group.displayType === "TOP_3") {
      const playlists = await Promise.all(list.map((item) => chartWithTracks({
        id: String(item.id),
        name: item.name || t("未命名歌单"),
        imageUrl: coverUrl(item.coverUrl),
        description: item.updateFrequency || "",
        trackCount: item.playCount ?? 0,
      })));
      sections.push({
        title: group.name,
        style: "charts",
        playlists,
      });
    } else {
      sections.push({
        title: group.name,
        style: "grid",
        playlists: list.map((item) => ({
          id: String(item.id),
          name: item.name,
          imageUrl: coverUrl(item.coverUrl || item.firstCoverUrl),
          subtitle: item.updateFrequency || "",
        })),
      });
    }
  }
  return { title: t("排行榜"), sections, tabs: discoverTabs("charts") };
}

export async function browse({ page = "" }) {
  if (isPodcastPage(page)) {
    return {
      title: t("播客"),
      ...(await podcasts.browse({ page })),
      tabs: discoverTabs(PODCASTS_PAGE),
    };
  }
  if (page === "cloud" || page.startsWith("cloud:")) {
    requireAccount();
    const rawOffset = page === "cloud" ? "0" : page.slice(6);
    if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) fail("unsupported", "不支持这个发现页面");
    const offset = Number(rawOffset);
    const j = await api("/api/v1/cloud/get", { limit: PAGE, offset });
    if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
    const next = offset + j.data.length;
    const more = j.data.length > 0 && (j.hasMore == null ? Number(j.count) > next : j.hasMore === true || j.hasMore === 1);
    const sections = [{ title: t("我的云盘"), tracks: j.data.map((x) => model.cloudTrack(x)), empty: t("云盘中还没有歌曲") }];
    const links = [];
    if (offset > 0) links.push({ title: t("上一页"), page: `cloud:${Math.max(0, offset - PAGE)}` });
    if (more) links.push({ title: t("下一页"), page: `cloud:${next}` });
    if (links.length) sections.push({ links });
    return {
      title: t("我的云盘"), sections,
      tabs: discoverTabs("cloud"),
      // 新版宿主的发现页通过 filters 翻页，保留 links 兼容旧版页面。
      filters: links.length ? [links] : [],
    };
  }
  if (page === "daily") {
    requireAccount();
    return { title: t("每日推荐歌曲"), sections: [{ tracks: await dailyTracks() }] };
  }
  // 上游新发现页使用单数 chart；保留旧 page=charts，兼容已有导航和外部链接。
  if (page === "charts" || page === "chart") return chartsPage();
  if (page === "new-albums") {
    const j = await api("/api/album/new", { area: "ALL", limit: 20, offset: 0, total: true });
    return {
      title: t("新碟上架"),
      sections: [{ style: "grid", albums: (j.albums || []).map(model.album) }],
      tabs: discoverTabs("new-albums"),
    };
  }
  const [prefix, category = "全部", offset = "0"] = page.split(":");
  if (page && prefix !== "playlists") fail("unsupported", "不支持这个发现页面");
  const start = offsetOf(offset);
  const j = await api("/api/playlist/list", { cat: category, order: "hot", limit: 30, offset: start, total: true });
  const sections = [{ style: "grid", playlists: (j.playlists || []).map((x) => model.playlist(x, currentId())) }];
  if (j.more) sections.push({ links: [{ title: t("下一页"), page: `playlists:${category}:${start + 30}` }] });
  return {
    title: t("推荐歌单"),
    sections,
    tabs: discoverTabs(""),
    filters: [[...["全部", "华语", "欧美", "日语", "韩语", "轻音乐", "古典", "电子"]
      .map((title) => ({ title: t(title), page: `playlists:${title}:0`, selected: title === category }))]],
  };
}

export async function stream({ id: value, quality = "high", deadline, credential }) {
  if (isPodcastTrack(value)) return podcasts.stream({ id: value, deadline });
  const mode = qualityOf('netease');
  const songId = id(value);
  const cookies = credential?.cookies?.MUSIC_U ? credential.cookies : null;
  const loggedIn = Boolean(cookies) || hasSession();
  const requestLevel = async (level) => {
    if (remainingMs(deadline) === 0) fail("failed", "网易云取址超时，请稍后重试", true);
    const request = { timeoutMs: remainingMs(deadline) };
    if (cookies) {
      request.cookies = cookies;
      request.persist = false;
    }
    const j = await api("/api/song/enhance/player/url/v1", { ids: JSON.stringify([songId]), level, encodeType: "flac" }, request);
    const s = j.data?.[0];
    if (!s?.url || (s.freeTrialInfo && s.freeTrialInfo !== "null")) return null;
    if (!/^https?:\/\//i.test(s.url) || detectTrialUrl(s.url)) return null;
    const returnedLevel = String(s.level || level).toLowerCase();
    const returnedTier = ['hires', 'lossless', 'jyeffect', 'sky', 'vivid', 'audiovivid', 'dolby', 'jymaster', 'master'].includes(returnedLevel) || Number(s.br) >= 700000
      ? 'flac'
      : (['exhigh', 'high'].includes(returnedLevel) || Number(s.br) >= 200000 ? '320k' : '128k');
    return { s, returnedTier, returnedLevel };
  };
  const formatResult = ({ s, returnedTier, returnedLevel }) => {
    const resultQuality = returnedTier === 'flac' ? 'lossless' : returnedTier === '320k' ? 'high' : 'standard';
    const result = {
      url: s.url.replace(/^http:\/\//i, "https://"),
      type: s.type || (returnedTier === 'flac' ? 'flac' : 'mp3'),
      quality: resultQuality,
      bitRate: s.br || (returnedTier === 'flac' ? 1411200 : returnedTier === '320k' ? 320000 : 128000),
      size: s.size || 0,
      level: returnedLevel,
    };
    const expi = Number(s.expi);
    if (Number.isFinite(expi) && expi > 0) result.expiresAt = Date.now() + Math.round(expi * 1000);
    for (const field of ["gain", "peak"]) {
      if (s[field] == null) continue;
      const num = Number(s[field]);
      if (Number.isFinite(num)) result[field] = num;
    }
    return result;
  };
  const fixedTier = normalizeCoreQuality(qualityModeBand(mode));
  const levels = mode === 'auto_best'
    ? ['jymaster', 'jyeffect', 'hires', 'lossless', 'exhigh', 'standard']
    : mode === 'master'
      ? ['jymaster']
      : mode === 'hires'
        ? ['jymaster', 'jyeffect', 'hires']
        : mode === 'lossless'
          ? ['jymaster', 'jyeffect', 'hires', 'lossless']
          : [mode === 'high' ? 'exhigh' : 'standard'];
  const meetsRequested = (got) => {
    if (mode === 'master') return ['jymaster', 'master'].includes(got.returnedLevel);
    if (mode === 'hires') return ['jymaster', 'master', 'hires', 'jyeffect', 'sky', 'vivid', 'audiovivid'].includes(got.returnedLevel);
    return qualityRank(got.returnedTier) >= qualityRank(fixedTier);
  };
  let firstError = null;
  for (const level of levels) {
    if (remainingMs(deadline) === 0) break;
    try {
      const got = await requestLevel(level);
      if (!got) continue;
      if (mode === 'auto_best') return formatResult(got);
      if (meetsRequested(got)) return formatResult(got);
    } catch (e) {
      if (!firstError) firstError = e;
      if (e?.code === 'signIn') break;
    }
  }
  if (firstError) throw firstError;
  fail("unavailable", loggedIn ? "此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲" : "此歌曲需要登录或相应会员权限，请先扫码登录网易云音乐");
}

const lyricText = (value) => typeof value === "string" ? value : value?.lyric || "";
// 网易云会用「暂无歌词」「纯音乐」等占位行代替空歌词，不能只判断字符串是否为空。
const LYRIC_PLACEHOLDER = /^(暂无歌词|无歌词|纯音乐|纯音乐，?请欣赏)$/;
function missingOnlineLyrics(lrc, response) {
  if (response?.nolyric || response?.uncollected) return true;
  const text = lrc.replace(/\[[^\]]*\]/g, "").trim();
  return !text || LYRIC_PLACEHOLDER.test(text);
}

// 逐字歌词（yrc）的行头是 [行起点ms,行时长ms]，字级时间标签是 (字起点,字时长,未知)。
const LYRIC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const LYRIC_WORD_TAG = /\((\d+),(\d+),\d+\)/g;
const LYRIC_TAG = /^\[[a-z]+:.*\]$/i;
const LEADING_TAGS = /^(?:\[[^\]]*\]|\(\d+,\d+,\d+\))+/;
const TRANSLATION_TOLERANCE = 800;

function parseLrcLines(text) {
  const map = new Map();
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const match = /^\[(\d+):(\d+)(?:[.:](\d+))?\](.*)$/.exec(line);
    if (!match) continue;
    const [, minutes, seconds, fraction = "0", body] = match;
    if (!body.trim()) continue;
    const start = Number(minutes) * 60000 + Number(seconds) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
    if (!map.has(start)) map.set(start, { at: start, text: body });
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

function matchTranslation(list, start, end) {
  let best = null;
  let distance = TRANSLATION_TOLERANCE;
  for (const item of list) {
    const gap = Math.abs(item.at - start);
    if (gap <= distance) {
      distance = gap;
      best = item;
    }
  }
  if (best) return best.text;
  const inside = list.find((item) => item.at > start && item.at < end);
  return inside ? inside.text : "";
}

// 把 yrc 转成宿主优先读取的 lines[].words；没有逐字标签的行走行级降级。
function parseYrc(yrc, translationLrc = "") {
  const translation = parseLrcLines(translationLrc);
  const lines = [];
  const byStart = new Map();
  for (const raw of String(yrc || "").split("\n")) {
    const text = raw.trim();
    if (!text || LYRIC_TAG.test(text)) continue;
    const match = LYRIC_LINE.exec(text);
    if (!match) continue;
    const start = Number(match[1]);
    const end = start + Number(match[2]);
    const content = match[3];
    const words = [];
    // 只在合法时间标签处切分，普通括号、嵌套文字和不完整标签都原样留在正文里。
    const tags = [...content.matchAll(LYRIC_WORD_TAG)];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const [, wordStart, wordDuration] = tag;
      const body = content.slice(tag.index + tag[0].length, tags[i + 1]?.index ?? content.length);
      if (!body) continue;
      const at = Number(wordStart);
      words.push({ start: at, end: at + Number(wordDuration), text: body });
    }
    const body = words.length ? words.map((word) => word.text).join("") : content.replace(LEADING_TAGS, "");
    if (!body.trim()) continue;
    const line = { start, end, text: body };
    const translated = matchTranslation(translation, start, end);
    if (translated) line.translation = translated;
    if (words.length) line.words = words;
    // 同一起点的多段合并，避免宿主在同一时刻反复跳行。
    const existing = byStart.get(start);
    if (existing) {
      existing.text += body;
      if (words.length) existing.words = [...(existing.words || []), ...words];
      existing.end = Math.max(existing.end, end);
      continue;
    }
    byStart.set(start, line);
    lines.push(line);
  }
  lines.sort((a, b) => a.start - b.start);
  return lines.length ? lines : undefined;
}

export async function lyrics({ id: value }) {
  if (isPodcastTrack(value)) return { lrc: "" };
  const songId = id(value);
  const j = await api("/api/song/lyric", { id: songId, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 });
  let lrc = j.lrc?.lyric || "";
  let translation = j.tlyric?.lyric || "";
  // yrc 带逐字时间；取不到就只交行级 lrc，由宿主退回逐行滚动。
  let lines = parseYrc(lyricText(j.yrc), translation);
  // 云盘歌曲没有在线歌词时，读取上传文件内嵌的歌词；普通曲库文件不带歌词。
  const account = hasSession() ? credGet('p:netease:account') : null;
  if (missingOnlineLyrics(lrc, j) && account?.id) {
    try {
      const cloud = await api("/api/cloud/lyric/get", { userId: account.id, songId, lv: -1, kv: -1 });
      const embedded = lyricText(cloud.lrc);
      if (embedded.trim()) {
        lrc = embedded;
        translation = lyricText(cloud.tlyric);
        // 内嵌歌词通常没有逐字信息，换源后不能沿用上一首的 words。
        lines = undefined;
      }
    } catch (_) { /* 内嵌歌词是可选的，取不到时保持无歌词 */ }
  }
  const setting = typeof host.setting === "function" ? host.setting("hideLyricTranslation") : false;
  const hideTranslation = setting === true || setting === "true" || setting === 1 || setting === "1";
  const result = { lrc, translation: hideTranslation ? "" : translation };
  if (lines) {
    result.lines = hideTranslation ? lines.map(({ translation: _, ...rest }) => rest) : lines;
  }
  return result;
}

function encodeCommentCursor(pageNo, serverCursor) {
  return `${pageNo}:${serverCursor || ""}`;
}

function decodeCommentCursor(cursor, offset) {
  const raw = String(cursor || "").trim();
  const sep = raw.indexOf(":");
  if (sep > 0 && /^\d+$/.test(raw.slice(0, sep))) {
    return { pageNo: Math.max(1, Number(raw.slice(0, sep))), serverCursor: raw.slice(sep + 1) };
  }
  return { pageNo: Math.floor(offsetOf(offset) / COMMENT_PAGE) + 1, serverCursor: raw };
}

/**
 * 评论统一走 /api/v2/resource/comments：
 * sortType 2=热门、3=最新、99=推荐。pageNo 用于所有排序翻页，
 * 最新排序后续页再附带服务端 cursor；返回的下一页 cursor 编码为 "页码:服务端cursor"。
 */
async function resourceComments(threadId, { sort = "hot", offset = 0, cursor = "" } = {}) {
  const normalized = sort === "recommend" ? "recommend" : sort === "new" ? "new" : "hot";
  const sortType = normalized === "recommend" ? 99 : normalized === "new" ? 3 : 2;
  const { pageNo, serverCursor } = decodeCommentCursor(cursor, offset);
  const params = { threadId, pageNo, pageSize: COMMENT_PAGE, sortType, showInner: true };
  if (sortType === 3 && pageNo > 1 && serverCursor) params.cursor = serverCursor;
  const j = await api("/api/v2/resource/comments", params);
  const data = j?.data || {};
  const list = Array.isArray(data.comments) ? data.comments : [];
  const total = Math.max(0, Number(data.totalCount) || 0);
  const nextServer = data.cursor !== undefined && data.cursor !== null ? String(data.cursor) : "";
  const hasMore = data.hasMore != null
    ? Boolean(data.hasMore)
    : (total > 0 ? total > pageNo * COMMENT_PAGE : list.length >= COMMENT_PAGE);
  const more = Boolean(hasMore) && list.length > 0;
  return {
    comments: list.map(model.comment),
    total,
    more,
    cursor: more ? encodeCommentCursor(pageNo + 1, nextServer) : "",
    sorts: ["recommend", "hot", "new"],
  };
}

/**
 * 楼中楼回复：网易云 /api/v1/comment/floor 以 time 作为游标。
 * offset/context 保留给宿主调用兼容；Cursor 传入数字时间戳时续页，否则从第一页取。
 */
async function resourceCommentReplies(threadId, { commentId, offset = 0, cursor = "", context = "" } = {}) {
  const parentId = id(commentId);
  const timeVal = /^\d+$/.test(String(cursor || "").trim()) ? Number(String(cursor).trim()) : -1;
  const j = await api("/api/v1/comment/floor", {
    parentCommentId: parentId,
    threadId,
    time: timeVal,
    limit: COMMENT_PAGE,
  });
  const data = j?.data || {};
  const list = Array.isArray(data.comments) ? data.comments : [];
  const total = Math.max(0, Number(data.totalCount) || list.length);
  const nextTime = data.time !== undefined && data.time !== null ? String(data.time) : "";
  const hasMore = data.hasMore != null
    ? Boolean(data.hasMore)
    : (total > 0 ? list.length < total : list.length >= COMMENT_PAGE);
  const more = Boolean(hasMore) && list.length > 0;
  return {
    comments: list.map(model.comment),
    total,
    more,
    cursor: more ? nextTime : "",
  };
}

/**
 * 歌曲评论。宿主评论页默认「热门」，热门/推荐/最新都可通过 cursor（或 offset）翻页。
 * 支持发布、回复与点赞。
 */
export async function comments({ id: value, sort = "hot", offset = 0, cursor = "" } = {}) {
  if (isPodcastTrack(value)) return { comments: [], total: 0, more: false };
  return resourceComments(`R_SO_4_${id(value)}`, { sort, offset, cursor });
}

export async function commentReplies({ id: value, commentId, offset = 0, cursor = "", context = "" } = {}) {
  if (isPodcastTrack(value)) return { comments: [], total: 0, more: false };
  return resourceCommentReplies(`R_SO_4_${id(value)}`, { commentId, offset, cursor, context });
}

export async function albumComments({ id: value, sort = "hot", offset = 0, cursor = "" } = {}) {
  return resourceComments(`R_AL_3_${id(value)}`, { sort, offset, cursor });
}

export async function albumCommentReplies({ id: value, commentId, offset = 0, cursor = "", context = "" } = {}) {
  return resourceCommentReplies(`R_AL_3_${id(value)}`, { commentId, offset, cursor, context });
}

/** 歌曲统计：点赞/收藏数取 /api/song/red/count，评论总数取评论接口 totalCount。单边失败回退 0。 */
export async function trackStats({ id: value } = {}) {
  if (isPodcastTrack(value)) return { likes: 0, comments: 0 };
  const songId = id(value);
  const [red, cmt] = await Promise.all([
    api("/api/song/red/count", { songId }).catch(() => null),
    api("/api/v2/resource/comments", { threadId: `R_SO_4_${songId}`, pageNo: 1, pageSize: 1, sortType: 2 }).catch(() => null),
  ]);
  const likes = Math.max(0, Number(red?.data?.count) || 0);
  const comments = Math.max(0, Number(cmt?.data?.totalCount) || 0);
  return { likes, comments };
}

/**
 * 副歌高亮：/api/song/chorus 返回毫秒区间。
 * 仅保留格式合法（有限数值且 endTime > startTime）的区间，无数据或失败返回 []。
 */
export async function chorus({ id: value } = {}) {
  if (isPodcastTrack(value)) return [];
  const songId = Number(id(value));
  if (!Number.isFinite(songId) || songId <= 0) return [];
  const res = await api("/api/song/chorus", { ids: JSON.stringify([songId]) }, { timeoutMs: 6000 }).catch(() => null);
  const list = Array.isArray(res?.chorus) ? res.chorus : (Array.isArray(res?.data) ? res.data : []);
  const out = [];
  for (const item of list) {
    const startTime = Number(item?.startTime);
    const endTime = Number(item?.endTime);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) continue;
    if (startTime < 0 || endTime <= startTime) continue;
    out.push({ startTime, endTime });
  }
  out.sort((a, b) => a.startTime - b.startTime);
  return out;
}

export async function postComment({ id: value, text, replyTo } = {}) {
  if (isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const songId = id(value);
  const content = String(text ?? "").trim();
  if (!content) fail("unavailable", "评论内容不能为空");
  const threadId = `R_SO_4_${songId}`;
  const r = replyTo
    ? await api("/api/resource/comments/reply", { threadId, content, commentId: String(replyTo) })
    : await api("/api/resource/comments/add", { threadId, content });
  return r.comment ? model.comment(r.comment) : null;
}

export async function likeComment({ id: value, commentId, on } = {}) {
  if (isPodcastTrack(value)) fail("unsupported", "播客暂不支持此操作");
  requireAccount();
  const songId = id(value);
  const cid = String(commentId ?? "").trim();
  if (!cid) fail("unavailable", "无效的评论编号");
  await api(`/api/v1/comment/${on ? "like" : "unlike"}`, { threadId: `R_SO_4_${songId}`, commentId: cid });
}

export async function similar({ id: value } = {}) {
  if (isPodcastTrack(value)) return [];
  const songId = id(value);
  const r = await api("/api/v1/discovery/simiSong", { songid: songId, limit: 50, offset: 0 });
  return (r.songs || []).map((x) => model.track(x)).filter(Boolean);
}

/** 回落取址需要歌名、歌手和时长；失败返回 null，由调用方决定是否放弃 */
export async function detail(value, options = {}) {
  try {
    const songId = id(value);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify([{ id: songId }]) }, { timeoutMs: remainingMs(options?.deadline) });
    const song = j.songs?.[0];
    if (!song) return null;
    return {
      title: song.name || "",
      artist: (song.ar || []).map((x) => x.name).filter(Boolean).join(" / "),
      duration: Math.round((song.dt || 0) / 1000),
    };
  } catch (_) {
    return null;
  }
}

const INFO_ACTION = "song-info";
const INFO_PREFIX = "info-";
const VERSION_HINTS = [
  [/(unplugged|不插电|不插電)/i, "不插电"],
  [/(\blive\b|现场|現場|演唱会|演唱會)/i, "现场版"],
  [/(instrumental|karaoke|off ?vocal|伴奏|纯音乐|純音樂)/i, "伴奏 / 纯音乐"],
  [/(acoustic|原声版|原聲版)/i, "原声版"],
  [/(remix|混音)/i, "混音版"],
  [/(\bdemo\b)/i, "Demo"],
  [/(cover|翻唱)/i, "翻唱"],
];

function versionOf(song) {
  const text = [song.name, song.al?.name, ...(song.alia || []), ...(song.tns || [])].filter(Boolean).join(" ");
  for (const [re, label] of VERSION_HINTS) if (re.test(text)) return t(label);
  return "";
}

function dateText(ms) {
  if (typeof ms !== "number" || !ms) return "";
  const d = new Date(ms + 8 * 3600 * 1000);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function songInfo(value) {
  const songId = id(value);
  const r = await api("/api/v3/song/detail", { c: JSON.stringify([{ id: songId }]) });
  const s = (r.songs || [])[0];
  if (!s) fail("unavailable", "找不到这首歌的信息");
  const albumId = s.al?.id != null ? String(s.al.id) : "";
  const albumDetail = albumId
    ? await api(`/api/v1/album/${albumId}`, {}, { timeoutMs: 6000 }).catch(() => {
      /* 专辑详情只补充发行公司，取不到不影响歌曲信息 */
      return null;
    })
    : null;
  const company = albumDetail?.album?.company || "";
  const version = versionOf(s);
  const release = dateText(Number(s.publishTime) || 0);
  const alias = [...(s.alia || []), ...(s.tns || [])].filter(Boolean);
  const mm = s.dt ? `${Math.floor(s.dt / 60000)}:${String(Math.floor((s.dt % 60000) / 1000)).padStart(2, "0")}` : "";
  const lines = [
    release ? `${t("发行")}：${release}` : "",
    s.al?.name ? `${t("专辑")}：《${s.al.name}》${s.no ? ` · #${s.no}` : ""}` : "",
    version ? `${t("版本")}：${version}（${t("据名称判断")}）` : "",
    company ? `${t("唱片公司")}：${company}` : "",
    mm ? `${t("时长")}：${mm}` : "",
    alias.length ? `${t("别名")}：${alias.join(" / ")}` : "",
    s.mv ? `MV：https://music.163.com/mv?id=${s.mv}` : "",
    `https://music.163.com/song?id=${s.id}`,
  ].filter(Boolean);
  const privilege = (r.privileges || []).find((x) => String(x.id) === String(s.id)) || {};
  return { song: s, lines, track: model.track(s, privilege) };
}

const songPageURL = (songId) => `https://music.163.com/song?id=${id(songId)}`;
const canCopySongLink = (track) =>
  (!track?.source || track.source === "netease") && /^0*[1-9]\d*$/.test(String(track?.id ?? ""));

export function trackMenu({ track, playlist } = {}) {
  if (isPodcastTrack(track?.id)) return podcasts.trackMenu({ track, playlist });
  const canAct = canCopySongLink(track);
  const items = [{ id: "heartbeat", title: t("从这里开始心动模式") }];
  if (canAct) items.push({ id: INFO_ACTION, title: t("歌曲信息"), icon: "info" });
  items.push({ id: "open-netease", title: t("在网易云音乐网页打开") });
  if (canAct) items.push({ id: "copy-song-link", title: t("复制歌曲链接") });
  return items;
}

export function menuAction({ id: action, track, playlist }) {
  if (isPodcastTrack(track?.id)) return podcasts.menuAction({ id: action, track, playlist });
  if (action === "heartbeat") return { station: { id: HEARTBEAT, seed: id(track?.id) } };
  if (action === INFO_ACTION) {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { open: { kind: "playlist", id: `${INFO_PREFIX}${id(track.id)}` } };
  }
  if (action === "copy-song-link") {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { copy: songPageURL(track.id) };
  }
  if (action !== "open-netease") fail("unsupported", "未知菜单操作");
  host.openURL(songPageURL(track.id));
  return {};
}

const reportable = (track) => {
  const songId = String(track?.id ?? "");
  if (!/^\d+$/.test(songId)) return "";
  if (track.source && track.source !== "netease") return "";
  return songId;
};

export async function nowPlaying({ track } = {}) {
  const songId = reportable(track);
  if (!songId) return;
  await report([{ action: "startplay", json: { id: Number(songId), type: "song", mainsite: "1", mainsiteWeb: "1", content: "id=" } }]);
}

// 3.2+ 宿主在播放结束时调用 playEnded，同一遍不再用 scrobble 重复上报。
function hostCallsPlayEnded() {
  try {
    return typeof host !== "undefined" && typeof host.player?.play === "function";
  } catch (_) {
    return false;
  }
}

export async function scrobble({ track, played } = {}) {
  if (hostCallsPlayEnded()) return;
  const songId = reportable(track);
  if (!songId) return;
  const seconds = Math.max(1, Math.round((Number(played) || 0) / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}

// 网易云按每次上报的 time 累加收听时长，所以时长要在一遍播放结束时按实际听到的
// 秒数上报（playEnded），不能取 scrobble 阈值那一刻的值——那时往往只放了一半。
const LONG_TRACK_MS = 4 * 60 * 1000;
const MIN_LISTEN_MS = 30 * 1000;

// 计不计这一次沿用宿主原来的判定：曲长短于 30 秒的歌不计，其余听满半首（长曲最多
// 按 4 分钟）；宿主没给时长时退回 30 秒下限。
const worthReporting = (durationMs, playedMs) => {
  if (!(durationMs > 0)) return playedMs >= MIN_LISTEN_MS;
  if (durationMs < MIN_LISTEN_MS) return false;
  return playedMs >= Math.min(durationMs / 2, LONG_TRACK_MS);
};

export async function playEnded({ track, played } = {}) {
  if (!hostCallsPlayEnded()) return;
  const songId = reportable(track);
  if (!songId) return;
  const duration = Number(track?.duration) || 0;
  const listened = Number(played) || 0;
  if (!worthReporting(duration, listened)) return;
  const seconds = Math.max(1, Math.round(listened / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}
