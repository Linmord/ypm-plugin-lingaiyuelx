// 仅请求网易云自己的接口。Cookie 不会交给音频 CDN，也不打印到日志。
import { t } from "./i18n.js";
import { scoped, setting } from '../../shared/storage.js';
import { isConsoleAlive } from '../../shared/console-state.js';
import { cappedTimeoutMs } from '../../shared/deadline.js';
import { cleanErrorText } from '../../shared/error-text.js';
import { credGet, credSet, credRemove } from '../../shared/credential-store.js';
import * as accounts from '../../shared/accounts.js';
const store = scoped('netease');
const ORIGIN = "https://interfacepc.music.163.com";
const KEY = "e82ckenh8dichen8";
const SEPARATOR = "-36cd479b6b5-";

export function fail(code, message, retryable = false) {
  throw Object.assign(new Error(t(message)), { code, retryable });
}

export function id(value) {
  const s = String(value ?? "");
  if (!/^\d+$/.test(s)) fail("unavailable", "无效的网易云资源编号");
  return s;
}

function pairs(text) {
  const jar = {};
  for (const part of String(text || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

export function session() { return credGet('p:netease:cookies') || {}; }
export function hasSession() { return Boolean(session().MUSIC_U); }

export function resetSession() {
  credSet('p:netease:sessionEpoch', (credGet('p:netease:sessionEpoch') || 0) + 1);
  credRemove('p:netease:cookies');
  credRemove('p:netease:account');
  for (const key of ["likedIds", "likedAt", "likedListId"]) store.remove(key);
}

export function ensureNeteaseMigrated() {
  try {
    if (accounts.list('netease').length) return;
    const cookies = credGet('p:netease:cookies');
    const account = credGet('p:netease:account');
    if (cookies && cookies.MUSIC_U && account && account.id) {
      accounts.upsert('netease', {
        id: String(account.id),
        name: account.name || '',
        imageUrl: account.imageUrl || '',
        credential: { cookies, account },
      });
    }
  } catch (_) { /* 迁移失败不影响当前会话 */ }
}

export function applyActiveNeteaseSession() {
  ensureNeteaseMigrated();
  const current = accounts.current('netease');
  if (!current) return;
  const sessionAccount = credGet('p:netease:account');
  if (hasSession() && sessionAccount && String(sessionAccount.id) === String(current.id)) return;
  const credential = current.credential || {};
  if (credential.cookies && credential.cookies.MUSIC_U && credential.account && credential.account.id) {
    credSet('p:netease:sessionEpoch', (credGet('p:netease:sessionEpoch') || 0) + 1);
    credSet('p:netease:cookies', credential.cookies);
    credSet('p:netease:account', credential.account);
    for (const key of ["likedIds", "likedAt", "likedListId"]) store.remove(key);
  }
}

export function requireAccount() {
  const account = credGet('p:netease:account');
  if (!hasSession() || !account) fail("signIn", "请先登录网易云音乐");
  return account;
}

export async function api(path, data = {}, options = {}) {
  if (!/^\/api\/[A-Za-z0-9/_-]+$/.test(path)) fail("failed", "无效的接口路径");
  const jar = options.cookies ?? session();
  const epoch = credGet('p:netease:sessionEpoch') || 0;
  let deviceId = store.get("deviceId");
  if (!deviceId) {
    deviceId = host.crypto.md5(`${Date.now()}:${Math.random()}`);
    store.set("deviceId", deviceId);
  }
  const header = {
    os: "pc", appver: "3.1.17.204416", deviceId, versioncode: "140", mobilename: "",
    buildver: String(Math.floor(Date.now() / 1000)),
    osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
    channel: "netease", resolution: "1920x1080", __csrf: jar.__csrf || "",
    requestId: `${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    ...jar,
  };
  const text = JSON.stringify({ ...data, header, e_r: false });
  const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const params = host.crypto.aesEcbEncrypt(KEY, `${path}${SEPARATOR}${text}${SEPARATOR}${digest}`);
  let response;
  try {
    response = await fetch(ORIGIN + path.replace(/^\/api\//, "/eapi/"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Referer": "https://music.163.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        "Cookie": Object.entries(header).map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: new URLSearchParams({ params }).toString(),
      signal: AbortSignal.timeout(cappedTimeoutMs(options.timeoutMs ?? 20000)),
    });
  } catch (_) { fail("failed", "无法连接网易云音乐，请检查网络或稍后重试", true); }
  if (!response.ok) {
    if (response.status === 401) fail("signIn", "网易云登录已失效，请重新登录");
    fail("failed", t("网易云服务暂时不可用（HTTP {status}），请稍后重试", { status: response.status }), response.status === 429 || response.status >= 500);
  }
  let result;
  try { result = await response.json(); }
  catch (_) { fail("failed", "网易云返回了无法识别的响应，请稍后重试", true); }
  const code = Number(result.code ?? 200);
  // 扫码的等待、已扫码、过期状态不是通用接口错误。
  if (!options.raw && code !== 200) {
    if ([301, 302, 401].includes(code)) fail("signIn", "网易云登录已失效，请重新登录");
    if (code === -462 || code === 405) fail("failed", "网易云要求安全验证，请先在网易云官方客户端完成验证，再稍后扫码重试");
    fail("failed", t("网易云请求失败（{code}）：{message}", { code, message: String(result.message || result.msg || t("请稍后重试")).slice(0, 180) }));
  }
  const cookies = { ...jar };
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";", 1)[0];
    Object.assign(cookies, pairs(pair));
  }
  // 退出登录后，旧的在途请求不能把已清除的会话写回来。
  if (options.persist !== false && (credGet('p:netease:sessionEpoch') || 0) === epoch) {
    const current = session();
    for (const line of response.headers.getSetCookie()) Object.assign(current, pairs(line.split(";", 1)[0]));
    credSet('p:netease:cookies', current);
  }
  return options.withCookies ? { result, cookies } : result;
}

// 播放上报走 osx 身份的 clientlog eapi，第三方播放器的收听才会进入网易云播放记录与听歌排行。
// 上报失败不抛错，播放不能因为上报失败而中断。
const CLIENT_LOG_ORIGIN = "https://clientlog.music.163.com";
const CLIENT_LOG_PATH = "/api/feedback/weblog";

export async function report(logs) {
  const jar = session();
  if (!jar.MUSIC_U || !Array.isArray(logs) || !logs.length) return false;
  // 播放器运行时走系统代理时 clientlog 经常静默连不上，优先经本地控制台直连上报。
  if (typeof host !== "undefined" && host && host.__console !== true && isConsoleAlive()) {
    try {
      const bridge = await fetch("http://127.0.0.1:47800/api/netease/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ logs }),
        signal: AbortSignal.timeout(cappedTimeoutMs(2500)),
      });
      if (bridge.ok) {
        const data = await bridge.json().catch((e) => {
          console.warn('[netease] 解析控制台上报响应失败，回落直连：' + cleanErrorText(e));
          return null;
        });
        if (data?.ok) return true;
      }
    } catch (_) { /* 控制台不在时回落直连 */ }
  }
  let deviceId = store.get("deviceId");
  if (!deviceId) {
    deviceId = host.crypto.md5(`${Date.now()}:${Math.random()}`);
    store.set("deviceId", deviceId);
  }
  const header = {
    osver: "15.5", deviceId, os: "osx", appver: "3.1.10.5100", versioncode: "140",
    mobilename: "", buildver: String(Math.floor(Date.now() / 1000)), resolution: "1920x1080",
    __csrf: jar.__csrf || "", channel: "netease",
    requestId: `${Date.now()}_${Math.floor(Math.random() * 10000)}`, ...jar,
  };
  const text = JSON.stringify({ logs: JSON.stringify(logs), e_r: false, header });
  const digest = host.crypto.md5(`nobody${CLIENT_LOG_PATH}use${text}md5forencrypt`);
  const params = host.crypto.aesEcbEncrypt(KEY, `${CLIENT_LOG_PATH}${SEPARATOR}${text}${SEPARATOR}${digest}`);
  try {
    const response = await fetch(CLIENT_LOG_ORIGIN + CLIENT_LOG_PATH.replace(/^\/api\//, "/eapi/"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Cookie: Object.entries(header).map(([key, value]) => `${key}=${value}`).join("; "),
      },
      body: new URLSearchParams({ params }).toString(),
      signal: AbortSignal.timeout(cappedTimeoutMs(4000)),
    });
    return response.ok;
  } catch (_) {
    return false;
  }
}

export async function verify(cookies = session(), checkCurrent = () => {}) {
  const epoch = credGet('p:netease:sessionEpoch') || 0;
  const { result, cookies: updated } = await api("/api/w/nuser/account/get", {}, {
    cookies, persist: false, withCookies: true,
  });
  const p = result.profile;
  if ((credGet('p:netease:sessionEpoch') || 0) !== epoch) fail("signIn", "登录状态已变化，请重新扫码");
  checkCurrent();
  if (!p?.userId || !updated.MUSIC_U) fail("signIn", "无法确认网易云账号，请重新登录");
  const account = { id: String(p.userId), name: p.nickname || t("网易云用户"), imageUrl: p.avatarUrl || "" };
  credSet('p:netease:cookies', updated);
  const old = credGet('p:netease:account');
  if (old?.id !== account.id) {
    store.remove("likedIds");
    store.remove("likedAt");
    store.remove("likedListId");
  }
  credSet('p:netease:account', account);
  return account;
}
