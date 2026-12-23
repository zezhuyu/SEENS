import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLrc, candidates, createLyricLookup, uploadLyrics } from '../music/live-lyrics.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const syncedLyrics = '[00:01.00]Under the oak trees\n[00:05.50]Up to the skyline\n[00:12.04]Across the bright water';
const rows = [{ syncedLyrics, duration:20, trackName:'Daylight', artistName:'The Test' }];

test('LRC keeps instrumental gaps, multiple timestamps, fractional seconds and offset', () => {
  assert.deepEqual(parseLrc('[offset:500]\n[ar:artist]\n[00:02.25][00:10.5]Hi\n[00:06.500]'), [
    {time:1.75,text:'Hi'}, {time:6,text:''}, {time:10,text:'Hi'},
  ]);
});

test('selects close versions after filtering different titles and artists', async () => {
  const mock = async url => {
    assert.equal(new URL(url).searchParams.get('track_name'), 'Daylight');
    return Response.json([...rows,{...rows[0],duration:29},{...rows[0],artistName:'Another Artist'},
      {...rows[0],trackName:'Daylight Returns'}]);
  };
  const result = await candidates('Daylight (with Vocals)', 'The Test', 30, mock);
  assert.deepEqual(result.map(r=>r.duration),[29,20]);
});

test('each video has its own timeline and simultaneous requests share one analysis', async () => {
  let count = 0;
  const get = createLyricLookup(async id => {
    count++;
    return parseLrc(syncedLyrics).map(l=>({...l,time:l.time+(id==='a'?4:7)}));
  }, async()=>rows);
  const read = id => get(id,'Daylight','The Test',30);
  assert.equal(read('a').status,'searching');
  read('a'); read('b');
  await tick();
  assert.equal(count,2);
  assert.equal(read('a').lines[0].time,5);
  assert.equal(read('b').lines[0].time,8);
});

test('matching duration without vocal evidence never activates sync', async () => {
  const get = createLyricLookup(async()=>[],async()=>rows);
  const read = () => get('id','Daylight','The Test',20);
  read();
  await tick();
  assert.equal(read().status,'plain');
  assert.ok(read().text.includes('oak trees'));
});

test('missing, unavailable, and plain lyrics skip expensive audio analysis', async () => {
  let jobs=0;
  for (const [status,reply] of Object.entries({missing:[],error:null,plain:[{plainLyrics:'Plain text'}]})) {
    const get = createLyricLookup(async()=>{jobs++;return []}, async()=>{
      if (!reply) throw Error();
      return reply;
    });
    get('id','x','y',20);
    await tick();
    assert.equal(get('id','x','y',20).status,status);
  }
  assert.equal(jobs,0);
});

test('YouTube decorations, alternate versions and Topic channels use bounded fallback searches', async () => {
  const seen = [];
  const request = async url => {
    const params = new URL(url).searchParams;
    seen.push(params.get('track_name'));
    return Response.json(params.get('track_name') === 'Daylight' ? rows : []);
  };
  const result = await candidates('The Test - Daylight (Live at Home) [Official Music Video]', 'The Test - Topic', 22, request);
  assert.deepEqual(result,rows);
  assert.deepEqual(seen,['Daylight (Live at Home)','Daylight']);
});

test('title-only retry accepts a credited artist and filters substring collisions', async () => {
  const mock = async url => Response.json(new URL(url).searchParams.has('artist_name') ? [] : [
    {...rows[0],artistName:'Another Artist & The Test'}, {...rows[0],artistName:'The Testers'}
  ]);
  const result = await candidates('Daylight','The Test',18,mock);
  assert.deepEqual(result.map(r=>r.artistName),['Another Artist & The Test']);
});

test('only matching manual captions from a labeled uploader lyric block can be timed', () => {
  const words = ['One bright day','Beyond the bay','Along the coast','Come home'];
  const description = ['🎵 歌词/ Lyrics:',...words,'#music','Follow us'].join('\n');
  const events = words.map((utf8,i)=>({tStartMs:i*5000, segs:[{utf8}]}));
  const timed = uploadLyrics(description,events,22);
  assert.equal(timed.source,'YouTube');
  assert.deepEqual(timed.lines.map(l=>l.time),[0,5,10,15]);
  const plain = uploadLyrics(description,events.slice(0,2),22);
  assert.equal(plain.status,'plain');
  assert.equal(plain.text,words.join('\n'));
  assert.equal(uploadLyrics(words.join('\n'),events,22),null);
});

test('missing artist can only use a known upload, never a title guess', async () => {
  const lookup = createLyricLookup(async()=>[],candidates,async id=>({status:'plain',source:'YouTube',text:id}));
  const read = () => lookup('0123456789a','Daylight','',25);
  read();
  await tick();
  assert.equal(read().source,'YouTube');
  assert.equal(read().text,'0123456789a');
});

test('unaligned lyrics fall back to the local skill and become word-synced', async () => {
  const words = [{from:0,to:3,start:1,end:1.4}];
  const skillLines = [1,2,3].map(n=>({time:n,text:'one two',words}));
  let args;
  const get = createLyricLookup(async()=>[],async()=>rows,undefined,async()=>[],{align:async a=>{args=a;return skillLines}});
  get('abcdefghijk','Daylight','The Test',20);
  await tick(); await tick();
  const data = get('abcdefghijk','Daylight','The Test',20);
  assert.equal(data.status,'synced');
  assert.match(data.source,/aligned locally/);
  assert.equal(data.lines[0].words.length,1);
  assert.ok(!/\[\d/.test(args.text) && args.text.includes('oak trees'));
});

test('a failed local alignment is flagged so the client can auto-start transcription', async () => {
  const get = createLyricLookup(async()=>[],async()=>rows,undefined,async()=>[],{align:async()=>[]});
  get('abcdefghijk','Daylight','The Test',20);
  await tick(); await tick();
  const data = get('abcdefghijk','Daylight','The Test',20);
  assert.equal(data.status,'plain');
  assert.equal(data.alignFailed,true);
});

test('synced results persist to the store and later lookups need no search or alignment', async () => {
  const saved = new Map();
  const store = {read:t=>saved.get(t)??null,write:(t,d)=>saved.set(t,d)};
  const lines = [1,2,3].map(n=>({time:n,text:'la',words:[{from:0,to:2,start:n,end:n+.4}]}));
  const first = createLyricLookup(async()=>[],async()=>rows,undefined,async()=>[],{align:async()=>lines},store);
  first('abcdefghijk','Daylight','The Test',20);
  await tick(); await tick();
  assert.equal(first('abcdefghijk','Daylight','The Test',20).status,'synced');
  assert.equal(saved.size,1);
  let searched = 0;
  const second = createLyricLookup(async()=>[],async()=>{searched++;return rows},undefined,null,null,store);
  // duration differences must not change the cache key for a known recording id
  assert.equal(second('abcdefghijk','Daylight','The Test',23).status,'synced');
  assert.equal(searched,0);
});

test('lookup.busy reports lookups still searching so prefetch can wait', async () => {
  const get = createLyricLookup(async()=>[],async()=>rows);
  assert.equal(get.busy(),0);
  get('abcdefghijk','Daylight','The Test',20);
  assert.equal(get.busy(),1);
  await tick(); await tick();
  assert.equal(get.busy(),0);
});
