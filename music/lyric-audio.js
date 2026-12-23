import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR } from '../src/paths.js';

const run = promisify(execFile);
const pending = new Map();
let tail = Promise.resolve();

async function extract(videoId, lines = null) {
  const audio = join(DATA_DIR, 'youtube-audio', videoId + '.m4a');
  await access(audio);
  const mlx = join(DATA_DIR, 'tools', 'lyrics-mlx', 'bin', 'python');
  const conda = join(homedir(), 'miniconda3', 'bin', 'python');
  const python = lines ? (process.env.SEENS_ALIGN_PYTHON || conda) : process.env.SEENS_LYRICS_PYTHON ||
    await access(mlx).then(() => mlx, () => access(conda).then(() => conda, () => 'python3'));
  // An external Python interpreter cannot open scripts inside Electron's app.asar.
  const script = await readFile(new URL(lines ? '../scripts/lyric-match.py' : '../scripts/lyric-audio.py', import.meta.url), 'utf8');
  const job = run(python, ['-I', '-c', script, audio], {
    timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: { ...process.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  job.child.stdin?.on('error',()=>{});
  job.child.stdin?.end(lines ? JSON.stringify(lines.map(l=>l.text)) : '');
  const {stdout} = await job;
  const rows = JSON.parse(stdout);
  return Array.isArray(rows) ? rows : [];
}

// One local model at a time, with room for one upcoming song. Never fetch audio here.
export function transcribeTrack(videoId, lines = null) {
  if (typeof videoId !== 'string' || !/^[\w-]{11}$/.test(videoId)) return Promise.resolve([]);
  const key = lines ? videoId+JSON.stringify(lines) : videoId;
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 2) return Promise.resolve([]);
  const job = tail.then(() => extract(videoId,lines)).catch(err => {
    if (err.code !== 'ENOENT') console.warn('[Lyrics] Timing unavailable',videoId,err.code ?? 'error');
    return [];
  }).finally(() => pending.delete(key));
  pending.set(key, job);
  tail = job.then(() => {});
  return job;
}
