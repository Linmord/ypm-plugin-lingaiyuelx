import { hash33, sign } from './crypto.js';
import { scoped } from '../../shared/storage.js';
import { cappedTimeoutMs } from '../../shared/deadline.js';
import { credGet, credSet, credRemove } from '../../shared/credential-store.js';
import * as accounts from '../../shared/accounts.js';
const store = scoped('qq');
import { t } from './i18n.js';

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
export function fail(code, message, retryable = false) { throw Object.assign(new Error(t(message)), { code, retryable }); }
export function resourceId(value) {
  const s = String(value ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(s)) fail('unavailable', '无效的 QQ 音乐资源编号');
  return s;
}
export function session() {
  const active = accounts.current('qq');
  if (active) return active.credential?.musickey ? active.credential : {};
  return credGet('p:qq:session') || {};
}
export function epoch() { return credGet('p:qq:sessionEpoch') || 0; }
export function clearSession() {
  credSet('p:qq:sessionEpoch', epoch() + 1);
  credRemove('p:qq:session');
  credRemove('p:qq:account');
  store.remove('likedTracks');
}
export function requireAccount() {
  const active = accounts.current('qq');
  if (active) {
    if (!active.credential || !active.credential.musickey) fail('signIn', '请先登录QQ音乐');
    return {
      id: String(active.id),
      name: active.name || t('QQ音乐用户'),
      imageUrl: active.imageUrl || '',
    };
  }
  const user = credGet('p:qq:account');
  if (!session().musickey || !user) fail('signIn', '请先登录QQ音乐');
  return user;
}
/** 把多账号表里的当前账号同步到旧的单会话槽，避免其他读取 p:qq:session 的路径继续用上一个账号。 */
export function syncActiveQQSession() {
  const active = accounts.current('qq');
  if (!active || !active.credential || !active.credential.musickey) return false;
  const old = credGet('p:qq:account');
  if (old?.id && String(old.id) !== String(active.id)) {
    credSet('p:qq:sessionEpoch', epoch() + 1);
    store.remove('likedTracks');
  }
  credSet('p:qq:session', active.credential);
  credSet('p:qq:account', {
    id: String(active.id),
    name: active.name || t('QQ音乐用户'),
    imageUrl: active.imageUrl || '',
  });
  return true;
}
export function guid() {
  let value = store.get('guid');
  if (!value) { value = host.crypto.md5(`${Date.now()}:${Math.random()}`); store.set('guid', value); }
  return value;
}

export async function cgi(module, method, param = {}, options = {}) {
  const credential = options.session ?? session();
  const userId = credential.uin || '0';
  const numeric = Number(userId);
  const uin = Number.isSafeInteger(numeric) ? numeric : userId;
  const key = credential.musickey || '';
  const gTk = hash33(key, 5381);
  // 微信账号的 uin 是 2^60 偏移的编码 ID，服务端还需要 euin（加密 uin）才能认出账号。
  // QQ 号账号没有 euin，这两项不会出现在请求里。
  const euin = credential.euin || credential.encryptUin || '';
  const comm = options.platform === 'android'
    ? { ct: 11, cv: 20090008, v: 20090008, chid: '10003505', tmeAppID: 'qqmusic', guid: guid(), ...(key ? { qq: userId, authst: key } : {}), ...(euin ? { euin } : {}) }
    : options.platform === 'desktop' ? { ct: 19, cv: 2201, guid: guid(), uin, ...(euin ? { euin } : {}) }
    : { ct: 24, cv: 4747474, platform: 'yqq.json', uin, g_tk: gTk, g_tk_new_20200303: gTk, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, need_new_code: 1, ...(euin ? { euin } : {}) };
  let text = JSON.stringify({ comm: { ...comm, ...(key ? { tmeLoginType: credential.loginType || 6 } : {}), ...options.comm }, req_0: { module, method, param } });
  // JSON.stringify 把超过 2^53 的数字转成 Number 会丢精度（19 位微信 uin 就是这种）。
  // 调用方用 rawNumbers 指定要还原成裸数字字面量的字段，这里把占位字符串换回去。
  if (options.rawNumbers) {
    for (const [name, value] of Object.entries(options.rawNumbers)) {
      text = text.replace('"__RAW_' + name + '__"', String(value));
    }
  }
  const cookie = key ? `uin=${userId}; qqmusic_uin=${userId}; qm_keyst=${key}; qqmusic_key=${key}; guid=${guid()}; tmeLoginType=${credential.loginType || 6}${euin ? `; euin=${euin}` : ''}` : '';
  let response;
  const timeoutMs = cappedTimeoutMs(Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 15000);
  try {
    response = await fetch(`https://u.y.qq.com/cgi-bin/musics.fcg?_=${Date.now()}&sign=${sign(text)}`, {
      method: 'POST', body: text,
      headers: { 'Content-Type': 'application/json;charset=utf-8', Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com', 'User-Agent': options.platform === 'android' ? 'QQMusic 20090008(android 14)' : BROWSER_UA, ...(cookie ? { Cookie: cookie } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError') fail('failed', 'QQ音乐取址超时，请稍后重试', true);
    fail('failed', '无法连接QQ音乐，请检查网络或稍后重试', true);
  }
  if (!response.ok) fail('failed', t('QQ音乐服务暂时不可用（HTTP {status}），请稍后重试', { status: response.status }), response.status === 429 || response.status >= 500);
  let json;
  try { json = await response.json(); } catch (_) { fail('failed', 'QQ音乐返回了无法识别的响应，请稍后重试', true); }
  const result = json.req_0;
  const code = Number(json.code || result?.code || 0);
  if (code !== 0 || !result || !Object.prototype.hasOwnProperty.call(result, 'data')) {
    if ([301, 1000, 104400, 104401].includes(code)) fail('signIn', 'QQ音乐登录已失效，请重新登录');
    if ([20277, 20278, 20450].includes(code)) fail('signIn', 'QQ 音乐账号已被限制，请在官方 App 中检查后重试');
    if (code === 20279) fail('signIn', 'QQ 音乐登录设备数量已达上限，请在官方 App 中移除设备后重试');
    if (code === 104604) fail('failed', '操作过于频繁，请稍后再试', true);
    // 500003 / 500020 是接口级的临时拒绝；是否重试由具体调用方决定，避免在通用层叠加重试。
    if (code === 500003 || code === 500020) fail('failed', t('QQ 音乐暂时拒绝了这次请求（{code}），请稍后重试', { code }), true);
    // 10006 = 参数不合法。微信登录的 uin 是 19 位数字，转 Number 会丢精度导致这个错误。
    // 50026 = 凭据无效，通常是 token 已过期（有效期只有 300 秒）或已被兑换过。
    if (code === 10006) fail('failed', 'QQ音乐拒绝了登录参数（10006）：账号标识或扫码凭据格式不合法，请重新扫码');
    if (code === 50026) fail('failed', 'QQ音乐登录凭据已失效（50026）：扫码凭据有效期只有 5 分钟且只能兑换一次，请尽快重新扫码');
    if (code === 2000) fail('failed', 'QQ 音乐要求更新请求签名（2000），请更新插件后重试');
    if (code === 80105) fail('failed', 'QQ 音乐拒绝了这次操作（80105），请稍后重试');
    const error = new Error(t('QQ音乐请求失败（{code}）：{message}', {
      code,
      message: String(result?.data?.errMsg || result?.data?.msg || json.msg || t('请稍后重试')).slice(0, 120),
    }));
    error.code = 'failed';
    error.businessCode = code;
    error.retryable = code === 2001;
    error.data = result?.data;
    throw error;
  }
  return result.data;
}

/**
 * 红心等歌单写入走 QQ 音乐客户端（Android）通道。
 * 扫码登录拿到的是客户端 musickey，官网网页签名通道会以 80105 拒绝写入。
 */
export async function playlistWriteCgi(module, method, param = {}, credential = session()) {
  if (!credential || !credential.musickey) fail('signIn', '请先登录 QQ 音乐');
  const userId = String(credential.uin || '0');
  const key = credential.musickey;
  const euin = credential.encryptUin || credential.euin || '';
  const loginType = credential.loginType || 6;
  const comm = {
    ct: 11,
    cv: 20090008,
    v: 20090008,
    chid: '10003505',
    tmeAppID: 'qqmusic',
    guid: guid(),
    qq: userId,
    authst: key,
    tmeLoginType: loginType,
    ...(euin ? { euin } : {}),
  };
  const body = JSON.stringify({ comm, req_0: { module, method, param } });
  const cookie = `uin=${userId}; qqmusic_uin=${userId}; qm_keyst=${key}; qqmusic_key=${key}; guid=${guid()}; tmeLoginType=${loginType}${euin ? `; euin=${euin}` : ''}`;
  let response;
  try {
    response = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        'User-Agent': 'QQMusic 20090008(android 14)',
        Referer: 'https://y.qq.com/',
        Cookie: cookie,
        'Content-Type': 'application/json;charset=utf-8',
      },
      body,
      signal: AbortSignal.timeout(cappedTimeoutMs(15000)),
    });
  } catch (_) {
    fail('failed', '无法连接 QQ 音乐，请检查网络后重试', true);
  }
  if (!response.ok) {
    fail('failed', t('QQ 音乐服务暂时不可用（HTTP {status}），请稍后重试', { status: response.status }),
      response.status === 429 || response.status >= 500);
  }
  let json;
  try {
    json = await response.json();
  } catch (_) {
    fail('failed', 'QQ 音乐返回了无法识别的响应，请稍后重试', true);
  }
  const block = json?.req_0;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    fail('failed', 'QQ 音乐返回了无法识别的响应，请稍后重试', true);
  }
  const data = block.data && typeof block.data === 'object' ? block.data : null;
  const codes = [json?.code, block?.code, data?.code, data?.subcode, data?.retCode]
    .filter((code) => code !== undefined && code !== null);
  const bad = codes.find((code) => Number(code) !== 0);
  if (bad !== undefined) {
    const detail = block.msg || block.errMsg || data?.msg || data?.errMsg || json?.msg || '';
    const code = Number(bad);
    if ([301, 1000, 104400, 104401].includes(code)) fail('signIn', 'QQ 音乐登录已失效，请重新登录');
    if ([20277, 20278, 20450].includes(code)) fail('signIn', 'QQ 音乐账号已被限制，请在官方 App 中检查后重试');
    if (code === 20279) fail('signIn', 'QQ 音乐登录设备数量已达上限，请在官方 App 中移除设备后重试');
    if (code === 104604) fail('failed', '操作过于频繁，请稍后再试', true);
    if (code === 2000) fail('failed', 'QQ 音乐要求更新请求签名（2000），请更新插件后重试');
    if (code === 80105) fail('failed', 'QQ 音乐拒绝了这次红心操作（80105），请稍后重试');
    fail('failed', t('QQ音乐请求失败（{code}）：{message}', {
      code,
      message: String(detail || t('请稍后重试')).slice(0, 120),
    }));
  }
  const hasSuccess = (block.code !== undefined && Number(block.code) === 0) ||
    (data && data.retCode !== undefined && Number(data.retCode) === 0);
  if (!hasSuccess) fail('failed', 'QQ 音乐没有返回操作结果，请稍后刷新重试');
  return data || {};
}

export function credentialFrom(data) {
  const source = { ...(data?.data && typeof data.data === 'object' ? data.data : {}), ...data };
  const id = [source.str_musicid, source.musicid, source.uin].find((x) => typeof x === 'string' && /^\d+$/.test(x) && x !== '0')
    || [source.musicid, source.uin].find((x) => Number.isSafeInteger(x) && x > 0);
  if (!id || typeof source.musickey !== 'string' || !source.musickey) fail('signIn', 'QQ音乐未签发正式登录凭据，请重新扫码');
  const result = { uin: String(id), musickey: source.musickey, loginType: source.loginType ?? 6 };
  const encryptUin = source.encryptUin || source.encrypt_uin || source.euin;
  if (encryptUin) result.encryptUin = String(encryptUin);
  for (const key of [
    'refresh_token', 'refresh_key', 'openid', 'access_token', 'unionid', 'str_musicid',
    'expired_at', 'expired_in', 'musicid', 'first_login', 'keyExpiresIn', 'musickeyCreateTime',
  ]) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

export async function verify(credential = session(), check = () => {}) {
  if (!credential.musickey) fail('signIn', '请先登录QQ音乐');
  const data = await cgi('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, { session: credential, platform: 'android' });
  const nested = data?.data && typeof data.data === 'object' ? data.data : {};
  const profile = data?.profile && typeof data.profile === 'object' ? data.profile : {};
  const nestedProfile = nested?.profile && typeof nested.profile === 'object' ? nested.profile : {};
  const candidates = [
    data?.info, data?.userInfo, data?.user, profile.info,
    nested?.info, nested?.userInfo, nested?.user, nestedProfile.info,
    profile, nestedProfile, nested, data,
  ];
  const info = candidates.find((candidate) => candidate && typeof candidate === 'object' &&
    (candidate.nick || candidate.nickname || candidate.name || candidate.logo ||
      candidate.headurl || candidate.headUrl || candidate.avatar || candidate.uin || candidate.mid));
  if (!info) fail('signIn', '无法确认QQ音乐账号，请重新登录');
  check();
  const pick = (...values) => values.map((value) => String(value ?? '').trim()).find(Boolean) || '';
  const encryptUin = pick(
    data?.encryptUin, data?.encrypt_uin, profile.encryptUin, profile.encrypt_uin,
    nested?.encryptUin, nested?.encrypt_uin, nestedProfile.encryptUin, nestedProfile.encrypt_uin,
    info.encryptUin, info.encrypt_uin, credential.encryptUin, credential.euin
  );
  const logo = pick(info.logo, info.headurl, info.headUrl, info.avatar, info.avatarUrl, info.head_pic);
  const user = {
    id: credential.uin,
    name: pick(info.nick, info.nickname, info.name) || t('QQ音乐用户'),
    imageUrl: logo ? logo.replace(/^http:/i, 'https:') : '',
  };
  const enriched = { ...credential };
  if (encryptUin) enriched.encryptUin = encryptUin;
  const active = accounts.current('qq');
  if (active && String(active.id) === String(user.id)) {
    const old = credGet('p:qq:account');
    if (old?.id !== user.id) store.remove('likedTracks');
    credSet('p:qq:session', enriched);
    credSet('p:qq:account', user);
  }
  return user;
}

/**
 * 网页版接口（c.y.qq.com/fcgi-bin）：不需要登录，也不走 musicu.fcg。
 * 分类歌单这类公开数据只有网页版接口提供。
 */
export async function webGet(path, params = {}) {
  const query = new URLSearchParams({
    format: 'json', inCharset: 'utf8', outCharset: 'utf-8', notice: '0',
    platform: 'yqq.json', needNewCode: '0', ...params,
  });
  const url = 'https://c.y.qq.com' + path + '?' + query.toString();
  let response;
  try {
    response = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Referer: 'https://y.qq.com/' },
      signal: AbortSignal.timeout(cappedTimeoutMs(15000)),
    });
  } catch (_) { fail('failed', '无法连接QQ音乐，请检查网络或稍后重试', true); }
  if (!response.ok) fail('failed', t('QQ音乐服务暂时不可用（HTTP {status}）', { status: response.status }), response.status >= 500);
  let json;
  try { json = await response.json(); } catch (_) { fail('failed', 'QQ音乐返回了无法识别的响应，请稍后重试', true); }
  const code = Number(json.code ?? 0);
  if (code !== 0) fail('failed', t('QQ音乐请求失败（{code}）：{message}', { code, message: String(json.message || json.msg || t('请稍后重试')).slice(0, 120) }));
  // 网页版接口有的把结果放在 data 里（分类歌单），有的直接返回顶层字段（公开歌单详情）。
  return json.data ?? json;
}
