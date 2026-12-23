// Extra no-key lyric sources, tried after LRCLIB finds nothing. Rows use the
// LRCLIB shape so the normal alignment checks decide whether timing is trusted.
const BASE = 'https://music.163.com/api';
const HEADERS = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com' };
const ROLE = '(?:作词|作曲|编曲|制作人|作詞|編曲|混音|演唱|监制|录音|母带|原唱|翻唱|出品|发行|企划|词|曲|制作|和声|吉他|钢琴|鼓|贝斯|弦乐|lyrics?|music|composer|producer|arranger|vocals?|mixing|mastering)';
const CREDIT = new RegExp(`^\\s*(?:${ROLE}\\s*[/、&,，]?\\s*)+[:：]`, 'i');
const VERSION = /\b(?:live|cover|remix|instrumental|karaoke|demo|sped|slowed)\b|现场|現場|翻唱|伴奏|混音|纯音乐/i;
const key = value => String(value ?? '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const clock = seconds => {
  const total = Math.max(0, seconds);
  const minutes = Math.floor(total / 60);
  return `[${String(minutes).padStart(2, '0')}:${(total - minutes * 60).toFixed(2).padStart(5, '0')}]`;
};

/** Parse NetEase "yrc": `[start,dur](wordStart,wordDur,0)text...` in ms, plus JSON metadata lines. */
export function parseYrc(value) {
  const lines = [];
  for (const raw of String(value ?? '').split('\n')) {
    const head = raw.match(/^\[(\d+),(\d+)\]/);
    if (!head) continue;
    let text = '';
    const words = [];
    for (const m of raw.slice(head[0].length).matchAll(/\((\d+),(\d+),-?\d+\)([^(]*)/g)) {
      const token = m[3];
      const from = text.length;
      text += token;
      if (!token.trim()) continue;
      const start = Number(m[1]) / 1000, end = (Number(m[1]) + Number(m[2])) / 1000;
      if (end > start && end - start <= 5) words.push({ from, to: text.length, start, end });
    }
    const trimmed = text.trim();
    if (!trimmed || CREDIT.test(trimmed)) continue;
    const lead = text.length - text.trimStart().length;
    lines.push({ time: Number(head[1]) / 1000, text: trimmed,
      ...(words.length ? { words: words.map(w => ({ ...w, from: w.from - lead, to: w.to - lead })).filter(w => w.from >= 0 && w.to <= trimmed.length) } : {}) });
  }
  return lines;
}

const toLrc = lines => lines.map(line => clock(line.time) + line.text).join('\n');

function usable(song, wanted, artists, duration) {
  const name = String(song.name ?? '');
  if (key(name.replace(/\s*[(（\[【][^)）\]】]*[)）\]】]\s*$/u, '')) !== wanted.base && key(name) !== wanted.full) return false;
  if (VERSION.test(name) && !VERSION.test(wanted.raw)) return false;
  const credits = (song.artists ?? []).map(a => key(a.name));
  const sameArtist = credits.some(c => c && artists.some(a => a && (a === c || a.includes(c) || c.includes(a))));
  const seconds = (song.duration ?? 0) / 1000;
  const close = duration > 0 && seconds > 0 && Math.abs(seconds - duration) <= 3;
  return sameArtist ? !(duration > 0 && seconds > 0 && Math.abs(seconds - duration) > 8) : close;
}

/**
 * NetEase Cloud Music lyrics (LRC plus word-level yrc when the song has it).
 * Never throws; returns [] when nothing trustworthy matches.
 */
export async function neteaseCandidates(title, artist, duration, request = fetch) {
  const wanted = {
    raw: title,
    full: key(title),
    base: key(title.replace(/\s*[(（\[【][^)）\]】]*[)）\]】]\s*$/u, '')),
  };
  if (!wanted.base) return [];
  const artists = String(artist ?? '').split(/,|&| feat\.? | ft\.? |、| x /i).map(key).filter(Boolean);
  const get = async url => {
    const res = await request(url, { headers: HEADERS, signal: AbortSignal.timeout(7000) });
    if (!res.ok) throw new Error('lyrics provider unavailable');
    return res.json();
  };
  try {
    const stripped = title.replace(/\s*[(（\[【][^)）\]】]*[)）\]】]\s*$/u, '');
    // A romanized credit rarely matches Chinese catalogues, so retry with the title alone.
    let songs = [];
    for (const query of [`${stripped} ${artist ?? ''}`.trim(), stripped]) {
      const search = await get(`${BASE}/search/get?` + new URLSearchParams({ s: query, type: '1', limit: '10' }));
      songs = (search?.result?.songs ?? []).filter(song => usable(song, wanted, artists, duration));
      if (songs.length) break;
    }
    songs.sort((a, b) => Math.abs(a.duration / 1000 - duration) - Math.abs(b.duration / 1000 - duration));
    for (const song of songs.slice(0, 3)) {
      const data = await get(`${BASE}/song/lyric/v1?id=${song.id}&lv=1&yv=1&tv=-1`).catch(() => null);
      if (!data) continue;
      const word = parseYrc(data.yrc?.lyric);
      const heading = line => key(line).startsWith(wanted.base) && / [-–—] /.test(line);
      const lrc = String(data.lrc?.lyric ?? '').split('\n')
        .filter(line => !line.trimStart().startsWith('{') && !heading(line.replace(/\[[^\]]*\]/g, '').trim()) && !CREDIT.test(line.replace(/\[[^\]]*\]/g, '').trim())).join('\n');
      const synced = word.length >= 3 ? toLrc(word) : (/\[\d+:\d{2}/.test(lrc) ? lrc : '');
      const plain = (word.length ? word.map(l => l.text) : lrc.replace(/\[[^\]]*\]/g, '').split('\n').map(s => s.trim()).filter(Boolean)).join('\n');
      if (!synced && plain.length < 20) continue;
      return [{ trackName: song.name, artistName: (song.artists ?? []).map(a => a.name).join(', '),
        duration: song.duration / 1000, syncedLyrics: synced || undefined, plainLyrics: plain,
        source: 'NetEase', ...(word.length >= 3 ? { wordLines: word } : {}) }];
    }
  } catch { /* provider outage must never break lyric lookup */ }
  return [];
}
