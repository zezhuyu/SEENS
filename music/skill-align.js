import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR } from '../src/paths.js';

// Runs the local music-lyrics-timeline skill (MMS_FA forced alignment, optional
// Faster-Whisper draft) and converts its canonical JSON to the app's lyric lines.
const execFileAsync = promisify(execFile);
let tail = Promise.resolve();
let warned = false;

const num = value => (value === null || value === undefined || value === '' ? NaN : Number(value));

/** Convert `lyrics_word_timeline.json` to [{time,text,words?:[{from,to,start,end}]}]. */
export function convertSkillOutput(data) {
  const rows = Array.isArray(data) ? data : data?.lines;
  if (!Array.isArray(rows)) return [];
  const result = [];
  for (const row of rows) {
    const text = typeof row?.text === 'string' ? row.text.trim() : '';
    if (!text) continue;
    let cursor = 0;
    const words = [];
    for (const word of row.words ?? []) {
      const token = String(word?.text ?? '').trim();
      const start = num(word?.start), end = num(word?.end);
      const from = token ? text.indexOf(token, cursor) : -1;
      // Unresolved or implausible units are skipped, never invented.
      if (from < 0 || !Number.isFinite(start) || !Number.isFinite(end) ||
          start < 0 || end <= start || end - start > 5 ||
          (words.length && start < words.at(-1).end)) continue;
      words.push({ from, to: from + token.length, start, end });
      cursor = from + token.length;
    }
    const time = words.length ? words[0].start : num(row.start);
    if (!Number.isFinite(time) || time < 0 || (result.length && time < result.at(-1).time)) continue;
    result.push({ time, text, ...(words.length ? { words } : {}) });
  }
  return result;
}

const settings = () => ({
  skill: process.env.SEENS_SKILL_DIR || join(homedir(), '.codex/skills/music-lyrics-timeline'),
  python: process.env.SEENS_ALIGN_PYTHON || join(homedir(), 'miniconda3/bin/python'),
  model: process.env.SEENS_SKILL_ASR_MODEL || 'base',
});
const audioFor = (id, audioPath) => audioPath || join(DATA_DIR, 'youtube-audio', `${id}.m4a`);

/** @param {{spawn?:Function}} [deps] spawn is injectable for tests. */
export async function execute({ id, audioPath, lines, text, language }, { spawn = execFileAsync } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'seens-skill-'));
  const { skill, python, model } = settings();
  const audio = audioFor(id, audioPath);
  const options = { timeout: 300000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' } };
  const lang = language ? ['--language', language] : [];
  try {
    const out = join(dir, 'out');
    const lyrics = text ?? lines?.map(line => line.text).join('\n');
    if (lyrics?.trim()) {
      const file = join(dir, 'lyrics.txt');
      await writeFile(file, lyrics);
      await spawn(python, [join(skill, 'scripts/align.py'), audio, '--lyrics', file, '--out', out, ...lang, '--device', 'cpu'], options);
    } else {
      const asr = join(dir, 'asr');
      await spawn(python, [join(skill, 'scripts/transcribe.py'), audio, '--out', asr, '--model', model, ...lang], options);
      await spawn(python, [join(skill, 'scripts/align.py'), audio, join(asr, 'asr_raw.json'), '--out', out, ...lang, '--device', 'cpu'], options);
    }
    return convertSkillOutput(JSON.parse(await readFile(join(out, 'lyrics_word_timeline.json'), 'utf8')));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// One model at a time. Failures resolve to [] so callers can fall back.
function queued(args, deps) {
  const job = tail.then(() => execute(args, deps)).catch(err => {
    if (!warned && err.code !== 'ENOENT') { warned = true; console.warn('[Lyrics] Skill timing unavailable', err.code ?? err.message); }
    return [];
  });
  tail = job.then(() => {});
  return job;
}
export const alignWithSkill = (args, deps) => queued(args, deps);
export const transcribeWithSkill = ({ lines, text, ...args }, deps) => queued(args, deps);
