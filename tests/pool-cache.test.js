import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

test('pool cache validates versions and age, refreshes reference and records unavailable pools', async () => {
  const originalFetch = globalThis.fetch;
  const oldScript = process.env.RERANKER_SCRIPT;
  const originalNow = Date.now;
  const mocks = {
    'state.js': 'export const getPref = (key, fallback) => key === "reranker.enabled" ? "1" : fallback; export const setPref = () => {}; export const getPoolInputs = () => ({recent:[],heard:[],exclusions:[],suggested:[]});',
    'weather.js': 'export const getWeather = async () => null;',
    'listening.js': 'export const listeningProfile = () => ({code:0,energy:0.5});',
    'lyrics.js': 'export const fetchLyricsBatch = async tracks => tracks.map(() => null);',
  };
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    const source = context.parentURL?.endsWith('/src/reranker.js') && mocks[specifier.split('/').pop()];
    return source ? {shortCircuit:true,url:'data:text/javascript,' + encodeURIComponent(source)} : resolve(specifier,context);
  }});
  process.env.RERANKER_SCRIPT = fileURLToPath(import.meta.url);
  let version = 1, calls = 0, dirty = false;
  globalThis.fetch = async url => {
    const metadata = {profile_version:version,scorer_version:'deterministic-v1'};
    if (url.endsWith('/health')) return {ok:true,json:async()=>({...metadata,profile_dirty:dirty})};
    calls++;
    return {ok:true,json:async()=>({...metadata,songs:[{title:'v'+version,artist:'artist',score:.7}]})};
  };
  try {
    const {getPlaybackPool,getCachedPreferenceReference} = await import('../src/reranker.js');
    assert.equal((await getPlaybackPool()).cacheStatus,'refreshed');
    assert.equal((await getPlaybackPool()).cacheStatus,'hit');
    assert.equal(getCachedPreferenceReference()[0].title,'v1');
    assert.equal(calls,1);
    version = 2;
    assert.equal((await getPlaybackPool()).cacheStatus,'refreshed');
    assert.equal(getCachedPreferenceReference()[0].title,'v2');
    dirty = true;
    assert.equal((await getPlaybackPool()).cacheStatus,'refreshed');
    dirty = false;
    Date.now = () => originalNow() + 31 * 60_000;
    assert.equal((await getPlaybackPool()).cacheStatus,'refreshed');
    assert.equal(calls,4);
    globalThis.fetch = async () => { throw new Error('unreachable'); };
    assert.deepEqual(await getPlaybackPool(),{poolResult:null,cacheStatus:'miss',unavailableReason:'pool_unavailable'});
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    if (oldScript === undefined) delete process.env.RERANKER_SCRIPT;
    else process.env.RERANKER_SCRIPT = oldScript;
    hooks.deregister();
  }
});
