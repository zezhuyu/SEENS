import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { masterVoice, musicGain } from '../music/loudness.js';

function createMix() {
  let now = 0, tick;
  const window = /** @type {any} */ ({});
  const music = Object.assign(new EventTarget(),{duration:200,currentTime:196,volume:1,playbackRate:1});
  const voice = {volume:1};
  runInNewContext(readFileSync(new URL('../public/radio-mix.js',import.meta.url),'utf8'),{
    window,performance:{now:()=>now},setInterval:fn=>{tick=fn;return 1},clearInterval:()=>{tick=null},
  });
  const mix = window.createRadioMix(music,voice,.8);
  return {mix,music,voice,advance:ms=>{now+=ms;tick?.()}};
}

test('fade out, hold the next song below the DJ, then restore the master level',()=>{
  const {mix,music,voice,advance}=createMix();
  advance(100);
  const full = music.volume;
  mix.speak(true);
  advance(300);
  assert.ok(music.volume>0 && music.volume<full*.14);
  advance(3700);
  assert.equal(music.volume,0);
  assert.equal(voice.volume,.8);
  mix.track(null);
  assert.equal(mix.outgoing,false);
  music.dispatchEvent(new Event('playing'));
  advance(700);
  const low = music.volume;
  advance(1400);
  assert.ok(low>0 && low<music.volume && music.volume<full*.14);
  mix.finish();
  advance(850);
  assert.ok(music.volume>full*.5 && music.volume<full);
  advance(950);
  assert.equal(music.volume,full);
});

test('slider changes apply to both channels without breaking ducking or undoing mute',()=>{
  const {mix,music,voice,advance}=createMix();
  mix.speak();
  mix.setVolume(.4);
  advance(200);
  assert.equal(voice.volume,.4);
  assert.ok(music.volume>0 && music.volume<.05);
  mix.setVolume(0);
  mix.finish();
  advance(2000);
  assert.equal(music.volume,0);
  assert.equal(voice.volume,0);
});

test('speech mastering lifts quiet material and loud music gets attenuated',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'seens-level-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const raw=join(dir,'raw.wav'), mastered=join(dir,'master.mp3'), loud=join(dir,'loud.wav');
  try {
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:duration=4',
      '-af','volume=-10dB',raw,'-af','volume=16dB',loud]);
  } catch (error) {
    if (error.code==='ENOENT') return t.skip('FFmpeg unavailable');
    throw error;
  }
  await masterVoice(raw,mastered);
  assert.equal(await musicGain(raw),1);
  assert.ok(await musicGain(loud)<.65);
  const result=execFileSync('ffmpeg',['-v','error','-i',mastered,'-f','s16le','-ac','1','-']);
  let power=0;
  for(let i=0;i<result.length;i+=2) power+=(result.readInt16LE(i)/32768)**2;
  assert.ok(Math.sqrt(power*2/result.length)>.1);
});
