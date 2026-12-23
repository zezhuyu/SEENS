import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribeTrack } from '../music/lyric-audio.js';

test('local timing cannot read arbitrary paths or start jobs for malformed IDs', async () => {
  for (const value of ['../secret01', 'short', 'https://youtube.com', null, ['aaaaaaaaaaa']]) {
    assert.deepEqual(await transcribeTrack(value), []);
  }
});

test('timing deduplicates work, bounds the queue and tolerates missing recordings', async () => {
  const first = transcribeTrack('testAbsent1');
  assert.equal(transcribeTrack('testAbsent1'), first);
  const second = transcribeTrack('testAbsent2');
  const excess = transcribeTrack('testAbsent3');
  assert.notEqual(transcribeTrack('testAbsent3'), excess);
  assert.deepEqual(await Promise.all([first, second, excess]), [[], [], []]);
  assert.notEqual(transcribeTrack('testAbsent1'), first);
});
