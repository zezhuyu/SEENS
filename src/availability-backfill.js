import { choosePlaylist, resolveSelection } from './playlist-selector.js';

export async function backfillFromPool({ poolResult, inputs, unavailable, resolve }) {
  if (!poolResult?.songs?.length) return { resolved: [], failed: [] };
  const options = { ...inputs, exclusions: [...inputs.exclusions, ...unavailable, ...(poolResult.excluded_keys ?? [])],
    pool: poolResult.songs, desired: 1, discoveryFraction: 0 };
  const selection = choosePlaylist({ ...options, poolResult, nominations: [], play: [], automatic: true });
  return { selection, ...await resolveSelection(selection, resolve, options) };
}
