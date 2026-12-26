// 官方直连与洛雪自定义音源的提示音质代号映射（纯函数，不依赖宿主 API）。
// 平台代号以国内官方 App 口径为准：
// 网易云「沉浸环绕声 Surround Audio / 超清母带 Master / 臻音全景声 Audio Vivid / 高清臻音 Spatial Audio / 高解析度无损 Hi-Res / 无损 SQ / 极高 HQ / 标准」，
// QQ「至臻母带 / 至臻全景声 / SQ 无损 / HQ 高品质」。
import { formatAudioSpec, qualityLabel } from './audio-probe.js';

export const OFFICIAL_PLATFORM_LABEL = { netease: '网易云音乐', qq: 'QQ音乐' };
/** 洛雪音源的平台短名（用于提示里标注实际音质归属的平台） */
export const SOURCE_PLATFORM_SHORT = { wy: '网易云', tx: 'QQ' };

/** 未知/第三方平台的通用回退映射 */
export const OFFICIAL_LEVEL_LABEL = {
  '128k': '128k',
  '192k': '192k',
  '320k': '320k',
  standard: '128k',
  higher: '192k',
  exhigh: '320k',
  high: '320k',
  flac: '无损',
  flac24bit: 'Hi-Res',
  lossless: '无损',
  hires: 'Hi-Res',
  jyeffect: '音效',
  sky: 'Sky',
  master: 'Master',
  jymaster: 'Master',
  atmos2: '臻品全景声',
  atmos: 'Atmos',
  atmos_plus: 'Atmos+',
  low: '低码率',
};

/** 按平台区分的官方音质代号；level 优先，quality 仅作回退 */
export const OFFICIAL_LEVEL_LABEL_BY_PLATFORM = {
  netease: {
    standard: '标准',
    higher: '较高',
    exhigh: '极高 HQ',
    lossless: '无损 SQ',
    hires: '高解析度无损 Hi-Res',
    jyeffect: '高清臻音 Spatial Audio',
    sky: '沉浸环绕声 Surround Audio',
    vivid: '臻音全景声 Audio Vivid',
    audiovivid: '臻音全景声 Audio Vivid',
    dolby: '杜比全景声',
    dolby_atmos: '杜比全景声',
    jymaster: '超清母带 Master',
    master: '超清母带 Master',
    atmos: '杜比全景声',
    atmos_plus: '杜比全景声',
    '128k': '标准',
    '192k': '较高',
    '320k': '极高 HQ',
    flac: '无损 SQ',
    flac24bit: '高解析度无损 Hi-Res',
    low: '低码率',
  },
  qq: {
    standard: '标准',
    high: 'HQ 高品质',
    lossless: 'SQ 无损',
    hires: 'Hi-Res',
    master: '至臻母带',
    atmos2: '至臻全景声',
    atmos: '全景声',
    atmos_plus: '至臻全景声',
    exhigh: 'HQ 高品质',
    '128k': '标准',
    '192k': '较高',
    '320k': 'HQ 高品质',
    flac: 'SQ 无损',
    flac24bit: 'Hi-Res',
    low: '低码率',
  },
};

/** 官方 level 在未拿到音频实测流信息时的静态规格（仅记录已知值，不臆造） */
export const OFFICIAL_STATIC_SPEC = {
  master: '192kHz/24bit',
  jymaster: '192kHz/24bit',
  jyeffect: '96kHz/24bit',
  atmos2: '44.1kHz/16bit',
  hires: '24bit',
};

/** 洛雪实测/通用档位 → 平台音质代号 */
const SOURCE_LEVEL_LABEL_BY_PLATFORM = {
  wy: {
    flac: '无损 SQ',
    flac24bit: 'Hi-Res',
    hires: 'Hi-Res',
    lossless: '无损 SQ',
    master: '超清母带',
    jymaster: '超清母带',
    jyeffect: '高清臻音',
    sky: '沉浸环绕声',
    vivid: '臻音全景声',
    audiovivid: '臻音全景声',
    dolby: '杜比全景声',
    dolby_atmos: '杜比全景声',
    exhigh: '极高 HQ',
    '320k': '极高 HQ',
    higher: '较高',
    '192k': '较高',
    standard: '标准',
    '128k': '标准',
    low: '低码率',
  },
  tx: {
    flac: 'SQ 无损',
    flac24bit: 'Hi-Res',
    hires: 'Hi-Res',
    master: '至臻母带',
    jymaster: '至臻母带',
    jyeffect: '高清臻音',
    sky: '全景声',
    atmos: '至臻全景声',
    atmos_plus: '至臻全景声',
    atmos2: '至臻全景声',
    '320k': 'HQ 高品质',
    '192k': '较高',
    '128k': '标准',
    low: '低码率',
  },
};

function cleanKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeProvider(provider) {
  const key = cleanKey(provider);
  if (key === 'wy' || key === 'netease') return 'netease';
  if (key === 'tx' || key === 'qq') return 'qq';
  return '';
}

function normalizeSource(provider) {
  const key = cleanKey(provider);
  if (key === 'wy' || key === 'netease') return 'wy';
  if (key === 'tx' || key === 'qq') return 'tx';
  return '';
}

function lookupLabel(table, ...keys) {
  for (const key of keys) {
    if (key && Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  }
  return '';
}

/** 仅输出音质代号（不含 spec）；level 优先于 quality，未知平台保留通用映射 */
export function platformQualityName(provider, levelOrQuality, fallbackQuality = '') {
  const level = typeof levelOrQuality === 'object' && levelOrQuality !== null
    ? cleanKey(levelOrQuality.level) : cleanKey(levelOrQuality);
  const quality = typeof levelOrQuality === 'object' && levelOrQuality !== null
    ? cleanKey(levelOrQuality.quality) : cleanKey(fallbackQuality);
  const canonical = normalizeProvider(provider);
  const table = canonical ? OFFICIAL_LEVEL_LABEL_BY_PLATFORM[canonical] : OFFICIAL_LEVEL_LABEL;
  return lookupLabel(table, level, quality) || qualityLabel(level) || qualityLabel(quality) ||
    level || quality || '官方音质';
}

/** 输出「音质代号·规格」；实测音频 spec 优先，其次按 level/quality 取已知静态规格 */
export function platformQualityLabel(provider, levelOrQuality, audioInfo = null) {
  const level = typeof levelOrQuality === 'object' && levelOrQuality !== null
    ? cleanKey(levelOrQuality.level) : cleanKey(levelOrQuality);
  const quality = typeof levelOrQuality === 'object' && levelOrQuality !== null
    ? cleanKey(levelOrQuality.quality) : '';
  const label = platformQualityName(provider, level, quality);
  const spec = formatAudioSpec(audioInfo) || lookupLabel(OFFICIAL_STATIC_SPEC, level, quality) || '';
  return spec ? label + '·' + spec : label;
}

/** 把实测档位与位深/采样率结合，避免把 16bit FLAC 误标成 Hi-Res */
function groundedSourceType(actual, audioInfo) {
  const type = cleanKey(actual);
  const bits = Number(audioInfo?.bitsPerSample) || 0;
  const rate = Number(audioInfo?.sampleRate) || 0;
  const losslessTypes = ['flac', 'flac24bit', 'hires', 'master', 'jymaster'];
  if (bits > 0 && rate > 0 && losslessTypes.includes(type)) {
    if (bits >= 24 && rate >= 176400) return 'master';
    if (bits >= 24 && rate >= 48000) return 'hires';
    if (bits >= 24 && rate >= 44100) return 'flac24bit';
    return 'flac';
  }
  return type;
}

/**
 * 洛雪自定义音源命中提示的 {quality} 文本：
 * 保留实测/通用 label + spec，并附带 wy/tx 平台音质代号；非 wy/tx 安全回退为通用文本。
 */
export function sourceHitQualityText(source, qualityInfo = null) {
  const actual = cleanKey(qualityInfo?.actual);
  const label = qualityLabel(actual) || actual || '未知音质';
  const spec = formatAudioSpec(qualityInfo);
  const platform = normalizeSource(source);
  const effective = groundedSourceType(actual, qualityInfo);
  const platformLabel = platform ? lookupLabel(SOURCE_LEVEL_LABEL_BY_PLATFORM[platform], effective) : '';
  const shortName = platform ? SOURCE_PLATFORM_SHORT[platform] : '';
  let text = label;
  if (platformLabel && shortName) {
    // 网易云官方中文名已含档位语义，直接作主名，避免「无损（网易云·无损 SQ）」重复
    text = platform === 'wy'
      ? platformLabel + '（' + shortName + '）'
      : label + '（' + shortName + '·' + platformLabel + '）';
  }
  return spec ? text + '·' + spec : text;
}
