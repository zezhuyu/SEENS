import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

test('reranker bridge filters invalid identities and transmits feedback occurrence IDs', async () => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  const mocks = {
    'state.js': 'export const getPref = (key, fallback) => key === "reranker.enabled" ? "1" : fallback; export const setPref = () => {}; export const getPoolInputs = () => ({recent:[],heard:[],exclusions:[],suggested:[]});',
    'weather.js': 'export const getWeather = async () => null;',
    'listening.js': 'export const listeningProfile = () => ({code:0,energy:0.5});',
    'lyrics.js': 'export const fetchLyricsBatch = async tracks => tracks.map(() => null);',
  };
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    const source = context.parentURL?.endsWith('/src/reranker.js') &&
      mocks[specifier.split('/').pop()];
    if (source) return {shortCircuit:true,url:'data:text/javascript,' + encodeURIComponent(source)};
    return resolve(specifier,context);
  }});
  // A local existing file stands in for the launch target; never spawn it.
  const oldScript = process.env.RERANKER_SCRIPT;
  process.env.RERANKER_SCRIPT = fileURLToPath(import.meta.url);
  globalThis.fetch = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    requests.push({url,body});
    return {ok:true,json:async()=> url.endsWith("/api/calibrate") ? {profile_version:4} : ({songs:body.candidates?.map(song => ({...song, reranker_score:0.6, breakdown:{scorer_version:"deterministic-v1",profile_version:4}}))})};
  };
  try {
    const {sendFeedback, rerank, seedLibrary, findSimilar, calibrateTaste} = await import('../src/reranker.js');
    const invalid = {title:'🎵',artist:'Artist'};
    const valid = {title:'小幸運',artist:'田馥甄'};
    sendFeedback(invalid,'like',null,'play:1:like');
    assert.deepEqual(await rerank([invalid]),[]);
    assert.equal((await seedLibrary([invalid])).total,0);
    assert.equal(await findSimilar(invalid),null);
    assert.equal(requests.length,0);
    sendFeedback(valid,'dislike',null,'play:2:dislike');
    assert.ok(requests[0].url.endsWith('/api/feedback'));
    assert.deepEqual(requests[0].body,{
      song_id:'lib:小幸運___田馥甄',event:'dislike',
      context:{title:valid.title,artist:valid.artist},occurrence_id:'play:2:dislike',
    });
    const result = await rerank([invalid,valid], {session_seeds:[valid]});
    assert.equal(result.length,1);
    assert.equal(result[0].title,valid.title);
    assert.deepEqual(requests.find(r=>r.url.endsWith("/api/rerank")).body.candidates.map(c=>c.id),['lib:小幸運___田馥甄']);
    assert.deepEqual(requests.find(r=>r.url.endsWith("/api/rerank")).body.context.session_seeds,[valid]);
    assert.equal(requests.find(r=>r.url.endsWith("/api/rerank")).body.candidates[0].lyrics,null);
    assert.equal(result[0].breakdown.profile_version,4);
    assert.equal(result[0].breakdown.scorer_version,"deterministic-v1");
    sendFeedback(valid,"not_now");
    assert.equal(requests.filter(r=>r.url.endsWith("/api/feedback")).at(-1).body.event,"not_now");
    assert.deepEqual(await calibrateTaste([valid],[]),{profile_version:4});
    assert.deepEqual(requests.find(r=>r.url.endsWith("/api/calibrate")).body,{positives:[valid],negatives:[]});
    const {default: calibrationRoute} = await import("../routes/reranker.js");
    async function postCalibration(body) {
      let status = 200, result;
      const response = {status(code) {status=code; return this;}, json(data) {result=data;}};
      await calibrationRoute.stack.find(layer=>layer.route?.path === "/calibrate").route.stack[0].handle({body},response);
      return {status,result};
    }
    assert.equal((await postCalibration({positives:[invalid]})).status,400);
    assert.deepEqual(await postCalibration({positives:[valid]}),{status:200,result:{profile_version:4}});
    globalThis.fetch = async () => ({ok:false,status:500});
    assert.equal((await postCalibration({positives:[valid]})).status,502);
    await assert.rejects(calibrateTaste([],[]), /HTTP 500/);
    globalThis.fetch = async () => ({ok:true,json:async()=>({songs:[]})});
    assert.deepEqual(await rerank([valid]),[]);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldScript === undefined) delete process.env.RERANKER_SCRIPT;
    else process.env.RERANKER_SCRIPT = oldScript;
    hooks.deregister();
  }
});
