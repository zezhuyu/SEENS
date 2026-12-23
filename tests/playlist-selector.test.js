import test from 'node:test';
import assert from 'node:assert/strict';
import { selectPlaylist, choosePlaylist, isAutomaticPlaylist, resolveSelection } from '../src/playlist-selector.js';
import { buildDecision } from '../src/decision-log.js';
import { backfillFromPool } from '../src/availability-backfill.js';
import { canonicalSongId } from '../src/recording-identity.js';

const track = (title, artist, score, unheard = false) => ({title, artist, score, source: 'neighbor', unheard});
const pool = [
  track('a','A',.99), track('b','A',.98), track('c','A',.97),
  ...Array.from({length:10}, (_,i)=>track('t'+i,'artist'+i,.95-i*.02)),
  {...track('discovery','New',.4,true),source:'suggested'}, {...track('explore','New2',null,true),source:'explore'},
];
const fakeResolve = async tracks => tracks.map(t=>({...t,videoId:'video-'+t.title, resolvedTitle:t.title+' official'}));

test('ranking, repetition, recency, exclusions, discovery and stable tie breaks', () => {
  const inputs = {pool, desired:10, recent:[pool[0]], exclusions:[pool[3]], discoveryFraction:.2};
  const result = selectPlaylist(inputs);
  assert.equal(result.selected.length,10);
  assert.equal(result.selected.filter(t=>t.artist==='A').length,2);
  assert.ok(result.selected.filter(t=>t.adjustments.discovery).length >=2);
  assert.equal(result.dropped.find(t=>t.title==='a').exclusion_reason,'same_session');
  assert.equal(result.dropped.find(t=>t.title==='t0').exclusion_reason,'excluded');
  assert.deepEqual(result.selected,selectPlaylist({...inputs,pool:[...pool].reverse()}).selected);
  assert.equal(selectPlaylist({pool,desired:3,announced:pool[4]}).selected[0].title,pool[4].title);
});

test('automatic Tune In, refill, cached session and recommendation chat use preference changes', async () => {
  const before = {songs:pool,profile_version:1,scorer_version:'deterministic-v1'};
  const after = {...before,profile_version:2,songs:pool.filter(t=>t!==pool[0])};
  for (const route of [
    {triggerType:'user-chat',isTuneInRequest:true},
    {triggerType:'auto-refill'},
    {triggerType:'user-chat',usedCachedSession:true},
    {triggerType:'user-chat',userText:'recommend some songs',playIntent:'end'},
  ]) {
    const automatic = isAutomaticPlaylist({...route,play:pool.slice(0,5)});
    assert.equal(automatic,true);
    const select = poolResult => choosePlaylist({poolResult,automatic,play:pool.slice(0,5),
      nominations:[],desired:5,exclusions:poolResult===after?[pool[0]]:[]});
    const a = await resolveSelection(select(before),fakeResolve,{pool});
    const b = await resolveSelection(select(after),fakeResolve,{pool:after.songs});
    assert.notDeepEqual(a.resolved.map(t=>t.title),b.resolved.map(t=>t.title));
    assert.ok(!b.resolved.some(t=>t.title==='a'));
    const record = buildDecision({trigger:route.triggerType,selection:select(after),poolResult:after,resolved:b.resolved});
    assert.equal(record.profile_version,2);
    assert.equal(record.items.filter(t=>t.selected).length,5);
    assert.ok(record.items.find(t=>t.selected).resolved_video_id);
  }
});

test('direct request remains direct; timeout fallback logged; backfill skips unavailable tracks', async () => {
  const automatic = isAutomaticPlaylist({triggerType:'user-chat',play:[pool[0]],playIntent:'now',userText:'play a'});
  assert.equal(automatic,false);
  assert.equal(choosePlaylist({automatic,play:[pool[0]],exclusions:[pool[0]]}).selected[0].title,'a');
  const fallback = choosePlaylist({automatic:true,play:pool.slice(3,6),desired:3,unavailableReason:'pool_timeout'});
  assert.equal(buildDecision({trigger:'auto-refill',selection:fallback}).fallback_reason,'pool_timeout');
  assert.deepEqual(fallback.selected.map(t=>t.title),pool.slice(3,6).map(t=>t.title));
  const outcome = await backfillFromPool({poolResult:{songs:pool},inputs:{exclusions:[],recent:[]},
    unavailable:[pool[0]],resolve:async tracks=>tracks[0].title==='b' ? [] : fakeResolve(tracks)});
  assert.equal(outcome.resolved[0].title,'c');
  assert.equal(outcome.failed[0].title,'b');
  assert.equal(outcome.resolved[0].selection_key,canonicalSongId(pool[2]));
});

test('a resolved duplicate or disliked recording is excluded and replaced', async () => {
  const selections = selectPlaylist({pool,desired:2});
  const result = await resolveSelection(selections,async tracks => {
    const [t] = tracks;
    if (t.title === 'a') return [{...t,videoId:'blocked',resolvedTitle:'Disliked',resolvedArtist:'Other'}];
    return fakeResolve(tracks);
  },{pool,exclusions:[{title:'Disliked',artist:'Other'}]});
  assert.equal(result.resolved.length,2);
  assert.equal(result.failed[0].exclusion_reason,'resolved_excluded');
  assert.ok(!result.resolved.some(t=>t.videoId==='blocked'));
});

test('language requests stay direct and fresh nominations are interleaved with library picks', () => {
  for (const text of ['More Chinese songs', 'play some jazz', '来点中文歌']) {
    assert.equal(isAutomaticPlaylist({triggerType:'user-chat',userText:text,playIntent:'now',play:pool.slice(0,4)}),false,text);
  }
  assert.equal(isAutomaticPlaylist({triggerType:'user-chat',userText:'recommend something new',playIntent:'now',play:pool.slice(0,4)}),true);
  const nominations = Array.from({length:6},(_,i)=>({title:'fresh'+i,artist:'Fresh'+i,source:'spotify'}));
  const result = selectPlaylist({pool,nominations,desired:8,discoveryFraction:.35});
  const fresh = result.selected.map((t,i)=>t.title.startsWith('fresh') ? i : -1).filter(i=>i>=0);
  assert.ok(fresh.length >= 2, 'fresh nominations reach the playlist');
  assert.ok(fresh[0] <= 2, 'first fresh track appears early, not last');
  assert.deepEqual(result.selected.filter(t=>t.title.startsWith('fresh')).map(t=>t.title).slice(0,2),['fresh0','fresh1']);
});
