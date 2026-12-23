import test from 'node:test';
import assert from 'node:assert/strict';
import * as modules from 'node:module';

const registerHooks = Reflect.get(modules, 'registerHooks');

test('segues summarize the actual song, introduce the next recording and cache per pair', {skip: !registerHooks && 'Requires Node 22.15+'}, async () => {
  const prompts = [], spoken = [], sent = [];
  const next = { id: 12, video_id: 'abcdefghijk', resolved_title: 'Blue Light', resolved_artist: 'Sky' };
  const previous = { title: 'One for the Road', artist: 'Passenger', videoId: '8x5FbQUtWAQ' };
  const notes = new Map([
    [previous.videoId, { story: { ...previous, reading: 'To me, the ending suggests a goodbye.' } }],
    [next.video_id, { story: { title: 'Blue Light', artist: 'Sky', song: 'Sky recorded this on tape.' } }],
  ]);
  const segue = 'Passenger left us with a goodbye in One for the Road. Listen for the warmth of tape in Blue Light by Sky.';
  const mocks = {
    'stream-audio.js': 'export const prepareQueuedAudio=async row=>!!row.video_id;',
    'state.js': 'export const peekNext=()=>[globalThis.fixture.next],getRecentPlays=()=>[{title:"Yesterday"}],addMessage=()=>{};',
    'index.js': 'export const generate=async (_,prompt)=>globalThis.fixture.generate(prompt);',
    'context.js': 'export const buildSystemPrompt=async ()=>"";',
    'tts.js': 'export const synthesize=async text=>globalThis.fixture.speak(text);',
    'ws-broadcast.js': 'export const deliver=(_,payload,{clientId})=>globalThis.fixture.sent.push({clientId,payload});',
  };
  Object.assign(globalThis, { fixture: { next, sent,
    generate(prompt) { prompts.push(prompt); return { say: prompts.length === 1 ? segue : prompts.length === 2 ? 'That was Last Train by River. Up next is Blue Light by Sky.' : 'A passenger is someone who…' }; },
    speak(text) { spoken.push(text); return { url: '/demo.mp3' }; },
  } });
  const hooks = registerHooks({resolve(specifier,context,resolve) {
    const source = context.parentURL?.endsWith('/routes/transition.js') && mocks[specifier.split('/').pop()];
    if (source) return { shortCircuit:true, url:'data:text/javascript,' + encodeURIComponent(source) };
    return resolve(specifier,context);
  }});
  try {
    const { stories } = await import('../src/song-story.js');
    const get = stories.get;
    stories.get = id => notes.get(id);
    try {
      const { default: router } = await import('../routes/transition.js');
      const request = (clientId, previous) => router.stack[0].route.stack[0].handle({body:{clientId,previous}}, {json(){}});
      Object.assign(next,{source:'spotify',video_id:null});
      await request('unavailable',previous);
      assert.equal(spoken.length,0);
      assert.equal(sent.length,0);
      next.video_id='abcdefghijk';
      await Promise.all([request('A',previous),request('B',previous)]);
      await request('C',previous);
      assert.deepEqual(spoken,[segue]);
      assert.match(prompts[0], /ending suggests a goodbye/);
      assert.match(prompts[0], /recorded this on tape/);
      assert.deepEqual(sent.map(s=>s.clientId),['A','B','C']);
      assert.equal(sent[0].payload.transitionFor.videoId,next.video_id);
      await request('A',{title:'Last Train',artist:'River'});
      assert.equal(prompts.length,2);
      assert.match(spoken[1],/Last Train.*Blue Light.*Sky\. .+/);
      assert.doesNotMatch(spoken[1],/…|Passenger/);
      await request('D');
      assert.match(spoken[2],/Yesterday.*Blue Light/);
    } finally { stories.get=get; }
  } finally { hooks.deregister(); Reflect.deleteProperty(globalThis,'fixture'); }
});
