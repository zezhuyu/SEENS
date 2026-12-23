import { canonicalSongId } from './recording-identity.js';

const keyOf = track => track?.selection_key ?? canonicalSongId(track);
const artistOf = track => track.artist?.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const keys = values => new Set(values.map(value => typeof value === 'string' ? value : keyOf(value)));
const scoreOf = track => Number.isFinite(track.score) ? track.score - (track.recency_penalty ?? 0) : -Infinity;

export function selectPlaylist({ pool = [], nominations = [], recent = [], exclusions = [],
  heard = recent, artistCounts = {}, repeatPenalties = {}, desired = 8, discoveryFraction = 0.2, announced = null,
  recentLimit = Infinity } = {}) {
  const blocked = keys(exclusions);
  const recentKeys = keys(recent.slice(0, recentLimit));
  const heardKeys = keys(heard);
  const candidates = new Map();
  const dropped = [];
  // Retain nomination metadata (URI, etc.) while attaching authoritative scores.
  // DJ and Spotify nominations keep their own order; they compete for the discovery slots below.
  nominations.forEach((track, index) => {
    const key = keyOf(track);
    if (key) candidates.set(key, { ...track, score: null, source: 'dj', selection_order: index, unheard: !heardKeys.has(key) });
  });
  for (const track of pool) {
    const key = keyOf(track);
    if (key) candidates.set(key, { ...candidates.get(key), ...track, id: key });
  }
  // Songs from earlier sessions may return, demoted by how they were received (skip > complete).
  for (const [key, track] of candidates) {
    const penalty = repeatPenalties[key] ?? 0;
    if (penalty) candidates.set(key, { ...track, recency_penalty: (track.recency_penalty ?? 0) + penalty });
  }
  const ranked = [...candidates.values()].sort((a,b) =>
    (scoreOf(b) - scoreOf(a) || 0) || ((a.selection_order ?? 1e9) - (b.selection_order ?? 1e9) || 0) || (keyOf(a) < keyOf(b) ? -1 : 1));
  const eligible = ranked.filter(track => {
    const key = keyOf(track);
    const reason = blocked.has(key) ? 'excluded' : recentKeys.has(key) ? 'same_session' : null;
    if (reason) dropped.push({ ...track, exclusion_reason: reason });
    return !reason;
  });
  const selected = [];
  const used = new Set();
  // Discovery means outside the known library: DJ/Spotify nominations, unscored retrievals and
  // suggestions. A saved song merely not yet played in Seens is familiar, not discovery.
  const discovery = track => ['dj', 'explore', 'suggested'].includes(track.source);
  const fraction = Number.isFinite(discoveryFraction) ? discoveryFraction : 0.2;
  const quota = Math.min(desired, Math.round(desired * Math.max(0, Math.min(1, fraction))));
  const canPick = track => {
    const artist = artistOf(track);
    const count = selected.slice(-9).filter(t => artistOf(t) === artist).length;
    return !used.has(keyOf(track)) && count + (selected.length < 10 ? (artistCounts[artist] ?? 0) : 0) < 2;
  };
  function pick(track, reason) {
    used.add(keyOf(track));
    selected.push({ ...track, song_key: keyOf(track), reason,
      adjustments: { recency_penalty: track.recency_penalty ?? 0, discovery: discovery(track), announced: reason === 'dj_announced' } });
  }
  const first = eligible.find(t => keyOf(t) === keyOf(announced));
  if (desired > 0 && first && canPick(first)) pick(first, 'dj_announced');
  while (selected.length < desired) {
    // Interleave discovery through the playlist instead of saving it for the last slots.
    const picked = selected.filter(discovery).length;
    const needDiscovery = picked < quota && picked < Math.ceil((selected.length + 1) * quota / desired);
    const item = (needDiscovery ? eligible.find(t => discovery(t) && canPick(t)) : null)
      ?? eligible.find(canPick);
    if (!item) break;
    pick(item, needDiscovery && discovery(item) ? 'discovery' : 'preference');
  }
  for (const track of eligible) {
    if (!used.has(keyOf(track))) dropped.push({ ...track, exclusion_reason: canPick(track) ? 'capacity' : 'artist_limit' });
  }
  return { selected, dropped };
}

export function choosePlaylist({ poolResult, nominations, play, automatic, unavailableReason,
  ...options }) {
  if (!automatic) return { selected: play.map(track => ({ ...track, reason: 'direct', source: 'dj' })),
    dropped: [], fallback_reason: unavailableReason ?? 'direct_request' };
  if (!poolResult?.songs?.length) {
    // Preserve DJ order on unavailable/empty pools while still honoring exclusions.
    const fallback = selectPlaylist({ ...options, nominations: play, pool: play.map((track, i) =>
      ({ ...track, selection_order: i, score: null, source: 'dj' })), announced: options.announced ?? play[0], discoveryFraction: 0 });
    // The DJ order is useful independently of the preference scorer.
    const order = new Map(play.map((track, i) => [keyOf(track), i]));
    fallback.selected.sort((a,b) => Number(b.reason === 'dj_announced') - Number(a.reason === 'dj_announced') ||
      order.get(keyOf(a)) - order.get(keyOf(b)));
    return { ...fallback, fallback_reason: unavailableReason ?? 'empty_pool' };
  }
  const result = selectPlaylist({ ...options, pool: poolResult.songs, nominations });
  return { ...result, fallback_reason: result.selected.length ? null : 'no_eligible_pool' };
}

// A request that names a language, genre or "more of" something is a direct request: the DJ's
// picks must reach the queue, not be replaced by the preference pool.
const CONSTRAINED = /chinese|mandarin|cantonese|japanese|korean|spanish|french|german|italian|portuguese|latin|k-?pop|j-?pop|c-?pop|jazz|classical|rock|hip.?hop|rap|metal|country|folk|blues|r&b|edm|techno|piano|acoustic|instrumental|lofi|lo-fi|more\b|only\b|中文|华语|華語|国语|國語|粤语|粵語|日语|日本|韩语|韓語|英文|歌曲|纯音乐|爵士|摇滚|民谣|古典/i;

export function isAutomaticPlaylist({ triggerType, isTuneInRequest, usedCachedSession, isSimilarRequest, playIntent, play, userText = '' }) {
  if (isSimilarRequest) return false;
  if (isTuneInRequest || usedCachedSession || triggerType !== 'user-chat') return true;
  const text = userText.toLowerCase();
  const named = play?.some(track => track.title?.length >= 3 && text.includes(track.title.toLowerCase()));
  if (named && /play|queue|add|listen|播放|听|聽/i.test(text)) return false;
  if (CONSTRAINED.test(text)) return false;
  const explicitRecommendation = /recommend|suggest|discover|surprise|推薦|推荐/i.test(text);
  if (playIntent === 'now' && (play?.length ?? 0) <= 2 && !explicitRecommendation) return false;
  const recommends = explicitRecommendation || /playlist|mix|radio|歌單|歌单/i.test(text);
  if (recommends) return true;
  return (play?.length ?? 0) > 2 && playIntent === 'end';
}

export async function resolveSelection(selection, resolve, options = {}) {
  const resolved = [];
  const failed = [];
  const unavailable = [];
  const attempted = new Set();
  const target = selection.selected.length;
  const blocked = keys([...(options.exclusions ?? []), ...(options.recent ?? []).slice(0, 30)]);
  const resolvedKeys = new Set();
  const videoIds = new Set();
  async function attempt(track) {
    attempted.add(keyOf(track));
    let result;
    try {
      [result] = await resolve([{ ...track,
        source: ['spotify','youtube','any'].includes(track.source) ? track.source : 'any',
        id: undefined }]);
    } catch { /* unavailable */ }
    return { track, result };
  }
  function accept({ track, result }) {
    const actualKey = canonicalSongId({ title: result?.resolvedTitle ?? result?.title,
      artist: result?.resolvedArtist ?? result?.artist });
    let reason = null;
    if (!(result?.videoId || result?.streamUrl || result?.previewUrl)) reason = 'unavailable';
    else if (!actualKey || blocked.has(actualKey)) reason = 'resolved_excluded';
    else if (resolvedKeys.has(actualKey) || (result.videoId && videoIds.has(result.videoId))) reason = 'resolved_duplicate';
    if (reason) {
      failed.push({ ...track, exclusion_reason: reason });
      unavailable.push(keyOf(track));
      return null;
    }
    resolvedKeys.add(actualKey);
    if (result.videoId) videoIds.add(result.videoId);
    return { ...result, selection_key: keyOf(track), selection_reason: track.reason, selection_source: track.source };

  }
  // Resolve independently so a failed nomination cannot shift another recording's identity.
  resolved.push(...(await Promise.all(selection.selected.map(attempt))).map(accept).filter(Boolean));
  while (resolved.length < target && attempted.size < target + 10) {
    const counts = { ...(options.artistCounts ?? {}) };
    for (const track of resolved.slice(-9)) {
      const artist = artistOf(track);
      counts[artist] = (counts[artist] ?? 0) + 1;
    }
    const replacement = selectPlaylist({ ...options, desired: 1, discoveryFraction: 0,
      exclusions: [...(options.exclusions ?? []), ...attempted],
      artistCounts: counts }).selected[0];
    if (!replacement) break;
    const result = accept(await attempt({ ...replacement, reason: 'availability_backfill' }));
    if (result) resolved.push(result);
  }
  return { resolved, failed, unavailable };
}
