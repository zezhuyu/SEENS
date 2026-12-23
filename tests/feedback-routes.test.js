import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

test('next and explicit feedback routes claim real occurrences and forward the correct signal', async () => {
  const plays = new Map([
    [1, {id:1,title:'小幸運',artist:'田馥甄',outcome_sent:0}],
    [2, {id:2,title:'寂寞寂寞就好',artist:'田馥甄',outcome_sent:0}],
    [3, {id:3,title:'Failed load',artist:'Artist',outcome_sent:0}],
  ]);
  const sent = [];
  const localRatings = [];
  globalThis.outcomeFixture = { plays, sent, localRatings };
  const mocks = {
    'state.js': `
      export const getPlay = id => globalThis.outcomeFixture.plays.get(id);
      export const claimPlayOutcome = id => {
        const play = getPlay(id);
        if (!play || play.outcome_sent) return false;
        play.outcome_sent = 1;
        return true;
      };
      export const dequeue = () => null, previousTrack = () => null, peekNext = () => [];
      export const getRecentPlays = () => [...globalThis.outcomeFixture.plays.values()];
      export const recordFeedback = rating => globalThis.outcomeFixture.localRatings.push(rating), recordSkip = () => {}, replayPlay = () => null;
    `,
    'reranker.js': 'export const isRerankerEnabled = () => true, sendFeedback = (...args) => globalThis.outcomeFixture.sent.push(args);',
    'router.js': 'export const handleInput = async () => {};',
    'tts.js': 'export const synthesize = async () => null;',
    'song-story.js': 'export const stories = {}, savedStory = async () => null;',
    'track-context.js': 'export const spokenIntro = () => "";',
  };
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    const source = /\/routes\/(next|feedback)\.js$/.test(context.parentURL ?? '') &&
      mocks[specifier.split('/').pop()];
    if (source) return {shortCircuit:true,url:'data:text/javascript,' + encodeURIComponent(source)};
    return resolve(specifier,context);
  }});
  try {
    const {default:next} = await import('../routes/next.js');
    const {default:feedback} = await import('../routes/feedback.js');
    async function post(router, body) {
      let status = 200;
      let result;
      const res = {status(code) {status = code; return this;}, json(data) {result = data;}};
      await router.stack[0].route.stack[0].handle({body},res);
      return {status,result};
    }
    // Empty polling and failed loads lack a completed occurrence.
    await post(next,{});
    await post(next,{});
    await post(next,{command:'next'});
    assert.equal(sent.length,0);
    assert.equal(plays.get(3).outcome_sent,0);
    await post(next,{completedPlayId:1});
    await post(next,{completedPlayId:1});
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].slice(1),['complete',null,'play:1']);

    await post(feedback,{title:plays.get(2).title,artist:plays.get(2).artist,rating:'dislike',playId:2});
    await post(feedback,{title:plays.get(2).title,artist:plays.get(2).artist,rating:'skip',playId:2});
    await post(next,{completedPlayId:2});
    assert.deepEqual(sent.slice(1).map(args => args.slice(1)), [
      ['dislike',null,'play:2:dislike'], ['skip',null,'play:2'],
    ]);
    assert.equal(plays.get(2).outcome_sent,1);
    assert.equal((await post(feedback,{title:'🎵',artist:'Artist',rating:'like'})).status,400);
    assert.equal(sent.length,3);
    const sessionOnly = await post(feedback,{title:plays.get(2).title,artist:plays.get(2).artist,rating:"not_now",playId:2});
    assert.equal(sessionOnly.status,200);
    assert.equal(sent[3][1],"not_now");
    assert.deepEqual(localRatings.map(r => r.rating),["dislike"]);
  } finally {
    hooks.deregister();
    delete globalThis.outcomeFixture;
  }
});
