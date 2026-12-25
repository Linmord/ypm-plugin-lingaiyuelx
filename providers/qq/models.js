import { t } from "./i18n.js";
import { isConsoleAlive } from "../../shared/console-state.js";

export const list = (value) => Array.isArray(value) ? value : [];
const arr = (value) => value == null ? [] : Array.isArray(value) ? value : [value];

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&nbsp;/g, " ")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function clean(value) {
  if (value == null) return "";
  return decodeEntities(String(value).replace(/<[^>]*>/g, "")).trim();
}

const cleanText = (value) => {
  if (value == null) return "";
  return decodeEntities(String(value).replace(/<[^>]*>/g, "")).trim();
};

const IMAGE_PROXY_URL = "http://127.0.0.1:47800/api/qq/image?url=";
const QQ_IMAGE_ROOTS = ["qq.com", "gtimg.cn", "qlogo.cn"];

function proxyImageUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return value; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return value;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!QQ_IMAGE_ROOTS.some((root) => host === root || host.endsWith("." + root))) return value;
  parsed.protocol = "https:";
  // 控制台不在时本机代理地址必然加载失败，直接给原始地址（gtimg 等封面本身允许直连）
  if (!isConsoleAlive()) return parsed.href;
  return IMAGE_PROXY_URL + encodeURIComponent(parsed.href);
}

const absolute = (value) => {
  if (typeof value !== "string" || !value) return "";
  if (value.startsWith("//")) value = "https:" + value;
  if (value.startsWith(IMAGE_PROXY_URL)) return value;
  return /^https?:\/\//i.test(value) ? proxyImageUrl(value.replace(/^http:/i, "https:")) : "";
};

function pickUrl(value) {
  if (!value) return "";
  if (typeof value === "string") return absolute(value);
  return pickUrl(value.big_url || value.medium_url || value.small_url || value.default_url || value.pic_url || value.url);
}

const midLike = (value) => typeof value === "string" && /^[A-Za-z0-9]+$/.test(value) && !/^\d+$/.test(value);

export function coverUrl(kind, mid, size = 500) {
  return midLike(mid) ? `https://y.gtimg.cn/music/photo_new/${kind}R${size}x${size}M000${encodeURIComponent(mid)}.jpg` : "";
}

function coverImageUrl(kind, mid, size) {
  return coverUrl(kind, mid, size);
}

function coverImages(kind, mid) {
  const small = coverImageUrl(kind, mid, 300);
  if (!small) return null;
  return {
    small,
    medium: coverImageUrl(kind, mid, 500),
    large: coverImageUrl(kind, mid, 800),
  };
}

function dateString(value) {
  if (value == null || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e11 ? value : value * 1000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  if (!text) return undefined;
  const numeric = Number(text);
  if (/^\d+$/.test(text) && numeric > 0) {
    const ms = numeric > 1e11 ? numeric : numeric * 1000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  const year = /^(\d{4})/.exec(text);
  return year ? year[1] : undefined;
}

function albumKind(value) {
  const type = String(value || "").toLowerCase();
  if (!type) return undefined;
  if (type.includes("单曲") || type.includes("single")) return "single";
  if (type.includes("ep")) return "ep";
  if (type.includes("精选") || type.includes("合集") || type.includes("compilation")) return "compilation";
  return "album";
}

export const songCache = new Map();
function remember(id, raw) {
  if (!id) return;
  songCache.delete(id);
  songCache.set(id, raw);
  while (songCache.size > 512) songCache.delete(songCache.keys().next().value);
}

function parseQQWikiDesc(wiki) {
  if (typeof wiki !== "string" || !wiki) return "";
  const match = /<desc><!\[CDATA\[([\s\S]*?)\]\]><\/desc>/i.exec(wiki) || /<desc>([\s\S]*?)<\/desc>/i.exec(wiki);
  return match?.[1] ? cleanText(match[1]) : "";
}

export function artist(value = {}) {
  const source = value.basic_info || value;
  const name = clean(source.name || source.title || source.singerName || source.singer_name || source.nick) || t("未知歌手");
  const mid = String(source.mid || source.singerMid || source.singerMID || source.singer_mid || source.SingerMid || "");
  const numeric = String(source.id || source.singerID || "");
  const id = mid || (numeric && name ? `sid:${numeric}:${encodeURIComponent(name)}`
    : name ? `sname:${encodeURIComponent(name)}` : "");
  const provided = absolute(source.singerPic || source.singer_pic || source.pic || source.picurl || source.avatar || source.headurl);
  const images = coverImages("T001", midLike(mid) ? mid : id);
  const result = {
    id,
    name,
    imageUrl: images?.medium || provided,
  };
  if (images) result.images = images;
  if (typeof source.isFollow === "boolean") result.following = source.isFollow;
  else if (typeof source.isFollow === "number") result.following = source.isFollow === 1;
  const desc = cleanText(value.ex_info?.desc || value.description || source.desc || source.description || "") || parseQQWikiDesc(value.wiki);
  if (desc) result.description = desc;
  return result;
}

export function album(value = {}) {
  const source = value;
  const id = String(
    source.mid || source.albumMid || source.albumMId || source.album_mid || source.albummid ||
    source.albumID || source.id || source.albumId || ""
  );
  const images = coverImages("T002", id);
  const provided = absolute(source.pic || source.picurl || source.pic_url || source.picUrl || source.cover || source.logo);
  const rawArtists = arr(
    source.singers || source.singer_list || source.v_singer || source.singerList || source.artists ||
    (Array.isArray(source.singer) ? source.singer : [])
  );
  let artists = rawArtists.map(artist).filter((item) => item.id || item.name);
  if (!artists.length && typeof source.singer === "string" && source.singer.trim()) {
    artists = [{ id: "", name: clean(source.singer) }];
  }
  const trackCount = Number(
    source.totalNum ?? source.total_num ?? source.songnum ?? source.song_num ?? source.songNum ??
    source.song_cnt ?? source.song_count ?? source.trackCount ?? 0
  ) || undefined;
  const result = {
    id,
    name: clean(source.albumName || source.album_name || source.name || source.title) || t("未知专辑"),
    imageUrl: images?.medium || provided,
    artists,
    released: dateString(source.publishDate || source.publish_date || source.release_time || source.pub_time || source.time_public || source.pubtime),
    kind: albumKind(source.albumType || source.album_type),
    trackCount,
  };
  if (images) result.images = images;
  if (source.saved === true) result.saved = true;
  const desc = cleanText(source.desc || source.description || source.albumDesc || "");
  if (desc) result.description = desc;
  return result;
}

export function track(raw = {}) {
  const value = raw.songInfo || raw.song_info || raw.musicData || raw.track || raw;
  const id = String(
    value.mid || value.songmid || value.songMid || value.song_mid || value.id || value.songid || value.songId || ""
  );
  if (id) remember(id, value);
  const rawAlbum = value.album || value.albums || {
    id: value.albumid || value.album_id,
    mid: value.albummid || value.albumMid || value.album_mid,
    name: value.albumname || value.albumName || value.album_name,
  };
  const rawArtists = arr(value.singer || value.singers || value.artist || value.artists);
  let duration = Number(value.interval ?? value.duration ?? 0);
  if (duration > 0 && duration < 10000) duration *= 1000;
  else if (duration > 0 && !Number.isFinite(duration)) duration = 0;
  const status = Number(value.status ?? 0);
  return {
    id,
    name: clean(value.title || value.name || value.songname || value.songName) || t("未知歌曲"),
    artists: rawArtists.map(artist).filter((item) => item.id || item.name),
    album: album(rawAlbum),
    duration: duration > 0 ? duration : undefined,
    url: id ? `https://y.qq.com/n/ryqq/songDetail/${encodeURIComponent(id)}` : undefined,
    unavailable: !id || status === 1 || status === 2 || status === -1,
  };
}

/**
 * 歌单列表行专用精简 track：只保留宿主渲染/菜单/播放所需的 id/name/artists/album/duration/url/unavailable。
 * 去掉 album.images、album.released/kind/trackCount 及 artists[].images，且不写 songCache；
 * 1 万首时 JSON 体积比通用 track() 减半，避免 128 MB QuickJS 参数转换 OOM。
 */
export function playlistTrack(raw = {}) {
  const value = raw.songInfo || raw.song_info || raw.musicData || raw.track || raw;
  const id = String(
    value.mid || value.songmid || value.songMid || value.song_mid || value.id || value.songid || value.songId || ""
  );
  if (!id) return null;
  const rawAlbum = value.album || value.albums || {
    id: value.albumid || value.album_id,
    mid: value.albummid || value.albumMid || value.album_mid,
    name: value.albumname || value.albumName || value.album_name,
  };
  const albumId = String(
    rawAlbum.mid || rawAlbum.albumMid || rawAlbum.albumMId || rawAlbum.album_mid || rawAlbum.albummid ||
    rawAlbum.albumID || rawAlbum.id || rawAlbum.albumId || ""
  );
  const albumImage = coverUrl("T002", albumId, 500) ||
    absolute(rawAlbum.pic || rawAlbum.picurl || rawAlbum.pic_url || rawAlbum.picUrl || rawAlbum.cover || rawAlbum.logo);
  const artists = arr(value.singer || value.singers || value.artist || value.artists)
    .map((entry) => {
      const source = entry?.basic_info || entry || {};
      const name = clean(source.name || source.title || source.singerName || source.singer_name || source.nick) || t("未知歌手");
      const mid = String(source.mid || source.singerMid || source.singerMID || source.singer_mid || source.SingerMid || "");
      const numeric = String(source.id || source.singerID || "");
      const aid = mid || (numeric && name ? `sid:${numeric}:${encodeURIComponent(name)}`
        : name ? `sname:${encodeURIComponent(name)}` : "");
      return { id: aid, name, imageUrl: coverUrl("T001", mid, 500) || undefined };
    })
    .filter((item) => item.id || item.name);
  let duration = Number(value.interval ?? value.duration ?? 0);
  if (duration > 0 && duration < 10000) duration *= 1000;
  else if (duration > 0 && !Number.isFinite(duration)) duration = 0;
  const status = Number(value.status ?? 0);
  return {
    id,
    name: clean(value.title || value.name || value.songname || value.songName) || t("未知歌曲"),
    artists,
    album: {
      id: albumId,
      name: clean(rawAlbum.albumName || rawAlbum.album_name || rawAlbum.name || rawAlbum.title) || t("未知专辑"),
      imageUrl: albumImage,
    },
    duration: duration > 0 ? duration : undefined,
    url: `https://y.qq.com/n/ryqq/songDetail/${encodeURIComponent(id)}`,
    unavailable: status === 1 || status === 2 || status === -1,
  };
}

export function playlist(value = {}, options = {}) {
  const opts = typeof options === "boolean" ? { mine: options } : (options || {});
  const id = String(opts.id ?? value.tid ?? value.dissid ?? value.disstid ?? value.id ?? "");
  const imageUrl = pickUrl(value.cover) || absolute(
    value.picurl || value.pic_url || value.picUrl || value.logo || value.imgurl || value.bigpicUrl || value.pic || value.coverUrl
  );
  const rawOwner = value.nickname || value.nick || value.creator?.nick || value.creator?.name || value.host_nick;
  const description = cleanText(value.desc || value.descinfo || value.description || value.subhead || "");
  const trackCount = Number(
    value.total_song_num ?? value.total_num ?? value.songnum ?? value.songNum ?? value.song_cnt ?? value.trackCount ?? 0
  ) || undefined;
  const plays = Number(value.play_cnt ?? value.playCnt ?? value.listennum ?? value.listenNum ?? value.visitnum ?? 0) || undefined;
  const dirid = Number(value.dirid ?? value.dirId ?? 0);
  const mine = opts.mine ?? value.mine === true;
  const fixed = opts.fixed ?? (mine && dirid === 201);
  const result = {
    id,
    name: clean(value.title || value.dissname || value.name || value.dirName || value.diss_name) || t("未命名歌单"),
    imageUrl,
    description: description || undefined,
    owner: clean(rawOwner) || undefined,
    trackCount,
    plays,
    mine,
    saved: opts.saved ?? value.saved === true,
    fixed,
  };
  const cover = value.cover;
  if (cover && typeof cover === "object") {
    const small = pickUrl(cover.small_url || cover.default_url);
    const medium = pickUrl(cover.medium_url || cover.small_url);
    const large = pickUrl(cover.big_url || cover.medium_url);
    if (small || medium || large) result.images = {
      small: small || undefined,
      medium: medium || undefined,
      large: large || undefined,
    };
  }
  return result;
}

export function feedPlaylist(item = {}) {
  const wrapper = item?.Playlist || item?.playlist || item;
  const basic = wrapper?.basic || wrapper;
  return basic && typeof basic === "object" ? playlist(basic) : null;
}

const commentText = (value) => decodeEntities(
  String(value ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/\[em\]e\d+\[\/em\]/g, "")
).trim();

export function comment(x = {}, depth = 0) {
  const subs = list(x.SubComments);
  const parent = x.ParentComment && typeof x.ParentComment === "object" &&
    (x.ParentComment.CmId || x.ParentComment.Content) ? x.ParentComment : null;
  const replied = parent || subs[0] || list(x.RepliedComments)[0] || null;
  const rawTime = Number(x.PubTime ?? x.time ?? x.commenttime ?? 0);
  const replyCount = Math.max(0, Number(x.ReplyCnt ?? x.replyCnt ?? x.subCommentCount ?? 0) || 0);
  const result = {
    id: String(x.CmId || x.commentid || x.commentId || x.id || ""),
    text: commentText(x.Content ?? x.content ?? x.rootcommentcontent),
    user: {
      id: String(x.EncryptUin || x.encrypt_uin || x.user?.uin || ""),
      name: clean(x.Nick || x.nick || x.nickname || x.user?.name) || t("QQ音乐用户"),
      imageUrl: absolute(x.Avatar || x.avatarurl || x.avatar || x.user?.avatar),
    },
    time: Number.isFinite(rawTime) && rawTime > 0 ? (rawTime < 1e11 ? rawTime * 1000 : rawTime) : 0,
    likes: Number(x.PraiseNum ?? x.praisenum ?? x.likeCount ?? 0) || 0,
    liked: x.IsPraised === 1 || x.IsPraised === true || x.ispraise === 1 || x.liked === true,
    replyCount,
    location: clean(x.Location || x.location || ""),
  };
  if (replied) {
    result.replyTo = {
      id: String(replied.CmId || replied.commentid || replied.commentId || replied.id || ""),
      user: { name: clean(replied.Nick || replied.nick || replied.nickname || replied.replynick || replied.user?.name) || t("QQ音乐用户") },
      text: commentText(replied.Content ?? replied.content ?? replied.subcommentcontent),
    };
  }
  if (subs.length && depth < 2) {
    result.replies = subs.map((item) => comment(item, depth + 1)).filter((item) => item.id || item.text);
    if (result.replyCount < result.replies.length) result.replyCount = result.replies.length;
  }
  return result;
}

export { pickUrl, dateString, midLike };
