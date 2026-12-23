import { createHash } from 'node:crypto';

// Local identity stays Unicode-aware even when legacy ranker IDs collide.
const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const artistKey = track => normalize(track.artist);
export function songKey(track) {
  const title = String(track.title ?? '').replace(/\s*(?:[-–—(\[]\s*)(?:official (?:music )?video|lyrics?|(?:\d{4} )?remaster(?:ed)?(?: \d{4})?)\s*[)\]]?$/i, '');
  return JSON.stringify([normalize(title) || title.trim(), artistKey(track)]);
}

export function freshTracks(tracks, blocked = []) {
  const seen = new Set(blocked.map(songKey));
  return tracks.filter(track => {
    if (typeof track?.title !== 'string' || !track.title.trim()) return false;
    const key = songKey(track);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Rank positions are comparable across cache, AI and model output. Their raw
// scores aren't. Vary nearby choices while keeping the strongest matches up front.
export function sessionMix(tracks, limit, { seed, recent = [], blocked = [] }) {
  const recentArtists = new Set(recent.map(artistKey).filter(Boolean));
  const pool = freshTracks(tracks, blocked).map((track, rank) => {
    const artist = artistKey(track);
    const draw = createHash('sha256').update(seed + songKey(track)).digest().readUInt32BE() / 2 ** 32;
    const cost = rank + draw * 8 + (recentArtists.has(artist) ? 6 : 0);
    return { track, artist, rank, cost };
  }).sort((a, b) => a.cost - b.cost);

  const play = [];
  const used = new Set();
  while (pool.length && play.length < limit) {
    const unused = pool.filter(item => !item.artist || !used.has(item.artist));
    // Give one less obvious match from outside the usual cut a turn.
    const discovery = play.length === 2 && unused.find(item =>
      item.rank >= limit && item.artist && !recentArtists.has(item.artist));
    const pick = discovery || unused[0] || pool.find(item => item.artist !== artistKey(play.at(-1))) || pool[0];
    play.push(pick.track);
    used.add(pick.artist);
    pool.splice(pool.indexOf(pick), 1);
  }
  return play;
}
