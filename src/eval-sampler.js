import { canonicalSongId } from './recording-identity.js';

// Group common alternate recording qualifiers while retaining the actual recording key.
export function songGroup(song) {
  const title = typeof song?.title === 'string' ? song.title.replace(/\s*(?:\([^)]*(?:live|remaster|acoustic|version|edit|mix|demo)[^)]*\)|\[[^\]]*(?:live|remaster|acoustic|version|edit|mix|demo)[^\]]*\]|\s[-–—]\s.*(?:live|remaster|acoustic|version|edit|mix|demo).*)\s*$/i, '') : null;
  return canonicalSongId({...song, title}) ?? canonicalSongId(song);
}

export function sampleEvaluation(pool, {seed = 1, perArm = 12, heard = [], excluded = [], excludedGroups = []} = {}) {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const forbidden = new Set([...excluded, ...(pool.excluded_keys ?? [])]);
  const familiar = new Set(heard);
  const seen = new Set(excludedGroups);
  const ranked = [];
  for (const [index, song] of pool.songs.entries()) {
    const key = canonicalSongId(song);
    if (!key || song.id !== key || forbidden.has(key) ||
        song.quarantined || song.unplayable || song.availability === 'unresolved' ||
        !Number.isFinite(song.score)) continue;
    const group = songGroup(song);
    if (seen.has(group)) continue;
    seen.add(group);
    ranked.push({song_key:key, title:song.title, artist:song.artist, rank:index+1,
      score:song.score, source:song.source ?? 'unknown',
      familiarity:familiar.has(key) ? 'familiar' : 'unheard', decision_id:null,
      availability:'pending', video_id:null, group, tie:random()});
  }
  // Stratify rank bands by familiarity so familiar songs cannot be crowded out
  // by discovery candidates. Allocate equally where each stratum has enough songs.
  const strata = ['familiar','unheard'].map(f => ranked.filter(t => t.familiarity===f));
  const capacities = strata.map(rows=>rows.length ? Math.max(1,Math.floor(rows.length/3)) : 0);
  const familiarQuota = Math.min(capacities[0],Math.max(Math.floor(perArm/2),perArm-capacities[1]));
  const quotas = [familiarQuota,Math.min(capacities[1],perArm-familiarQuota)];
  const arms = ['top','mid','control'];
  const items = [];
  for (const [stratum, rows] of strata.entries()) {
    const third = Math.floor(rows.length/3);
    if (!rows.length) continue;
    const bands = third ? [rows.slice(0,third),rows.slice(third,rows.length-third),rows.slice(rows.length-third)]
      : [rows.slice(0,1),[],rows.slice(1)];
    const top = [];
    for (const [i,candidates] of bands.entries()) {
      const selected = [];
      while (selected.length < quotas[stratum] && candidates.length) {
        const desired = i ? top[selected.length] : null;
        const cost = t => (desired ? 2*(t.source!==desired.source) : 0)
          + selected.filter(s=>s.artist.toLowerCase()===t.artist.toLowerCase()).length*3;
        candidates.sort((a,b)=>cost(a)-cost(b) || (i===2 ? a.tie-b.tie : a.rank-b.rank));
        const {group,tie,...item} = candidates.shift();
        selected.push({...item,arm:arms[i],item_id:items.length+selected.length+1});
      }
      if (i===0) top.push(...selected);
      items.push(...selected);
    }
  }
  const remaining = items.filter(t=>t.arm==='control');
  const pairs = [];
  const tops = ['familiar','unheard'].map(f=>items.filter(t=>t.arm==='top'&&t.familiarity===f));
  const orderedTops = Array.from({length:perArm},(_,i)=>tops.map(group=>group[i])).flat().filter(Boolean);
  for (const top of orderedTops) {
    if (pairs.length===10) break;
    const matches = remaining.filter(t=>t.familiarity===top.familiarity);
    const control = matches.find(t=>t.source===top.source) ?? matches[0];
    if (!control) continue;
    remaining.splice(remaining.indexOf(control),1);
    pairs.push({item_id:top.item_id,comparison_item_id:control.item_id});
  }
  // Randomize presentation order without changing rank or comparison identity.
  const shuffled=items.map(item=>({item,tie:random()})).sort((a,b)=>a.tie-b.tie);
  const ids=new Map(shuffled.map(({item},i)=>[item.item_id,i+1]));
  return {items:shuffled.map(({item})=>({...item,item_id:ids.get(item.item_id)})),
    pairs:pairs.map(p=>({item_id:ids.get(p.item_id),comparison_item_id:ids.get(p.comparison_item_id)})),
    pool_keys:ranked.map(t=>t.song_key)};
}
