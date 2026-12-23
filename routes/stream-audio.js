/**
 * GET /api/stream/:videoId
 *
 * Serve downloaded audio with range support, falling back to streaming.
 *
 * The browser just does: <audio src="/api/stream/xMxLJ10udDw">
 */

import express from 'express';
import { createLyricLookup } from '../music/live-lyrics.js';
import { transcribeTrack } from '../music/lyric-audio.js';
import { getCachedRankedPool } from '../src/reranker.js';
import { backfillFromPool } from '../src/availability-backfill.js';
import { buildDecision } from '../src/decision-log.js';
import { resolveTracksOrdered } from '../music/resolver.js';
import { checkUpcoming } from '../music/queue-check.js';
import { prefetchUpcomingLyrics } from '../music/lyric-prefetch.js';
import { alignWithSkill, transcribeWithSkill } from '../music/skill-align.js';
import { draftLyrics } from '../music/lyric-alignment.js';
import { DATA_DIR, YTDLP } from '../src/paths.js';
import { createAlternateLookup } from '../music/alternate-audio.js';
import db, { getRecentPlays, peekNext, getPoolInputs, updateDecisionRecording, replaceUnavailableQueueItem } from '../src/state.js';
import { musicGain } from '../music/loudness.js';
import { createAudioCache } from '../music/audio-cache.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';

const router = express.Router();
const audioCache = createAudioCache(path.resolve(DATA_DIR, 'youtube-audio'));
async function hearRecording(id, lines = null) {
  await audioCache.enqueue(id);
  return transcribeTrack(id,lines);
}
// Local music-lyrics-timeline skill: last-resort word-level alignment of known lyrics.
const skillAligner = {
  align: async args => { await audioCache.enqueue(args.id); return alignWithSkill(args); },
};
// Successful word-synced results are kept on disk so replays and restarts are instant.
const LYRICS_CACHE_VERSION = 1;
const lyricsCacheDir = path.resolve(DATA_DIR, 'lyrics-cache');
const lyricsStore = {
  file: token => path.join(lyricsCacheDir, crypto.createHash('sha1').update(token).digest('hex') + '.json'),
  read(token) {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file(token), 'utf8'));
      return saved.version === LYRICS_CACHE_VERSION && saved.token === token ? saved.data : null;
    } catch { return null; }
  },
  write(token, data) {
    try {
      fs.mkdirSync(lyricsCacheDir, { recursive: true });
      fs.writeFileSync(this.file(token), JSON.stringify({ version: LYRICS_CACHE_VERSION, token, data }));
    } catch { /* cache is best effort */ }
  },
};
const lookupLyrics = createLyricLookup(hearRecording,undefined,undefined,hearRecording,skillAligner,lyricsStore);

const prefetchTimer = setInterval(() => { try { prefetchUpcomingLyrics(lookupLyrics, () => peekNext(2), prefetchDraft); } catch { /* retry next tick */ } }, 20000);
prefetchTimer.unref?.();

// Retry the same selection without consuming another row or logging another play.
const findAlternate = createAlternateLookup(audioCache);
// A transition can start while background resolution is still in progress.
// Never attach a late replacement to a different or already consumed queue row.
export async function prepareQueuedAudio(row) {
  if (row.source !== 'spotify') return true;
  if (row.video_id) {
    try {
      await audioCache.enqueue(row.video_id);
      if (await audioCache.lookup(row.video_id)) return true;
    } catch { /* look for another recording before the DJ announces it */ }
  }
  const id = await findAlternate({
    title:row.title, artist:row.artist, videoId:row.video_id, durationMs:row.duration_ms,
  }).catch(()=>null);
  if (!id) return false;
  const updated = db.prepare('UPDATE queue SET video_id = ?, stream_url = ? WHERE id = ? AND video_id IS ?')
    .run(id, '/api/stream/'+id, row.id, row.video_id).changes === 1;
  if (updated) updateDecisionRecording(row, id, row.resolved_title ?? row.title);
  return updated;
}

// Can this queued song's audio actually be fetched? Repair with another recording if not.
async function verifyQueuedRow(row) {
  if (row.source === 'plugin' || row.source?.startsWith('connector:')) return true;
  if (row.preview_url && !row.video_id) return true;
  if (row.video_id) {
    try {
      await audioCache.enqueue(row.video_id);
      if (await audioCache.lookup(row.video_id)) return true;
    } catch { /* look for another recording */ }
  }
  const id = await findAlternate({
    title: row.resolved_title ?? row.title, artist: row.resolved_artist ?? row.artist ?? '',
    videoId: row.video_id, durationMs: row.duration_ms,
  }).catch(() => null);
  if (!id) return false;
  const updated = db.prepare('UPDATE queue SET video_id = ?, stream_url = ? WHERE id = ? AND video_id IS ?')
    .run(id, '/api/stream/' + id, row.id, row.video_id).changes === 1;
  if (updated) updateDecisionRecording(row, id, row.resolved_title ?? row.title);
  return updated;
}
const queueState = { ok: new Set(), failed: new Map() };
let checkingQueue = false;
const queueUnavailable = [];
const queueCheckTimer = setInterval(async () => {
  if (checkingQueue) return;
  checkingQueue = true;
  try {
    const result = await checkUpcoming({
      rows: peekNext(4), verify: verifyQueuedRow, state: queueState,
      remove: async row => {
        const poolResult = getCachedRankedPool();
        const result = await backfillFromPool({ poolResult, inputs: getPoolInputs(),
          unavailable: [row, ...queueUnavailable], resolve: resolveTracksOrdered });
        queueUnavailable.push(row, ...(result.failed ?? []));
        if (queueUnavailable.length > 300) queueUnavailable.splice(0, queueUnavailable.length - 300);
        const selection = result.selection ?? { selected: [], dropped: [], fallback_reason: 'no_cached_pool' };
        if (!result.resolved.length && !selection.fallback_reason) selection.fallback_reason = 'no_playable_backfill';
        const record = buildDecision({ trigger: 'availability-backfill', selection, poolResult,
          cacheStatus: poolResult ? 'hit' : 'miss', resolved: result.resolved, failed: result.failed });
        return replaceUnavailableQueueItem(row, result.resolved[0] ?? null, record);
      },
    });
    if (result.removed) console.log(`[Queue] Removed ${result.removed} unplayable song(s) from the playlist`);
  } catch { /* retry next tick */ } finally { checkingQueue = false; }
}, 12000);
queueCheckTimer.unref?.();

router.post('/alternative', async (req,res) => {
  const {title,artist,videoId,durationMs} = req.body ?? {};
  if (!title || !artist || (videoId && !/^[\w-]{11}$/.test(videoId)) ||
      !getRecentPlays(5).some(p=>p.title===title && p.artist===artist && p.source!=='plugin')) {
    return res.sendStatus(404);
  }
  const id = await findAlternate({title,artist,videoId,durationMs:Number.isFinite(durationMs) ? durationMs : null}).catch(()=>null);
  if (!id) return res.sendStatus(404);
  res.json({videoId:id,streamUrl:'/api/stream/'+id});
});

router.get('/lyrics/lookup', (req, res) => {
  const { id = '', title, artist = '', duration = '0' } = req.query;
  if (![id, title, artist, duration].every(v => typeof v === 'string' && v.length <= 250) ||
      !title.trim() || (!artist.trim() && !id) || (id && !/^[\w-]{11}$/.test(id)) ||
      !(Number(duration) >= 0 && Number(duration) <= 86400)) return res.sendStatus(400);
  res.set('Cache-Control', 'no-store').json(lookupLyrics(id, title, artist, Number(duration)));
});

// Reuse successful drafts during repeated listening sessions.
const lyricDrafts = new Map();
const drafting = new Map();   // id -> in-flight draft
const draftTried = new Set(); // upcoming songs are drafted at most once
async function buildDraft(id) {
  if (lyricDrafts.has(id)) return lyricDrafts.get(id);
  if (drafting.has(id)) return drafting.get(id);
  const job = (async () => {
    // Prefer the skill's transcript + forced alignment; fall back to the local Whisper draft.
    let timed = await transcribeWithSkill({id}).catch(()=>[]);
    if (timed.length < 3) timed = draftLyrics(await transcribeTrack(id));
    if (timed.length) {
      if (lyricDrafts.size >= 64) lyricDrafts.delete(lyricDrafts.keys().next().value);
      lyricDrafts.set(id,timed);
    }
    return timed;
  })().finally(() => drafting.delete(id));
  drafting.set(id,job);
  return job;
}
// Only transcribe cached recordings or videos already resolved for streaming.
router.post('/lyrics/transcribe/:id', async (req,res) => {
  const {id} = req.params;
  if (lyricDrafts.has(id)) return res.set('Cache-Control','no-store').json({lines:lyricDrafts.get(id)});
  if (!await audioCache.lookup(id)) {
    if (!urlCache.has(id)) return res.sendStatus(404);
    try { await audioCache.enqueue(id); } catch { return res.sendStatus(503); }
  }
  res.set('Cache-Control','no-store').json({ lines: await buildDraft(id) });
});

// Prepare the draft for an upcoming song that has no usable lyrics.
function prefetchDraft(id) {
  if (draftTried.has(id) || drafting.size) return false;
  if (draftTried.size >= 256) draftTried.clear();
  draftTried.add(id);
  audioCache.enqueue(id).then(() => buildDraft(id)).catch(()=>{});
  return true;
}

const execFileAsync = promisify(execFile);

// Cache resolved URLs for 4 hours (they expire in ~6h)
const urlCache   = new Map(); // videoId → { url, duration, expires }
const inFlight   = new Map(); // videoId → Promise (dedup concurrent requests)
const CACHE_TTL  = 4 * 60 * 60 * 1000;

async function getAudioInfo(videoId) {
  const cached = urlCache.get(videoId);
  if (cached && Date.now() < cached.expires) {
    console.log(`[Stream] Cache hit: ${videoId}`);
    return cached;
  }
  if (inFlight.has(videoId)) {
    console.log(`[Stream] Waiting for in-flight resolve: ${videoId}`);
    return inFlight.get(videoId);
  }
  console.log(`[Stream] yt-dlp resolving: ${videoId}`);
  const promise = _resolve(videoId);
  inFlight.set(videoId, promise);
  try { return await promise; } finally { inFlight.delete(videoId); }
}

async function getAudioUrl(videoId) {
  return (await getAudioInfo(videoId)).url;
}

async function _resolve(videoId) {
  const browser = process.env.YTDLP_COOKIES_BROWSER ?? 'chrome';
  const baseArgs = [
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '--print', 'url',
    '--print', 'duration',
    '--no-playlist',
    `https://www.youtube.com/watch?v=${videoId}`,
  ];
  const opts = {
    timeout: 20_000,
    env: { ...process.env, HOME: process.env.HOME ?? '/Users/' + (process.env.USER ?? 'user') },
  };

  // Try with browser cookies first, fall back to no-cookies if keychain/access
  // is unavailable (common in packaged Electron apps on macOS).
  /** @type {[string,string[]][]} */
  const attempts = [
    ['with-cookies',    [...baseArgs.slice(0, -1), '--cookies-from-browser', browser, baseArgs.at(-1)]],
    ['no-cookies',      baseArgs],
  ];

  let lastErr;
  for (const [label, args] of attempts) {
    try {
      const { stdout } = await execFileAsync(YTDLP, args, { ...opts, encoding: 'utf8' });
      const lines = stdout.trim().split('\n');
      const url = lines[0];
      if (!url) throw new Error('yt-dlp returned no URL');
      const duration = parseFloat(lines[1]) || null;
      const entry = { url, duration, expires: Date.now() + CACHE_TTL };
      urlCache.set(videoId, entry);
      console.log(`[Stream] Resolved ${videoId} (${label}) duration=${duration}s → ${url.slice(0, 80)}...`);
      return entry;
    } catch (err) {
      const stderrLast = err.stderr?.trim().split('\n').pop();
      const detail = (stderrLast || err.message) || String(err);
      console.warn(`[Stream] yt-dlp ${label} failed for ${videoId}: ${detail}`);
      lastErr = new Error(`yt-dlp: ${detail}`);
    }
  }
  throw lastErr;
}

const AUDIO_MIME = { '.mp3':'audio/mpeg', '.m4a':'audio/mp4', '.aac':'audio/aac', '.wav':'audio/wav', '.ogg':'audio/ogg', '.opus':'audio/ogg; codecs=opus' };

// GET /api/stream/local?path=... — serve a local file:// audio path over HTTP with Range support.
router.get('/local', async (req, res) => {
  const filePath = req.query.path ? decodeURIComponent(req.query.path) : null;
  if (!filePath || !path.isAbsolute(filePath)) {
    return res.status(400).json({ error: 'path query param required (absolute path)' });
  }
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch {
    return res.status(404).json({ error: 'File not found' });
  }
  const mime = AUDIO_MIME[path.extname(filePath).toLowerCase()] ?? 'audio/mpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');

  if (req.headers.range) {
    const [s, e] = req.headers.range.replace(/bytes=/, '').split('-');
    const start = parseInt(s, 10);
    const end = e ? Math.min(parseInt(e, 10), stat.size - 1) : stat.size - 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.status(200).setHeader('Content-Length', stat.size);
    fs.createReadStream(filePath).pipe(res);
  }
});

// GET /api/stream/proxy?url=... — proxy an external audio URL through the local server.
// Used by plugin tracks so the browser audio element doesn't hit CORS restrictions.
// Forwards Range headers so seekable playback works.
// Also accepts file:// URLs — rewrites them to /api/stream/local internally.
router.get('/proxy', async (req, res) => {
  const { url } = req.query;

  // Redirect file:// URLs to the local file streaming endpoint
  if (url?.startsWith('file://')) {
    const filePath = decodeURIComponent(url.slice('file://'.length));
    return res.redirect(302, `/api/stream/local?path=${encodeURIComponent(filePath)}`);
  }

  if (!url || !/^https?:\/\//.test(url)) {
    return res.status(400).json({ error: 'url query param required (http/https or file://)' });
  }
  const upstreamHeaders = new Headers();
  if (req.headers.range) upstreamHeaders.set('Range', req.headers.range);

  let upstream;
  try {
    upstream = await fetch(url, {
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }

  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h.replace(/(^|-)\w/g, m => m.toUpperCase()), v);
  }
  res.setHeader('Cache-Control', 'no-store');

  try {
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch {
    // client disconnect — normal
  }
});

// Playback does not wait for analysis. Only measure a local, complete file.
router.get('/level/:id', async (req,res) => {
  const file = await audioCache.playbackFile(req.params.id);
  const gain = file && await musicGain(file).catch(()=>null);
  res.json({gain});
});

// GET /api/stream/:videoId — redirect browser to CDN URL
// Redirecting (302) instead of proxying means Safari manages its own connection
// to the CDN, handling range requests and reconnects natively. The previous
// proxy approach caused Safari to restart streams from the beginning when the
// Node.js/undici upstream socket reset mid-stream.
router.get('/:videoId', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid videoId' });
  }

  const local = await audioCache.playbackFile(videoId);
  if (local) {
    return res.sendFile(local, { cacheControl: false }, err => {
      if (err && !res.headersSent) res.sendStatus(err.status ?? 500);
    });
  }

  let audioUrl;
  try {
    audioUrl = await getAudioUrl(videoId);
  } catch (err) {
    console.error(`[Stream] yt-dlp failed for ${videoId}:`, err.message);
    return res.status(502).json({ error: err.message });
  }

  // ?proxy=1 — proxy through this server (e.g. iOS AVPlayer: CDN URL is IP-bound
  // to the Mac's external IP, so the device can't hit the CDN directly).
  if (req.query.proxy) {
    const upstreamHeaders = new Headers();
    if (req.headers.range) upstreamHeaders.set('Range', req.headers.range);
    let upstream;
    try {
      upstream = await fetch(audioUrl, { headers: upstreamHeaders, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h.replace(/(^|-)\w/g, m => m.toUpperCase()), v);
    }
    res.setHeader('Cache-Control', 'no-store');
    try { await pipeline(Readable.fromWeb(upstream.body), res); } catch { /* client disconnect */ }
    return;
  }

  // Default: redirect to CDN URL — Safari manages its own connection natively.
  // no-store so Safari re-hits this endpoint on reconnect (fresh CDN URL each time)
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, audioUrl);
});

// GET /api/stream/:videoId/info — return duration (seconds) as reported by yt-dlp
router.get('/:videoId/info', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid videoId' });
  }
  try {
    const { duration } = await getAudioInfo(videoId);
    res.json({ videoId, duration });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/stream/:videoId/url — just return the URL (for debug)
router.get('/:videoId/url', async (req, res) => {
  try {
    const url = await getAudioUrl(req.params.videoId);
    res.json({ url, videoId: req.params.videoId });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export { getAudioUrl };

// Pre-warm the cache for a list of videoIds (fire-and-forget)
export function prewarmTracks(tracks) {
  for (const track of tracks) {
    const id = track.videoId;
    if (track.source === 'spotify' && id) {
      audioCache.enqueue(id).catch(err => console.warn(`[Stream] Download failed for ${id}: ${err.message}`));
      continue;
    }
    prewarmCache([id]);
  }
}

export function prewarmCache(videoIds) {
  for (const id of videoIds) {
    if (!id) continue;
    const cached = urlCache.get(id);
    if (cached && Date.now() < cached.expires) continue;
    getAudioUrl(id).catch(err => console.warn(`[Stream] Prewarm failed ${id}:`, err.message));
  }
}

export default router;
