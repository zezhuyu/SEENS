import { stories, savedStory } from '../src/song-story.js';
import express from 'express';
import { synthesize } from '../src/tts.js';
import { join } from 'node:path';
import { DATA_DIR } from '../src/paths.js';
import { createArtworkCache } from '../music/itunes-artwork.js';
import db, { getRecentPlays, peekNext } from '../src/state.js';

const router = express.Router();

const artworkFor = createArtworkCache(join(DATA_DIR, 'artwork-cache'));
const clip = (v, n) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '';

// Real album cover for a playing upload; the client falls back to the video thumbnail on {url:null}.
router.get('/artwork/:id', async (req, res) => {
  const title = clip(req.query.title, 200), artist = clip(req.query.artist, 160);
  if (!/^[\w-]{11}$/.test(req.params.id) || !title) return res.status(400).json({ url: null });
  res.set('Cache-Control', 'no-store').json({ url: await artworkFor(req.params.id, title, artist).catch(() => null) });
});

// Reading research never starts a new search for an arbitrary client-supplied ID.
router.get('/story/:id', async (req, res) => {
  const entry = stories.get(req.params.id);
  const story = entry?.story ?? await savedStory(req.params.id);
  res.set('Cache-Control','no-store').json({ status:story ? 'ready' : (entry?.status ?? 'missing'), story });
});

// Reads saved research aloud. Text comes only from the stored story, never from the client.
router.post('/story/:id/speak', async (req, res) => {
  const entry = stories.get(req.params.id);
  const story = entry?.story ?? await savedStory(req.params.id);
  const plain = t => t && !/auto-generated|provided to youtube|audio upload|supplied by/i.test(t);
  const parts = story ? [story.why, story.meaning, story.song, story.reading && 'My take: ' + story.reading, story.video].filter(plain) : [];
  if (!parts.length) return res.status(404).json({ error: 'No story yet' });
  const text = (story.title && story.artist ? `${story.title}, by ${story.artist}. ` : '') + parts.join(' ');
  try {
    const { url } = await synthesize(text.slice(0, 1400));
    res.set('Cache-Control','no-store').json({ url });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/', (req, res) => {
  const [lastPlayed] = getRecentPlays(1);
  const queued = peekNext();
  // If something is actively playing use that; otherwise surface the first queued track
  const nowPlaying = lastPlayed ?? (queued[0] ? {
    ...queued[0],
    resolvedTitle:  queued[0].resolved_title  ?? queued[0].title,
    resolvedArtist: queued[0].resolved_artist ?? queued[0].artist,
    streamUrl:      queued[0].stream_url,
    artworkUrl:     queued[0].artwork_url,
  } : null);
  const upNext = queued[1] ?? null;

  if (req.query.full === '1') {
    const allQueued = db.prepare('SELECT * FROM queue ORDER BY position ASC LIMIT 50').all()
      .map(t => ({
        id: t.id,
        videoId: t.video_id ?? null,
        title: t.resolved_title ?? t.title,
        artist: t.resolved_artist ?? t.artist ?? '',
      }));
    return res.json({ nowPlaying: nowPlaying ?? null, upNext: upNext ?? null, queue: allQueued });
  }

  res.json({ nowPlaying: nowPlaying ?? null, upNext: upNext ?? null });
});

export default router;
