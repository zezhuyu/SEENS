import assert from 'node:assert/strict';
import test from 'node:test';
import { createStoryDesk, isStoryQuestion, parseStory, storyContext, storyTrack } from '../src/song-story.js';

const track = {videoId:'abcdefghijk', title:'One', artist:'Band'};
const notes = { song:'The artist explained the recording.',songUrl:'https://example.org/interview',
  video:'The channel calls this a live take.',videoUrl:'https://www.youtube.com/watch?v=abcdefghijk',
  reading:'The ending sounds hopeful.' };
const events = (data, searched=true) => [
  ...(searched ? [{type:'item.completed',item:{type:'web_search'}}] : []),
  {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(data)}},
].map(x=>JSON.stringify(x)).join('\n');
const tick = () => new Promise(resolve=>setImmediate(resolve));

test('research follows resolved video identity and excludes plugins', () => {
  assert.deepEqual(storyTrack({video_id:track.videoId,title:'old',resolved_title:'Take 2',resolved_artist:'Band'}),
    {id:track.videoId,title:'Take 2',artist:'Band'});
  assert.equal(storyTrack({...track,source:'plugin'}),null);
  assert.equal(storyTrack({...track,videoId:'../bad'}),null);
});

test('requires live search and sourced claims, excludes wrong uploads and unsafe links', () => {
  const target = storyTrack(track);
  assert.equal(parseStory(events(notes,false),target),null);
  assert.equal(parseStory(events({...notes,songUrl:'javascript:bad',videoUrl:'https://youtu.be/00000000000'}),target),null);
  const parsed = parseStory(events({...notes,videoUrl:''}),target);
  assert.equal(parsed.video,'');
  assert.equal(parsed.song,notes.song);
  assert.match(storyContext(parsed),/interpretation/);
  assert.doesNotMatch(storyContext(parsed),/https:/);
});

test('research is non-blocking, de-duplicated and skips superseded queued tracks', async () => {
  const calls=[];
  const gate=new Promise(resolve=>setImmediate(resolve));
  const desk=createStoryDesk(async t=>{calls.push(t.id);await gate;return {...t,...notes}});
  const old={...track,videoId:'11111111111'}, latest={...track,videoId:'22222222222'};
  desk.prime(track,old);
  assert.equal(desk.get(track.videoId).status,'searching');
  desk.prime(track,latest);
  assert.deepEqual(calls,[track.videoId]);
  await tick();
  assert.deepEqual(calls,[track.videoId,latest.videoId]);
  assert.equal(desk.get(old.videoId),null);
  assert.equal(desk.get(latest.videoId).story.id,latest.videoId);
  desk.prime(latest);
  assert.equal(calls.length,2);
});

test('a missing story does not stop research for the following upload',async()=>{
  const desk=createStoryDesk(async t=>t.id===track.videoId ? null : notes);
  desk.prime(track,{...track,videoId:'11111111111'});
  await tick();
  assert.equal(desk.get(track.videoId).status,'missing');
  assert.equal(desk.get('11111111111').status,'ready');
});

test('story follow-ups leave song requests alone',()=>{
  for (const q of ['What is this song about?', 'What inspired this music video?', 'What does it mean?', '这首歌背后的故事是什么？','Who directed it?']) assert.ok(isStoryQuestion(q),q);
  for (const q of ['Play this music video', 'Could you play a song with similar lyrics?', 'Find songs inspired by this artist', '播放这首歌', 'skip']) assert.ok(!isStoryQuestion(q),q);
});

test('rejects research about a different performer even when the video ID is correct', () => {
  const wrong = {...notes, intro:'Shawn James sings When I’m Gone over acoustic guitar.'};
  assert.equal(parseStory(events(wrong),{id:track.videoId,title:'Gone',artist:'James Edward'}),null);
});

test('openings use available research, a personal draft on cold start, and a cue on failure',async()=>{
  const { openingFor, stories } = await import('../src/song-story.js');
  const song = {title:'Morning Heat',artist:'Mountain Boy',videoId:'12345678901'};
  const bare = 'Here’s Morning Heat by Mountain Boy.';
  const draft = 'I picture the sun reaching the kitchen table. ' + bare;
  const saved = {...storyTrack(song),...notes,intro:'Mountain Boy wrote Morning Heat during a New Zealand winter.'};
  let calls = 0;
  const write = async () => { calls++; return draft; };
  assert.equal(await openingFor(song,saved,null,bare,write),saved.intro);
  assert.equal(await openingFor(song,null,null,draft,write),draft);
  assert.equal(calls,0);
  assert.equal(await openingFor(song,null,null,bare,write),draft);
  assert.equal(calls,1);
  for (const line of [null,bare,'A thought about a different song.',bare+' Unfinished…']) {
    const say = await openingFor(song,null,null,bare,async()=>line);
    assert.ok(say.startsWith(bare) && say.length > bare.length+30);
    assert.doesNotMatch(say,/…|different song/);
  }
  const original = stories.get;
  try {
    assert.equal(await openingFor(song,null,null,bare,async()=>{
      stories.get = () => ({story:saved});
      return draft;
    }),saved.intro);
  } finally { stories.get = original; }
});
