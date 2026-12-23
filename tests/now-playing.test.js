import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function setup() {
  const handlers = {};
  const session = {
    setActionHandler(name,handler) { handlers[name]=handler; },
    setPositionState(value) { this.position = value; },
  };
  const MediaMetadata = class { constructor(info) { Object.assign(this,info); } };
  const window = {MediaMetadata};
  const navigator = {mediaSession:session};
  runInNewContext(readFileSync(new URL('../public/now-playing.js',import.meta.url),'utf8'), {
    window,navigator,MediaMetadata,URL,location:{href:'https://example.test/seens/'},
  });
  const audio = Object.assign(new EventTarget(),{paused:false,duration:120,currentTime:12,playbackRate:1});
  return {session,handlers,audio,bind:window.bindNowPlaying};
}

test('Now Playing follows music metadata, play state, seek and cleanup',()=>{
  const {session,handlers,audio,bind} = setup();
  let skips=0;
  const clear = bind(audio,{resolvedTitle:'Demo',resolvedArtist:'Singer'},()=>skips++);
  assert.equal(session.metadata.title,'Demo');
  assert.equal(session.metadata.artist,'Singer');
  assert.equal(session.metadata.artwork[0].src,'https://example.test/seens/icons/icon-512.png');
  assert.equal(session.playbackState,'playing');
  handlers.seekto({seekTime:140});
  audio.dispatchEvent(new Event('seeked'));
  assert.equal(session.position.position,120);
  handlers.nexttrack();
  assert.equal(skips,1);
  audio.paused=true;
  audio.dispatchEvent(new Event('pause'));
  assert.equal(session.playbackState,'paused');
  clear();
  audio.dispatchEvent(new Event('playing'));
  assert.equal(session.playbackState,'none');
  assert.equal(session.metadata,null);
  assert.equal(handlers.nexttrack,null);
  bind(audio,{resolved_title:'Next',artist:'Second singer',artwork_url:'https://example.test/cover.jpg'},()=>{});
  assert.equal(session.metadata.title,'Next');
  assert.equal(session.metadata.artist,'Second singer');
  assert.equal(session.metadata.artwork[0].src,'https://example.test/cover.jpg');
});
