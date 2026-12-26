const VERSION_PATTERNS = [
  ['live', /(?:^|[^a-z0-9])live(?:[^a-z0-9]|$)|现场版?|演唱會|演唱会/iu],
  ['remix', /(?:^|[^a-z0-9])remix(?:[^a-z0-9]|$)|混音版?/iu],
  ['acoustic', /(?:^|[^a-z0-9])(?:acoustic|unplugged)(?:[^a-z0-9]|$)|不插电版?|不插電版?/iu],
  ['demo', /(?:^|[^a-z0-9])demo(?:[^a-z0-9]|$)/iu],
  ['cover', /(?:^|[^a-z0-9])cover(?:[^a-z0-9]|$)|翻唱版?|翻自|原唱/iu],
  ['instrumental', /(?:^|[^a-z0-9])(?:instrumental|inst\.?|karaoke|off\s*vocal)(?:[^a-z0-9]|$)|伴奏版?|纯音乐版?|純音樂版?/iu],
  ['dj', /(?:^|[^a-z0-9])dj(?:[^a-z0-9]|$)/iu],
];

const QUALIFIER_HINT = /(?:\b(?:feat|ft|featuring|remaster|remastered|version|ver|edition|mix|edit|live|acoustic|unplugged|demo|cover|karaoke|instrumental|inst|off\s*vocal|dj|english|mandarin|cantonese|japanese|korean)\b|现场|現場|演唱會|演唱会|混音|不插电|不插電|伴奏|纯音乐|純音樂|翻唱|翻自|原唱|电影|電影|电视|電視|剧|劇|国语|國語|粤语|粵語|英语|英語|日语|日語|韩语|韓語|原声|原聲|钢琴|鋼琴|吉他|女声|女聲|男声|男聲|女生|男生|加速|降调|降調|升调|升調|版)/iu;

const STRUCTURAL_HINT = /[\d０-９]|第.{1,4}[部集章篇季期]|\b(?:part|pt|vol|volume|chapter|episode|disc)\b/iu;

const TRAILING_VERSION = /(?:^|[\s\-–—]+)((?:live|remix|acoustic|unplugged|demo|cover|instrumental|inst\.?|karaoke|off\s*vocal|dj)(?:\s+(?:version|ver|mix|edit))?|现场版?|演唱會|演唱会|混音版?|不插电版?|不插電版?|伴奏版?|纯音乐版?|純音樂版?|翻唱版?|dj(?:版|混音)?)\s*$/iu;

const TRAILING_GENERIC = /[\s\-–—]+([^\s\-–—]{1,16}(?:版|version|ver|edition|mix|edit))\s*$/iu;

const TRAILING_CHINESE = /(现场版?|演唱會|演唱会|混音版?|不插电版?|不插電版?|伴奏版?|纯音乐版?|純音樂版?|翻唱版?|dj(?:版|混音)?)\s*$/iu;

// 影视/作品说明尾缀：只在 canonical 标题层移除，不当作版本标签，更不改变展示标题。
// 必须同时含歌曲类型词（主题曲/片尾曲/插曲…）与作品名《…》或影视/剧集等上下文，
// 且尾部不允许携带 Live/Remix/DJ/伴奏/纯音乐/Cover/TV版/片段/铃声/倍速/改编等版本标记。
const MEDIA_WORK_RE = /《[^》]{1,40}》/;
const MEDIA_SONG_KIND_RE = /(?:主题曲|主题歌|片头曲|片头歌|片尾曲|片尾歌|插曲|推广曲|宣传曲|概念曲|角色曲|人物曲|情感曲|治愈曲|原声带|原声音乐|原声歌曲|原声|OST)/iu;
const MEDIA_CONTEXT_RE = /(?:电视剧|电视|电影|影视|网剧|网络剧|剧集|动画|动漫|综艺|纪录片|广播剧|游戏|剧场版|大电影|短剧|微电影|原著|小说)/iu;
const MEDIA_TAIL_GUARD_RE = /[（(]|live|remix|dj|cover|伴奏|纯音乐|翻唱|片段|铃声|加速|降速|降调|升调|改编|串烧|\d+(?:\.\d+)?x|tv|版/iu;

function isMediaContextText(value) {
  const raw = basicText(value).trim();
  if (!raw || raw.length > 100) return false;
  if (!MEDIA_SONG_KIND_RE.test(raw)) return false;
  return MEDIA_WORK_RE.test(raw) || MEDIA_CONTEXT_RE.test(raw);
}

function stripMediaContextSuffix(text) {
  let current = String(text || '');
  for (let round = 0; round < 2; round++) {
    const separators = [...current.matchAll(/[-–—_/|｜:：]\s*/g)];
    let changed = false;
    for (let i = separators.length - 1; i >= 0; i--) {
      const match = separators[i];
      const head = current.slice(0, match.index).trim();
      const tail = current.slice(match.index + match[0].length).trim();
      if (!head || !tail || tail.length > 100) continue;
      if (!isMediaContextText(tail)) continue;
      if (MEDIA_TAIL_GUARD_RE.test(tail)) continue;
      current = head;
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return current;
}

function stripTrailingCanonical(text, parsed) {
  let current = String(text || '');
  for (let round = 0; round < 4; round++) {
    const before = current;
    current = stripTrailingVersions(current, parsed);
    current = stripMediaContextSuffix(current);
    if (current === before) break;
  }
  return current;
}

const KANA_ROMAJI = {
  あ: ['a', 'a'], い: ['i', 'i'], う: ['u', 'u'], え: ['e', 'e'], お: ['o', 'o'],
  か: ['ka', 'ka'], き: ['ki', 'ki'], く: ['ku', 'ku'], け: ['ke', 'ke'], こ: ['ko', 'ko'],
  さ: ['sa', 'sa'], し: ['shi', 'si'], す: ['su', 'su'], せ: ['se', 'se'], そ: ['so', 'so'],
  た: ['ta', 'ta'], ち: ['chi', 'ti'], つ: ['tsu', 'tu'], て: ['te', 'te'], と: ['to', 'to'],
  な: ['na', 'na'], に: ['ni', 'ni'], ぬ: ['nu', 'nu'], ね: ['ne', 'ne'], の: ['no', 'no'],
  は: ['ha', 'ha'], ひ: ['hi', 'hi'], ふ: ['fu', 'hu'], へ: ['he', 'he'], ほ: ['ho', 'ho'],
  ま: ['ma', 'ma'], み: ['mi', 'mi'], む: ['mu', 'mu'], め: ['me', 'me'], も: ['mo', 'mo'],
  や: ['ya', 'ya'], ゆ: ['yu', 'yu'], よ: ['yo', 'yo'],
  ら: ['ra', 'ra'], り: ['ri', 'ri'], る: ['ru', 'ru'], れ: ['re', 're'], ろ: ['ro', 'ro'],
  わ: ['wa', 'wa'], を: ['o', 'o'], ん: ['n', 'n'],
  が: ['ga', 'ga'], ぎ: ['gi', 'gi'], ぐ: ['gu', 'gu'], げ: ['ge', 'ge'], ご: ['go', 'go'],
  ざ: ['za', 'za'], じ: ['ji', 'zi'], ず: ['zu', 'zu'], ぜ: ['ze', 'ze'], ぞ: ['zo', 'zo'],
  だ: ['da', 'da'], ぢ: ['ji', 'zi'], づ: ['zu', 'du'], で: ['de', 'de'], ど: ['do', 'do'],
  ば: ['ba', 'ba'], び: ['bi', 'bi'], ぶ: ['bu', 'bu'], べ: ['be', 'be'], ぼ: ['bo', 'bo'],
  ぱ: ['pa', 'pa'], ぴ: ['pi', 'pi'], ぷ: ['pu', 'pu'], ぺ: ['pe', 'pe'], ぽ: ['po', 'po'],
  ゔ: ['vu', 'vu'], ぁ: ['a', 'a'], ぃ: ['i', 'i'], ぅ: ['u', 'u'], ぇ: ['e', 'e'], ぉ: ['o', 'o'],
  ゃ: ['ya', 'ya'], ゅ: ['yu', 'yu'], ょ: ['yo', 'yo'], ゎ: ['wa', 'wa'],
  きゃ: ['kya', 'kya'], きゅ: ['kyu', 'kyu'], きょ: ['kyo', 'kyo'],
  しゃ: ['sha', 'sya'], しゅ: ['shu', 'syu'], しょ: ['sho', 'syo'],
  ちゃ: ['cha', 'tya'], ちゅ: ['chu', 'tyu'], ちょ: ['cho', 'tyo'],
  にゃ: ['nya', 'nya'], にゅ: ['nyu', 'nyu'], にょ: ['nyo', 'nyo'],
  ひゃ: ['hya', 'hya'], ひゅ: ['hyu', 'hyu'], ひょ: ['hyo', 'hyo'],
  みゃ: ['mya', 'mya'], みゅ: ['myu', 'myu'], みょ: ['myo', 'myo'],
  りゃ: ['rya', 'rya'], りゅ: ['ryu', 'ryu'], りょ: ['ryo', 'ryo'],
  ぎゃ: ['gya', 'gya'], ぎゅ: ['gyu', 'gyu'], ぎょ: ['gyo', 'gyo'],
  じゃ: ['ja', 'zya'], じゅ: ['ju', 'zyu'], じょ: ['jo', 'zyo'],
  びゃ: ['bya', 'bya'], びゅ: ['byu', 'byu'], びょ: ['byo', 'byo'],
  ぴゃ: ['pya', 'pya'], ぴゅ: ['pyu', 'pyu'], ぴょ: ['pyo', 'pyo'],
};

function basicText(value) {
  const text = String(value ?? '');
  try {
    return text.normalize('NFKC').toLowerCase().trim();
  } catch (_) {
    return text.toLowerCase().trim();
  }
}

function compactText(value) {
  return basicText(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

function versionKinds(text) {
  // DJ混音统一归类为 dj，避免同时被 remix 的「混音」规则命中导致与 DJ版 版本集合不一致。
  const raw = basicText(text).replace(/dj\s*混音/gu, 'dj');
  const kinds = new Set();
  if (!raw) return kinds;
  for (const [kind, pattern] of VERSION_PATTERNS) {
    if (pattern.test(raw)) kinds.add(kind);
  }
  return kinds;
}

function descriptorLabel(text) {
  return compactText(text).replace(/(?:version|ver)$/u, '').replace(/版$/u, '');
}

function addDescriptor(value, parsed) {
  const raw = basicText(value);
  if (!raw) return true;
  if (/^(?:feat|ft|featuring)\b/iu.test(raw)) return true;
  if (/(?:remaster(?:ed)?|\bexplicit\b|\bclean\b)/iu.test(raw)) return true;
  const kinds = versionKinds(raw);
  if (kinds.size) {
    for (const kind of kinds) parsed.kinds.add(kind);
    return true;
  }
  if (isMediaContextText(raw)) return true; // 作品/影视主题曲说明只从 canonical 剥离，不记版本标签
  if (!QUALIFIER_HINT.test(raw) && !STRUCTURAL_HINT.test(raw)) return false;
  const label = descriptorLabel(raw);
  if (label) parsed.tags.add(label);
  return true;
}

function stripTrailingVersions(text, parsed) {
  let current = text;
  for (let round = 0; round < 3; round++) {
    const match = TRAILING_VERSION.exec(current)
      || TRAILING_GENERIC.exec(current)
      || TRAILING_CHINESE.exec(current);
    if (!match) break;
    const rest = current.slice(0, match.index).trim();
    if (!rest) break;
    if (!addDescriptor(match[1], parsed) || rest === current) break;
    current = rest;
  }
  return current;
}

export function parseTitle(value) {
  let kept = basicText(value);
  let core = kept;
  const parsed = { base: '', core: '', kinds: new Set(), tags: new Set() };
  kept = kept.replace(/[（(\[【{]([^）)\]】}]*)[）)\]】}]/gu, (_, inner) => (
    addDescriptor(inner, parsed) ? ' ' : ' ' + inner + ' '
  ));
  core = core.replace(/[（(\[【{]([^）)\]】}]*)[）)\]】}]/gu, (_, inner) => (
    addDescriptor(inner, parsed) ? ' ' : ' '
  ));
  parsed.base = compactText(stripTrailingCanonical(kept, parsed));
  parsed.core = compactText(stripTrailingCanonical(core, parsed));
  return parsed;
}

function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function versionsMatch(left, right) {
  return sameSet(left.kinds, right.kinds) && sameSet(left.tags, right.tags);
}

function splitArtistNames(value) {
  const result = [];
  for (const part of String(value || '').split(/\s*[/、,，&＆]\s*/)) {
    for (const name of part.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/iu)) {
      const normalized = compactText(name);
      if (normalized) result.push(normalized);
    }
  }
  return [...new Set(result)];
}

function toHiragana(value) {
  return String(value || '').replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function romanizeKana(value, kunrei) {
  const hiragana = toHiragana(value);
  let result = '';
  let doubleNext = false;
  for (let i = 0; i < hiragana.length; i++) {
    const ch = hiragana[i];
    if (ch === 'っ') {
      doubleNext = true;
      continue;
    }
    let piece = '';
    const pair = KANA_ROMAJI[ch + (hiragana[i + 1] || '')];
    if (pair) {
      piece = pair[kunrei ? 1 : 0];
      i++;
    } else if (ch === 'ー') {
      piece = /[aiueo]$/.test(result) ? result.slice(-1) : '';
    } else if (KANA_ROMAJI[ch]) {
      piece = KANA_ROMAJI[ch][kunrei ? 1 : 0];
    }
    if (doubleNext) {
      doubleNext = false;
      if (/^[bcdfghjklmnpqrstvwxyz]/.test(piece)) result += piece[0];
    }
    result += piece;
  }
  return result;
}

function kanaRomanizations(name) {
  const runs = String(name || '').match(/[\u3041-\u3096\u30a1-\u30fa\u30fc]+/g) || [];
  const variants = new Set();
  for (const run of runs) {
    variants.add(romanizeKana(run, false));
    variants.add(romanizeKana(run, true));
  }
  variants.delete('');
  return variants;
}

function romanizedKanaMatches(fromNames, toNames) {
  const targetSet = new Set(toNames);
  for (const name of fromNames) {
    for (const variant of kanaRomanizations(name)) {
      if (targetSet.has(variant)) return true;
    }
  }
  return false;
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

function containsCjk(value) {
  return /[\u3400-\u9fff\uf900-\ufaff]/u.test(String(value || ''));
}

function artistMatchScore(artist, track) {
  const source = splitArtistNames(artist);
  if (!source.length) return -1;
  const candidates = [];
  for (const item of track?.artists || []) {
    candidates.push(...splitArtistNames(item?.name));
  }
  const candidateSet = new Set(candidates);
  if (source.every((name) => candidateSet.has(name))) return 30;
  if (romanizedKanaMatches(source, candidates) || romanizedKanaMatches(candidates, source)) return 15;
  return -1;
}

export function scoreOfficialCandidate(detail, track) {
  if (!track?.id) return -1;
  const sourceTitle = parseTitle(detail?.title);
  const candidateTitle = parseTitle(track.name);
  const sameTitle = (sourceTitle.base && sourceTitle.base === candidateTitle.base)
    || (sourceTitle.core && sourceTitle.core === candidateTitle.core);
  if (!sameTitle) return -1;
  if (!versionsMatch(sourceTitle, candidateTitle)) return -1;

  const artistScore = artistMatchScore(detail?.artist, track);
  if (artistScore < 0) return -1;

  let score = 50 + artistScore;
  const duration = firstPositiveNumber(detail?.duration, detail?.interval);
  const candidateDuration = firstPositiveNumber(track.duration, track.interval) / 1000;
  if (artistScore < 30) {
    if (!(duration > 10 && candidateDuration > 10)) return -1;
    const gap = Math.abs(duration - candidateDuration);
    if (gap > 5) return -1;
    return score + 20;
  }
  if (duration > 10 && candidateDuration > 10) {
    const gap = Math.abs(duration - candidateDuration);
    if (gap > Math.max(5, duration * 0.03)) return -1;
    score += gap <= 5 ? 20 : 12;
  } else {
    score += 5;
  }
  return score;
}

export function rankOfficialCandidates(detail, tracks, limit = 3) {
  const ranked = [];
  const seen = new Set();
  const max = Math.max(1, Number(limit) || 3);
  (Array.isArray(tracks) ? tracks : []).forEach((track, index) => {
    const score = scoreOfficialCandidate(detail, track);
    if (score < 80) return;
    const id = String(track.id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    ranked.push({ id, score, index });
  });
  ranked.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return ranked.slice(0, max).map(({ id, score }) => ({ id, score }));
}

function artistAliasTokens(value) {
  const raw = String(value || '');
  const tokens = new Set();
  const add = (text) => {
    for (const name of splitArtistNames(text)) {
      const compact = compactText(name);
      if (compact) tokens.add(compact);
    }
  };
  let base = raw;
  try {
    base = raw.replace(/[（(\[【]([^）)\]】]*)[）)\]】]/g, (_, inner) => {
      add(inner);
      return ' ';
    });
  } catch (_) { /* keep raw */ }
  add(base);
  const full = compactText(base);
  if (full) tokens.add(full);
  return tokens;
}

/**
 * 跨平台同曲兜底严格匹配：标题/版本标记（Live/Remix/伴奏/Cover 等）必须一致，
 * 歌手主名（含括号别名、多歌手分隔）匹配，时长有效且差 ≤3 秒；返回分数或 -1。
 * 与官方匹配不同：不宽免时长，不做跨语种近似；无时长直接拒绝。
 */
export function scoreCrossSourceCandidate(meta, candidate) {
  if (!candidate || !candidate.id) return -1;
  const sourceTitle = parseTitle(meta?.title || meta?.name);
  const candTitle = parseTitle(candidate.title || candidate.name);
  if (!sourceTitle.base || !candTitle.base || sourceTitle.base !== candTitle.base) return -1;
  if (!versionsMatch(sourceTitle, candTitle)) return -1;
  const targetArtist = String(meta?.artist || meta?.singer || '');
  const candArtist = String(candidate.artist || candidate.singer || '');
  if (!targetArtist.trim() || !candArtist.trim()) return -1;
  const target = artistAliasTokens(targetArtist);
  const found = artistAliasTokens(candArtist);
  let artistScore = -1;
  for (const a of target) {
    for (const b of found) {
      if (a === b) { artistScore = Math.max(artistScore, 50); continue; }
      // CJK 艺人名不做子串模糊匹配，避免「张杰」误配「张杰伦/小张杰」；仅接受精确或括号别名命中。
      if (containsCjk(a) || containsCjk(b)) continue;
      const minLen = Math.min(a.length, b.length);
      if (minLen >= 2 && (a.includes(b) || b.includes(a))) artistScore = Math.max(artistScore, 35);
    }
  }
  if (artistScore < 0) return -1;
  const duration = firstPositiveNumber(meta?.duration, meta?.interval);
  const candidateDuration = firstPositiveNumber(candidate.duration, candidate.interval);
  if (!(duration > 0 && candidateDuration > 0)) return -1;
  const gap = Math.abs(duration - candidateDuration);
  if (gap > 3) return -1;
  const titleScore = 100;
  const durationScore = gap <= 1 ? 20 : gap <= 2 ? 12 : 6;
  const score = titleScore + artistScore + durationScore;
  return score >= 130 ? score : -1;
}
