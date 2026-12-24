// 播客页面、电台详情与节目播放。
// 接口与 ID 结构来自 EricStoneChina/ypm-plugin-neteasecloudmusic v0.4.0（MIT，见 LICENSE-ERICSTONE），
// 原始参考：hubandad/mygo-music-netease 与 NeteaseCloudMusicApiEnhanced/api-enhanced v4.42.0（MIT）。
import { remainingMs } from "../../shared/deadline.js";
import { cleanErrorText } from "../../shared/error-text.js";

export const PODCASTS_PAGE = "podcasts";
const RADIO_PREFIX = "podcast-radio:";
const PROGRAM_PREFIX = "podcast-program:";
const PAGE_SIZE = 30;

export const isPodcastPage = (page) => page === PODCASTS_PAGE || String(page).startsWith(`${PODCASTS_PAGE}:`);
export const isPodcastPlaylist = (id) => String(id).startsWith(RADIO_PREFIX);
export const isPodcastTrack = (id) => String(id).startsWith(PROGRAM_PREFIX);

function neteaseId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  const text = String(value ?? "");
  return /^[1-9]\d*$/.test(text) ? text : "";
}

function parseOffset(value) {
  const offset = Number(value ?? 0);
  return Number.isSafeInteger(offset) && offset >= 0 && offset % PAGE_SIZE === 0 ? offset : null;
}

function radioPage(id, offset = 0) {
  return `${RADIO_PREFIX}${id}${offset ? `:${offset}` : ""}`;
}

function parseRadioPage(id) {
  const match = /^podcast-radio:([1-9]\d*)(?::([1-9]\d*))?$/.exec(String(id));
  const offset = parseOffset(match?.[2]);
  return match && offset !== null ? { radioId: match[1], offset } : null;
}

function programId(id) {
  return isPodcastTrack(id) ? neteaseId(String(id).slice(PROGRAM_PREFIX.length)) : "";
}

const programUrl = (id) => `https://music.163.com/#/program?id=${id}`;
const rowsOf = (value) => Array.isArray(value) ? value : [];
const yes = (value) => value === true || value === 1 || value === "1";

function hasMore(body, rows, offset, total) {
  if (!rows.length) return false;
  const flag = body.more ?? body.hasMore;
  return flag == null ? Number(total) > offset + rows.length : yes(flag);
}

function requiresPurchase(resource) {
  return yes(resource?.needPay) || Number(resource?.price) > 0 || Number(resource?.originalPrice) > 0 ||
    Number(resource?.programFeeType) > 0 || resource?.feeInfo?.buyed != null ||
    Number(resource?.feeInfo?.price) > 0 || Number(resource?.feeInfo?.originalPrice) > 0;
}

function purchased(resource) {
  return yes(resource?.buyed) || yes(resource?.feeInfo?.buyed);
}

function blocked(program, radio = program?.radio) {
  if (program?.canPlay === false || program?.freeTrialInfo || Number(program?.mainSong?.privilege?.st) < 0) return true;
  const paidRadio = requiresPurchase(radio) || requiresPurchase(program?.radio);
  const paidProgram = requiresPurchase(program) || Number(program?.mainSong?.fee) === 4;
  return (paidRadio || paidProgram) && !purchased(program) && !(paidRadio && purchased(radio));
}

export function createPodcasts({ api, trackOf, playlistOf, t, openURL, sessionRevision = () => 0 }) {
  function unavailable(message = "这个节目当前无法完整播放") {
    throw Object.assign(new Error(t(message)), { code: "unavailable" });
  }

  function radioCard(radio) {
    return {
      ...playlistOf({
        id: radioPage(neteaseId(radio.id)),
        name: radio.name || t("未命名电台"),
        picUrl: radio.picUrl,
        description: radio.desc || radio.copywriter,
        creator: radio.dj,
        trackCount: radio.programCount,
        playCount: radio.playCount,
      }),
      mine: false,
      saved: false,
      fixed: true,
    };
  }

  async function browse({ page = PODCASTS_PAGE } = {}) {
    const match = /^podcasts(?::(hot|[1-9]\d*)(?::([1-9]\d*))?)?$/.exec(page);
    const offset = parseOffset(match?.[2]);
    if (!match || offset === null) unavailable("这个播客页面不可用");
    const categoryId = neteaseId(match[1]);
    const catalogPage = (category = categoryId, start = 0) => start
      ? `${PODCASTS_PAGE}:${category || "hot"}:${start}`
      : category ? `${PODCASTS_PAGE}:${category}` : PODCASTS_PAGE;
    const [body, categories] = await Promise.all([
      api(categoryId ? "/api/djradio/hot" : "/api/djradio/hot/v1", {
        ...(categoryId ? { cateId: categoryId } : {}), limit: PAGE_SIZE, offset,
      }),
      api("/api/djradio/category/get").catch((e) => {
        console.warn('[netease] 读取播客分类失败：' + cleanErrorText(e));
        return null;
      }),
    ]);
    const radios = rowsOf(body.djRadios);
    const hot = { title: t("热门电台"), page: PODCASTS_PAGE, selected: !categoryId };
    const options = rowsOf(categories?.categories).filter((item) => neteaseId(item?.id) && item.name)
      .map((item) => ({ title: item.name, page: catalogPage(neteaseId(item.id)), selected: neteaseId(item.id) === categoryId }));
    const filters = [[hot, ...options]];
    const controls = [];
    if (offset) controls.push({ title: t("上一页"), page: catalogPage(categoryId, offset - PAGE_SIZE) });
    if (hasMore(body, radios, offset, body.count)) {
      controls.push({ title: t("下一页"), page: catalogPage(categoryId, offset + PAGE_SIZE) });
    }
    if (controls.length) filters.push(controls);
    const category = options.find((item) => item.selected);
    return {
      filters,
      sections: [{ title: category?.title || hot.title, style: "grid", playlists: radios.filter((item) => neteaseId(item?.id)).map(radioCard) }],
    };
  }

  function episodeTrack(program, radio, showId) {
    const id = neteaseId(program?.id);
    if (!id) return null;
    const song = program.mainSong;
    const audioId = neteaseId(song?.id);
    const artist = program.dj?.nickname || radio.dj?.nickname || radio.name;
    const name = program.name || song?.name || t("未命名节目");
    const mapped = trackOf({
      id: PROGRAM_PREFIX + id,
      name,
      dt: song?.dt ?? song?.duration ?? program.duration,
      ar: artist ? [{ name: artist }] : [],
      al: { name: radio.name, picUrl: program.coverUrl || radio.picUrl },
    }, song?.privilege);
    return {
      ...mapped,
      url: programUrl(id),
      showId,
      description: program.description,
      unavailable: Boolean(mapped?.unavailable || !audioId || blocked(program, radio)),
    };
  }

  async function playlist({ id }) {
    const page = parseRadioPage(id);
    if (!page) unavailable("这个播客页面不可用");
    const { radioId, offset } = page;
    const [detail, body] = await Promise.all([
      api("/api/djradio/v2/get", { id: radioId }),
      api("/api/dj/program/byradio", { radioId, limit: PAGE_SIZE, offset, asc: false }),
    ]);
    const radio = detail.data;
    if (neteaseId(radio?.id) !== radioId) unavailable("这个电台当前不可用");
    const programs = rowsOf(body.programs);
    const more = hasMore(body, programs, offset, body.count ?? radio.programCount);
    const pageId = radioPage(radioId, offset);
    // 只读歌单的右键菜单可能拿不到当前歌单 ID，把 showId 随曲目保留，
    // 这样缓存过的歌曲行也能据此翻页。
    const showId = more ? `${pageId}:more` : pageId;
    const tracks = programs.map((program) => episodeTrack(program, radio, showId)).filter(Boolean);
    const card = radioCard(radio);
    const hasPaging = offset > 0 || more;
    return {
      ...card,
      id: pageId,
      name: hasPaging ? `${card.name} · ${t("第 {page} 页", { page: offset / PAGE_SIZE + 1 })}` : card.name,
      description: [card.description, hasPaging ? t("在节目右键菜单中翻页") : ""].filter(Boolean).join("\n"),
      trackCount: tracks.length,
      tracks,
    };
  }

  async function stream({ id, deadline }) {
    const programKey = programId(id);
    if (!programKey) unavailable();
    const revision = sessionRevision();
    const { program } = await api("/api/dj/program/detail", { id: programKey }, { timeoutMs: remainingMs(deadline) });
    const audioId = neteaseId(program?.mainSong?.id);
    if (neteaseId(program?.id) !== programKey || !audioId || revision !== sessionRevision()) unavailable();
    const radioId = neteaseId(program.radio?.id);
    // 节目数据可能缺少所属电台的付费与购买信息，单独补查一次电台详情。
    const radio = radioId ? (await api("/api/djradio/v2/get", { id: radioId }, { timeoutMs: remainingMs(deadline) })).data : program.radio;
    if ((radioId && neteaseId(radio?.id) !== radioId) || blocked(program, radio) || revision !== sessionRevision()) unavailable();
    const result = await api("/api/song/enhance/player/url/v1", { ids: `[${audioId}]`, level: "standard", encodeType: "flac" }, { timeoutMs: remainingMs(deadline) });
    const source = rowsOf(result.data).find((item) => neteaseId(item?.id) === audioId);
    if (Number(source?.code) !== 200 || typeof source?.url !== "string" || !/^https?:\/\/[^\s/]+/i.test(source.url) ||
        source.freeTrialInfo || Number(source.freeTrialPrivilege?.listenType) === 1 || revision !== sessionRevision()) unavailable();
    return {
      url: source.url.replace(/^http:/i, "https:"),
      type: source.type ? String(source.type).toLowerCase() : undefined,
      quality: source.level || "standard",
      bitRate: source.br ? Math.round(source.br / 1000) : undefined,
      size: source.size || undefined,
    };
  }

  function trackMenu({ track, playlist } = {}) {
    const items = [];
    if (programId(track?.id)) {
      const context = String(track.showId ?? "");
      const currentPageId = context.replace(/:more$/, "");
      const playlistPage = parseRadioPage(playlist);
      const page = playlistPage || parseRadioPage(currentPageId);
      if (page) {
        const { radioId, offset } = page;
        if (offset) {
          items.push({ id: radioPage(radioId, offset - PAGE_SIZE), title: t("上一页"), icon: "arrow-left" });
        }
        if (context === `${radioPage(radioId, offset)}:more`) {
          items.push({ id: radioPage(radioId, offset + PAGE_SIZE), title: t("下一页"), icon: "arrow-right" });
        }
      }
      if (openURL) items.push({ id: "open-podcast-program", title: t("在网易云音乐网页打开") });
    }
    return { items, hide: ["like", "addToPlaylist", "similar", "dislike"] };
  }

  function menuAction({ id, track, playlist }) {
    const permitted = trackMenu({ track, playlist }).items.some((item) => item.id === id);
    if (!permitted) unavailable("这个播客页面不可用");
    if (id === "open-podcast-program") {
      openURL(programUrl(programId(track.id)));
      return {};
    }
    return { open: { kind: "playlist", id } };
  }

  return { browse, playlist, stream, trackMenu, menuAction };
}
