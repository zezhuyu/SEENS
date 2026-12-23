import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYrc, neteaseCandidates } from '../music/lyric-providers.js';
import { candidates } from '../music/live-lyrics.js';

const yrc = [
  '{"t":0,"c":[{"tx":"作词: "},{"tx":"Someone"}]}',
  '[12760,4260](12760,750,0)Yeah(13510,0,0), (14010,600,0)I\'m (14610,800,0)gonna',
  '[17020,2000](17020,900,0)ride (17920,1100,0)on',
  '[20000,2000](20000,2000,0)home',
  '[1000,1000](1000,1000,0)作曲 : Someone',
].join('\n');

test('parses NetEase word-level yrc into offsets, skipping metadata and credits', () => {
  const lines = parseYrc(yrc);
  assert.deepEqual(lines.map(l => l.text), ["Yeah, I'm gonna", 'ride on', 'home']);
  assert.equal(lines[0].time, 12.76);
  assert.deepEqual(lines[0].words[1], { from: 6, to: 10, start: 14.01, end: 14.61 });
  assert.equal(lines[0].text.slice(lines[0].words[0].from, lines[0].words[0].to), 'Yeah');
});

function fakeFetch(songs, lyric) {
  const calls = [];
  const request = async url => {
    calls.push(String(url));
    return { ok: true, json: async () => String(url).includes('/search/') ? { result: { songs } } : lyric };
  };
  return { request, calls };
}
const song = (over = {}) => ({ id: 1, name: 'Old Town', artists: [{ name: 'Lil Test' }], duration: 113000, ...over });

test('NetEase candidates need a matching title and artist or duration, and reject live versions', async () => {
  const lyric = { yrc: { lyric: yrc }, lrc: { lyric: '' } };
  const ok = fakeFetch([song()], lyric);
  const rows = await neteaseCandidates('Old Town', 'Lil Test', 113, ok.request);
  assert.equal(rows[0].source, 'NetEase');
  assert.equal(rows[0].wordLines.length, 3);
  assert.match(rows[0].syncedLyrics, /^\[00:12\.76\]Yeah, I'm gonna/);
  assert.deepEqual(await neteaseCandidates('Old Town', 'Lil Test', 113, fakeFetch([song({ name: 'Old Town (Live)' })], lyric).request), []);
  assert.deepEqual(await neteaseCandidates('Old Town', 'Other Artist', 200, fakeFetch([song()], lyric).request), []);
  assert.equal((await neteaseCandidates('Old Town', 'Other Artist', 114, fakeFetch([song()], lyric).request)).length, 1);
});

test('provider failures never throw and candidates only reach providers when LRCLIB is empty', async () => {
  assert.deepEqual(await neteaseCandidates('Old Town', 'Lil Test', 113, async () => { throw new Error('down'); }), []);
  const extra = async () => [{ trackName: 'x', source: 'Fake' }];
  const none = async () => ({ ok: true, json: async () => [] });
  assert.equal((await candidates('Old Town', 'Lil Test', 113, none, true, extra))[0].source, 'Fake');
  assert.deepEqual(await candidates('Old Town', 'Lil Test', 113, none), []);
});
