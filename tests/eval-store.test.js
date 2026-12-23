import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {createEvalStore} from '../src/eval-store.js';

test('evaluation persistence, reverse pair replacement, availability and isolated ratings', t=>{
  let db;
  try {db=new Database(':memory:');}
  catch(err) {
    if(err.code==='ERR_DLOPEN_FAILED' && err.message.includes('NODE_MODULE_VERSION')) {
      t.skip('SQLite addon requires Electron ABI; run this test under Electron');
      return;
    }
    throw err;
  }
  try {
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE feedback(id INTEGER);");
    const store=createEvalStore(db);
    const items=[1,2].map(item_id=>({item_id,song_key:'lib:song'+item_id+'___artist',
      title:'Song '+item_id,artist:'Artist',arm:item_id===1?'top':'control',rank:item_id,
      score:1/item_id,familiarity:'unheard',source:'neighbor',availability:'pending',video_id:null,decision_id:null}));
    const s=store.create({profile_version:1,scorer_version:'deterministic-v1'},
      {items,pairs:[{item_id:1,comparison_item_id:2}],pool_keys:items.map(i=>i.song_key)},42,'SIMULATED');
    const j={session_id:s.id,item_id:1,comparison_item_id:2,judgment:'like',note:''};
    store.resolve(s.id,1,'abcdefghijk');store.resolve(s.id,2,'lmnopqrstuv');
    store.judge(j);store.judge({...j,item_id:2,comparison_item_id:1});
    store.judge({...j,comparison_item_id:0,judgment:'neutral'});
    store.judge({...j,comparison_item_id:0,judgment:'dislike'});
    const restored=store.get(s.id);
    assert.equal(restored.judgments.length,2);
    assert.equal(store.previouslyJudged().length,2);
    assert.equal(restored.judgments.find(j=>j.comparison_item_id).item_id,2);
    assert.equal(restored.judgments.find(j=>!j.comparison_item_id).judgment,'dislike');
    assert.equal(restored.items[0].availability,'available');
    store.markUnavailable(s.id,2);
    assert.equal(store.get(s.id).items[1].availability,'unresolved');
    assert.equal(db.prepare('SELECT count(*) n FROM feedback').get().n,0);
  } finally {db.close();}
});
