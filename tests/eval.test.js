import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {canonicalSongId} from '../src/recording-identity.js';
import {sampleEvaluation} from '../src/eval-sampler.js';
import {evaluationReport,wilson} from '../src/eval-metrics.js';
import {createEvalRouter} from '../routes/eval.js';

const songs=Array.from({length:90},(_,i)=>{
  const song={title:'Song '+i,artist:'Artist '+i%15,score:1-i/100,source:i%2?'neighbor':'familiar'};
  return {...song,id:canonicalSongId(song)};
});
const pool={songs,profile_version:1,scorer_version:'deterministic-v1',excluded_keys:[songs[0].id]};
test('seeded sample balances bands, respects exclusions and groups variants',()=>{
  const version={...songs[1],title:songs[1].title+' (Live)'};
  version.id=canonicalSongId(version);
  const p={...pool,songs:[...songs,version,{...songs[2],id:'bad'}, {...songs[3],availability:'unresolved'}]};
  const opts={seed:13,heard:songs.filter((_,i)=>i%2).map(s=>s.id),excluded:[songs[4].id]};
  const a=sampleEvaluation(p,opts);
  assert.deepEqual(a,sampleEvaluation(p,opts));
  assert.equal(a.items.length,36);
  assert.equal(new Set(a.items.map(i=>i.song_key)).size,36);
  assert(!a.items.some(i=>[songs[0].id,songs[4].id,version.id,'bad'].includes(i.song_key)));
  assert.equal(a.pairs.length,10);
  for(const pair of a.pairs){
    const x=a.items.find(i=>i.item_id===pair.item_id),y=a.items.find(i=>i.item_id===pair.comparison_item_id);
    assert.equal(x.arm,'top');assert.equal(y.arm,'control');assert.equal(x.familiarity,y.familiarity);assert(x.rank<y.rank);
  }
});
test('Wilson, arm and familiarity split, pairwise, empty and partial metrics',()=>{
  assert.deepEqual(wilson(0,0),null);
  const [lo,hi]=wilson(5,10);assert(Math.abs(lo-.236593)<1e-6);assert(Math.abs(hi-.763407)<1e-6);
  const sample=sampleEvaluation(pool,{heard:songs.filter((_,i)=>i%2).map(s=>s.id)});
  const [p]=sample.pairs;
  const judgments=[{item_id:p.item_id,comparison_item_id:0,judgment:'like'},
    {item_id:p.comparison_item_id,comparison_item_id:0,judgment:'dislike'},
    {item_id:p.item_id,comparison_item_id:p.comparison_item_id,judgment:'like'}];
  const report=evaluationReport({...sample,id:'test',judgments},[{song_key:'a'},{song_key:'a'}]);
  assert.equal(report.arms.top.like.rate,1);assert.equal(report.arms.control.dislike.rate,1);
  assert.equal(report.top_control_difference,1);assert(report.arms.top.insufficient);
  assert.equal(report.pairwise.rate,1);assert(report.pairwise.insufficient);
  assert.equal(report.playback_availability.rate,null);assert.equal(report.repetition.rate,.5);
  assert.equal(report.candidate_coverage.rate,1);
  assert.equal(Object.values(report.familiarity).reduce((n,f)=>n+f.top.n,0),1);
  assert.equal(evaluationReport({...sample,judgments:[]}).arms.top.like.interval,null);
});
test('API validates session options, identity, membership and explicit calibration',async()=>{
  let session,calibrations=0;
  const id='11111111-1111-1111-1111-111111111111';
  const store={create:(p,s)=>session={id,...s,judgments:[],profile_version:p.profile_version,scorer_version:p.scorer_version},
    get:key=>key===id?session:null,judge:j=>session.judgments.push(j),deliveries:()=>[],previouslyJudged:()=>[],
    markUnavailable:(_,itemId)=>Object.assign(session.items.find(i=>i.item_id===itemId),{availability:'unresolved',video_id:null}),
    resolve:(_,itemId,videoId)=>Object.assign(session.items.find(i=>i.item_id===itemId),{video_id:videoId,availability:'available'})};
  const app=express();app.use(express.json());app.use('/api/eval',createEvalRouter({store,getPool:()=>pool,getInputs:()=>({heard:[],excluded:[]}),resolveRecording:()=> 'abcdefghijk',calibrate:()=>{calibrations++;return {profile_version:2};}}));
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  const call=(path,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/eval'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    assert.equal((await call('/sessions',{per_arm:0})).status,400);
    assert.equal((await call('/sessions',{})).status,201);
    assert.equal((await call('/sessions/invalid')).status,400);
    const j={session_id:id,item_id:1,judgment:'like'};
    assert.equal((await call('/judgments',j)).status,409);
    assert.equal((await call('/judgments',{...j,judgment:'bad'})).status,400);
    assert.equal((await call('/resolve',{session_id:id,item_id:1})).status,200);
    assert.equal((await call('/judgments',j)).status,200);assert.equal(calibrations,0);
    assert.equal((await call('/judgments',{...j,apply_to_profile:true})).status,200);assert.equal(calibrations,1);
    assert.equal((await call('/judgments',{...j,item_id:999})).status,404);
    const pair=session.pairs[0];
    for(const item_id of [pair.item_id,pair.comparison_item_id]) assert.equal((await call('/resolve',{session_id:id,item_id})).status,200);
    assert.equal((await call('/judgments',{...pair,session_id:id,judgment:'like',apply_to_profile:true})).status,400);
    assert.equal((await call('/judgments',{...pair,session_id:id,judgment:'like'})).status,200);
    assert.equal((await call('/unavailable',{session_id:id,item_id:pair.item_id})).status,200);
    assert.equal((await call('/judgments',{...pair,session_id:id,judgment:'like'})).status,409);
    assert.equal((await call('/report?session='+id)).status,200);
  } finally {server.closeAllConnections();server.close();}
});
