import { execFile } from 'child_process';
import { promisify } from 'util';

const WIKI_AGENT = 'SeensRadio/1.0 (seens-radio-dj)';
const TIMEOUT_MS = 4000;
const execFileAsync = promisify(execFile);

async function fetchWikipediaJson(url) {
  const nativeFetch = fetch(url, {
      headers: { 'User-Agent': WIKI_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    .then(res => res.ok ? res.json() : null)
    .catch(() => null);
  const localCurl = execFileAsync('/usr/bin/curl', [
      '--silent', '--show-error', '--fail', '--location',
      '--max-time', '2', '--user-agent', WIKI_AGENT, url,
    ], { timeout: 2500, maxBuffer: 512 * 1024 })
    .then(({ stdout }) => JSON.parse(stdout))
    .catch(() => null);

  // Electron's fetch can stall on DNS/proxy discovery even when curl has the
  // answer in a few hundred milliseconds. Both hit the identical endpoint, so
  // the first transport to finish is sufficient and keeps this path bounded.
  return Promise.race([nativeFetch, localCurl]);
}

const complete = text => typeof text === 'string' && text.length <= 320 &&
  /[.!?。！？]["'”’」]?$/u.test(text) && !/…|\.\.\.|https?:|Wikipedia notes/i.test(text);
const normalize = text => text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const includes = (text, name) => normalize(text).includes(normalize(name));

export function namesTrack(text, {title,artist}) {
  return includes(text,title) && (!artist || includes(text,artist));
}

export function hasCommentary(text, track, previous = null) {
  if (!complete(text) || !namesTrack(text,track)) return false;
  const extra = normalize(text).replace(normalize(track.title),'').replace(normalize(track.artist || ''),'')
    .replace(normalize(previous?.title || ''),'').replace(normalize(previous?.artist || ''),'')
    .replace(/\b(here's|here is|first up|up next|by|with|is|playing|now|that was|coming up|you just heard)\b/g,'').replace(/[^\p{L}\p{N}]/gu,'');
  return extra.length >= 12;
}

export function songDetail({title,artist}, summary) {
  if (!title || !artist || !summary) return null;
  const [lead,...rest] = summary.trim().split(/(?<=[.!?])\s+(?=[A-Z"“])/);
  if (!includes(lead,title) || !includes(lead,artist) || !/\b(song|single|track|recording)\b/i.test(lead)) return null;
  return [...rest,lead].find(line => complete(line) && line.split(/\s+/).length <= 32 &&
    /\b(written|wrote|inspired|recorded|produced|composed|features|inspiration|lyrics)\b/i.test(line)) ?? null;
}

// Only a song article can supplement a cold start. Never look up a bare artist name.
export async function fetchSongDetail(track) {
  if (!track.title || !track.artist) return null;
  const page = encodeURIComponent(track.title.trim() + ' (song)');
  const data = await fetchWikipediaJson('https://en.wikipedia.org/api/rest_v1/page/summary/' + page);
  return songDetail(track,data?.extract);
}

export function spokenIntro(track, story, detail = null, draft = null) {
  const {title,artist} = track;
  const opening = 'Here’s ' + title + (artist ? ' by ' + artist : '') + '.';
  if (story?.id && story.id === track.videoId && story.title === title && story.artist === artist && (story.songUrl || story.videoUrl)) {
    if (hasCommentary(story.intro,track)) return story.intro;
    if (story.songUrl && complete(story.song)) detail = story.song;
    else if (complete(story.reading)) detail = story.reading;
    else if (story.videoUrl && complete(story.video) && !/auto-generated|provided to youtube/i.test(story.video)) detail = story.video;
  }
  if (complete(detail) && !namesTrack(detail,track)) return opening + ' ' + detail;
  if (hasCommentary(detail,track)) return detail;
  if (hasCommentary(draft,track)) return draft;
  const cues = [
    'Listen to the first few notes and see what picture they put in your head before the words come in.',
    'I like to start with the voice, then follow the quietest sound behind it. See where that takes you.',
    'Keep that title in mind as you listen. I wonder if it’ll mean something different by the last note.',
  ];
  return opening + ' ' + cues[Math.floor(Math.random()*cues.length)];
}
