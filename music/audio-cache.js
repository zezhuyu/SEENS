import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YTDLP } from '../src/paths.js';

const run = promisify(execFile);
async function downloadAudio(id, filename) {
  const args = [
    '--no-playlist', '--no-progress', '--no-warnings', '--max-filesize', '32M',
    '-f', 'bestaudio[ext=m4a]', '-o', filename,
    'https://www.youtube.com/watch?v=' + id,
  ];
  try {
    await run(YTDLP, args, { timeout: 90_000 });
  } catch (err) {
    // Refresh an expired CDN link once, then let the player use its stream path.
    if (!err.stderr?.includes('HTTP Error 403')) throw err;
    await run(YTDLP, args, { timeout: 90_000 });
  }
}

const MAX_TRACK = 32 * 1024 * 1024;
const validId = id => /^[a-zA-Z0-9_-]{11}$/.test(id);

// One writer at a time. Only complete files are visible to the player.
export function createAudioCache(directory, writeAudio = downloadAudio, maxBytes = 256 * 1024 * 1024) {
  const pending = new Map();
  const file = id => path.join(directory, id + '.m4a');
  let tail = Promise.resolve();

  async function lookup(id) {
    if (!validId(id)) return null;
    const stat = await fs.stat(file(id)).catch(() => null);
    return stat?.size ? file(id) : null;
  }

  async function download(id) {
    if (await lookup(id)) return;
    await fs.mkdir(directory, { recursive: true });
    const staging = await fs.mkdtemp(path.join(directory, '.download-'));
    const temp = path.join(staging, id + '.m4a');
    try {
      await writeAudio(id, temp);
      const { size } = await fs.stat(temp);
      if (!size || size > Math.min(MAX_TRACK, maxBytes)) throw new Error('Invalid audio file size');
      await fs.rename(temp, file(id));
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    const names = (await fs.readdir(directory)).filter(name => /^[\w-]{11}\.m4a$/.test(name));
    const files = await Promise.all(names.map(async name => {
      const filename = path.join(directory, name);
      return { filename, stat: await fs.stat(filename) };
    }));
    let total = files.reduce((sum, entry) => sum + entry.stat.size, 0);
    for (const entry of files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs)) {
      if (total <= maxBytes) break;
      await fs.unlink(entry.filename);
      total -= entry.stat.size;
    }
  }

  function enqueue(id) {
    if (!validId(id)) return Promise.resolve();
    if (pending.has(id)) return pending.get(id);
    const job = tail.then(() => download(id)).finally(() => pending.delete(id));
    pending.set(id, job);
    tail = job.catch(() => {});
    return job;
  }
  async function playbackFile(id) {
    if (pending.has(id)) {
      await Promise.race([
        pending.get(id).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 8000).unref()),
      ]);
    }
    return lookup(id);
  }
  return { lookup, enqueue, playbackFile };
}
