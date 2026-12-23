import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickArtwork, createArtworkCache } from '../music/itunes-artwork.js';

const row = (trackName, artistName) => ({ trackName, artistName, artworkUrl100: 'https://is1.mzstatic.com/image/x/100x100bb.jpg' });

test('accepts the same song and upsizes the cover', () => {
  assert.equal(pickArtwork([row('Slow', 'Pale Waves')], 'Slow', 'Pale Waves'), 'https://is1.mzstatic.com/image/x/600x600bb.jpg');
});
test('ignores decorations in the upload title', () => {
  assert.ok(pickArtwork([row('Slow', 'Pale Waves')], 'Slow (Official Audio)', 'Pale Waves - Topic'));
});
test('rejects a different artist or title', () => {
  assert.equal(pickArtwork([row('Slow', 'Someone Else')], 'Slow', 'Pale Waves'), null);
  assert.equal(pickArtwork([row('Slower', 'Pale Waves')], 'Slow', 'Pale Waves'), null);
});
test('matches Chinese titles', () => {
  assert.ok(pickArtwork([row('消散对白', '周深')], '消散对白', '周深'));
});
test('caches hits and misses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'art-'));
  let calls = 0;
  const get = createArtworkCache(dir, async () => { calls++; return null; });
  assert.equal(await get('abcdefghijk', 'Slow', 'Pale Waves'), null);
  assert.equal(await get('abcdefghijk', 'Slow', 'Pale Waves'), null);
  assert.equal(calls, 1);
});
