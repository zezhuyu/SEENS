import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Compare full credits, keeping edition labels such as live, acoustic and remix.
const key = text => (text || '').normalize('NFKD').toLowerCase()
  .replace(/&amp;/gi,'&').replace(/&#39;|&quot;/gi,'').replace(/[^\p{L}\p{N}]/gu,'');
export const sameCredit = (a,b) => !!key(a) && key(a) === key(b);
const decoration = /(?<![\p{L}\p{N}])(?:\s*[-|–—]?\s*[(\[]?(?:(?:official\s+)?(?:audio|music video|video|lyrics?(?: video)?|visuali[sz]er)|hd|hq|4k|flac)[)\]]?\s*)$/iu;

// Editions that are different recordings or performances, never a substitute.
const OTHER_EDITION = /\b(?:live|cover|remix|instrumental|karaoke|reaction|tutorial|nightcore|sped|slowed|piano|concert|tv)\b|翻唱|现场|現場|纯享|純享|伴奏|混音|钢琴|鋼琴|教学|教學|演唱会|演唱會|舞台|串烧|串燒|reverb|8d/i;

export function recordingIds(rows, song, topicAliases = []) {
  const artist = key(song.artist);
  const title = key(song.title);
  if (!artist || !title) return [];
  const artists = new Set([artist, key(song.artist.split(', ')[0])]);
  // Spotify and YouTube sometimes credit the same artist in different scripts.
  // Keep this explicit alias tied to verified artist/channel names.
  const bilingualCredits = new Map([
    ['fayewong',['王菲','王菲Faye Wong','Faye Wong 王菲']],
    ['zhoushen',['周深','周深Zhou Shen','Zhou Shen 周深','ZhouShen Official']],
  ]);
  for (const credit of bilingualCredits.get(artist) ?? []) artists.add(key(credit));
  const expected = song.durationMs / 1000;
  const filmTitle = song.title.replace(/\s*(?:[-–—]\s*|[(（]\s*)(?:(?:电影|電影|电视剧|電視劇|影视剧|影視劇)\s*)?《[^》]+》(?:(?:电影|電影|电视剧|電視劇|影视剧|影視劇)\s*)?(?:主題|主题|片尾|插|曲)[^）)]*[）)]?$/u,'').trim();
  const ranked = [];
  for (const row of rows) {
    const id = row.videoId || row.id;
    if (!/^[\w-]{11}$/.test(id) || id === song.videoId || !row.title) continue;
    const channel = row.channel || row.author?.name || '';
    const topic = / - Topic$/i.test(channel);
    const channelName = key(channel.replace(/(?: - Topic|VEVO)$/i,''));
    const own = artists.has(channelName) || (topic && topicAliases.includes(channelName));
    const seconds = Number(row.seconds || row.duration);
    const delta = expected > 0 && seconds > 0 ? Math.abs(expected-seconds) : null;
    if (delta !== null && delta > Math.max(6, expected*.04)) continue;
    if (expected > 0 && delta === null && !own) continue;
    let name = row.title.trim()
      .replace(/^(?:【(?:HD高清音质|高清音質|動態歌詞|动态歌词|歌词版|歌詞版)】|\[(?:HD|Audio|Lyrics)\])\s*/i,'')
      .replace(/\s*(?:无杂音清晰版本|【(?:動態歌詞|动态歌词|歌词版|歌詞版)(?:Lyrics)?】)$/i,'');
    // Some uploads append a quoted lyric or include both scripts for the credits.
    // Only strip those annotations with independent duration evidence.
    let annotated = false;
    if (delta !== null && !/\b(?:live|cover|remix|edit|acoustic|instrumental|karaoke|sped|slowed)\b|翻唱|现场|現場|伴奏|混音/i.test(name)) {
      const stripped = name.replace(/^【MV】(.+?)《(.+?)》(?:电视剧|電視劇)《[^》]+》OST$/iu,'$1 - $2')
        .replace(/[『「][^』」]+[』」].*$/u,'').trim()
        .replace(/[(（]《[^》]+》(?:电视剧|電視劇)?(?:主题曲|主題曲)[)）]$/u,'').trim();
      if (stripped !== name) { name = stripped; annotated = true; }
      if (filmTitle !== song.title && /^[a-z]/i.test(song.artist)) {
        const bilingual = name.replace(/^[\p{Script=Han}&、/ ]+\s+/u,'');
        if (key(bilingual) === artist+key(filmTitle)) {
          name = song.artist+' '+song.title;
          annotated = true;
        }
      }
    }
    const matches = () => {
      const candidate = key(name);
      const titles = new Set([title, key(filmTitle)]);
      return [...titles].some(t => (own && candidate === t) ||
        [...artists].some(a => candidate === a+t || candidate === t+a));
    };
    while (!matches()) {
      const shorter = name.replace(decoration,'').trim();
      if (!shorter || shorter === name) break;
      name = shorter;
    }
    if (!matches()) continue;
    const audio = /\bofficial audio\b/i.test(row.title);
    const video = /\b(?:music )?video\b/i.test(row.title);
    const score = (annotated ? -2 : 0) + (own ? 40 : 0) + (own && topic ? 24 : audio ? 14 : video ? -4 : 0)
      - (delta ?? (expected > 0 ? 12 : 0));
    ranked.push({id,score});
  }
  return [...new Set(ranked.sort((a,b)=>b.score-a.score).map(r=>r.id))];
}


// Second pass, only when the strict matcher finds nothing and the song's duration is known.
// Chinese uploads rarely follow "artist - title": they carry lyric snippets, translations
// and annotations. Accept an upload whose title names the song when its duration agrees and
// either a credit appears in the title/channel or the duration is nearly exact. Other
// editions (live, cover, instrumental, ...) are never substituted.
export function looseRecordingIds(rows, song, topicAliases = []) {
  const expected = song.durationMs / 1000;
  if (!(expected > 0) || !key(song.artist)) return [];
  const core = key(song.title.replace(/\s*[(（\[「【『].*$/u,'').split(/\s+[-–—]\s+/)[0]);
  if (core.length < 2 || OTHER_EDITION.test(song.title)) return [];
  const credits = [...song.artist.split(/[,，、&]/).map(key), key(song.artist), ...topicAliases].filter(Boolean);
  const ranked = [];
  for (const row of rows) {
    const id = row.videoId || row.id;
    const seconds = Number(row.seconds || row.duration);
    if (!/^[\w-]{11}$/.test(id) || id === song.videoId || !row.title || !(seconds > 0)) continue;
    if (OTHER_EDITION.test(row.title)) continue;
    const text = key(row.title);
    if (!text.includes(core)) continue;
    const channel = row.channel || row.author?.name || '';
    const topic = / - Topic$/i.test(channel);
    const channelName = key(channel.replace(/(?: - Topic|VEVO)$/i,''));
    const delta = Math.abs(expected - seconds);
    const credited = credits.some(c => text.includes(c) || channelName.includes(c));
    if (credited ? delta > Math.max(4, expected * .03) : core.length < 3 || delta > 2.5) continue;
    ranked.push({id, score: (credited ? 0 : -30) + (topic ? 12 : 0) - delta});
  }
  return [...new Set(ranked.sort((a,b)=>b.score-a.score).map(r=>r.id))];
}

// Normalize the whole result set in one local operation. A romanized alias
// is only evidence on a Topic channel, never in an uploader's video title.
export async function matchUploads(rows, song) {
  if (!rows.length || process.platform !== 'darwin' || !/\p{Script=Han}/u.test(song.title+song.artist)) {
    const strict = recordingIds(rows,song);
    return strict.length ? strict : looseRecordingIds(rows,song);
  }
  const names = [song.title,song.artist,...rows.flatMap(r=>[r.title,r.channel || r.author?.name || ''])];
  const script = `ObjC.import("Foundation");
    function run(a) {
      const names = JSON.parse(a[0]);
      const transform = (s,id) => ObjC.unwrap($(s || "").stringByApplyingTransformReverse(id,false));
      return JSON.stringify([names.map(s=>transform(s,"Traditional-Simplified")),
        transform(names[1].split(", ")[0],"Han-Latin")]);
    }`;
  try {
    const {stdout} = await run('/usr/bin/osascript',['-l','JavaScript','-e',script,'--',JSON.stringify(names)],{timeout:1500});
    const [[title,artist,...values],romanized] = JSON.parse(stdout);
    const aliases = [];
    if (/^\p{Script=Han}{2,4}$/u.test(artist.split(', ')[0])) {
      const [family,...given] = romanized.split(' ');
      aliases.push(key(romanized),key(given.join('')+family));
    }
    const normalized = rows.map((row,i)=>({...row,title:values[i*2],channel:values[i*2+1]}));
    const converted = {...song,title,artist};
    const strict = recordingIds(normalized,converted,aliases);
    return strict.length ? strict : looseRecordingIds(normalized,converted,aliases);
  } catch {
    return recordingIds(rows,song);
  }
}
