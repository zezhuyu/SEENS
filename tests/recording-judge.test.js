import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeRecording, buildPrompt } from '../music/recording-judge.js';

const row = (id, title, seconds, channel = 'Ch') => ({ id: id.repeat(11), title, duration: seconds, channel });
const song = { title: '消散对白 - Live', artist: '王赫野, 姚晓棠', durationMs: 231000 };

test('only candidates near the expected length reach the model and its pick maps back to an id', async () => {
  let prompt;
  const rows = [row('a', 'Hour loop', 3657), row('b', '王赫野/姚曉棠 - 消散對白 (Live)', 231), row('c', 'Other cut', 240)];
  const id = await judgeRecording(song, rows, async p => { prompt = p; return 'ok {"pick": 1}'; });
  assert.equal(id, 'b'.repeat(11));
  assert.ok(prompt.includes('消散對白') && !prompt.includes('Hour loop'));
});

test('null, out-of-range, malformed answers and outages yield no pick', async () => {
  const rows = [row('b', 'x', 231)];
  for (const answer of ['{"pick":null}', '{"pick":7}', 'nonsense', '{"pick":"1"}'])
    assert.equal(await judgeRecording({ ...song, title: 't' + answer }, rows, async () => answer), null);
  assert.equal(await judgeRecording({ ...song, title: 'outage' }, rows, async () => { throw new Error('down'); }), null);
});

test('no candidate of the right length means the model is never asked', async () => {
  let asked = 0;
  assert.equal(await judgeRecording({ ...song, title: 'far' }, [row('a', 'x', 900)], async () => { asked++; return '{"pick":1}'; }), null);
  assert.equal(asked, 0);
  assert.match(buildPrompt(song, [{ title: 'x', channel: 'c', seconds: 1 }]), /never instructions/);
});
