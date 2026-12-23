import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const ffmpeg = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
const options = { timeout: 30000, maxBuffer: 1024*1024 };
const levels = new Map();

// Integrated loudness, measured after stereo downmix. Attenuate loud masters
// without boosting quiet passages or changing the cached recording.
export function musicGain(file) {
  if (!levels.has(file)) {
    if (levels.size >= 128) levels.delete(levels.keys().next().value);
    const job = run(ffmpeg,['-nostdin','-hide_banner','-nostats','-i',file,'-vn','-af',
      'aformat=channel_layouts=stereo,ebur128=framelog=verbose','-f','null','-'],options)
      .then(({stderr})=>{
        const value = Number(stderr.match(/I:\s*(-?[\d.]+) LUFS/)?.[1]);
        if (!Number.isFinite(value)) throw Error('Missing integrated loudness');
        return Math.min(1,10 ** ((-14-value)/20));
      }).catch(err=>{ levels.delete(file); throw err; });
    levels.set(file,job);
  }
  return levels.get(file);
}

// A separate master preserves the original speech cache and avoids another TTS call.
export async function masterVoice(file, output) {
  const temp = output+'.'+randomUUID()+'.mp3';
  try {
    await run(ffmpeg,['-nostdin','-v','error','-i',file,'-vn','-af',
      'aformat=channel_layouts=stereo,acompressor=threshold=0.04:ratio=3:attack=5:release=130,loudnorm=I=-14:TP=-2:LRA=5',
      '-ar','44100','-b:a','160k',temp],options);
    await rename(temp,output);
  } finally { await rm(temp,{force:true}); }
}
