import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingIds, matchUploads } from '../music/recording-match.js';

const song = {title:'Viva La Vida',artist:'Coldplay',durationMs:242000};
const row = (title,channel='Coldplay',duration=242) => ({title,channel,duration});
/** @param {any[]} rows @param {{title:string,artist:string,durationMs?:number}} track */
const rank = (rows,track=song) => recordingIds(rows.map((r,i)=>({...r,id:String(i).repeat(11)})),track);
test('prefer artist audio and reject namesakes, alternate versions and duration mismatches',()=>{
  assert.deepEqual(rank([
    row('Coldplay - Viva La Vida (Lyrics)','Lyrics'),
    row('Coldplay - Viva La Vida (Live)'),row('Viva La Vida','Other'),
    row('Coldplay - Viva Forever'),row('Viva La Vida','Coldplay - Topic',180),
    row('Viva La Vida','Coldplay - Topic'),row('Coldplay - Viva La Vida (Official Video)'),
    row('Coldplay - Viva La Vida (Official Audio)'),
  ]),['55555555555','77777777777','66666666666','00000000000']);
});
test('short titles and artists stay distinct and explicit versions must match',()=>{
  assert.deepEqual(rank([row('BTS - ON'),row('BTS - ONE'),row('ON','BTS - Topic')],{title:'ON',artist:'BTS'}),['22222222222','00000000000']);
  assert.deepEqual(rank([row('屋顶着火','宋茜 - Topic'),row('屋顶着火','其他')],{title:'屋顶着火',artist:'宋茜'}),['00000000000']);
  assert.deepEqual(rank([row('Coldplay - Viva La Vida'),row('Coldplay - Viva La Vida (Live)')],{...song,title:'Viva La Vida - Live'}),['11111111111']);
});

test('Chinese audio tags do not hide an exact credit or allow a live performance',()=>{
  assert.deepEqual(rank([row('【HD高清音质】 宋茜 -《屋顶着火》 无杂音清晰版本','Music',212),
    row('宋茜《屋顶着火》现场','Music',212)],{title:'屋顶着火',artist:'宋茜',durationMs:212000}),['00000000000']);
});

test('Chinese credits match Topic aliases only and keep edition and duration checks',
  {skip:process.platform!=='darwin'}, async () => {
    const rows = ['Xu Wei - Topic','Xu Wei','Other - Topic','許巍 - Topic']
      .map((channel,i)=>({...row('我的爱',channel,i===3?285:213),id:String(i).repeat(11)}));
    assert.deepEqual(await matchUploads(rows,{title:'我的愛',artist:'許巍',durationMs:213000}),['00000000000']);
    assert.deepEqual(await matchUploads(rows,{title:'我的愛 - Live',artist:'許巍',durationMs:213000}),[]);
  });

test('match bilingual soundtrack credits and duration-checked lyric uploads without accepting other versions',()=>{
  const song = {title:'像煙火愛過',artist:'單依純',durationMs:257066};
  assert.deepEqual(rank([row('單依純 - 像煙火愛過『歌詞』【動態歌詞】','Music',257),
    row('單依純 - 像煙火愛過『歌詞』【Live】','Music',257),
    row('單依純 - 像煙火愛過『歌詞』','Music',200)],song),['00000000000']);
  assert.deepEqual(rank([row('齐秦&莫文蔚 Chyi Chin###Karen Mok [可惜了 ]','Music',269),
    row('齐秦&莫文蔚 Chyi Chin###Karen Mok [可惜了 Remix]','Music',269)],
    {title:'可惜了 (电影《大约在冬季》主题片尾曲)',artist:'Chyi Chin, Karen Mok',durationMs:267000}),['00000000000']);
});

test('Faye Wong matches verified Chinese and bilingual credits while rejecting samples and live edits', () => {
  assert.deepEqual(rank([
    row('王菲 - 季候風','王菲',277),
    row('王菲 Faye Wong - 季候風 (Official Music Video)','FayeWongVEVO',285),
    row('The Weeknd - Hong Kong (feat. 王菲季候風)','The Weeknd',277),
    row('王菲 - 季候風 (Live)','王菲',277),
  ],{title:'季候風',artist:'Faye Wong',durationMs:277000}),['00000000000','11111111111']);
});

test('Zhou Shen soundtrack annotation matches official upload and rejects live or cover recordings', () => {
  const track = {title:'借过一下 (《庆余年第二季》影视剧片尾曲)',artist:'Zhou Shen',durationMs:294000};
  const rows = [
    {id:'RTXUDa2f48w',title:'借过一下',channel:'ZhouShen Official',duration:294},
    {id:'is0JLinxFPA',title:'周深《借过一下》（《庆余年 第二季》片尾曲）官方动态歌词版MV',channel:'Other',duration:294},
    {id:'s4dZInz_2WA',title:'周深 | 借過一下 (電視劇《慶余年第二季 Joy of Life》片尾曲) Official Lyrics Video',channel:'Other',duration:294},
    {id:'XkLE9Pkm2-c',title:'周深 借过一下 Live',channel:'Other',duration:294},
    {id:'AbCdEfGh123',title:'周深 借过一下 Cover',channel:'Other',duration:294},
  ];
  assert.deepEqual(recordingIds(rows,track),['RTXUDa2f48w']);
  assert.deepEqual(recordingIds(rows.map(r=>({...r,duration:310})),track),[]);
});
