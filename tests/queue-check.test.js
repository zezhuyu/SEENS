import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUpcoming } from '../music/queue-check.js';

const row = (id, video_id) => ({ id, video_id, title: 't' + id });
const fresh = () => ({ ok: new Set(), failed: new Map() });

test('playable songs are remembered and not retested', async () => {
  const state = fresh(), seen = [];
  const verify = async r => { seen.push(r.id); return true; };
  const rows = [row(1, 'a'), row(2, 'b')];
  await checkUpcoming({ rows, verify, remove() {}, state, limit: 2 });
  await checkUpcoming({ rows, verify, remove() {}, state, limit: 2 });
  assert.deepEqual(seen, [1, 2]);
});

test('an unplayable song is removed only after repeated failures, never on a single blip', async () => {
  const state = fresh(), removed = [];
  const rows = [row(1, 'a')];
  const bad = async () => false;
  await checkUpcoming({ rows, verify: bad, remove: r => removed.push(r.id), state });
  assert.deepEqual(removed, []);
  const second = await checkUpcoming({ rows, verify: bad, remove: r => removed.push(r.id), state });
  assert.deepEqual(removed, [1]);
  assert.equal(second.removed, 1);
});

test('a recovered song resets its failure count; throwing verifiers count as failures; one check per pass', async () => {
  const state = fresh(), removed = [];
  const rows = [row(1, 'a'), row(2, 'b')];
  await checkUpcoming({ rows, verify: async () => false, remove: r => removed.push(r.id), state });
  assert.equal(state.failed.get(1), 1);
  await checkUpcoming({ rows, verify: async () => true, remove: r => removed.push(r.id), state });
  assert.equal(state.failed.has(1), false);
  const result = await checkUpcoming({ rows: [row(3, 'c'), row(4, 'd')], verify: async () => { throw new Error('x'); }, remove: r => removed.push(r.id), state });
  assert.equal(result.checked, 1);
  assert.deepEqual(removed, []);
});
