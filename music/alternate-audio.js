import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YTDLP } from '../src/paths.js';

import { recordingIds, matchUploads } from './recording-match.js';

const run = promisify(execFile);
export const alternateVideos = recordingIds;

export async function searchUploads(song) {
  const query = 'ytsearch10:'+song.artist+' '+song.title+' official audio';
  const {stdout} = await run(YTDLP,['--ignore-config','--flat-playlist','--no-warnings',
    '--print','%(.{id,title,channel,duration})j',query],{timeout:10000});
  return matchUploads(stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)),song);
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
