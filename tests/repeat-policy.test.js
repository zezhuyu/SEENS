import test from 'node:test';
import assert from 'node:assert/strict';
import { repeatPenalty, buildRepeatInputs, outcomeWeight } from '../src/repeat-policy.js';
import { selectPlaylist } from '../src/playlist-selector.js';
import { canonicalSongId } from '../src/recording-identity.js';

const NOW = 2_000_000_000, DAY = 86400;
const play = (title, artist, ageDays, outcome, listen_frac = null) =>
  ({ title, artist, played_at: NOW - ageDays * DAY, outcome, listen_frac });

test('skips are penalised far more than full listens', () => {
  const skip = repeatPenalty([play('a','x',2,'skip',0.1)], NOW);
  const done = repeatPenalty([play('a','x',2,'complete',1)], NOW);
  assert.ok(skip > done * 5, `${skip} vs ${done}`);
  assert.ok(done < 0.05);
});

test('penalty decays, skips fade more slowly, repeated skips add up, total is capped', () => {
  const recent = repeatPenalty([play('a','x',1,'skip',0)], NOW);
  assert.ok(repeatPenalty([play('a','x',60,'skip',0)], NOW) < recent / 3);
  assert.ok(repeatPenalty([play('a','x',14,'skip',0)], NOW) > repeatPenalty([play('a','x',14,'complete',1)], NOW));
  assert.ok(repeatPenalty([play('a','x',1,'skip',0), play('a','x',3,'skip',0)], NOW) > recent);
  assert.ok(repeatPenalty(Array.from({length:20}, () => play('a','x',0,'skip',0)), NOW) <= 0.9);
  assert.equal(outcomeWeight({}), 0.4);
  assert.ok(outcomeWeight({outcome:'skip',listen_frac:0.9}) < outcomeWeight({outcome:'skip',listen_frac:0.05}));
});

test('session plays are blocked, earlier sessions only get a penalty', () => {
  const start = NOW - 3600;
  const plays = [play('now','x',0.01,'complete',1), play('old','y',2,'skip',0.1), play('done','z',2,'complete',1)];
  const { sessionKeys, penalties } = buildRepeatInputs(plays, NOW, start);
  assert.ok(sessionKeys.has(canonicalSongId(plays[0])));
  assert.ok(!sessionKeys.has(canonicalSongId(plays[1])));
  assert.equal(penalties[canonicalSongId(plays[0])], undefined);
  assert.ok(penalties[canonicalSongId(plays[1])] > penalties[canonicalSongId(plays[2])]);
});

test('selector: skipped earlier-session song ranks below an equal fresh song but can still return', () => {
  const song = (title, artist, score) => ({ title, artist, score, source: 'library' });
  const pool = [song('Skipped','A',.9), song('Fresh','B',.9), song('Listened','C',.9)];
  const penalties = { [canonicalSongId(pool[0])]: .3, [canonicalSongId(pool[2])]: .02 };
  const r = selectPlaylist({ pool, desired: 3, repeatPenalties: penalties, discoveryFraction: 0 });
  assert.deepEqual(r.selected.map(t => t.title), ['Fresh','Listened','Skipped']);
  const same = selectPlaylist({ pool, desired: 3, recent: [pool[0]], discoveryFraction: 0 });
  assert.equal(same.dropped.find(t => t.title === 'Skipped').exclusion_reason, 'same_session');
});
