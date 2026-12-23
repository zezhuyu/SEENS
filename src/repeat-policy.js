import { canonicalSongId } from './recording-identity.js';

// Penalty (in pool-score units, scores are ~0..1) for putting a song back in the queue in a
// LATER session. Same-session repeats are blocked outright elsewhere.
const DAY = 86400;
const BASE = 0.35;           // penalty for one very recent full-weight (early-skip) play
const CAP = 0.9;
const HALF_LIFE = { complete: 7 * DAY, skip: 21 * DAY };   // skips are remembered longer
const UNKNOWN_WEIGHT = 0.4;

// 1.0 = early skip (heavy), ~0.1 = listened to the end (little/no penalty).
export function outcomeWeight(play) {
  const frac = Number.isFinite(play?.listen_frac) ? Math.max(0, Math.min(1, play.listen_frac)) : null;
  if (play?.outcome === 'skip') return frac == null ? 1 : Math.max(0.5, 1 - frac * 0.5);
  if (play?.outcome === 'complete') return frac == null || frac >= 0.8 ? 0.1 : 0.1 + (0.8 - frac) * 1.0;
  return UNKNOWN_WEIGHT;
}

export function repeatPenalty(history = [], nowSec = Date.now() / 1000) {
  let total = 0;
  for (const play of history) {
    const age = Math.max(0, nowSec - (play.played_at ?? nowSec));
    const half = HALF_LIFE[play.outcome === 'skip' ? 'skip' : 'complete'];
    total += BASE * outcomeWeight(play) * Math.pow(0.5, age / half);
  }
  return Math.min(CAP, Math.round(total * 1000) / 1000);
}

// Plays of the current session (hard block). Without a known session start use the last 3 hours.
export function sessionPlayedKeys(plays, sessionStartSec, nowSec = Date.now() / 1000) {
  const since = sessionStartSec > 0 ? sessionStartSec : nowSec - 3 * 3600;
  return new Set(plays.filter(p => (p.played_at ?? 0) >= since).map(canonicalSongId).filter(Boolean));
}

export function buildRepeatInputs(plays, nowSec = Date.now() / 1000, sessionStartSec = 0) {
  const since = sessionStartSec > 0 ? sessionStartSec : nowSec - 3 * 3600;
  const byKey = new Map();
  for (const play of plays) {
    const key = canonicalSongId(play);
    if (!key || (play.played_at ?? 0) >= since) continue;   // current session handled by the hard block
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(play);
  }
  const penalties = {};
  for (const [key, history] of byKey) {
    const value = repeatPenalty(history, nowSec);
    if (value > 0.001) penalties[key] = value;
  }
  return { sessionKeys: sessionPlayedKeys(plays, sessionStartSec, nowSec), penalties };
}
