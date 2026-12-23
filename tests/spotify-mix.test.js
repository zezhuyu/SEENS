import test from 'node:test';
import assert from 'node:assert/strict';
import { spotifyMix } from '../music/spotify-mix.js';

const songs = Array.from({ length: 25 }, (_, n) => ({
  title: 'Song ' + n, artist: 'Artist ' + n, uri: 'spotify:track:' + n,
  source: 'spotify', previewUrl: 'preview',
}));
const mix = { seed: 'one', blocked: [songs[0]], recent: [] };

test('Spotify leads with multiple time windows and catalog discovery, never previews', () => {
  const play = spotifyMix({
    charts: [songs.slice(0, 4), songs.slice(4, 7)],
    library: [{ source: 'youtube', title: 'Other', artist: 'Other' }],
    discoveries: songs.slice(7, 9),
    reference: [{ source: 'any', title: 'Other', artist: 'Other' }],
  }, mix);
  assert.equal(play.length, 8);
  assert.deepEqual(new Set(play.map(t => t.uri)), new Set(songs.slice(1, 9).map(t => t.uri)));
  assert.ok(play.every(t => !t.previewUrl && t.source === 'spotify'));
});

test('offline Spotify library honors repeats and rejects other sources', () => {
  const input = { charts: [], library: [...songs, ...songs, { ...songs[0], source: 'apple' }], discoveries: [], reference: [] };
  const first = spotifyMix(input, mix);
  const second = spotifyMix(input, { ...mix, blocked: [...mix.blocked, ...first] });
  assert.equal(new Set([...first, ...second, songs[0]].map(t => t.uri)).size, 17);
  assert.deepEqual(spotifyMix(input, { ...mix, blocked: songs }), []);
});
