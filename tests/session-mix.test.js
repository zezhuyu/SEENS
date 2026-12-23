import test from 'node:test';
import assert from 'node:assert/strict';
import { freshTracks, sessionMix, songKey } from '../src/session-mix.js';

const tracks = Array.from({ length: 32 }, (_, i) => ({
  title: 'Track ' + i, artist: 'Artist ' + i, reranker_score: 1 - i / 100,
}));

test('provider labels and punctuation cannot bypass history, distinct Unicode songs survive', () => {
  const blocked = [{ title: 'A-B', artist: 'Élodie' }];
  const songs = [{ title: '天亮', artist: '歌手' }, { title: '天黑', artist: '歌手' }];
  assert.deepEqual(freshTracks([
    { title: 'Ａ B (Official Music Video)', artist: 'ÉLODIE' },
    { title: 'A B - 2020 Remaster', artist: 'Élodie' },
    ...songs, ...songs,
  ], blocked), songs);
});

test('sessions are reproducible, with varied openers inside the top eight', () => {
  const sessions = Array.from({ length: 20 }, (_, seed) => sessionMix(tracks, 5, { seed }));
  assert.deepEqual(sessions[0], sessionMix(tracks, 5, { seed: 0 }));
  assert.ok(new Set(sessions.map(p => p[0])).size >= 3);
  for (const play of sessions) {
    assert.ok(tracks.indexOf(play[0]) < 8);
    assert.ok(tracks.indexOf(play[2]) >= 5);
  }
});

test('repeated sessions exhaust the pool without recycling, even with duplicate candidates', () => {
  const blocked = [];
  for (let seed = 0; seed < 8; seed++) {
    const play = sessionMix([...tracks, ...tracks], 5, { seed, blocked });
    blocked.push(...play);
    assert.equal(new Set(blocked.map(songKey)).size, blocked.length);
  }
  assert.equal(blocked.length, tracks.length);
});

test('artist variety wins over duplicates and relaxes only for small catalogs', () => {
  const same = tracks.slice(0, 6).map(t => ({ ...t, artist: 'same' }));
  const play = sessionMix([...same, ...tracks.slice(6)], 5, { seed: 'a' });
  assert.equal(new Set(play.map(t => t.artist)).size, 5);
  assert.equal(sessionMix(same, 5, { seed: 'b' }).length, 5);
  assert.deepEqual(sessionMix(same, 5, { seed: 'c', blocked: same }), []);
});

test('recent artists get fewer opening slots without becoming permanently blocked', () => {
  const recent = tracks.slice(0, 4);
  const openers = history => Array.from({ length: 50 }, (_, seed) =>
    sessionMix(tracks, 5, { seed, recent: history })[0]).filter(t => recent.includes(t));
  assert.ok(openers(recent).length < openers([]).length);
});
