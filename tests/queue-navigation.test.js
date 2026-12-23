import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Run against the ABI used by the installed player, always with an isolated DB.
test('duplicate Spotify and general requests share one queue entry and previous preserves forward order', () => {
  const electron = createRequire(import.meta.url)('electron');
  const dir = mkdtempSync(join(tmpdir(),'radio-queue-'));
  try {
    execFileSync(electron,['--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import { enqueue, enqueueNext, dequeue, previousTrack, peekNext, setSessionStart, getPlay, claimPlayOutcome, replayPlay } from './src/state.js';
      const a = {source:'spotify',durationMs:221000,title:'Drunk Dialling',artist:'Holly Humberstone',videoId:'11111111111',streamUrl:'/api/stream/11111111111'};
      const b = {...a,title:'Second',videoId:'22222222222',streamUrl:'/api/stream/22222222222'};
      const c = {...a,title:'Third',videoId:'33333333333',streamUrl:'/api/stream/33333333333'};
      const queue = () => peekNext(10).map(t=>t.title);
      setSessionStart();
      enqueue([b,a,c]);
      enqueueNext([{...a,source:'any',videoId:'44444444444',streamUrl:'/api/stream/44444444444'}]);
      enqueue([a]);
      assert.deepEqual(queue(),[a.title,b.title,c.title]);
      const first = dequeue();
      assert.equal(first.title,a.title);
      assert.equal(first.durationMs,a.durationMs);
      assert.equal(getPlay(first.playId).outcome_sent,0);
      assert.equal(claimPlayOutcome(first.playId),true);
      assert.equal(claimPlayOutcome(first.playId),false);
      const replay = replayPlay(first.playId);
      assert.equal(replay.created,true);
      assert.notEqual(replay.play.id,first.playId);
      assert.equal(replay.play.outcome_sent,0);
      assert.equal(replayPlay(first.playId).play.id,replay.play.id);
      assert.equal(replayPlay(first.playId).created,false);
      assert.deepEqual(queue(),[b.title,c.title]);
      assert.equal(previousTrack(),null);
      assert.equal(dequeue().title,b.title);
      assert.equal(previousTrack().title,a.title);
      assert.deepEqual(queue(),[b.title,c.title]);
      assert.equal(dequeue().title,b.title);
      assert.deepEqual(queue(),[c.title]);
      setSessionStart();
      assert.equal(previousTrack(),null);
    `], {cwd:new URL('../',import.meta.url),env:{...process.env,ELECTRON_RUN_AS_NODE:'1',SEENS_DATA_DIR:dir}});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
