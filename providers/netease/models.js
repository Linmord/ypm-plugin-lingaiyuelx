import { t } from "./i18n.js";
import { playable } from "../../shared/policy.js";

const sid = (x) => x == null ? "" : String(x);
const image = (x) => String(x || "").replace(/^http:\/\//, "https://");
const date = (x) => x > 0 ? new Date(x).toISOString().slice(0, 10) : "";

/** 收藏时间：毫秒时间戳转 ISO；无效值返回空串，由界面决定怎么显示 */
export function timestamp(x) {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

export function artist(x = {}) {
  const artistId = sid(x.id);
  // 网易云用编号 0 占位无效艺人（如「群星」），归一为空串让上层按名字聚合。
  const record = { id: artistId === "0" ? "" : artistId, name: x.name || t("未知歌手"), imageUrl: image(x.picUrl || x.img1v1Url) };
  if (typeof x.followed === "boolean") record.following = x.followed;
  const desc = String(x.briefDesc || x.description || "").trim();
  if (desc) record.description = desc;
  return record;
}

export function album(x = {}) {
  const artists = x.artists || (x.artist ? [x.artist] : []);
  const type = String(x.type || "").toLowerCase();
  const record = {
    id: sid(x.id), name: x.name || t("未知专辑"), imageUrl: image(x.picUrl || x.blurPicUrl),
    artists: artists.map(artist), trackCount: x.size ?? x.songCount ?? 0,
    released: date(x.publishTime), copyright: x.copyright || "",
    kind: type.includes("single") ? "single" : type === "ep" ? "ep" : "album",
  };
  const desc = String(x.description || "").trim();
  if (desc) record.description = desc;
  return record;
}

export function track(x = {}, privilege = {}) {
  return {
    id: sid(x.id), name: x.name || t("未知歌曲"), artists: (x.ar || x.artists || []).map(artist),
    album: album(x.al || x.album || {}), duration: x.dt ?? x.duration ?? 0,
    url: `https://music.163.com/song?id=${sid(x.id)}`,
    unavailable: playable(Number(privilege.st ?? x.privilege?.st ?? 0) < 0 || Boolean(x.noCopyrightRcmd)),
  };
}

/**
 * 歌单列表行专用精简 track：保留宿主渲染/菜单/播放/加入时间所需字段，
 * 去掉 album.artists / images / released / kind / trackCount 与 artists[].imageUrl 等冗余，
 * 使 1 万首歌单 JSON 体积控制在约 5 MB 内，避免 128 MB QuickJS 参数转换 OOM。
 * added 由 api.js 的 attachAdded 在返回前附加，不影响宿主「加入时间」列。
 */
export function playlistTrack(x = {}, privilege = {}) {
  const trackId = sid(x.id);
  const al = x.al || x.album || {};
  return {
    id: trackId,
    name: x.name || t("未知歌曲"),
    artists: (x.ar || x.artists || []).map((a) => {
      const artistId = sid(a.id);
      return { id: artistId === "0" ? "" : artistId, name: a.name || t("未知歌手") };
    }).filter((a) => a.id || a.name),
    album: { id: sid(al.id), name: al.name || t("未知专辑"), imageUrl: image(al.picUrl || al.blurPicUrl) },
    duration: x.dt ?? x.duration ?? 0,
    url: `https://music.163.com/song?id=${trackId}`,
    unavailable: playable(Number(privilege.st ?? x.privilege?.st ?? 0) < 0 || Boolean(x.noCopyrightRcmd)),
  };
}

export function playlist(x = {}, userId = "") {
  const mine = Boolean(userId) && sid(x.creator?.userId || x.userId) === userId;
  return {
    id: sid(x.id), name: x.name || t("未命名歌单"), imageUrl: image(x.coverImgUrl || x.picUrl),
    description: x.description || "", owner: x.creator?.nickname || "",
    trackCount: x.trackCount ?? x.tracks?.length ?? 0,
    plays: x.playCount || 0, mine, saved: Boolean(x.subscribed),
    fixed: mine && x.specialType === 5,
  };
}

// 云盘 cover 也可能是编号或占位值，不能让它覆盖后面的有效图片链接。
function cloudCoverURL(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const value = candidate.trim();
    if (!/^https?:\/\//i.test(value)) continue;
    try {
      if (new URL(value).hostname) return value.replace(/^http:\/\//i, "https://");
    } catch (_) { /* 尝试下一个候选链接 */ }
  }
  return "";
}

export function cloudTrack(x = {}) {
  const song = x.simpleSong && typeof x.simpleSong === "object" ? x.simpleSong : {};
  // 云盘编号可能不同于匹配到的公共曲库编号，播放必须保留上传记录的 songId。
  const songId = [x.songId, song.id].map(sid).find((value) => /^\d+$/.test(value) && !/^0+$/.test(value)) || "";
  const mapped = track({
    ...song, id: songId, name: x.songName || song.name || x.fileName,
    ar: song.ar?.length ? song.ar : song.artists?.length ? song.artists : [{ name: x.artist || t("未知歌手") }],
    al: {
      ...(song.al || song.album || {}),
      name: x.album || song.al?.name || song.album?.name || t("未知专辑"),
      picUrl: cloudCoverURL(x.cover, song.al?.picUrl, song.album?.picUrl, song.al?.blurPicUrl, song.album?.blurPicUrl),
      blurPicUrl: "",
    },
  });
  // 公共曲库下架不代表用户自己的云盘文件不可播，授权由取播放地址的接口确认。
  return { ...mapped, unavailable: !songId };
}

/**
 * 评论：宿主的评论页按 MyGo Music 的 Comment 结构取数据。
 * beReplied 只会带回复链里的第一条（原评论），和宿主展示的「回复了…」一致。
 */
export function comment(x = {}, depth = 0) {
  const user = x.user || {};
  const replied = Array.isArray(x.beReplied) ? x.beReplied[0] : null;
  const floor = x.showFloorComment && typeof x.showFloorComment === "object" ? x.showFloorComment : null;
  const ipLocation = x.ipLocation;
  const location = typeof ipLocation === "string"
    ? ipLocation
    : ipLocation?.location || x.location || "";
  const replyCount = Math.max(0, Number(floor?.replyCount ?? x.replyCount ?? 0) || 0);
  const result = {
    id: sid(x.commentId),
    text: x.content || "",
    user: { id: sid(user.userId), name: user.nickname || "", imageUrl: image(user.avatarUrl) },
    time: x.time || 0,
    likes: x.likedCount || 0,
    liked: Boolean(x.liked),
    replyCount,
    location: String(location).trim(),
  };
  if (replied) {
    result.replyTo = {
      id: sid(replied.beRepliedCommentId),
      user: { name: replied.user?.nickname || "" },
      text: replied.content || "",
    };
  }
  const floorComments = Array.isArray(floor?.comments) ? floor.comments : [];
  if (floorComments.length && depth < 2) {
    result.replies = floorComments.map((item) => comment(item, depth + 1)).filter((item) => item.id || item.text);
    if (result.replyCount < result.replies.length) result.replyCount = result.replies.length;
  }
  return result;
}
