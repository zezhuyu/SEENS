import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YTDLP } from '../src/paths.js';

import { recordingIds, matchUploads } from './recording-match.js';
import { judgeRecording } from './recording-judge.js';

const run = promisify(execFile);
export const alternateVideos = recordingIds;

async function searchRows(query) {
  const {stdout} = await run(YTDLP,['--ignore-config','--flat-playlist','--no-warnings',
    '--print','%(.{id,title,channel,duration})j',query],{timeout:10000});
  return stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
}

// Rules first; when they find nothing, a small model chooses among the same results
// (plus a looser second search) and code still enforces the duration.
export async function searchUploads(song, judge = judgeRecording) {
  const rows = await searchRows('ytsearch10:'+song.artist+' '+song.title+' official audio');
  const matched = await matchUploads(rows,song);
  if (matched.length) return matched;
  const first = song.artist.split(/[,，、&]/)[0].trim();
  const more = await searchRows('ytsearch10:'+first+' '+song.title).catch(()=>[]);
  const seen = new Set(rows.map(r=>r.id));
  const pick = await judge(song,[...rows,...more.filter(r=>!seen.has(r.id))]);
  return pick ? [pick] : [];
}

export function createAlternateLookup(cache) {
  const pending = new Map();
  async function find(song) {
    const ids = await searchUploads(song);
    for (const id of ids.slice(0,3)) {
      try {
        await cache.enqueue(id);
        if (await cache.lookup(id)) return id;
      } catch { /* try another matching upload */ }
    }
    return null;
  }
  return song => {
    const token = JSON.stringify([song.videoId,song.title,song.artist,song.durationMs]);
    if (!pending.has(token)) pending.set(token,find(song).finally(()=>pending.delete(token)));
    return pending.get(token);
  };
}
