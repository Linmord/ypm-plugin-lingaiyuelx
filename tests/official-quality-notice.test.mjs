// 官方直连与洛雪命中提示：平台音质代号 + 全成功路径提示一次。
// 运行：node --test tests/official-quality-notice.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  platformQualityName, platformQualityLabel, sourceHitQualityText,
  OFFICIAL_STATIC_SPEC, OFFICIAL_LEVEL_LABEL_BY_PLATFORM,
} from '../shared/quality-labels.js';

// ---------- 纯函数：平台音质代号映射 ----------

test('QQ 官方 level → 平台音质代号与静态规格', () => {
  const expect = {
    master: '至臻母带',
    atmos2: '至臻全景声',
    atmos: '全景声',
    atmos_plus: '至臻全景声',
    hires: 'Hi-Res',
    lossless: 'SQ 无损',
    high: 'HQ 高品质',
    standard: '标准',
  };
  for (const [level, name] of Object.entries(expect)) {
    assert.equal(platformQualityName('qq', { level }), name, 'QQ ' + level);
  }
  assert.equal(platformQualityLabel('qq', { level: 'master' }), '至臻母带·192kHz/24bit');
  assert.equal(platformQualityLabel('qq', { level: 'master' }, { sampleRate: 192000, bitsPerSample: 24 }),
    '至臻母带·192kHz/24bit');
  assert.equal(platformQualityLabel('qq', { level: 'master' }, { sampleRate: 96000, bitsPerSample: 24 }),
    '至臻母带·96kHz/24bit', '实测 spec 优先于静态规格');
  assert.equal(platformQualityLabel('qq', { level: 'atmos2' }), '至臻全景声·44.1kHz/16bit');
  assert.equal(platformQualityLabel('qq', { level: 'hires' }), 'Hi-Res·24bit');
  assert.equal(platformQualityLabel('qq', { level: 'lossless' }), 'SQ 无损');
  assert.equal(platformQualityLabel('qq', { level: 'high', quality: 'high' }), 'HQ 高品质');
  assert.equal(platformQualityLabel('qq', { level: 'standard', quality: 'standard' }), '标准');
});

test('QQ 通用码率/格式代号回退到平台合理叫法', () => {
  assert.equal(platformQualityName('qq', '128k'), '标准');
  assert.equal(platformQualityName('qq', '192k'), '较高');
  assert.equal(platformQualityName('qq', '320k'), 'HQ 高品质');
  assert.equal(platformQualityName('qq', 'flac'), 'SQ 无损');
  assert.equal(platformQualityName('qq', 'flac24bit'), 'Hi-Res');
  assert.equal(platformQualityName('qq', 'master'), '至臻母带');
  assert.equal(platformQualityName('qq', { level: 'unknown_new_level', quality: 'lossless' }), 'SQ 无损');
});

// 网易云 iPhone App「无线网络播放」截图官方档位名称（逐项对齐）
const NETEASE_OFFICIAL_SCREENSHOT = {
  sky: '沉浸环绕声 Surround Audio',
  jymaster: '超清母带 Master',
  vivid: '臻音全景声 Audio Vivid',
  audiovivid: '臻音全景声 Audio Vivid',
  jyeffect: '高清臻音 Spatial Audio',
  hires: '高解析度无损 Hi-Res',
  lossless: '无损 SQ',
  exhigh: '极高 HQ',
  standard: '标准',
  higher: '较高',
  dolby: '杜比全景声',
};

test('网易云官方 level → 与 App 截图一致的平台音质代号与静态规格', () => {
  for (const [level, name] of Object.entries(NETEASE_OFFICIAL_SCREENSHOT)) {
    assert.equal(platformQualityName('netease', { level }), name, '网易云 ' + level);
    assert.equal(platformQualityName('wy', level), name, '网易云别名 wy ' + level);
  }
  assert.equal(platformQualityName('netease', { level: 'master' }), '超清母带 Master');
  assert.equal(platformQualityName('netease', { level: 'dolby_atmos' }), '杜比全景声');
  assert.ok(platformQualityName('netease', { level: 'sky' }).startsWith('沉浸环绕声'));
  assert.ok(platformQualityName('netease', { level: 'vivid' }).startsWith('臻音全景声'));
  assert.ok(!/沉浸声/.test(platformQualityName('netease', { level: 'sky' })));
  assert.equal(platformQualityLabel('netease', { level: 'jymaster' }), '超清母带 Master·192kHz/24bit');
  assert.equal(platformQualityLabel('netease', { level: 'master' }), '超清母带 Master·192kHz/24bit');
  assert.equal(platformQualityLabel('netease', { level: 'jyeffect' }), '高清臻音 Spatial Audio·96kHz/24bit');
  assert.equal(platformQualityLabel('netease', { level: 'jyeffect' }, { sampleRate: 96000, bitsPerSample: 24 }),
    '高清臻音 Spatial Audio·96kHz/24bit');
  assert.equal(platformQualityLabel('netease', { level: 'sky' }), '沉浸环绕声 Surround Audio');
  assert.equal(platformQualityLabel('netease', { level: 'vivid' }, { sampleRate: 96000, bitsPerSample: 24 }),
    '臻音全景声 Audio Vivid·96kHz/24bit');
  assert.equal(platformQualityLabel('netease', { level: 'hires' }), '高解析度无损 Hi-Res·24bit');
  assert.equal(platformQualityLabel('netease', { level: 'lossless' }), '无损 SQ');
  assert.equal(platformQualityLabel('netease', { level: 'exhigh' }), '极高 HQ');
  assert.equal(platformQualityName('netease', '128k'), '标准');
  assert.equal(platformQualityName('netease', '192k'), '较高');
  assert.equal(platformQualityName('netease', '320k'), '极高 HQ');
  assert.equal(platformQualityName('netease', 'flac'), '无损 SQ');
  assert.equal(platformQualityName('netease', 'flac24bit'), '高解析度无损 Hi-Res');
  assert.equal(platformQualityName('netease', { level: 'unknown_new_level', quality: 'vivid' }),
    '臻音全景声 Audio Vivid');
  for (const level of Object.keys(NETEASE_OFFICIAL_SCREENSHOT)) {
    assert.ok(platformQualityLabel('netease', { level }, { sampleRate: 192000, bitsPerSample: 24 }).length <= 64,
      '官方提示质量字段不超 64 字：' + level);
  }
});

test('静态规格表准确且未知平台保留通用映射', () => {
  assert.equal(OFFICIAL_STATIC_SPEC.jymaster, '192kHz/24bit');
  assert.equal(OFFICIAL_STATIC_SPEC.master, '192kHz/24bit');
  assert.equal(OFFICIAL_STATIC_SPEC.jyeffect, '96kHz/24bit');
  assert.equal(OFFICIAL_STATIC_SPEC.atmos2, '44.1kHz/16bit');
  assert.equal(OFFICIAL_STATIC_SPEC.hires, '24bit');
  assert.equal(OFFICIAL_LEVEL_LABEL_BY_PLATFORM.netease.jymaster, '超清母带 Master');
  assert.equal(OFFICIAL_LEVEL_LABEL_BY_PLATFORM.qq.master, '至臻母带');
  assert.equal(platformQualityName('unknown', { level: 'master' }), 'Master');
  assert.equal(platformQualityLabel('unknown', { level: 'hires' }, { sampleRate: 96000, bitsPerSample: 24 }),
    'Hi-Res·96kHz/24bit');
  assert.equal(platformQualityLabel(null, null, null), '官方音质');
});

test('洛雪音源命中文本按 wy/tx 带平台代号且保留实测 spec', () => {
  assert.equal(sourceHitQualityText('tx', { actual: 'hires', sampleRate: 48000, bitsPerSample: 24 }),
    'Hi-Res（QQ·Hi-Res）·48kHz/24bit');
  assert.equal(sourceHitQualityText('tx', { actual: 'master', sampleRate: 192000, bitsPerSample: 24 }),
    'Master（QQ·至臻母带）·192kHz/24bit');
  assert.equal(sourceHitQualityText('tx', { actual: 'atmos2', sampleRate: 44100, bitsPerSample: 16 }),
    'atmos2（QQ·至臻全景声）·44.1kHz/16bit');
  assert.equal(sourceHitQualityText('tx', { actual: 'flac', sampleRate: 44100, bitsPerSample: 16 }),
    '无损（QQ·SQ 无损）·44.1kHz/16bit');
  assert.equal(sourceHitQualityText('tx', { actual: '320k', avgKbps: 320 }), '320k（QQ·HQ 高品质）·320kbps');
  assert.equal(sourceHitQualityText('tx', { actual: '192k', avgKbps: 192 }), '192k（QQ·较高）·192kbps');
  assert.equal(sourceHitQualityText('tx', { actual: '128k', avgKbps: 128 }), '128k（QQ·标准）·128kbps');
  assert.equal(sourceHitQualityText('wy', { actual: 'jymaster', sampleRate: 192000, bitsPerSample: 24 }),
    '超清母带（网易云）·192kHz/24bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'jyeffect', sampleRate: 96000, bitsPerSample: 24 }),
    '高清臻音（网易云）·96kHz/24bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'sky' }), '沉浸环绕声（网易云）');
  assert.equal(sourceHitQualityText('wy', { actual: 'vivid', sampleRate: 96000, bitsPerSample: 24 }),
    '臻音全景声（网易云）·96kHz/24bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'audiovivid' }), '臻音全景声（网易云）');
  assert.equal(sourceHitQualityText('wy', { actual: 'flac', sampleRate: 44100, bitsPerSample: 16 }),
    '无损 SQ（网易云）·44.1kHz/16bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'flac24bit', sampleRate: 44100, bitsPerSample: 24 }),
    'Hi-Res（网易云）·44.1kHz/24bit');
  assert.equal(sourceHitQualityText('wy', { actual: '320k', avgKbps: 320 }), '极高 HQ（网易云）·320kbps');
  assert.equal(sourceHitQualityText('wy', { actual: '192k', avgKbps: 192 }), '较高（网易云）·192kbps');
  assert.equal(sourceHitQualityText('wy', { actual: '128k', avgKbps: 128 }), '标准（网易云）·128kbps');
});

test('洛雪实测 16bit FLAC 不误标 Hi-Res；未知平台安全回退；文本不超上限', () => {
  assert.equal(sourceHitQualityText('wy', { actual: 'flac', sampleRate: 44100, bitsPerSample: 16 }),
    '无损 SQ（网易云）·44.1kHz/16bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'hires', sampleRate: 44100, bitsPerSample: 16 }),
    '无损 SQ（网易云）·44.1kHz/16bit', '16bit 不误标 Hi-Res');
  assert.equal(sourceHitQualityText('wy', { actual: 'hires', sampleRate: 48000, bitsPerSample: 24 }),
    'Hi-Res（网易云）·48kHz/24bit');
  assert.equal(sourceHitQualityText('wy', { actual: 'master', sampleRate: 96000, bitsPerSample: 24 }),
    'Hi-Res（网易云）·96kHz/24bit', '96kHz/24bit 不误标超清母带');
  assert.equal(sourceHitQualityText('wy', { actual: 'unknown_new_level' }), 'unknown_new_level');
  const wyLong = sourceHitQualityText('wy', { actual: 'vivid', sampleRate: 192000, bitsPerSample: 24 });
  assert.ok(wyLong.length <= 56, 'wy quality 部分不超过 clipText 上限：' + wyLong);
  assert.equal(sourceHitQualityText('tx', { actual: 'flac', sampleRate: 44100, bitsPerSample: 16 }),
    '无损（QQ·SQ 无损）·44.1kHz/16bit');
  assert.equal(sourceHitQualityText('kw', { actual: 'hires', sampleRate: 96000, bitsPerSample: 24 }),
    'Hi-Res·96kHz/24bit');
  assert.equal(sourceHitQualityText('', { actual: 'master', sampleRate: 192000, bitsPerSample: 24 }),
    'Master·192kHz/24bit');
  assert.equal(sourceHitQualityText('tx', { actual: '' }), '未知音质');
  const long = sourceHitQualityText('tx', { actual: 'master', sampleRate: 192000, bitsPerSample: 24 });
  assert.ok(long.length <= 56, 'quality 部分不超过 clipText 上限');
});

// ---------- 集成：mock host/provider/fetch ----------

const storage = new Map();
const files = new Map();
const settings = {
  officialBridge: 'off',
  noticeMode: 'every',
  quality: 'auto_best',
  fallback: 'false',
  sourceMode: 'auto',
  sourceName: '',
};
const toasts = [];
let currentTrack = 'netease:1001';
let officialPlan = [];
let audioSpec = null; // null 表示音频探测失败，用静态规格；否则 { sampleRate, bitsPerSample }
let officialAlwaysUnavailable = false;
let fetchImpl = async (url) => { throw new Error('未预期 fetch ' + String(url)); };

function encJson(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { getSetCookie: () => [], forEach: () => {} },
  };
}
function mapResponse(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(Object.entries(headers)), text: async () => body };
}
function makeFlacBytes(sampleRate, bits) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const channels = 2, total = sampleRate * 200;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 7) << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | ((Math.floor(total / 4294967296)) & 0x0f);
  const lo = total >>> 0;
  bytes[p + 14] = (lo >>> 24) & 0xff;
  bytes[p + 15] = (lo >>> 16) & 0xff;
  bytes[p + 16] = (lo >>> 8) & 0xff;
  bytes[p + 17] = lo & 0xff;
  return bytes;
}
function audioResponse(url, spec) {
  const bytes = makeFlacBytes(spec ? spec.sampleRate : 44100, spec ? spec.bitsPerSample : 16);
  return {
    ok: true, status: 200, url: String(url),
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/flac';
        if (k === 'content-length') return String(60 * 1024 * 1024);
        return '';
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; },
          async cancel() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-official-quality',
  platform: process.platform,
  t: (m) => String(m),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: {
    get: (k) => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: (k) => storage.delete(k),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: { md5: (t) => 'md5:' + String(t).length, aesEcbEncrypt: () => '00' },
  player: { current: async () => ({ track: { id: currentTrack } }) },
  ui: { toast: (message) => { toasts.push(String(message)); } },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('127.0.0.1:47800')) return encJson(200, {});
  return fetchImpl(u, init);
};
const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const { stream, playback } = await import('../index.js');
const { clearScripts, importScript, resolveUrlWithId } = await import('../shared/luoxue.js');
const { songCache: qqSongCache } = await import('../providers/qq/models.js');

function seedAccounts(longName = false) {
  const name = longName ? '这是一个非常非常长的账号昵称用于验证提示截断不会截掉音质代号和规格信息ABCDEFGHIJKLMNOP' : '愛月';
  files.set('credentials.json', JSON.stringify({
    'p:core:accounts:netease': [
      { id: 'n1', name, updatedAt: Date.now(), credential: { cookies: { MUSIC_U: 'token-n1' }, account: { id: 'n1', name } } },
      { id: 'n2', name: '备用网易账号', updatedAt: Date.now() - 1000, credential: { cookies: { MUSIC_U: 'token-n2' }, account: { id: 'n2', name: '备用网易账号' } } },
    ],
    'p:core:active:netease': 'n1',
    'p:core:accounts:qq': [
      { id: 'q1', name, updatedAt: Date.now(), credential: { uin: '10001', musickey: 'key-q1', loginType: 6 } },
    ],
    'p:core:active:qq': 'q1',
    'p:qq:session': { uin: '10001', musickey: 'key-q1', loginType: 6 },
  }));
}

function resetState(options = {}) {
  try { clearScripts(); } catch (_) { /* 忽略 */ }
  storage.clear();
  files.clear();
  toasts.length = 0;
  officialPlan = [];
  audioSpec = null;
  officialAlwaysUnavailable = false;
  qqSongCache.clear();
  settings.officialBridge = options.officialBridge ?? 'off';
  settings.noticeMode = options.noticeMode ?? 'every';
  settings.quality = 'auto_best';
  settings.fallback = 'false';
  settings.sourceMode = 'auto';
  settings.sourceName = '';
  currentTrack = options.track ?? 'netease:1001';
  seedAccounts(options.longName === true);
  installFetch();
}

function installFetch() {
  fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/eapi/song/enhance/player/url')) {
      if (officialAlwaysUnavailable) return encJson(200, { code: 200, data: [{}] });
      if (officialPlan[0] === 'signIn-first') {
        officialPlan.shift();
        officialPlan.unshift('sky');
        return encJson(401, { code: 401 });
      }
      const step = officialPlan.length ? officialPlan.shift() : { level: 'jymaster' };
      if (step === 'unavailable') return encJson(200, { code: 200, data: [{}] });
      if (step === 'signIn') return encJson(401, { code: 401 });
      const level = typeof step === 'string' ? step : step.level;
      const ext = typeof step === 'object' && step.ext ? step.ext : 'flac';
      return encJson(200, { code: 200, data: [{
        url: 'https://cdn.example.test/official.' + ext,
        type: ext === 'mp3' ? 'mp3' : 'flac',
        br: 9216000,
        level,
      }] });
    }
    if (u.includes('/eapi/v3/song/detail')) {
      return encJson(200, { code: 200, songs: [{ name: '测试歌', ar: [{ name: '测试歌手' }], dt: 200000 }] });
    }
    if (u.includes('/eapi/cloudsearch/pc')) {
      return encJson(200, { code: 200, result: {
        songs: [{ id: 2006, name: '测试歌', ar: [{ name: '测试歌手' }], dt: 200000 }],
        songCount: 1,
      } });
    }
    if (u.includes('/cgi-bin/musics.fcg')) {
      const body = JSON.parse(init?.body || '{}');
      const method = body.req_0?.method;
      if (method === 'get_song_detail_yqq') {
        return encJson(200, { code: 0, req_0: { code: 0, data: {
          track_info: {
            id: 1001, mid: 'mid001', name: '测试歌', interval: 200,
            singer: [{ mid: 's1', name: '测试歌手' }],
            album: { mid: 'a1', name: '测试专辑' },
            file: { media_mid: 'media001' },
          },
        } } });
      }
      if (method === 'UrlGetVkey') {
        const filename = body.req_0?.param?.filename?.[0] || '';
        return encJson(200, { code: 0, req_0: { code: 0, data: {
          midurlinfo: [{ filename, purl: 'https://isure.stream.qqmusic.qq.com/' + filename, result: 0 }],
          sip: ['https://isure.stream.qqmusic.qq.com/'],
        } } });
      }
      return encJson(200, { code: 0, req_0: { code: 0, data: {} } });
    }
    if (u.startsWith('https://cdn.example.test/official.') || u.startsWith('https://isure.stream.qqmusic.qq.com/')) {
      return audioSpec ? audioResponse(u, audioSpec) : mapResponse(404, 'no audio');
    }
    throw new Error('unexpected fetch ' + u);
  };
}

async function waitForOfficialToast(min = 1) {
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const official = toasts.filter((m) => m.startsWith('来自官方音源·'));
    if (official.length >= min) return official;
    await new Promise((r) => setTimeout(r, 10));
  }
  return toasts.filter((m) => m.startsWith('来自官方音源·'));
}
const officialToasts = () => toasts.filter((m) => m.startsWith('来自官方音源·'));

test('原生官方直连成功（off）：弹出一次官方提示，含平台+账号+网易云音质代号与静态规格', async () => {
  resetState({ officialBridge: 'off', track: 'netease:2001' });
  officialPlan = ['jymaster'];
  const hit = await stream({ id: 'netease:2001', quality: 'lossless' });
  assert.equal(hit.url, 'https://cdn.example.test/official.flac');
  const notices = await waitForOfficialToast();
  assert.equal(notices.length, 1, '原生成功只弹一次');
  assert.equal(notices[0], '来自官方音源·网易云音乐·愛月·超清母带 Master·192kHz/24bit');
  assert.ok(notices[0].length <= 120);
});

test('原生官方直连成功：QQ master → 至臻母带 + 实测 192kHz/24bit，不漏平台代号', async () => {
  resetState({ officialBridge: 'off', track: 'qq:2002' });
  audioSpec = { sampleRate: 192000, bitsPerSample: 24 };
  const hit = await stream({ id: 'qq:2002', quality: 'master' });
  assert.equal(hit.url, 'https://isure.stream.qqmusic.qq.com/AI00media001.flac');
  const notices = await waitForOfficialToast();
  assert.equal(notices.length, 1);
  assert.equal(notices[0], '来自官方音源·QQ音乐·愛月·至臻母带·192kHz/24bit');
  assert.ok(notices[0].length <= 120);
});

test('auto 当前账号直接成功 / 备选账号成功都只弹一次官方提示', async () => {
  resetState({ officialBridge: 'auto', track: 'netease:2003' });
  officialPlan = ['jyeffect'];
  audioSpec = { sampleRate: 96000, bitsPerSample: 24 };
  const hit = await stream({ id: 'netease:2003', quality: 'lossless' });
  assert.equal(hit.url, 'https://cdn.example.test/official.flac');
  let notices = await waitForOfficialToast();
  assert.equal(notices.length, 1, '当前账号直接成功不漏提示、不重复');
  assert.equal(notices[0], '来自官方音源·网易云音乐·愛月·高清臻音 Spatial Audio·96kHz/24bit');

  // 预取路径不绕过失败缓存：n1 失败后由 n2 备选账号成功；开播时补发暂存提示
  resetState({ officialBridge: 'auto', track: 'netease:other' });
  officialPlan = ['signIn-first'];
  const hit2 = await stream({ id: 'netease:2004', quality: 'lossless' });
  assert.equal(hit2.url, 'https://cdn.example.test/official.flac');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(officialToasts().length, 0, '预取阶段不直接弹窗');
  playback({ track: { id: 'netease:2004' }, playing: true });
  notices = await waitForOfficialToast();
  assert.equal(notices.length, 1, '备选账号成功也只弹一次');
  assert.equal(notices[0], '来自官方音源·网易云音乐·备用网易账号·沉浸环绕声 Surround Audio');
});

test('prefer / fallback 官方成功路径均弹一次且不重复', async () => {
  // prefer：优先平台失败后回原平台 api.stream 成功 → 应提示原平台账号与音质
  resetState({ officialBridge: 'prefer', track: 'netease:2005' });
  officialPlan = ['hires'];
  const hit = await stream({ id: 'netease:2005', quality: 'lossless' });
  assert.equal(hit.url, 'https://cdn.example.test/official.flac');
  let notices = await waitForOfficialToast();
  assert.equal(notices.length, 1);
  assert.equal(notices[0], '来自官方音源·网易云音乐·愛月·高解析度无损 Hi-Res·24bit');

  // fallback：原平台（QQ）unavailable 后跨平台桥接成功（网易云原生 + 搜索匹配）
  resetState({ officialBridge: 'fallback', track: 'qq:2006' });
  const baseFetch = fetchImpl;
  fetchImpl = async (url, init) => {
    if (String(url).includes('/cgi-bin/musics.fcg')) {
      const body = JSON.parse(init?.body || '{}');
      if (body.req_0?.method === 'UrlGetVkey') {
        return encJson(200, { code: 0, req_0: { code: 0, data: { midurlinfo: [], sip: [] } } });
      }
    }
    return baseFetch(url, init);
  };
  officialPlan = ['sky'];
  const hit2 = await stream({ id: 'qq:2006', quality: 'master' });
  assert.equal(hit2.url, 'https://cdn.example.test/official.flac');
  notices = await waitForOfficialToast();
  assert.equal(notices.length, 1, '跨平台桥接成功只弹一次');
  assert.equal(notices[0], '来自官方音源·网易云音乐·愛月·沉浸环绕声 Surround Audio');
});

test('silent、noticeMode off 不弹官方提示；失败不弹官方提示', async () => {
  resetState({ officialBridge: 'off', track: 'netease:2007' });
  officialPlan = ['jymaster', 'jymaster'];
  await stream({ id: 'netease:2007', quality: 'lossless', silent: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(officialToasts().length, 0, 'silent 复制直链绝不提示');

  settings.noticeMode = 'off';
  await stream({ id: 'netease:2007', quality: 'lossless' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(officialToasts().length, 0, 'noticeMode=off 不提示');

  settings.noticeMode = 'every';
  officialAlwaysUnavailable = true;
  await assert.rejects(stream({ id: 'netease:2008', quality: 'lossless' }), (err) => err && err.code === 'unavailable');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(officialToasts().length, 0, '取址失败不弹官方提示');
});

test('noticeMode unique 对同曲二次不弹；every 再弹；长账号截断不截质量且总长 ≤120', async () => {
  resetState({ officialBridge: 'off', noticeMode: 'unique', track: 'netease:2009', longName: true });
  officialPlan = ['master', 'master'];
  await stream({ id: 'netease:2009', quality: 'lossless' });
  let notices = await waitForOfficialToast();
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes('超清母带 Master·192kHz/24bit'), '质量与规格未被截断：' + notices[0]);
  assert.ok(notices[0].length <= 120);
  await stream({ id: 'netease:2009', quality: 'lossless' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(officialToasts().length, 1, 'unique 同曲只提示一次');

  resetState({ officialBridge: 'off', noticeMode: 'every', track: 'netease:2010', longName: true });
  officialPlan = ['master', 'master'];
  await stream({ id: 'netease:2010', quality: 'lossless' });
  notices = await waitForOfficialToast();
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes('超清母带 Master·192kHz/24bit'));
  assert.ok(notices[0].length <= 120);
  // 播放开始 ack 清掉 liveAck 窗口，等过 START_DEDUPE_MS 后重播应再提示
  playback({ track: { id: 'netease:2010' }, playing: true });
  await new Promise((r) => setTimeout(r, 1600));
  await stream({ id: 'netease:2010', quality: 'lossless' });
  notices = await waitForOfficialToast(2);
  assert.equal(notices.length, 2, 'every 重播应再提示一次');
  assert.ok(notices[1].includes('超清母带 Master·192kHz/24bit'));
});

function makeSource(name, url, platform) {
  const lit = (text) => `_d("${Array.from(String(text)).map((ch) => ch.charCodeAt(0)).join(',')}")`;
  return `/* @name ${name} */
(function () {
  var _d = function (raw) { return String.fromCharCode.apply(null, raw.split(',').map(Number)); };
  var _lx = globalThis[${lit('lx')}];
  _lx[${lit('on')}](${lit('request')}, function (payload) {
    if (payload.action !== ${lit('musicUrl')}) return Promise.reject(new Error('unsupported'));
    return Promise.resolve(${lit(url)});
  });
  var _sources = {};
  _sources[${lit(platform)}] = { name: ${lit(platform)}, qualitys: [${lit('128k')}, ${lit('320k')}, ${lit('flac')}] };
  _lx[${lit('send')}](${lit('inited')}, { status: true, sources: _sources });
})();
`;
}

async function waitForLuoxueToast() {
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const hits = toasts.filter((m) => m.startsWith('来自测试源:'));
    if (hits.length) return hits;
    await new Promise((r) => setTimeout(r, 10));
  }
  return toasts.filter((m) => m.startsWith('来自测试源:'));
}

test('洛雪自定义音源命中提示带平台代号与实测 spec；16bit FLAC 不误标 Hi-Res', async () => {
  resetState({ officialBridge: 'off', track: 'tx:3001' });
  await importScript('测试源', makeSource('测试源', 'https://cdn.example.test/source.flac', 'tx'));
  audioSpec = { sampleRate: 192000, bitsPerSample: 24 };
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/source.flac') return audioResponse(url, audioSpec);
    throw new Error('unexpected fetch ' + String(url));
  };
  const hit = await resolveUrlWithId({
    musicInfo: { id: '3001', name: '测试歌', singer: '测试歌手', source: 'tx', duration: 200 },
    source: 'tx', quality: 'flac', notice: { trackId: 'tx:3001' },
  });
  assert.equal(hit.url, 'https://cdn.example.test/source.flac');
  let notices = await waitForLuoxueToast();
  assert.equal(notices.length, 1);
  assert.equal(notices[0], '来自测试源:Master（QQ·至臻母带）·192kHz/24bit');
  assert.ok(notices[0].length <= 120);

  resetState({ officialBridge: 'off', track: 'wy:3002' });
  await importScript('测试源', makeSource('测试源', 'https://cdn.example.test/source.flac', 'wy'));
  audioSpec = { sampleRate: 44100, bitsPerSample: 16 };
  fetchImpl = async (url) => {
    if (String(url) === 'https://cdn.example.test/source.flac') return audioResponse(url, audioSpec);
    throw new Error('unexpected fetch ' + String(url));
  };
  const hit2 = await resolveUrlWithId({
    musicInfo: { id: '3002', name: '测试歌', singer: '测试歌手', source: 'wy', duration: 200 },
    source: 'wy', quality: 'flac', notice: { trackId: 'wy:3002' },
  });
  assert.equal(hit2.url, 'https://cdn.example.test/source.flac');
  notices = await waitForLuoxueToast();
  assert.equal(notices.length, 1);
  assert.equal(notices[0], '来自测试源:无损 SQ（网易云）·44.1kHz/16bit');
});

test('官方提示最长网易云档位 + 长账号仍保完整质量名且总长 ≤120', async () => {
  let seq = 4001;
  for (const level of ['sky', 'vivid', 'jymaster', 'jyeffect']) {
    const trackId = 'netease:' + seq++;
    resetState({ officialBridge: 'off', track: trackId, longName: true });
    officialPlan = [level];
    audioSpec = { sampleRate: 192000, bitsPerSample: 24 };
    await stream({ id: trackId, quality: 'lossless' });
    const notices = await waitForOfficialToast();
    assert.equal(notices.length, 1, level + ' 官方提示只弹一次');
    assert.ok(notices[0].includes(NETEASE_OFFICIAL_SCREENSHOT[level]), level + ' 质量名未截断：' + notices[0]);
    assert.ok(notices[0].endsWith('·192kHz/24bit'), level + ' 规格未截断：' + notices[0]);
    assert.ok(notices[0].length <= 120, level + ' 总长 ≤120：' + notices[0]);
    assert.ok(!/沉浸声/.test(notices[0]), '不再使用旧名沉浸声');
  }
});
