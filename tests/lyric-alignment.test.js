import test from 'node:test';
import assert from 'node:assert/strict';
import { alignLyrics } from '../music/lyric-alignment.js';

const album = ['Morning in the canyon', 'A cedar in the mist', 'Back to the river',
  'Walking through the meadow', 'Back to the river', 'The trail winds home']
  .map((text, i) => ({ text, time: 5 + i * 5 }));
const shift = (lines, seconds) => lines.map(({ text, time }) => ({ text, time: time + seconds }));

test('resolves an inserted intro while preserving a repeated chorus', () => {
  const actual = shift(album, 15);
  const words = actual.flatMap(({ text, time }) => text.toUpperCase().split(' ')
    .map((word, i) => ({ text: word + '!', time: time + i * 0.4 })));
  assert.deepEqual(alignLyrics(album, words, 60), actual);
});

test('uses independent anchors either side of an edit and skips unverified lyrics in the gap', () => {
  const after = shift(album.slice(3), 20);
  const actual = [...album.slice(0, 2), ...after];
  assert.deepEqual(alignLyrics(album, actual, 60), actual);
  const cut = [...album.slice(0, 2), ...shift(album.slice(3), -5)];
  assert.deepEqual(alignLyrics(album, cut, 35), cut);
});

test('normalizes CJK punctuation and handles partial recognition', () => {
  const lines = ['今天有風，吹過山林', '明天會有雨', '藍天白雲在眼前'].map((text, i) => ({ time: i * 7, text }));
  const actual = shift(lines, 4);
  assert.deepEqual(alignLyrics(lines, [{ time: 4, text: '今天有風吹過' }, ...actual.slice(1)], 20), actual);
});

test('ignores isolated timing outliers and clips lines outside the recording', () => {
  const actual = shift(album, 2);
  const heard = actual.map((line, i) => i === 3 ? { ...line, time: line.time + 4 } : line);
  assert.deepEqual(alignLyrics(album, heard, 40), actual);
  assert.deepEqual(alignLyrics([...album, { time: 40, text: 'Ending' }], actual, 38), actual);
});

test('rejects sparse, repetitive, malformed or unrelated evidence', () => {
  assert.equal(alignLyrics(album, album.slice(0, 2), 42), null);
  assert.equal(alignLyrics(album, album.map(a => ({ ...a, text: 'Back to the river' })), 42), null);
  assert.equal(alignLyrics(album, [{ time: NaN, text: 'foo' }], 42), null);
  assert.equal(alignLyrics(album, [...album].reverse(), 42), null);
  assert.equal(alignLyrics(album, [], 42), null);
});

test('keeps a small change in tempo between vocal cues without scaling by total video duration', () => {
  const actual = album.map(({ time, text }) => ({ time: time * 1.05 + 2, text }));
  const heard = actual.filter((_, i) => i !== 2 && i !== 4);
  assert.deepEqual(alignLyrics(album, heard, 170), actual);
});

test('discards a cut opening and rejects a match limited to the beginning of a different version', () => {
  const actual = shift(album.slice(1), -8);
  assert.deepEqual(alignLyrics(album, actual, 30), actual);
  assert.equal(alignLyrics([...album, { time: 120, text: 'Unrelated outro' }], album, 150), null);
});

test('word timings confirm a long repeated ending after the last unique verse', () => {
  const lines = [...album.slice(0, 2), album[3], ...Array.from({length: 8},
    (_, i) => ({time: 25 + i * 5, text: album[2].text}))];
  const actual = shift(lines, 7);
  const merged = [{time: 0, text: 'Merged phrase', words: actual}];
  assert.deepEqual(alignLyrics(lines, merged, 75), actual);
  assert.equal(alignLyrics(lines, actual.slice(0, 3), 75), null);
  assert.equal(alignLyrics(lines, [...actual.slice(0, 3), ...shift(actual.slice(3), 17)], 95), null);
});
