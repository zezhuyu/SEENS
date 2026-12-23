import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { convertSkillOutput, execute, alignWithSkill } from '../music/skill-align.js';

const word = (text, start, end) => ({ text, start, end, confidence: .5 });

test('converts the skill timeline: offsets, punctuation and unresolved words', () => {
  const lines = convertSkillOutput({ lines: [
    { text: "Yeah, I'm gonna", start: 1, end: 4, words: [word('Yeah,', 1, 1.5), word("I'm", 1.6, 1.9), { text: 'gonna', start: null, end: null }] },
    { text: '借过一下', start: 5, end: 8, words: [word('借', 5, 5.3), word('过', 5.3, 5.6), word('一', 5.6, 5.9), word('下', 5.9, 6.4)] },
  ] });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].words, [{ from: 0, to: 5, start: 1, end: 1.5 }, { from: 6, to: 9, start: 1.6, end: 1.9 }]);
  assert.deepEqual(lines[1].words.map(w => [w.from, w.to]), [[0, 1], [1, 2], [2, 3], [3, 4]]);
  assert.equal(lines[1].time, 5);
});

test('drops invalid spans and keeps lines without usable words as line timing', () => {
  const lines = convertSkillOutput({ lines: [
    { text: 'a b', start: 2, words: [word('a', 2, 9), word('b', 3, 3)] },
    { text: 'late line', start: 1 },
    { text: 'ok', start: 3, words: [word('ok', 3, 3.4)] },
    { text: '', start: 4 },
  ] });
  assert.deepEqual(lines.map(l => l.text), ['a b', 'ok']);
  assert.equal(lines[0].words, undefined);
  assert.equal(convertSkillOutput(null).length, 0);
});

function fakeSpawn(calls, fail) {
  return async (python, args) => {
    calls.push(args);
    if (fail) throw Object.assign(new Error('boom'), { code: fail });
    const out = args[args.indexOf('--out') + 1];
    if (args[1].endsWith('transcribe.py')) { await mkdir(out, { recursive: true }); return {}; }
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'lyrics_word_timeline.json'), JSON.stringify({ lines: [{ text: 'hi there', start: 1, words: [word('hi', 1, 1.2), word('there', 1.3, 1.8)] }] }));
    return {};
  };
}

test('lyrics path runs align.py with a lyrics file; no lyrics runs transcribe then align', async () => {
  const calls = [];
  const a = await execute({ id: 'x', audioPath: '/a.m4a', text: 'hi there' }, { spawn: fakeSpawn(calls) });
  assert.equal(a[0].words.length, 2);
  assert.ok(calls[0][0].endsWith('align.py') && calls[0].includes('--lyrics'));
  calls.length = 0;
  const b = await execute({ id: 'x', audioPath: '/a.m4a', language: 'zh' }, { spawn: fakeSpawn(calls) });
  assert.equal(b.length, 1);
  assert.ok(calls[0][0].endsWith('transcribe.py') && calls[1][0].endsWith('align.py'));
  assert.ok(calls[1][2].endsWith('asr_raw.json') && calls[1].includes('zh'));
});

test('failures resolve to an empty list so callers can fall back', async () => {
  assert.deepEqual(await alignWithSkill({ id: 'x', audioPath: '/a.m4a', text: 'hi' }, { spawn: fakeSpawn([], 'ENOENT') }), []);
});
