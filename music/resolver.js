/**
 * Resolve AI song suggestions → playable track data.
 *
 * Strategy:
 *   1. Spotify search → artwork, canonical title/artist, URI
 *   2. yt-search (no API key) → YouTube videoId for IFrame playback
 */

import { matchUploads, sameCredit } from './recording-match.js';
import { searchUploads } from './alternate-audio.js';
import { getAccessToken } from '../auth/spotify-auth.js';
import { getAuthenticatedClient } from '../auth/youtube-auth.js';
import { google } from 'googleapis';
import ytSearch from 'yt-search';
import { startProgressiveResolution } from '../src/progressive-resolution.js';

const SPOTIFY_BASE = 'https://api.spotify.com/v1';

export async function resolveTracks(tracks) {
  const resolved = await Promise.all(tracks.map(resolveOne));
  // Keep all tracks in order — the player can retry an unresolved selection
  return resolved.filter(Boolean);
}

export async function resolveTracksOrdered(tracks) {
  // Like resolveTracks but preserves positions so firstTrack matches DJ's words
  const resolved = await Promise.all(tracks.map(async (t, i) => {
    const r = await resolveOne(t);
    return r ?? { ...t, source: t.source ?? 'any' }; // fallback: keep original if resolve fails
  }));
  return resolved;
}

export function resolveTracksProgressively(tracks) {
  return startProgressiveResolution(tracks, {
    resolveFirst: track => resolveOne(track, { preferYouTubeApi: true }),
    resolveRemaining: track => resolveOne(track),
  });
}

async function resolveOne(track, { preferYouTubeApi = false } = {}) {
  // Plugin and connector tracks with a direct streamUrl — skip all lookups
  if ((track.source === 'plugin' || track.source?.startsWith('connector:')) && track.streamUrl) return track;

  let meta = { ...track };

  // The foreground track needs only a playable video ID. Spotify artwork and
  // canonical metadata are useful for the rest of the queue but add a serial
  // network round-trip before playback can begin.
  if (track.source === 'spotify' && track.uri?.startsWith('spotify:track:')) {
    // Spotify already chose this recording. Never substitute a search hit or preview.
    meta = { ...track, resolvedTitle: track.title, resolvedArtist: track.artist, previewUrl: null };
  } else if (!preferYouTubeApi) {
    try {
      meta = await resolveSpotifyMeta(track);
    } catch (e) {
      const detail = e.cause?.code ?? e.message;
      console.warn(`[Resolver] Spotify: "${track.title}" — ${detail}`);
    }
  }

  // Step 2: YouTube videoId via yt-search (no API key, no quota)
  try {
    const title  = meta.resolvedTitle  ?? track.title;
    const artist = meta.resolvedArtist ?? track.artist;
    const videoId = preferYouTubeApi && !meta.durationMs
      ? await searchYouTubeApi(title, artist).then(id => id ?? searchYouTube(title, artist, meta.durationMs))
      : await searchYouTube(title, artist, meta.durationMs);
    if (videoId) {
      meta.videoId   = videoId;
      meta.streamUrl = `/api/stream/${videoId}`;
      console.log(`[Resolver] ✓ "${title}" → yt:${videoId}`);
    }
  } catch (e) {
    console.warn(`[Resolver] yt-search: "${track.title}" — ${e.message}`);
  }

  // Step 3: yt-dlp fallback when yt-search finds nothing
  if (!meta.videoId) {
    try {
      const title  = meta.resolvedTitle  ?? track.title;
      const artist = meta.resolvedArtist ?? track.artist;
      const videoId = (await searchUploads({title,artist,durationMs:meta.durationMs}))[0];
      if (videoId) {
        meta.videoId   = videoId;
        meta.streamUrl = `/api/stream/${videoId}`;
        console.log(`[Resolver] ✓ "${title}" → yt-dlp:${videoId}`);
      }
    } catch (e) {
      console.warn(`[Resolver] yt-dlp: "${track.title}" — ${e.message}`);
    }
  }

  return meta;
}

async function searchYouTubeApi(title, artist) {
  try {
    const youtube = google.youtube({ version: 'v3', auth: getAuthenticatedClient() });
    const { data } = await youtube.search.list({
      part: ['snippet'],
      q: `${artist} ${title} official audio`,
      type: ['video'],
      videoCategoryId: '10',
      maxResults: 8,
    });
    const videos = (data.items ?? []).map(item => ({
      videoId: item.id?.videoId,
      title: item.snippet?.title ?? '',
      author: { name: item.snippet?.channelTitle ?? '' },
    })).filter(item => item.videoId);
    const best = (await matchUploads(videos, {title,artist}))[0];
    if (best) console.log(`[Resolver] YouTube API "${title}" by "${artist}" → ${best}`);
    return best;
  } catch (err) {
    console.warn(`[Resolver] YouTube API fast lookup failed for "${artist} — ${title}": ${err.message}`);
    return null;
  }
}

async function resolveSpotifyMeta(track) {
  const token = await getAccessToken();
  // Use Spotify field filters for precise artist+title matching
  const precise = encodeURIComponent(`track:${track.title} artist:${track.artist}`);
  const res = await fetch(`${SPOTIFY_BASE}/search?q=${precise}&type=track&limit=5`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const items = data.tracks?.items ?? [];
  if (!items.length) return track;

  const best = items.find(item => sameCredit(item.name,track.title) &&
    (!track.artist || sameCredit(item.artists[0]?.name,track.artist) ||
      sameCredit(item.artists.map(a=>a.name).join(', '),track.artist)));
  if (!best) return track;

  return {
    ...track,
    id:             best.id,
    durationMs:     best.duration_ms,
    resolvedTitle:  best.name,
    resolvedArtist: best.artists.map(a => a.name).join(', '),
    uri:            best.uri,
    previewUrl:     best.preview_url ?? null,
    artworkUrl:     best.album?.images?.[0]?.url ?? null,
    source:         'spotify',
  };
}

async function searchYouTube(title, artist, durationMs) {
  for (const q of [`${artist} - ${title} (official audio)`, `${artist} ${title}`]) {
    try {
      const result = await ytSearch(q);
      const [best] = await matchUploads(result.videos ?? [], {title,artist,durationMs});
      if (best) return best;
    } catch (err) {
      console.warn(`[Resolver] yt-search query failed ("${q}"):`, err.message);
    }
  }
  return null;
}
