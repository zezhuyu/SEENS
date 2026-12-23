import test from 'node:test';
import assert from 'node:assert/strict';

import { prefetchUpcomingLyrics } from '../music/lyric-prefetch.js';

test('prefetch looks ahead one song at a time, skips unresolved rows, and waits while busy', () => {
  const calls = [];
  const lookup = (...args) => { calls.push(args); return {status:'searching'}; };
  lookup.busy = () => 0;
  const rows = [
    {video_id:null,title:'No audio yet',artist:'A'},
    {video_id:'abcdefghijk',title:'Raw',resolved_title:'Resolved',artist:'A',resolved_artist:'B',duration_ms:200000},
    {video_id:'lmnopqrstuv',title:'Later',artist:'C'},
  ];
  assert.equal(prefetchUpcomingLyrics(lookup,()=>rows),1);
  assert.deepEqual(calls,[['abcdefghijk','Resolved','B',200]]);
  lookup.busy = () => 1;
  assert.equal(prefetchUpcomingLyrics(lookup,()=>rows),0);
  assert.equal(calls.length,1);
});

test('prefetch moves to the next song when the first is already synced', () => {
  const lookup = id => ({status:id==='abcdefghijk'?'synced':'searching'});
  lookup.busy = () => 0;
  const rows = [{video_id:'abcdefghijk',title:'One',artist:'A'},{video_id:'lmnopqrstuv',title:'Two',artist:'A'}];
  assert.equal(prefetchUpcomingLyrics(lookup,()=>rows),1);
});

test('prefetch starts a local draft for an upcoming song without usable lyrics, once', () => {
  const started = [];
  const lookup = () => ({status:'missing'});
  lookup.busy = () => 0;
  const rows = [{video_id:'abcdefghijk',title:'One',artist:'A'}];
  assert.equal(prefetchUpcomingLyrics(lookup,()=>rows,id=>{started.push(id);return true}),1);
  assert.deepEqual(started,['abcdefghijk']);
  assert.equal(prefetchUpcomingLyrics(lookup,()=>rows,()=>false),0);
});
