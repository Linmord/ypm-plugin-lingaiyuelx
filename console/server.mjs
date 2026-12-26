#!/usr/bin/env node
// 多音源播放器 · 本地管理控制台
//
// 为什么需要它：YesPlayMusic 宿主只有一个账号槽位，两个音源的登录无法在应用内切换。
// 插件能访问 127.0.0.1（已实测），所以把账号管理搬到本地网页，直接读写插件的 storage.json。
import http from 'node:http';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { installHost } from './host-shim.mjs';
import { manualCommand, planTerminalWindow } from './logcmd.mjs';
import { createSourceManager } from './sources.mjs';
import { bulkBackendAction, bulkSharedBackendsAction, bulkAllBackendAction, validateEvaluationBackends, applyEvaluationResultAction, CROSS_SOURCE_BULK_ACTIONS, normalizeCrossSourceBulkAction } from './backends.mjs';
import { summarizeSharedBackends } from '../shared/lx-backends.js';
import { withRemoved } from '../shared/accounts.js';
import { normalizeQualityMode } from '../shared/audio-probe.js';
import { unmaskText } from '../shared/unmask.js';
import { cleanErrorText } from '../shared/error-text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 47800);
let evaluationApplyInFlight = false;

function argValue(flag) {
  const at = process.argv.indexOf(flag);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : '';
}

function cleanDir(value) {
  return value ? path.resolve(String(value)) : '';
}

function parentRoot(dir, folder) {
  if (!dir) return '';
  const parent = path.dirname(dir);
  return path.basename(parent).toLowerCase() === folder.toLowerCase() ? path.dirname(parent) : '';
}

// 3.2 的 Go 版使用 YesPlayMusic-go；3.0 / 3.1 的 Flutter 版使用 YesPlayMusic。
// 正常由宿主拉起时，优先使用 host.dir / host.dataDir，不再靠目录名猜。
function appRootCandidates() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  switch (process.platform) {
    case 'win32': {
      const base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      return ['YesPlayMusic-go', 'YesPlayMusic-go-dev', 'YesPlayMusic'].map((name) => path.join(base, name));
    }
    case 'darwin': {
      const base = path.join(home, 'Library', 'Application Support');
      return ['YesPlayMusic-go', 'YesPlayMusic-go-dev', 'YesPlayMusic'].map((name) => path.join(base, name));
    }
    default: {
      const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      const data = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
      return [
        path.join(config, 'YesPlayMusic-go'),
        path.join(config, 'YesPlayMusic-go-dev'),
        path.join(data, 'YesPlayMusic'),
      ];
    }
  }
}

// 由插件 spawn 时 HERE 就是插件目录里的 console/，上一级永远是正确的插件根。
const PLUGIN_DIR = cleanDir(argValue('--plugin-dir') || process.env.PLUGIN_DIR) || path.resolve(HERE, '..');
const PLUGIN_ID = (() => {
  try {
    return JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).id || 'multisource';
  } catch {
    return 'multisource';
  }
})();

function findInstalledRoot(id) {
  const roots = appRootCandidates();
  for (const root of roots) {
    if (existsSync(path.join(root, 'plugins', id, 'plugin.json'))) return root;
  }
  for (const root of roots) {
    if (existsSync(path.join(root, 'plugin-data', id))) return root;
  }
  return roots[0];
}

const explicitDataDir = cleanDir(argValue('--data-dir') || process.env.DATA_DIR);
const rootFromPlugin = parentRoot(PLUGIN_DIR, 'plugins');
const rootFromData = parentRoot(explicitDataDir, 'plugin-data');
const ROOT = cleanDir(process.env.YPM_APP_ROOT) || rootFromPlugin || rootFromData || findInstalledRoot(PLUGIN_ID);
const DATA_DIR = explicitDataDir || path.join(ROOT, 'plugin-data', PLUGIN_ID);
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DIAG_LOG_FILE = path.join(DATA_DIR, 'files', 'logs', 'diagnostics.log');
const HOST_LOG_FILE = path.join(ROOT, 'logs', 'app.log');
const LOGTAIL_SCRIPT = path.join(HERE, 'logtail.mjs');

// 由插件启动时传入 --parent <pid>：父进程没了就自己退出，
// 避免宿主异常结束留下孤儿进程占着端口。
// 默认看护父进程：宿主 spawn 出来的子进程，ppid 就是宿主进程。
// 宿主被强杀时不会替我们收进程，所以自己盯着。
const PARENT_PID = (() => {
  const arg = Number(argValue('--parent'));
  if (arg > 0) return arg;
  // 手动从 bat 启动时 ppid 是 cmd，父进程一关也该退出，行为一致
  return process.ppid || 0;
})();
if (PARENT_PID && PARENT_PID > 0) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch (_) {
      log('父进程已退出（pid ' + PARENT_PID + '），控制台自动关闭');
      process.exit(0);
    }
  }, 2000).unref();
}

const PROVIDERS = ['netease', 'qq'];
const LABEL = { netease: '网易云音乐', qq: 'QQ 音乐' };
const EVALUATION_TRACK_LIMIT = 600;
const evaluationTracks = new Map();
const QQ_IMAGE_ROOTS = ['qq.com', 'gtimg.cn', 'qlogo.cn'];
const QQ_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

const PROBE_FILE = path.join(process.env.TEMP || '/tmp', 'ypm-probe.log');
const log = (msg) => {
  const line = new Date().toISOString().slice(11, 19) + ' ' + msg;
  console.log(line);
  try { appendFileSync(PROBE_FILE, line + '\n', 'utf8'); } catch { /* 落盘失败不影响主流程 */ }
};
// 第三方洛雪脚本偶尔会抛出没人接管的异步拒绝；控制台不能因此退出
process.on('unhandledRejection', (reason) => {
  log('捕获未处理的异步错误（已忽略）: ' + (reason && reason.message ? reason.message : String(reason)));
});
// 插件里的 console.log 走的是本进程 stdout，重定向到文件时可能被缓冲；
// 这里同步镜像一份到独立文件，扫码探针才不会丢。
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    try {
      appendFileSync(PROBE_FILE, new Date().toISOString().slice(11, 19) + ' [' + level + '] ' + args.map(String).join(' ') + '\n', 'utf8');
    } catch { /* 忽略 */ }
  };
}

function readPluginSettingDefaults() {
  try {
    const plugin = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
    const defaults = {};
    for (const item of Array.isArray(plugin.settings) ? plugin.settings : []) {
      if (!item || !item.key || !Object.prototype.hasOwnProperty.call(item, 'default')) continue;
      defaults[item.key] = item.default;
    }
    if (!Object.prototype.hasOwnProperty.call(defaults, 'sourceMode')) defaults.sourceMode = 'builtin:hebijunge/musicfree-plugins';
    return defaults;
  } catch {
    return { sourceMode: 'builtin:hebijunge/musicfree-plugins' };
  }
}
const PLUGIN_SETTING_DEFAULTS = readPluginSettingDefaults();
function readStoredSettings() {
  if (!existsSync(SETTINGS_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
function readSettings() {
  return { ...PLUGIN_SETTING_DEFAULTS, ...readStoredSettings() };
}
function writeSettings(next) {
  // 数据目录可能还不存在（首次运行、或用户指了一个新路径），先建再写
  const prevProvider = String(readStoredSettings().activeProvider || '').trim();
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  // 平台真的变了才同步插件 storage 的覆盖值：否则播放器菜单切换留下的覆盖值
  // 会盖掉控制台刚选的平台，状态页看起来像点了没反应。
  try {
    const name = String(next?.activeProvider || '').trim();
    if (name !== prevProvider && ['netease', 'qq'].includes(name) && typeof hostBridge !== 'undefined') {
      hostBridge.storage.set('p:core:providerOverride', name);
    }
  } catch (e) {
    console.warn('[console] 同步平台覆盖值到插件存储失败：' + cleanErrorText(e));
  }
}
function forceProviderOverride(name) {
  try {
    if (['netease', 'qq'].includes(name) && typeof hostBridge !== 'undefined') hostBridge.storage.set('p:core:providerOverride', name);
  } catch (e) {
    console.warn('[console] 写入平台覆盖值失败：' + cleanErrorText(e));
  }
}
function migrateLegacySettings() {
  const current = readStoredSettings();
  const next = { ...current };
  let changed = false;
  for (const key of ['quality', 'qq:quality', 'netease:quality']) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    const normalized = normalizeQualityMode(next[key]);
    if (normalized && normalized !== next[key]) {
      next[key] = normalized;
      changed = true;
    }
  }
  if (changed) writeSettings(next);
}
migrateLegacySettings();

// 登录二维码状态：宿主用 signInPrompt 推给 UI，这里转成轮询接口
const prompts = { netease: null, qq: null };
const loginState = {
  netease: { status: 'idle', message: '' },
  qq: { status: 'idle', message: '' },
};

const hostBridge = installHost({
  dataDir: DATA_DIR,
  pluginDir: PLUGIN_DIR,
  getSettings: readSettings,
  onPrompt: (value) => {
    // 只有 pending 的登录才接受二维码；取消后插件后台还在推，
    // 不拦住的话刷新页面二维码会复活。
    const who = activeLogin;
    if (!who || !loginState[who] || loginState[who].status !== 'pending') return;
    if (value && value.qr) {
      const qr = String(value.qr);
      // 防止旧登录的 prompt 串到新登录的卡片上：
      // 网易云的码是 music.163.com 的 URL，QQ 的是 base64 图片。
      const neteaseQr = qr.includes('music.163.com') || qr.includes('codekey=');
      const qqQr = qr.startsWith('data:image');
      if (who === 'qq' && neteaseQr) return;
      if (who === 'netease' && qqQr) return;
      prompts[who] = { qr, text: value.text || '' };
    }
    if (value && value.text) {
      const msg = String(value.text);
      // 纯文字提示也要防串台：文案里的平台名能识别来源
      const neteaseMsg = msg.includes('网易云');
      const qqMsg = msg.includes('微信') || msg.includes('QQ 登录') || msg.includes('手机 QQ');
      if (who === 'qq' && neteaseMsg) return;
      if (who === 'netease' && qqMsg) return;
      loginState[who].message = msg;
    }
  },
  onLog: (m) => log('[host] ' + m),
});

let activeLogin = null;

const pluginApi = () => import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href);
const sourceManager = createSourceManager({
  getApi: pluginApi,
  files: hostBridge.files,
  log,
  getSettings: readSettings,
});

function bumpLoginEpoch(name) {
  const key = 'p:' + name + ':sessionEpoch';
  const current = Number(hostBridge.storage.get(key)) || 0;
  hostBridge.storage.set(key, current + 1);
}

function markSignedIn(name) {
  const current = hostBridge.storage.get('p:core:hiddenProviders');
  const hidden = Array.isArray(current) ? current : [];
  hostBridge.storage.set('p:core:hiddenProviders', hidden.filter((item) => item !== name));
  hostBridge.storage.set('p:core:lastSignInProvider', name);
  hostBridge.storage.set('p:core:shownProvider', name);
}

const modules = new Map();
const providerFailures = new Map();
async function provider(name) {
  if (modules.has(name)) return modules.get(name);
  if (providerFailures.has(name)) throw providerFailures.get(name);
  const file = path.join(PLUGIN_DIR, 'providers', name, 'api.js');
  try {
    if (!existsSync(file)) throw new Error('找不到 provider: ' + name);
    const mod = await import(pathToFileURL(file).href);
    modules.set(name, mod);
    return mod;
  } catch (e) {
    // 失败也做负缓存并只记一次 warn：status 被页面定时轮询，坏掉的音源不能每次刷新都刷日志。
    providerFailures.set(name, e);
    console.warn('[console] 加载音源「' + name + '」失败：' + cleanErrorText(e));
    throw e;
  }
}

let qqModelPromise = null;
function loadQqModels() {
  if (!qqModelPromise) {
    qqModelPromise = import(pathToFileURL(path.join(PLUGIN_DIR, 'providers', 'qq', 'models.js')).href)
      .catch((e) => {
        console.warn('[console] 加载 QQ 模型失败：' + cleanErrorText(e));
        return null;
      });
  }
  return qqModelPromise;
}

function projectEvaluationTrack(track) {
  return {
    key: track.key,
    provider: track.provider || '',
    id: track.id || '',
    platform: track.platform || '',
    title: track.title || '',
    artist: track.artist || '',
    album: track.album || '',
    durationSec: Number(track.durationSec) || 0,
    sample: Boolean(track.sample),
  };
}

function rememberEvaluationTrack(track) {
  if (!track || !track.key) return;
  evaluationTracks.delete(track.key);
  evaluationTracks.set(track.key, track);
  while (evaluationTracks.size > EVALUATION_TRACK_LIMIT) {
    evaluationTracks.delete(evaluationTracks.keys().next().value);
  }
}

function buildEvaluationMusicInfo(track, platform) {
  const rawId = String(track.id || '');
  const duration = Math.max(0, Number(track.durationSec) || 0);
  const mediaMid = platform === 'tx' ? String(track.mediaMid || rawId) : rawId;
  const info = {
    id: rawId, musicId: rawId, songmid: rawId, rid: rawId,
    songId: rawId, songMid: rawId, mid: rawId,
    name: track.title || '', title: track.title || '',
    artist: track.artist || '', singer: track.artist || '',
    album: track.album || '', albumName: track.album || '',
    duration, interval: duration, source: platform,
    hash: rawId, FileHash: rawId, HQFileHash: '', SQFileHash: '',
  };
  if (platform === 'tx') {
    info.strMediaMid = mediaMid;
    info.mediaMid = mediaMid;
  }
  return info;
}

function initSampleTracks() {
  for (const sample of sourceManager.getSampleTracks()) {
    rememberEvaluationTrack({ ...sample, musicInfo: sample.musicInfo });
  }
}

async function searchEvaluationTracks(providerName, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!['qq', 'netease'].includes(providerName)) throw new Error('不支持的搜索平台');
  if (!query) return [];
  const mod = await provider(providerName);
  const result = await mod.search({ query, kind: 'tracks', offset: 0 });
  const items = Array.isArray(result && result.tracks) ? result.tracks : [];
  const platform = providerName === 'qq' ? 'tx' : 'wy';
  const models = providerName === 'qq' ? await loadQqModels() : null;
  const tracks = [];
  for (const item of items.slice(0, 30)) {
    const id = String(item && item.id || '').trim();
    if (!id) continue;
    const artist = Array.isArray(item.artists)
      ? item.artists.map((entry) => entry && entry.name).filter(Boolean).join(' / ')
      : '';
    let mediaMid = '';
    if (models && models.songCache) {
      const raw = models.songCache.get(id);
      mediaMid = String(raw && raw.file && raw.file.media_mid || raw && raw.strMediaMid || '').trim();
    }
    const track = {
      key: providerName + ':' + id,
      provider: providerName,
      id,
      platform,
      title: String(item.name || '未知歌曲').trim(),
      artist: artist || '未知歌手',
      album: String(item.album && item.album.name || ''),
      durationSec: Math.round((Number(item.duration) || 0) / 1000),
      mediaMid,
      sample: false,
    };
    track.musicInfo = buildEvaluationMusicInfo(track, platform);
    rememberEvaluationTrack(track);
    tracks.push(projectEvaluationTrack(track));
  }
  return tracks;
}

const mask = (v) => {
  const s = String(v ?? '');
  if (s.length <= 12) return s ? '***' : '';
  return s.slice(0, 6) + '…' + s.slice(-4);
};

async function status() {
  const out = [];
  for (const name of PROVIDERS) {
    const mod = await provider(name).catch(() => null);
    let account = null, error = '';
    if (mod) {
      try { account = await mod.account(); }
      catch (e) { error = e && e.message ? e.message : String(e); }
    }
    let accountList = [];
    if (typeof mod?.accounts_ === 'function') {
      try { accountList = mod.accounts_(); } catch { /* 账号表损坏时忽略 */ }
    }
    out.push({
      name,
      label: LABEL[name],
      loggedIn: Boolean(account),
      account: account ? { id: account.id, name: account.name, imageUrl: account.imageUrl || '' } : null,
      accounts: accountList,
      error,
      login: loginState[name],
      prompt: prompts[name],
    });
  }
  const settings = readSettings();
  // 标出当前使用中的音源，UI 用它高亮
  const saved = String(settings.activeProvider || '').trim();
  const recent = hostBridge.storage.get('p:core:lastSignInProvider');
  const override = String(hostBridge.storage.get('p:core:providerOverride') || '').trim();
  const active = PROVIDERS.includes(override) ? override : (PROVIDERS.includes(saved) ? saved : (PROVIDERS.includes(recent) ? recent : 'netease'));
  for (const p of out) p.active = p.name === active;
  // 插件版本：直接读 plugin.json，页脚显示用
  let version = '';
  try {
    version = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).version || '';
  } catch { /* 读不到就不显示 */ }
  return {
    providers: out,
    settings,
    activeProvider: active,
    version,
    pluginDir: PLUGIN_DIR,
    dataDir: DATA_DIR,
  };
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function qqImageTarget(value) {
  let parsed;
  try { parsed = new URL(String(value || '').trim()); } catch { return null; }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!QQ_IMAGE_ROOTS.some((root) => host === root || host.endsWith('.' + root))) return null;
  parsed.protocol = 'https:';
  parsed.port = '';
  return parsed;
}

function isImageBytes(bytes) {
  if (!bytes || bytes.length < 4) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  return bytes.length >= 12 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF' &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP';
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = readFileSync(path.join(HERE, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (url.pathname === '/api/provider' && req.method === 'GET') {
      const saved = String(readSettings().activeProvider || '').trim();
      const override = String(hostBridge.storage.get('p:core:providerOverride') || '').trim();
      const recent = String(hostBridge.storage.get('p:core:lastSignInProvider') || '').trim();
      const provider = PROVIDERS.includes(override) ? override : PROVIDERS.includes(saved) ? saved : PROVIDERS.includes(recent) ? recent : 'netease';
      return json(res, 200, { provider });
    }

    if (url.pathname === '/api/status') return json(res, 200, await status());

    if (url.pathname === '/api/qq/image' && (req.method === 'GET' || req.method === 'HEAD')) {
      const target = qqImageTarget(url.searchParams.get('url'));
      if (!target) return json(res, 400, { error: '不支持的图片地址' });
      let upstream;
      try {
        upstream = await fetch(target.href, {
          headers: {
            Accept: 'image/jpeg,image/png,image/gif,image/*;q=0.8',
            Referer: 'https://y.qq.com/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(12000),
        });
      } catch (e) {
        console.warn('[console] 代理 QQ 图片失败：' + cleanErrorText(e));
        return json(res, 502, { error: '图片获取失败' });
      }
      if (!upstream.ok || !qqImageTarget(upstream.url)) {
        return json(res, 502, { error: '图片不可用' });
      }
      const type = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (bytes.length > QQ_IMAGE_MAX_BYTES || (!type.startsWith('image/') && !isImageBytes(bytes))) {
        return json(res, 502, { error: '图片不可用' });
      }
      res.writeHead(200, {
        'Content-Type': type.startsWith('image/') ? type : 'image/jpeg',
        'Content-Length': bytes.length,
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(req.method === 'HEAD' ? undefined : bytes);
    }

    if (url.pathname === '/api/netease/report' && req.method === 'POST') {
      try {
        const { logs } = await readBody(req);
        const client = await import('../providers/netease/client.js');
        const ok = await client.report(Array.isArray(logs) ? logs : []);
        return json(res, 200, { ok: ok === true });
      } catch (e) {
        return json(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const patch = await readBody(req);
      writeSettings({ ...readStoredSettings(), ...patch });
      if (Object.prototype.hasOwnProperty.call(patch, 'activeProvider')) forceProviderOverride(String(patch.activeProvider || '').trim());
      return json(res, 200, { ok: true, settings: readSettings() });
    }

    if (url.pathname === '/api/login' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!PROVIDERS.includes(name)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(name);

      // 同一时间只允许一个音源在登录。
      // 否则旧登录的 signInPrompt 会把提示写到新登录的卡片上
      // （host.signInPrompt 不带 provider，只能靠 activeLogin 归属）。
      for (const other of PROVIDERS) {
        if (other === name) continue;
        if (loginState[other] && loginState[other].status === 'pending') {
          try {
            bumpLoginEpoch(other);
          } catch (e) { /* 忽略 */ }
          loginState[other] = { status: 'idle', message: '已取消' };
          prompts[other] = null;
        }
      }

      activeLogin = name;
      prompts[name] = null;
      loginState[name] = { status: 'pending', message: '正在获取二维码…' };
      // 登录是长任务（扫码最长 10 分钟），不阻塞 HTTP 响应
      mod.signIn().then((account) => {
        if (account) markSignedIn(name);
        loginState[name] = { status: account ? 'done' : 'idle', message: account ? '登录成功' : '已取消' };
        prompts[name] = null;
        log(name + ' 登录成功: ' + (account ? account.name : '(取消)'));
      }).catch((e) => {
        loginState[name] = { status: 'error', message: e && e.message ? e.message : String(e) };
        log(name + ' 登录失败: ' + loginState[name].message);
      }).finally(() => { if (activeLogin === name) activeLogin = null; });
      return json(res, 200, { ok: true, started: true });
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!PROVIDERS.includes(name)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(name);
      mod.signOut();
      loginState[name] = { status: 'idle', message: '已退出' };
      prompts[name] = null;
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/api/loginCookie' && req.method === 'POST') {
      const body = await readBody(req);
      const mod = await provider('qq');
      if (typeof mod.signInByCookie !== 'function') return json(res, 400, { error: '当前插件版本不支持手动填 cookie' });
      try {
        const account = await mod.signInByCookie({
          uin: body.uin,
          musickey: body.musickey,
          loginType: body.loginType,
        });
        markSignedIn('qq');
        log('qq 手动 cookie 登录成功: ' + (account && account.name ? account.name : '(未知)'));
        return json(res, 200, { ok: true, account });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('qq 手动 cookie 登录失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/debug/diagnostics' && req.method === 'GET') {
      let text = '';
      let readError = '';
      try {
        text = readFileSync(DIAG_LOG_FILE, 'utf8');
      } catch (e) {
        if (!e || e.code !== 'ENOENT') readError = e && e.message ? e.message : String(e);
      }
      text = unmaskText(text);
      if (text.length > 300000) text = text.slice(-300000);
      return json(res, 200, {
        ok: true,
        exists: existsSync(DIAG_LOG_FILE),
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        lines: text ? text.split(/\r?\n/).length : 0,
        error: readError,
      });
    }

    if (url.pathname === '/api/debug/diagnostics/clear' && req.method === 'POST') {
      try {
        mkdirSync(path.dirname(DIAG_LOG_FILE), { recursive: true });
        writeFileSync(DIAG_LOG_FILE, '', 'utf8');
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
    }

    if ((url.pathname === '/api/debug/logs' || url.pathname === '/api/debug/terminal') && req.method === 'POST') {
      // 在三平台原生终端里运行 logtail.mjs，同时跟踪插件诊断日志与过滤后的宿主 app.log。
      const argv = [process.execPath, LOGTAIL_SCRIPT, '--diag', DIAG_LOG_FILE, '--host', HOST_LOG_FILE];
      const plan = planTerminalWindow(process.platform, {
        argv,
        title: '小林的音源扩展 · 终端日志',
        // 工作目录放临时目录：放插件目录会占着 console/ 子目录，
        // 卸载时删不干净，残留空目录会被宿主当成缺 plugin.json 的坏插件。
        cwd: tmpdir(),
      });
      const attempts = [plan, ...(plan.fallbacks || [])];
      const failures = [];

      for (const attempt of attempts) {
        const started = await new Promise((resolve) => {
          let settled = false;
          let child;
          try {
            child = spawn(attempt.cmd, attempt.args, {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
              cwd: attempt.cwd || tmpdir(),
            });
          } catch (e) {
            return resolve({ ok: false, error: e && e.message ? e.message : String(e) });
          }
          child.once('error', (e) => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: e && e.message ? e.message : String(e) });
          });
          child.once('spawn', () => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve({ ok: true });
          });
          // 兜底：个别平台不给 spawn 事件，等待 1 秒仍无报错就当已启动
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve({ ok: true });
          }, 1000);
          if (typeof timer.unref === 'function') timer.unref();
        });

        if (started.ok) {
          const files = [
            { label: '插件诊断', path: DIAG_LOG_FILE, exists: existsSync(DIAG_LOG_FILE) },
            { label: '宿主日志', path: HOST_LOG_FILE, exists: existsSync(HOST_LOG_FILE) },
          ];
          log('已在终端打开日志窗口（' + attempt.via + '）：插件诊断 + 宿主日志');
          return json(res, 200, { ok: true, via: attempt.via, files });
        }
        failures.push(attempt.via + ': ' + started.error);
      }

      const command = manualCommand(process.platform, { argv });
      return json(res, 500, {
        error: '没有找到可用终端，可手动运行：' + command,
        command,
        tried: attempts.map((a) => a.via),
        failures,
      });
    }

    if (url.pathname === '/api/capabilities') {
      // 只对 qq provider 探一次：确认插件运行环境能不能执行导入的脚本
      const mod = await provider('qq');
      const api = await pluginApi();
      const probe = typeof api.probeCapabilities === 'function' ? api.probeCapabilities() : { error: '插件没有 probeCapabilities' };
      return json(res, 200, { probe, provider: Boolean(mod) });
    }

    if (url.pathname === '/api/sources/luoxue') {
      return json(res, 200, await sourceManager.getState());
    }

    if (url.pathname === '/api/sources/backends' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim();
      try {
        const api = await pluginApi();
        if (typeof api.listSourceBackends !== 'function') {
          return json(res, 400, { error: '当前插件版本不支持动态后端管理' });
        }
        if (name) {
          const source = api.listSourceBackends(name);
          return json(res, 200, { ok: true, source, backends: (source && source.backends) || [] });
        }
        const sources = api.listSourceBackends();
        return json(res, 200, { ok: true, sources: Array.isArray(sources) ? sources : [] });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/backends/shared' && req.method === 'GET') {
      try {
        const api = await pluginApi();
        let backends = [];
        if (typeof api.listSharedBackends === 'function') {
          backends = api.listSharedBackends() || [];
        } else if (typeof api.listSourceBackends === 'function') {
          backends = summarizeSharedBackends(api.listSourceBackends() || []);
        } else {
          return json(res, 400, { error: '当前插件版本不支持动态后端管理' });
        }
        return json(res, 200, { ok: true, backends: Array.isArray(backends) ? backends : [] });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/backends' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const name = String(body.name || '').trim();
      const backendKey = String(body.backendKey || body.key || '').trim();
      if (!name || !backendKey) return json(res, 400, { error: '缺少音源名称或后端 key' });
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
      try {
        const api = await pluginApi();
        if (typeof api.setSourceBackendPolicy !== 'function') {
          return json(res, 400, { error: '当前插件版本不支持动态后端管理' });
        }
        const backend = api.setSourceBackendPolicy({ name, backendKey, patch });
        log('更新动态后端策略「' + name + ' / ' + backendKey + '」');
        const source = typeof api.listSourceBackends === 'function' ? api.listSourceBackends(name) : null;
        return json(res, 200, { ok: true, backend, source, state: await sourceManager.getState() });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/backends/reset' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const name = String(body.name || '').trim();
      const backendKey = String(body.backendKey || body.key || '').trim();
      const mode = String(body.mode || 'stats').toLowerCase();
      if (!name) return json(res, 400, { error: '缺少音源名称' });
      try {
        const api = await pluginApi();
        if (typeof api.resetSourceBackendStats !== 'function') {
          return json(res, 400, { error: '当前插件版本不支持动态后端管理' });
        }
        const source = mode === 'cooldown' && typeof api.resetSourceBackendCooldown === 'function'
          ? api.resetSourceBackendCooldown({ name, backendKey: backendKey || undefined })
          : api.resetSourceBackendStats({ name, backendKey: backendKey || undefined });
        log((mode === 'cooldown' ? '重置动态后端冷却「' : '清空动态后端统计「') + name + (backendKey ? ' / ' + backendKey : '') + '」');
        return json(res, 200, { ok: true, source, state: await sourceManager.getState() });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/backends/bulk-all' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const action = String(body.action || 'disable-zero-ok').trim().toLowerCase();
      try {
        const api = await pluginApi();
        const result = bulkAllBackendAction(api, { action });
        if (result.changed) {
          log((action === 'disable-zero-ok' ? '一键禁用所有失败动态后端' : '全部启用所有动态后端') +
            '：' + result.changedSources + ' 个音源 / ' + result.changed + ' 个后端');
        }
        const state = await sourceManager.getState();
        if (!result.ok) {
          return json(res, 400, {
            ...result,
            error: '部分后端操作失败（已成功 ' + result.changed + ' 个）',
            state,
          });
        }
        return json(res, 200, { ...result, state });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/backends/bulk' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const name = String(body.name || '').trim();
      const action = String(body.action || '').trim().toLowerCase();
      const scope = String(body.scope || '').trim().toLowerCase();
      if (scope === 'all-sources') {
        const normalizedAction = normalizeCrossSourceBulkAction(action);
        if (!CROSS_SOURCE_BULK_ACTIONS.includes(normalizedAction)) {
          return json(res, 400, { error: '不支持的跨源批量操作' });
        }
        try {
          const api = await pluginApi();
          const result = bulkSharedBackendsAction(api, { action: normalizedAction, keys: body.keys, backendKeys: body.backendKeys });
          if (result.changed) {
            log('跨源批量后端操作「' + normalizedAction + '」：' + result.changedSources + ' 个音源 / ' + result.changed + ' 处，keys：' + result.keys.slice(0, 4).join('、'));
          }
          const state = await sourceManager.getState();
          if (!result.ok) {
            return json(res, 400, { ...result, error: '部分后端操作失败（已成功 ' + result.changed + ' 处）', state });
          }
          return json(res, 200, { ...result, state });
        } catch (e) {
          return json(res, 400, { error: e && e.message ? e.message : String(e) });
        }
      }
      if (!name) return json(res, 400, { error: '缺少音源名称' });
      if (!['disable-zero-ok', 'enable-all', 'enable', 'disable'].includes(action)) {
        return json(res, 400, { error: '不支持的批量操作' });
      }
      try {
        const api = await pluginApi();
        const result = bulkBackendAction(api, { name, action, backendKeys: body.backendKeys });
        if (result.changed) {
          log((action === 'disable-zero-ok' ? '一键禁用 0 成功后端「' : action === 'enable-all' ? '全部启用动态后端「' : '批量更新动态后端「') +
            name + '」：' + result.changed + ' 个');
        }
        const state = await sourceManager.getState();
        if (!result.ok) {
          return json(res, 400, {
            ...result,
            error: '部分后端操作失败（已成功 ' + result.changed + ' 个）',
            state,
          });
        }
        return json(res, 200, { ...result, state });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/subscription') {
      return json(res, 200, await sourceManager.getState());
    }

    if (url.pathname === '/api/sources/subscription/sync' && req.method === 'POST') {
      const result = sourceManager.startSync('manual');
      if (result.started) log('开始手动同步订阅音源并检查可用性');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/subscription/restore' && req.method === 'POST') {
      const result = sourceManager.restoreSuppressed();
      if (result.started) log('已恢复被移除的订阅音源，开始重新同步');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/subscription/custom' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        if (body.action === 'remove') {
          const result = await sourceManager.removeCustomRepo(body.id);
          log('已移除自定义订阅仓库：' + (result.repo && (result.repo.label || result.repo.repo) || body.id));
          return json(res, 200, { ok: true, ...result });
        }
        const result = sourceManager.addCustomRepo({
          repo: body.repo,
          branch: body.branch,
          file: body.file,
          label: body.label,
        });
        log('已添加自定义订阅仓库：' + result.repo.repo);
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/check' && req.method === 'POST') {
      const body = await readBody(req);
      const names = Array.isArray(body.names) ? body.names.map(String).filter(Boolean) : null;
      const result = sourceManager.startCheck('manual', names && names.length ? names : null);
      if (result.started) log('开始手动检查音源可用性');
      return json(res, 200, { ok: true, ...result });
    }

    if (url.pathname === '/api/sources/enable' && req.method === 'POST') {
      const { name } = await readBody(req);
      try {
        const result = await sourceManager.enableSource(name);
        log('重新启用音源「' + String(name || '').trim() + '」：' + result.message);
        return json(res, 200, {
          ok: true,
          enabled: result.enabled,
          status: result.status,
          message: result.message,
          error: result.error,
          result,
          state: await sourceManager.getState(),
        });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/import' && req.method === 'POST') {
      const { name, source } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.importSource !== 'function') return json(res, 400, { error: '当前插件版本不支持导入音源' });
      try {
        // 异步初始化的脚本要等它 send(inited)，所以这里 await
        const info = await api.importSource({ name, source });
        sourceManager.onManualImport(info.name);
        log('导入洛雪音源「' + info.name + '」支持: ' + info.sources.join(','));
        return json(res, 200, { ok: true, info, scripts: api.listSources() });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('导入洛雪音源失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/sources/importUrl' && req.method === 'POST') {
      const { name, url: sourceUrl } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.importSourceFromUrl !== 'function') return json(res, 400, { error: '当前插件版本不支持网络导入' });
      try {
        const info = await api.importSourceFromUrl({ name, url: sourceUrl });
        sourceManager.onManualImport(info.name);
        log('从网络导入「' + info.name + '」: ' + (info.from || sourceUrl));
        return json(res, 200, { ok: true, info, scripts: api.listSources() });
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        log('网络导入失败: ' + message);
        return json(res, 400, { error: message });
      }
    }

    if (url.pathname === '/api/sources/reorder' && req.method === 'POST') {
      const { names } = await readBody(req);
      const api = await pluginApi();
      if (typeof api.reorderSources !== 'function') return json(res, 400, { error: '当前插件版本不支持排序' });
      try {
        const scripts = api.reorderSources({ names });
        await sourceManager.rebuildRoutes();
        log('音源顺序已更新: ' + (names || []).join(' > '));
        return json(res, 200, { ok: true, scripts });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/sources/remove' && req.method === 'POST') {
      const { name } = await readBody(req);
      const api = await pluginApi();
      try {
        const before = (typeof api.listSources === 'function' ? api.listSources() : [])
          .find((item) => item.name === name);
        api.removeSource({ name });
        sourceManager.onSourceRemoved(name, Boolean(before && before.subscription));
        return json(res, 200, { ok: true, scripts: api.listSources() });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/evaluate/samples' && req.method === 'GET') {
      const samples = sourceManager.getSampleTracks().map((sample) => projectEvaluationTrack(sample));
      return json(res, 200, { samples });
    }

    if (url.pathname === '/api/evaluate/search' && req.method === 'GET') {
      const providerName = url.searchParams.get('provider') || 'qq';
      const query = url.searchParams.get('q') || '';
      if (!['qq', 'netease'].includes(providerName)) {
        return json(res, 400, { error: '不支持的搜索平台' });
      }
      if (!query.trim()) return json(res, 200, { provider: providerName, tracks: [] });
      try {
        const tracks = await searchEvaluationTracks(providerName, query);
        return json(res, 200, { provider: providerName, tracks });
      } catch (e) {
        return json(res, 400, { error: '搜索失败：' + (e && e.message ? e.message : String(e)) });
      }
    }

    if (url.pathname === '/api/evaluate/start' && req.method === 'POST') {
      const body = await readBody(req);
      const trackKey = String(body.trackKey || '').trim();
      const track = evaluationTracks.get(trackKey);
      if (!track) return json(res, 404, { error: '歌曲信息已过期，请重新搜索并选择' });
      try {
        const api = await pluginApi();
        const backends = validateEvaluationBackends(api, body.backends);
        const result = await sourceManager.startEvaluation({
          track,
          platform: body.platform,
          qualities: body.qualities,
          sources: body.sources,
          ...(backends ? { backends } : {}),
        });
        if (!result.started) {
          return json(res, 409, { error: '已有评测任务正在运行，请等待完成或先停止', ...result });
        }
        log('开始音源评测：' + track.title + ' · ' + String(body.platform || ''));
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      }
    }

    if (url.pathname === '/api/evaluate/status' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const job = sourceManager.getEvaluation(id);
      if (!job) return json(res, 404, { error: '评测任务不存在' });
      return json(res, 200, job);
    }

    if (url.pathname === '/api/evaluate/latest' && req.method === 'GET') {
      const job = sourceManager.getLastEvaluation();
      return json(res, 200, { job: job || null });
    }

    if (url.pathname === '/api/evaluate/cancel' && req.method === 'POST') {
      const body = await readBody(req);
      const result = sourceManager.cancelEvaluation(body.id);
      if (!result.ok) return json(res, 404, { error: result.error || '评测任务不存在' });
      if (result.stopping) log('已请求停止音源评测：' + String(body.id || ''));
      return json(res, 200, result);
    }

    if (url.pathname === '/api/evaluate/apply-result' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const id = String(body.id || body.jobId || '').trim();
      if (!id) return json(res, 400, { error: '缺少评测任务 ID' });
      const job = sourceManager.getEvaluation(id);
      if (!job) return json(res, 404, { error: '评测任务不存在' });
      if (evaluationApplyInFlight) return json(res, 409, { error: '已有应用评测结果操作正在进行，请稍后再试' });
      evaluationApplyInFlight = true;
      try {
        const api = await pluginApi();
        const result = applyEvaluationResultAction(api, {
          job,
          platform: body.platform,
          sourceName: body.sourceName,
        });
        if (result.enabled || result.disabled) {
          log('应用评测结果（' + result.platform + '）：启用 ' + result.enabled + ' 个成功后端，禁用 ' + result.disabled +
            ' 个未成功后端' + (result.skipped ? '，跳过 ' + result.skipped + ' 个源' : ''));
        }
        const state = await sourceManager.getState();
        if (!result.ok) {
          return json(res, 400, {
            ...result,
            error: '部分后端操作失败（已成功 ' + (result.enabledChanged + result.disabledChanged) + ' 个）',
            state,
          });
        }
        return json(res, 200, { ...result, state });
      } catch (e) {
        return json(res, 400, { error: e && e.message ? e.message : String(e) });
      } finally {
        evaluationApplyInFlight = false;
      }
    }

    if (url.pathname === '/api/accounts') {
      const pname = url.searchParams.get('provider') || 'qq';
      if (!PROVIDERS.includes(pname)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(pname);
      const list = typeof mod.accounts_ === 'function' ? mod.accounts_() : [];
      return json(res, 200, { accounts: list, provider: pname, loginMode: readSettings()['qq:loginMode'] || 'wechat' });
    }

    if (url.pathname === '/api/accounts/switch' && req.method === 'POST') {
      const body = await readBody(req);
      const pname = body.provider || 'qq';
      if (!PROVIDERS.includes(pname)) return json(res, 400, { error: '未知音源' });
      const { id } = body;
      const mod = await provider(pname);
      const accounts = mod.switchAccount(id);
      // 同时记下这个账号属于哪个音源，插件用它决定首页/账号显示
      writeSettings({ ...readStoredSettings(), activeProvider: pname });
      forceProviderOverride(pname);
      markSignedIn(pname);
      log('切换账号: ' + id + '（音源 ' + pname + '）');
      return json(res, 200, { ok: true, provider: pname, accounts });
    }

    if (url.pathname === '/api/activeProvider' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (!['netease', 'qq'].includes(name)) return json(res, 400, { error: '未知音源' });
      writeSettings({ ...readStoredSettings(), activeProvider: name });
      forceProviderOverride(name);
      log('当前音源切换为: ' + name);
      return json(res, 200, { ok: true, provider: name });
    }

    if (url.pathname === '/api/accounts/remove' && req.method === 'POST') {
      const body = await readBody(req);
      const pname = body.provider || 'qq';
      if (!PROVIDERS.includes(pname)) return json(res, 400, { error: '未知音源' });
      const { id } = body;
      const mod = await provider(pname);
      const accounts = mod.removeAccount(id);
      // 只写 storage 是不够的：宿主持有一份内存副本，几秒后就把整表写回磁盘，
      // 删掉的账号会复活。所以在 settings.json 里留一条墓碑（它只在插件加载时读一次），
      // 插件下次加载看到墓碑会把这些账号从自己的存储里清掉。
      const settings = readStoredSettings();
      writeSettings({ ...settings, removedAccounts: withRemoved(settings.removedAccounts, pname, String(id)) });
      log('删除账号: ' + id + '（音源 ' + pname + '）');
      return json(res, 200, { ok: true, provider: pname, accounts });
    }

    if (url.pathname === '/api/accounts/verify' && req.method === 'POST') {
      const body = await readBody(req).catch((e) => {
        console.warn('[console] 读取账号校验请求体失败：' + cleanErrorText(e));
        return {};
      });
      const pname = body.provider || url.searchParams.get('provider') || 'qq';
      if (!PROVIDERS.includes(pname)) return json(res, 400, { error: '未知音源' });
      const mod = await provider(pname);
      const accounts = typeof mod.verifyAccounts === 'function' ? await mod.verifyAccounts() : mod.accounts_();
      const dead = accounts.filter((a) => a.invalid).length;
      log('检查登录状态(' + pname + '): ' + accounts.length + ' 个账号，' + dead + ' 个失效');
      return json(res, 200, { ok: true, provider: pname, accounts });
    }

    if (url.pathname === '/api/loginMode' && req.method === 'POST') {
      const { mode } = await readBody(req);
      if (!['wechat', 'qq', 'app'].includes(mode)) return json(res, 400, { error: '未知登录方式' });
      writeSettings({ ...readStoredSettings(), 'qq:loginMode': mode });
      return json(res, 200, { ok: true, mode });
    }

    if (url.pathname === '/api/prompt') {
      const name = url.searchParams.get('provider') || 'netease';
      return json(res, 200, { prompt: prompts[name] || null, login: loginState[name] || null });
    }

    if (url.pathname === '/api/cancel' && req.method === 'POST') {
      const { provider: name } = await readBody(req);
      if (PROVIDERS.includes(name)) {
        // 真正取消：增加 sessionEpoch，插件的 signIn 循环靠它中断。
        // 只清 prompts 不够——插件后台还在推二维码，刷新后会复活。
        try {
          bumpLoginEpoch(name);
        } catch (e) {
          log('取消登录时更新 sessionEpoch 失败: ' + e.message);
        }
        loginState[name] = { status: 'idle', message: '已取消' };
        prompts[name] = null;
        activeLogin = null;
      }
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    log('请求失败 ' + url.pathname + ': ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    return json(res, 500, { error: e && e.message ? e.message : String(e) });
  }
});

// 启动就把数据目录建好，避免第一次写设置时才报错
mkdirSync(DATA_DIR, { recursive: true });
initSampleTracks();

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log('端口 ' + PORT + ' 已被占用，视为控制台已在运行，本次退出');
    process.exit(0);
  }
  log('控制台启动失败: ' + (e && e.message ? e.message : e));
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  log('管理控制台已启动: http://127.0.0.1:' + PORT);
  log('插件目录: ' + PLUGIN_DIR);
  log('数据目录: ' + DATA_DIR);
  sourceManager.startScheduler();
});
