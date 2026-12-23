// Keep unplayable songs out of the playlist: test that each upcoming song's audio can be
// fetched, repair it with another recording when possible, and drop it after repeated failure.
const FAILURES_BEFORE_REMOVAL = 2;

/**
 * @param {{
 *   rows: Array<Record<string,any>>,                   upcoming queue rows, soonest first
 *   verify: (row:Record<string,any>)=>Promise<boolean>, true when the audio can be fetched
 *   remove: (row:Record<string,any>)=>void|boolean|Promise<void|boolean>,
 *   state: {ok:Set<string>, failed:Map<string,number>},
 *   limit?: number,
 * }} args
 * @returns {Promise<{checked:number, removed:number}>}
 */
export async function checkUpcoming({ rows, verify, remove, state, limit = 1 }) {
  let checked = 0, removed = 0;
  for (const row of rows) {
    const key = `${row.id}:${row.video_id ?? ''}`;
    if (state.ok.has(key)) continue;
    if (checked >= limit) break;   // one download at a time
    checked++;
    let playable = false;
    try { playable = await verify(row); } catch { playable = false; }
    if (playable) {
      if (state.ok.size >= 500) state.ok.clear();
      state.ok.add(key);
      state.failed.delete(row.id);
      continue;
    }
    const failures = (state.failed.get(row.id) ?? 0) + 1;
    state.failed.set(row.id, failures);
    if (failures >= FAILURES_BEFORE_REMOVAL) { const didRemove = await remove(row); state.failed.delete(row.id); if (didRemove !== false) removed++; }
  }
  return { checked, removed };
}
