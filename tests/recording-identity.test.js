import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalSongId } from '../src/recording-identity.js';
import { completionFeedback, feedbackOccurrence, forwardRating } from '../src/play-outcome.js';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/identity-vectors.json', import.meta.url)));

test('canonical recording IDs follow shared Unicode vectors', () => {
  for (const vector of vectors) assert.equal(canonicalSongId(vector), vector.id, JSON.stringify(vector));
  assert.equal(canonicalSongId(null), null);
  assert.equal(canonicalSongId({ title: 'Track' }), null);
});

test('only an identified natural completion claims an occurrence once', () => {
  const play = { id: 42, title: '小幸運', artist: '田馥甄', outcome_sent: 0 };
  // The route claims the DB row before forwarding; polling and errors omit the ID.
  assert.equal(completionFeedback(play, undefined), null);
  assert.equal(completionFeedback(null, 42), null);
  assert.equal(completionFeedback(play, 41), null);
  assert.equal(completionFeedback(play, 42, 'next'), null);
  assert.deepEqual(completionFeedback(play, 42), { event: 'complete', occurrenceId: 'play:42' });
  play.outcome_sent = 1;
  assert.equal(completionFeedback(play, 42), null);
  const replay = { ...play, id: 43, outcome_sent: 0 };
  assert.equal(completionFeedback(replay, 43).occurrenceId, 'play:43');
  assert.equal(completionFeedback({ ...replay, artist: '' }, 43), null);
});

test('dislikes are forwarded with the correct occurrence and unlinked feedback stays unlinked', () => {
  const track = { title: '小幸運', artist: '田馥甄' };
  const play = { ...track, id: 42 };
  const calls = [];
  forwardRating((...args) => calls.push(args), track, 'dislike', play);
  forwardRating((...args) => calls.push(args), track, 'like', null);
  assert.deepEqual(calls, [[track, 'dislike', null, 'play:42:dislike'], [track, 'like', null, null]]);
  assert.equal(feedbackOccurrence(play, track, 'skip'), 'play:42');
  assert.equal(feedbackOccurrence(play, {...track, title:'Other'}, 'skip'), null);
  forwardRating((...args) => calls.push(args), {...track, artist:''}, 'dislike', play);
  assert.equal(calls.length,2);
});
