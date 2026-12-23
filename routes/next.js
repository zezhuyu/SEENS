import { synthesize } from '../src/tts.js';
import { spokenIntro } from '../src/track-context.js';
import { stories, savedStory } from '../src/song-story.js';
import express from 'express';
import { dequeue, previousTrack, peekNext, getRecentPlays, getPlay, claimPlayOutcome, replayPlay } from '../src/state.js';
import { handleInput } from '../src/router.js';
import { completionFeedback } from '../src/play-outcome.js';
import { sendFeedback, isRerankerEnabled } from '../src/reranker.js';

const router = express.Router();

const MIN_QUEUE = 2;   // refill when fewer than this many tracks remain
let refilling = false;
const SERVER_START_MS = Date.now();
const STARTUP_GRACE_MS = 45_000; // don't auto-refill during first 45s — user-chat from Tune In will populate the queue

function refillFromHistory() {
  if (refilling) return;
  const elapsed = Date.now() - SERVER_START_MS;
  if (elapsed < STARTUP_GRACE_MS) {
    console.log(`[Queue] Startup grace (${Math.round(elapsed / 1000)}s < 45s) — skipping auto-refill`);
    return;
  }
  refilling = true;

  const recent = getRecentPlays(10);
  const artists = [...new Set(recent.map(p => p.artist).filter(Boolean))].slice(0, 5);
  const prompt = artists.length
    ? `The queue just ran low. Queue 8 more tracks that fit the current session mood. Recent artists: ${artists.join(', ')} — use these as taste anchors, not as the only source. Pick a mix of familiar artists AND music I haven't heard yet (set source:"any" on your own AI-curated discoveries). Shift the energy slightly from what just played to keep the session feeling fresh. Also include 10-15 candidates for the recommendation engine.`
    : 'The queue just ran low. Queue 8 tracks based on my taste profile and the current time of day — include a mix of library artists and fresh AI-curated discoveries (source:"any"). Also include 10-15 candidates for the recommendation engine.';

  console.log('[Queue] Low — auto-refilling from history');
  handleInput(prompt, 'auto-refill')
    .catch(err => console.error('[Queue] Refill error:', err.message))
    .finally(() => { refilling = false; });
}

router.post('/', async (req, res) => {
  const replayPlayId = req.body?.replayPlayId;
  if (replayPlayId != null) {
    const replay = replayPlay(replayPlayId);
    if (!replay) return res.status(404).json({ error: 'Unknown playback occurrence' });
    if (replay.created && isRerankerEnabled()) {
      sendFeedback(replay.play, 'replay', null, `play:${replay.play.id}:replay`);
    }
    return res.json({ playId: replay.play.id });
  }
  const command = req.body?.command;
  const back = command === 'previous';
  // Requests without an ended occurrence (including polling and failed loads)
  // only advance the queue. Claim the outcome before any asynchronous work.
  const completedPlayId = req.body?.completedPlayId;
  const justFinished = getPlay(completedPlayId);
  const completion = completionFeedback(justFinished, completedPlayId, command);
  if (completion && claimPlayOutcome(completedPlayId, 'complete', 1) && isRerankerEnabled()) {
    sendFeedback(justFinished, completion.event, null, completion.occurrenceId);
  }

  if (req.body?.advance === false) return res.json({ ok: true });

  const track = back ? previousTrack() : dequeue();
  const queued = peekNext();
  const upNext = queued[0] ? {
    title:          queued[0].title,
    artist:         queued[0].artist,
    resolvedTitle:  queued[0].resolved_title  ?? queued[0].title,
    resolvedArtist: queued[0].resolved_artist ?? queued[0].artist,
  } : null;
  if (track) stories.prime(track, queued[0]);
  if (!back && queued.length < MIN_QUEUE) refillFromHistory();

  // Announce the exact row already selected. The client must not dequeue again.
  let intro;
  if (track && (back || command === 'next')) {
    const song = {title:track.resolvedTitle,artist:track.resolvedArtist,videoId:track.videoId};
    const story = stories.get(song.videoId)?.story ?? await savedStory(song.videoId);
    const say = spokenIntro(song,story);
    const voice = await synthesize(say).catch(err => {
      console.warn('[Queue] Command speech unavailable:',err.message);
      return null;
    });
    intro = {say,ttsUrl:voice?.url};
  }
  const message = back ? 'No previous song in this session.' : 'The queue is empty.';
  res.json({track,upNext,intro,message:track ? undefined : message});
});

export default router;
