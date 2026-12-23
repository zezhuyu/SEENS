import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAudioCache } from '../music/audio-cache.js';

const first = 'abcdefghijk';
const second = '12345678901';

async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'radio-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('concurrent playback waits for complete audio and reuses one local download', async t => {
  const dir = await temp(t);
  let writes = 0;
  const cache = createAudioCache(dir, async (id, file) => {
    writes++;
    await writeFile(file, 'audio');
    assert.equal(await cache.lookup(id), null);
  });
  const [,, file] = await Promise.all([cache.enqueue(first), cache.enqueue(first), cache.playbackFile(first)]);
  assert.equal(await readFile(file, 'utf8'), 'audio');
  await cache.enqueue(first);
  await cache.enqueue('../outside!');
  assert.equal(writes, 1);
});

test('failed downloads leave no partial files and subsequent downloads evict old audio', async t => {
  const dir = await temp(t);
  let fail = true;
  const cache = createAudioCache(dir, async (id, file) => {
    await writeFile(file, 'audio');
    if (fail) throw new Error('unavailable');
  }, 8);
  const attempt = cache.enqueue(first);
  assert.equal(await cache.playbackFile(first), null);
  await assert.rejects(attempt, /unavailable/);
  assert.deepEqual(await readdir(dir), []);
  fail = false;
  await cache.enqueue(first);
  await cache.enqueue(second);
  assert.equal(await cache.lookup(first), null);
  assert.ok(await cache.lookup(second));
});
