import { canonicalSongId } from './recording-identity.js';

export function buildDecision({ trigger, selection, poolResult, cacheStatus, resolved = [], failed = [] }) {
  const chosen = new Map(selection.selected.map(t => [canonicalSongId(t), t]));
  const actual = new Map(resolved.map(t => [t.selection_key ?? canonicalSongId(t), t]));
  const items = new Map();
  for (const track of [...selection.dropped, ...selection.selected, ...failed]) {
    const key = canonicalSongId(track);
    if (!key) continue;
    const recording = actual.get(key);
    items.set(key, {
      song_key: key, source: track.source ?? 'dj', score: track.score ?? null,
      adjustments_json: JSON.stringify({ reason: chosen.get(key)?.reason, ...track.adjustments }),
      breakdown_json: JSON.stringify(track.breakdown ?? {}),
      selected: recording || (chosen.has(key) && !track.exclusion_reason) ? 1 : 0,
      exclusion_reason: recording ? null : track.exclusion_reason ?? null,
      resolved_video_id: recording?.videoId ?? null,
      resolved_title: recording?.resolvedTitle ?? recording?.title ?? null,
    });
  }
  for (const [key, recording] of actual) {
    const item = items.get(key);
    if (item) {
      item.selected = 1;
      item.exclusion_reason = null;
      item.adjustments_json = JSON.stringify({ ...JSON.parse(item.adjustments_json), reason: recording.selection_reason ?? chosen.get(key)?.reason });
    }
  }
  const ordered = [...actual.keys(), ...chosen.keys(), ...items.keys()];
  return { trigger, profile_version: poolResult?.profile_version ?? null,
    scorer_version: poolResult?.scorer_version ?? null, pool_size: poolResult?.songs?.length ?? 0,
    fallback_reason: selection.fallback_reason ?? null, cache_status: cacheStatus ?? 'bypass',
    items: [...new Set(ordered)].filter(key => items.has(key)).map((key,i) => ({ ...items.get(key), rank: i + 1 })) };
}
