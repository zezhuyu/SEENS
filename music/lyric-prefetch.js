// Align the upcoming songs while the current one plays, so the switch already has
// word-by-word lyrics. Never competes with a lookup the listener is waiting on.
const WORKING = ['searching', 'aligning'];

/**
 * @param {Function & {busy:()=>number}} lookup lyric lookup from createLyricLookup
 * @param {()=>Array<Record<string,any>>} upcoming next queue rows, soonest first
 * @param {(id:string)=>boolean} [draft] start a local transcription when the song has no usable lyrics; true when it began work
 * @returns {number} 1 when a background alignment was started or is running
 */
export function prefetchUpcomingLyrics(lookup, upcoming, draft = null) {
  if (lookup.busy() > 0) return 0;
  for (const row of upcoming()) {
    const id = row.video_id;
    const title = row.resolved_title ?? row.title;
    const artist = row.resolved_artist ?? row.artist ?? '';
    if (!/^[\w-]{11}$/.test(id ?? '') || !title) continue;
    // Same arguments the player sends, so the listener's lookup hits this cache.
    const data = lookup(id, title, artist, (row.duration_ms ?? 0) / 1000);
    if (WORKING.includes(data.status)) return 1; // one model job at a time
    const unusable = ['missing', 'error'].includes(data.status) || (data.status === 'plain' && data.alignFailed);
    if (unusable && draft?.(id)) return 1;
  }
  return 0;
}
