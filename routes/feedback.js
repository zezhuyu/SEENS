import express from 'express';
import { recordFeedback, recordSkip, getPlay, claimPlayOutcome } from '../src/state.js';
import { sendFeedback, isRerankerEnabled } from '../src/reranker.js';

import { canonicalSongId } from '../src/recording-identity.js';
import { feedbackOccurrence, forwardRating } from '../src/play-outcome.js';

const router = express.Router();

// POST /api/feedback  { videoId, title, artist, rating: 'like'|'dislike'|'skip'|'not_now' }
router.post('/', async (req, res) => {
  const { videoId, title, artist, rating, playId, listenFrac } = req.body ?? {};
  if (!title || !['like', 'dislike', 'skip', 'not_now'].includes(rating)) {
    return res.status(400).json({ error: 'title and rating (like|dislike|skip|not_now) required' });
  }
  try {
    const track = { videoId: videoId ?? null, title, artist: artist ?? '' };
    if (!canonicalSongId(track)) return res.status(400).json({ error: 'Valid title and artist required' });
    const play = getPlay(playId);
    if (rating === "not_now") {
      if (!isRerankerEnabled() || !await forwardRating(sendFeedback, track, rating, play)) {
        return res.status(503).json({ error: "Reranker unavailable or session feedback failed" });
      }
      return res.json({ ok: true });
    }
    if (rating === 'skip') {
      recordSkip(track);
      // A skip and a completion share a single terminal occurrence identity.
      if (feedbackOccurrence(play, track, rating) && !claimPlayOutcome(playId, 'skip', listenFrac == null ? null : Number(listenFrac))) {
        return res.json({ ok: true });
      }
    } else {
      recordFeedback({ ...track, rating });
    }
    if (isRerankerEnabled()) forwardRating(sendFeedback, track, rating, play);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Feedback]', err.message);
    res.status(500).json({ error: err.message });
  }
});

export default router;
