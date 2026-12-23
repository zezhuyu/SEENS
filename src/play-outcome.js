import { canonicalSongId } from './recording-identity.js';

// Only a player-reported ended occurrence can produce a completion.
export function completionFeedback(play, completedPlayId, command) {
  if (command || !play || play.id !== completedPlayId || play.outcome_sent !== 0 ||
      !canonicalSongId(play)) return null;
  return { event: 'complete', occurrenceId: `play:${play.id}` };
}

// Explicit ratings are independent of the terminal outcome (skip/complete).
export function feedbackOccurrence(play, track, rating) {
  const key = canonicalSongId(track);
  if (!play || !key || canonicalSongId(play) !== key) return null;
  return rating === 'skip' ? `play:${play.id}` : `play:${play.id}:${rating}`;
}

export function forwardRating(sendFeedback, track, rating, play) {
  if (!canonicalSongId(track)) return;
  return sendFeedback(track, rating, null, feedbackOccurrence(play, track, rating));
}
