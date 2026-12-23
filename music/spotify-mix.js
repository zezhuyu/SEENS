import { freshTracks, sessionMix, songKey } from '../src/session-mix.js';

function interleave(lists) {
  const count = Math.max(0, ...lists.map(list => list.length));
  return Array.from({ length: count }, (_, i) => lists.map(list => list[i]).filter(Boolean)).flat();
}

// Spotify supplies the ranked candidates. The local ranker can promote a
// familiar match a few places, without replacing the catalog with its own list.
export function spotifyMix({ charts, library, discoveries, reference }, mix, limit = 8) {
  const spotify = list => list.filter(t => t?.source === 'spotify' && t.artist && t.title);
  const saved = spotify(library);
  const ranked = freshTracks(interleave(charts.map(spotify)), mix.blocked);
  const catalog = freshTracks(spotify(discoveries), [...mix.blocked, ...saved, ...ranked]);
  const preferred = new Map(reference.map((track,i)=>[songKey(track),i]));
  const fit = track => {
    const rank = preferred.get(songKey(track));
    const energy = mix.profile?.energy;
    const boost = rank == null ? 0 : 5 + (rank < 8 ? 3 : 0);
    if (energy == null) return boost;
    // Most catalog entries lack audio features. Use only explicit recording
    // labels for a small nudge, leaving the contextual ranker in charge.
    const version = track.title + ' ' + (track.album || '');
    const level = Number.isFinite(track.energy) ? track.energy :
      /acoustic|unplugged|piano|lullaby|lo-fi|纯音乐|钢琴|不插电/i.test(version) ? .25 :
      /dance mix|club mix|workout|remix|舞曲/i.test(version) ? .8 : null;
    return boost + (level == null ? 0 : (energy-.5)*(level-.5)*32);
  };
  const candidates = freshTracks([
    ...interleave([ranked.filter((_, i) => i % 2 === 0), ranked.filter((_, i) => i % 2), catalog]),
    ...freshTracks(saved, mix.blocked),
  ]);
  const ordered = candidates.map((track, i) => ({
    track, rank: i - fit(track),
  })).sort((a, b) => a.rank - b.rank).map(({ track }) => track);
  return sessionMix(ordered, limit, { seed: mix.seed, recent: mix.recent })
    .map(track => ({ ...track, previewUrl: null }));
}
