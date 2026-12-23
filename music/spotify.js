import { getAccessToken } from '../auth/spotify-auth.js';

const BASE = 'https://api.spotify.com/v1';

async function spotifyFetch(path) {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}${path}`, {
    signal: AbortSignal.timeout(12_000),
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Spotify API ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function paginate(path, limit = 50, maxItems = Infinity) {
  const items = [];
  let url = `${path}${path.includes('?') ? '&' : '?'}limit=${limit}&offset=0`;
  while (url) {
    const data = await spotifyFetch(url.replace(BASE, ''));
    const page = data.items ?? data.tracks?.items ?? [];
    items.push(...page);
    if (items.length >= maxItems) break;
    url = data.next ? data.next.replace(BASE, '') : null;
  }
  return items.slice(0, maxItems);
}

export async function syncRecentlyPlayed() {
  const data = await spotifyFetch('/me/player/recently-played?limit=50');
  return (data.items ?? []).map(({ track }) => normalizeTrack(track, 'spotify'));
}

export async function syncTopTracks(range = 'medium_term') {
  const data = await spotifyFetch('/me/top/tracks?limit=50&time_range=' + range);
  return (data.items ?? []).map(t => normalizeTrack(t, 'spotify'));
}

let charts = [];
let refresh;
let nextRefresh = 0;

// Share Spotify rankings between refills. Slow or unavailable Spotify calls
// leave the local synchronized library available immediately.
export async function getSpotifyCharts() {
  if (Date.now() >= nextRefresh && !refresh) {
    refresh = Promise.allSettled(['short_term', 'medium_term', 'long_term'].map(syncTopTracks))
      .then(results => {
        const available = results.filter(r => r.status === 'fulfilled' && r.value.length).map(r => r.value);
        if (available.length) charts = available;
        nextRefresh = Date.now() + (available.length ? 3600_000 : 300_000);
      }).finally(() => { refresh = null; });
  }
  if (!charts.length && refresh) {
    await Promise.race([refresh, new Promise(resolve => setTimeout(resolve, 1500).unref())]);
  }
  return charts;
}

export async function syncTopArtists() {
  const data = await spotifyFetch('/me/top/artists?limit=50&time_range=medium_term');
  return (data.items ?? []).map(a => ({
    id: a.id,
    name: a.name,
    genres: a.genres,
    popularity: a.popularity,
  }));
}

export async function syncLikedSongs(limit = 200) {
  const items = await paginate('/me/tracks', 50, limit);
  return items.map(i => normalizeTrack(i.track, 'spotify')).filter(Boolean);
}

export async function syncPlaylists() {
  const playlists = await paginate('/me/playlists');
  const tracks = [];
  for (const pl of playlists.slice(0, 20)) { // limit to 20 playlists
    try {
      const items = await paginate(`/playlists/${pl.id}/tracks`);
      tracks.push(...items.map(i => i.track).filter(Boolean).map(t => normalizeTrack(t, 'spotify')));
    } catch { /* skip inaccessible playlists */ }
  }
  return tracks;
}

// Search works even when artist top-tracks access is unavailable.
export async function searchArtistTracks(artist) {
  const query = encodeURIComponent('artist:"' + artist.name + '"');
  const data = await spotifyFetch('/search?type=track&limit=10&q=' + query);
  return (data.tracks?.items ?? []).filter(t => t?.artists?.some(a => a.id === artist.id))
    .map(t => normalizeTrack(t, 'spotify'));
}

export async function getArtistTopTracks(artistId) {
  const data = await spotifyFetch(`/artists/${artistId}/top-tracks?market=from_token`);
  return (data.tracks ?? []).map(t => normalizeTrack(t, 'spotify'));
}

// Fetch artists similar to a given one — used to broaden discovery to new artists.
export async function getRelatedArtists(artistId) {
  const data = await spotifyFetch(`/artists/${artistId}/related-artists`);
  return (data.artists ?? []).slice(0, 5).map(a => ({
    id: a.id, name: a.name, genres: a.genres ?? [],
  }));
}

function normalizeTrack(t, source) {
  if (!t) return null;
  return {
    id: t.id,
    title: t.name,
    artist: t.artists?.map(a => a.name).join(', ') ?? '',
    artworkUrl: t.album?.images?.[0]?.url ?? null,
    album: t.album?.name ?? '',
    uri: t.uri,
    durationMs: t.duration_ms ?? null,
    source,
    previewUrl: t.preview_url ?? null,
  };
}
