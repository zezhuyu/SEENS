import express from 'express';
import { randomInt } from 'node:crypto';
import { sampleEvaluation, songGroup } from '../src/eval-sampler.js';
import { evaluationReport } from '../src/eval-metrics.js';

const validId = id => typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const validItem = id => Number.isSafeInteger(id)&&id>0;
const shortText = (value,max) => typeof value==='string'&&value.length<=max;
const ratings = new Set(['like','dislike','neutral','unsure']);

export function createEvalRouter({store,getPool,getInputs,resolveRecording,calibrate}) {
  const router = express.Router();
  const handle = fn => async (req,res) => {
    try { await fn(req,res); }
    catch (err) { res.status(502).json({error:err.message}); }
  };
  const load = (id,res) => {
    if (!validId(id)) { res.status(400).json({error:'Invalid session id'}); return null; }
    const session = store.get(id);
    if (!session) res.status(404).json({error:'Session not found'});
    return session;
  };
  router.post('/sessions',handle(async(req,res)=>{
    if (req.body!=null && (typeof req.body!=='object'||Array.isArray(req.body)))
      return res.status(400).json({error:'Invalid sample options'});
    const {seed=randomInt(0,2**32),per_arm=12,notes=''}=req.body??{};
    if (!Number.isSafeInteger(seed)||seed<0||seed>=2**32||!Number.isInteger(per_arm)||per_arm<1||per_arm>24||!shortText(notes,1000))
      return res.status(400).json({error:'Invalid sample options'});
    const inputs=getInputs();
    const previouslyJudged=store.previouslyJudged();
    const excluded=[...inputs.excluded,...previouslyJudged.map(i=>i.song_key)];
    const pool=await getPool({...inputs,excluded});
    if (pool?.scorer_version!=='deterministic-v1'||!Array.isArray(pool.songs))
      return res.status(503).json({error:'Deterministic ranked pool unavailable'});
    const sample=sampleEvaluation(pool,{seed,perArm:per_arm,heard:inputs.heard,excluded,excludedGroups:previouslyJudged.map(songGroup)});
    if (!sample.items.length) return res.status(409).json({error:'No eligible scored songs'});
    res.status(201).json(store.create(pool,sample,seed,notes));
  }));
  router.get('/sessions/:id',handle((req,res)=>{
    const session=load(req.params.id,res);
    if(session) res.json(session);
  }));
  router.post('/resolve',handle(async(req,res)=>{
    const {session_id,item_id}=req.body??{};
    if(!validItem(item_id)) return res.status(400).json({error:'Invalid item'});
    const session=load(session_id,res);
    if(!session) return;
    const item=session.items.find(i=>i.item_id===item_id);
    if(!item) return res.status(404).json({error:'Item not found'});
    if(item.availability!=='available') {
      const videoId=await resolveRecording(item);
      store.resolve(session_id,item_id,/^[\w-]{11}$/.test(videoId??'')?videoId:null);
    }
    const updated=store.get(session_id).items.find(i=>i.item_id===item_id);
    res.json({videoId:updated.video_id,availability:updated.availability});
  }));
  router.post('/unavailable',handle((req,res)=>{
    const {session_id,item_id}=req.body??{};
    if(!validItem(item_id)) return res.status(400).json({error:'Invalid item'});
    const session=load(session_id,res);
    if(!session) return;
    if(!session.items.some(i=>i.item_id===item_id)) return res.status(404).json({error:'Item not found'});
    store.markUnavailable(session_id,item_id);
    res.json({ok:true});
  }));
  router.post('/judgments',handle(async(req,res)=>{
    const {session_id,item_id,comparison_item_id=0,judgment,note='',apply_to_profile=false}=req.body??{};
    if(!validItem(item_id)||!(comparison_item_id===0||validItem(comparison_item_id))||
      !ratings.has(judgment)||!shortText(note,1000)||typeof apply_to_profile!=='boolean'||
      (comparison_item_id&&(judgment!=='like'||apply_to_profile))||
      (apply_to_profile&&!['like','dislike'].includes(judgment)))
      return res.status(400).json({error:'Invalid judgment'});
    const session=load(session_id,res);
    if(!session) return;
    const item=session.items.find(i=>i.item_id===item_id);
    const other=session.items.find(i=>i.item_id===comparison_item_id);
    if(!item||comparison_item_id&&!other) return res.status(404).json({error:'Item not found'});
    if(item.availability!=='available'||other&&other.availability!=='available')
      return res.status(409).json({error:'Resolve playable recording before judging'});
    if(other&&!session.pairs.some(p=>(p.item_id===item_id&&p.comparison_item_id===comparison_item_id)||
      (p.item_id===comparison_item_id&&p.comparison_item_id===item_id)))
      return res.status(400).json({error:'Not a sampled comparison'});
    store.judge({session_id,item_id,comparison_item_id,judgment,note});
    if(apply_to_profile) {
      const profile=await calibrate(judgment==='like'?[item]:[],judgment==='dislike'?[item]:[]);
      if(!profile) return res.status(503).json({error:'Judgment saved; calibration unavailable'});
      return res.json({ok:true,profile});
    }
    res.json({ok:true});
  }));
  router.get('/report',handle((req,res)=>{
    const session=load(req.query.session,res);
    if(session) res.json(evaluationReport(session,store.deliveries()));
  }));
  return router;
}
