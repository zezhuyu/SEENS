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
