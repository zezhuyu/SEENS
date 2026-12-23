export function wilson(successes, n) {
  if (!n) return null;
  const z = 1.959963984540054, p = successes/n, d = 1+z*z/n;
  const center = (p+z*z/(2*n))/d;
  const radius = z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n))/d;
  return [Math.max(0,center-radius),Math.min(1,center+radius)];
}
function rate(count,n) {
  return {count,n,rate:n ? count/n : null,interval:wilson(count,n)};
}
function summarize(items, judgments) {
  const ids = new Set(items.map(i=>i.item_id));
  const rows = judgments.filter(j=>!j.comparison_item_id && ids.has(j.item_id));
  const definitive = rows.filter(j=>j.judgment!=='unsure');
  const n = definitive.length;
  return {sampled:items.length, judged:rows.length, unsure:rows.length-n, n, insufficient:n<12,
    ...Object.fromEntries(['like','dislike','neutral'].map(k=>[k,rate(definitive.filter(j=>j.judgment===k).length,n)]))};
}
export function evaluationReport(session, deliveries = []) {
  const {items, judgments, pool_keys} = session;
  const arms = Object.fromEntries(['top','mid','control'].map(arm=>[arm,summarize(items.filter(i=>i.arm===arm),judgments)]));
  const groups = Object.fromEntries(['familiar','unheard'].map(f=>[f,Object.fromEntries(
    ['top','mid','control'].map(a=>[a,summarize(items.filter(i=>i.arm===a&&i.familiarity===f),judgments)]))]));
  const byId = new Map(items.map(i=>[i.item_id,i]));
  const pairs = judgments.filter(j=>j.comparison_item_id);
  const wins = pairs.filter(j=>byId.get(j.item_id).rank<byId.get(j.comparison_item_id).rank).length;
  const liked = judgments.filter(j=>!j.comparison_item_id&&j.judgment==='like');
  const attempted = items.filter(i=>i.availability!=='pending');
  const seen = new Set();
  let repeated = 0, withinPlaylist = 0;
  const playlistSongs = new Map();
  for (const d of deliveries) {
    if (seen.has(d.song_key)) repeated++;
    seen.add(d.song_key);
    const playlist = playlistSongs.get(d.decision_id) ?? new Set();
    if (playlist.has(d.song_key)) withinPlaylist++;
    playlist.add(d.song_key);
    playlistSongs.set(d.decision_id,playlist);
  }
  return {label:'baseline, not a claimed improvement', session_id:session.id, profile_version:session.profile_version,
    scorer_version:session.scorer_version, notes:session.notes, arms, familiarity:groups,
    top_control_difference:arms.top.n&&arms.control.n ? arms.top.like.rate-arms.control.like.rate : null,
    pairwise:{...rate(wins,pairs.length),insufficient:pairs.length<10,
      familiarity:Object.fromEntries(['familiar','unheard'].map(f=>{
        const group=pairs.filter(j=>byId.get(j.item_id).familiarity===f);
        return [f,{...rate(group.filter(j=>byId.get(j.item_id).rank<byId.get(j.comparison_item_id).rank).length,group.length),insufficient:group.length<10}];
      }))},
    source_distribution:Object.fromEntries(['top','mid','control'].map(arm=>[arm,
      items.filter(i=>i.arm===arm).reduce((counts,i)=>({...counts,[i.source]:(counts[i.source]??0)+1}),{})])),
    candidate_coverage:{...rate(liked.filter(j=>pool_keys.includes(byId.get(j.item_id).song_key)).length,liked.length),scope:'conditional on sampled pool'},
    playback_availability:{...rate(attempted.filter(i=>i.availability==='unresolved').length,attempted.length),pending:items.length-attempted.length},
    repetition:{...rate(repeated,deliveries.length),unique:seen.size,playlists:playlistSongs.size,within_playlist:rate(withinPlaylist,deliveries.length),scope:'resolved selected decision items (playlist delivery)'}};
}
