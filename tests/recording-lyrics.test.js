import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceLines, withRecognizedWords } from '../music/lyric-alignment.js';
import { alternateVideos } from '../music/alternate-audio.js';

test('retry excludes the failed upload, other artists and other versions', () => {
  const song = {artist:'Coldplay', title:'Viva La Vida', videoId:'dvgZkm1xWPE'};
  const rows = ['Coldplay - Viva La Vida (Lyrics)', 'Coldplay - Viva La Vida Live',
    'Viva La Vida (Remix)', 'Other - Viva La Vida', 'Viva La Vida'].map((title,i) =>
    ({id:String(i).repeat(11),title,channel:'Coldplay - Topic'}));
  rows.push({id:song.videoId, channel:'Coldplay', title:'Coldplay - Viva La Vida'});
  assert.deepEqual(alternateVideos(rows,song),[rows[0].id,rows[4].id]);
});

test('recording intro shifts timestamps and weak lines get no invented word cues', () => {
  const lines = [0,4,8,12].map(time => ({time,text:'🎵 雨'}));
  const evidence = lines.map(({time},i) => [[2,3,time+5,time+6,i===1 ? .01 : .6]]);
  const result = performanceLines(lines,evidence,20);
  assert.deepEqual(result.map(l=>l.time),[5,9,13,17]);
  assert.equal(result[1].words,undefined);
  assert.deepEqual(result[0].words,[{from:3,to:4,start:5,end:6}]);
  const plain = lines.map(({text})=>({text}));
  assert.equal(performanceLines(plain,evidence,20)[1].time,null);
  assert.equal(performanceLines(plain,evidence.reverse(),20),null);
  assert.equal(performanceLines(lines,lines.map(()=>[]),20),null);
});

test('speech fallback preserves text and requires a complete word match', () => {
  const lines = [{time:2,text:'Don’t go!'}, {time:4,text:'Stay here'}];
  const speech = [{words:[{time:2,end:2.5,text:" Don't"},{time:3,end:3.4,text:' go'},
    {time:4,end:4.6,text:'Stay'},{time:5,end:6,text:'there'}]}];
  const result = withRecognizedWords(lines,speech);
  assert.equal(result[0].text,lines[0].text);
  assert.deepEqual(result[0].words.map(w=>lines[0].text.slice(w.from,w.to)),['Don’t','go']);
  assert.equal(result[1].words,undefined);
});

test('local draft preserves measured Chinese word spans without whitespace tokenization',async()=>{
  const {draftLyrics} = await import('../music/lyric-alignment.js');
  const [line] = draftLyrics([{time:1,text:' 季候風來了 ',words:[
    {time:1,end:2,text:'季候'},
    {time:2,end:3,text:'風'},
    {time:3,end:4,text:'來了'},
  ]}]);
  assert.deepEqual(line.words.map(w=>line.text.slice(w.from,w.to)),['季候','風','來了']);
});
