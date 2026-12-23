const $ = id => document.getElementById(id);
const audio = $('audio');
let session, current, pair, playingItem, busy = false, timer;
const skipped = new Set();
const request = async (path, body) => {
  const res = await fetch(path, body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};
function stop() {
  clearTimeout(timer); timer=undefined; playingItem=null; audio.pause(); audio.removeAttribute('src'); audio.load(); audio.hidden = true;
}
audio.addEventListener('playing',()=>{if(!timer) timer=setTimeout(stop,30000);});
audio.addEventListener('timeupdate',()=>{if(audio.currentTime>=30) stop();});
audio.addEventListener('error',()=>{
  if(!playingItem || !audio.error) return;
  const item=playingItem;
  if(current?.item_id===item.item_id) for(const b of [...$('ratings').children].slice(0,4)) b.disabled=true;
  $('status').textContent='Preview could not play. Try again or mark unavailable.';
  if (!$('preview').querySelector('[data-unavailable]')) {
    const failure=button('preview','Mark preview unavailable',()=>run(async()=>{
      await request('/api/eval/unavailable',{session_id:session.id,item_id:item.item_id});await refresh();
    }));
    failure.dataset.unavailable='true';
  }
});
function button(container,label,fn,disabled=false) {
  const b=document.createElement('button'); b.textContent=label; b.disabled=disabled;
  b.addEventListener('click',fn); $(container).append(b); return b;
}
const run = async fn => {
  if(busy) return;
  busy=true; $('status').textContent='Working…';
  try {await fn(); $('status').textContent='';}
  catch(err){$('status').textContent=err.message;}
  finally {busy=false;}
};
async function refresh() {session=await request('/api/eval/sessions/'+session.id);render();}
function render() {
  stop(); $('card').hidden=false; $('report').disabled=false;
  const singles=session.judgments.filter(j=>!j.comparison_item_id);
  const done=new Set(singles.map(j=>j.item_id));
  current=session.items.find(i=>!done.has(i.item_id)&&i.availability!=='unresolved'&&!skipped.has(i.item_id));
  pair=null;
  const pairDone=p=>session.judgments.some(j=>(j.item_id===p.item_id&&j.comparison_item_id===p.comparison_item_id)||(j.item_id===p.comparison_item_id&&j.comparison_item_id===p.item_id));
  const byId=id=>session.items.find(i=>i.item_id===id);
  const pairs=session.pairs.filter(p=>[p.item_id,p.comparison_item_id].every(id=>byId(id).availability==='available'));
  const eligible=pairs.filter(p=>!pairDone(p)&&!skipped.has('pair'+p.item_id));
  $('progress').max=session.items.length+session.pairs.length||1;
  $('progress').value=singles.length+session.items.filter(i=>i.availability==='unresolved').length+session.judgments.filter(j=>j.comparison_item_id).length;
  $('counter').textContent=`${singles.length} / ${session.items.length} songs rated · ${session.judgments.filter(j=>j.comparison_item_id).length} comparisons`;
  $('preview').replaceChildren(); $('ratings').replaceChildren();
  $('results').hidden=true;
  if(current) {
    $('title').textContent=current.title; $('artist').textContent=current.artist;
    button('preview','Play 30 s preview',()=>run(()=>preview(current)));
    for(const [label,judgment] of [['1 Like','like'],['2 Dislike','dislike'],['3 Neutral','neutral'],["4 Don’t know",'unsure']])
      button('ratings',label,()=>run(()=>judge(current.item_id,judgment)),current.availability!=='available');
    button('ratings','Skip for now',()=>{skipped.add(current.item_id);render();});
  } else if(eligible.length) {
    pair=eligible[0];
    const a=byId(pair.item_id),b=byId(pair.comparison_item_id);
    const choices=(pair.item_id+session.seed)%2?[a,b]:[b,a];
    $('title').textContent='Which would you rather hear next?'; $('artist').textContent='';
    choices.forEach((item,i)=>{
      button('preview',`Play ${item.title} · ${item.artist}`,()=>run(()=>preview(item)));
      button('ratings',`${i+1} ${item.title} · ${item.artist}`,()=>run(()=>judge(item.item_id,'like',item===a?b.item_id:a.item_id)));
    });
    button('ratings','Skip comparison',()=>{skipped.add('pair'+pair.item_id);render();});
  } else {
    $('title').textContent='Session complete for now'; $('artist').textContent='View the report or resume skipped items.';
    button('ratings','Resume skipped items',()=>{skipped.clear();render();});
    button('ratings','View report',()=>run(showReport));
  }
}
async function preview(item) {
  stop(); $('preview').querySelector('[data-unavailable]')?.remove();
  const resolved=await request('/api/eval/resolve',{session_id:session.id,item_id:item.item_id});
  if(resolved.availability!=='available') {await refresh();throw new Error('Recording unresolved; excluded from ratings.');}
  item.availability='available'; item.video_id=resolved.videoId;
  if(current) for(const b of $('ratings').querySelectorAll('button')) b.disabled=false;
  playingItem=item; audio.hidden=false; audio.src='/api/stream/'+resolved.videoId+(window.__electron__?.isElectron?'':'?proxy=1');
  await audio.play();
}
async function judge(item_id,judgment,comparison_item_id=0) {
  await request('/api/eval/judgments',{session_id:session.id,item_id,judgment,comparison_item_id});await refresh();
}
function sectionTable(title,arms) {
  const h=document.createElement('h3');h.textContent=title;$('metrics').append(h);
  const table=document.createElement('table');
  const header=table.insertRow();
  for(const s of ['Arm','n','Like (95% CI)','Dislike (95% CI)','Neutral (95% CI)']) {
    const th=document.createElement('th');th.scope='col';th.textContent=s;header.append(th);
  }
  const percent=n=>n===null?'—':Math.round(n*100)+'%';
  for(const [arm,x] of Object.entries(arms)) {
    const row=table.insertRow();
    for(const text of [arm,x.n+(x.insufficient?' · insufficient':''),...['like','dislike','neutral'].map(k=>x[k].interval?`${percent(x[k].rate)} (${x[k].interval.map(percent).join('–')})`:'—')]) row.insertCell().textContent=text;
  }
  $('metrics').append(table);
}
async function showReport() {
  stop(); const r=await request('/api/eval/report?session='+session.id);
  $('results').hidden=false;$('metrics').replaceChildren();
  const label=document.createElement('p');label.textContent=r.label;$('metrics').append(label);
  sectionTable('All songs',r.arms);
  for(const [f,arms] of Object.entries(r.familiarity)) sectionTable(f,arms);
  const summary=document.createElement('table');
  const heading=summary.insertRow();
  for(const label of ['Metric','Result','95% interval']) {
    const th=document.createElement('th');th.scope='col';th.textContent=label;heading.append(th);
  }
  const pct=n=>n===null?'—':(n*100).toFixed(1)+'%';
  const add=(label,x)=>{
    const row=summary.insertRow();
    for(const value of [label,`${pct(x.rate)} (${x.count}/${x.n})${x.insufficient?' · insufficient':''}`,x.interval?x.interval.map(pct).join('–'):'—'])row.insertCell().textContent=value;
  };
  const diff=summary.insertRow();
  for(const value of ['Top minus control like rate',r.top_control_difference===null?'—':(100*r.top_control_difference).toFixed(1)+' pp','—'])diff.insertCell().textContent=value;
  add('Higher-ranked pairwise wins',r.pairwise);
  for(const [f,x] of Object.entries(r.pairwise.familiarity))add('Pairwise wins · '+f,x);
  add('Judged likes in sampled pool',r.candidate_coverage);
  add('Unresolved previews',r.playback_availability);
  add('Repeated playlist selections',r.repetition);
  add('Repeats within a playlist',r.repetition.within_playlist);
  $('metrics').append(summary);
  const details=document.createElement('p');
  details.textContent=`Profile ${r.profile_version} · ${r.scorer_version} · ${r.playback_availability.pending} pending previews. Coverage is conditional on the sampled pool. ${r.notes||''}`;
  $('metrics').append(details);
  const sources=document.createElement('p');
  sources.textContent=Object.entries(r.source_distribution).map(([arm,counts])=>arm+': '+Object.entries(counts).map(([source,count])=>source+' '+count).join(', ')).join(' · ');
  $('metrics').append(sources);
  $('results').scrollIntoView({block:'start'});
}
$('start').onclick=()=>run(async()=>{session=await request('/api/eval/sessions',{});try {localStorage.setItem('seens.eval.session',session.id);} catch { /* session still exists on server */ }skipped.clear();$('results').hidden=true;render();});
$('report').onclick=()=>run(showReport);
$('calibrate').onclick=()=>run(async()=>{
  const groups={positives:[],negatives:[]};
  for(const j of session.judgments.filter(j=>!j.comparison_item_id)) {
    const item=session.items.find(i=>i.item_id===j.item_id);
    if(j.judgment==='like')groups.positives.push({title:item.title,artist:item.artist});
    if(j.judgment==='dislike')groups.negatives.push({title:item.title,artist:item.artist});
  }
  if(!groups.positives.length&&!groups.negatives.length)throw new Error('No likes or dislikes to calibrate.');
  const profile=await request('/api/reranker/calibrate',groups);
  $('profile').textContent=`Profile version ${profile.profile_version} · ${profile.positive_count} positive · ${profile.negative_count} negative recordings`;
});
document.addEventListener('keydown',e=>{
  if(e.repeat||e.altKey||e.ctrlKey||e.metaKey||e.target.matches('input,textarea,audio'))return;
  const b=e.key.toLowerCase()==='p'?$('preview').querySelector('button'):e.key.toLowerCase()==='s'?$('ratings').lastElementChild:$('ratings').children[Number(e.key)-1];
  if(b&&!b.disabled){e.preventDefault();b.click();}
});
try {
  const id=localStorage.getItem('seens.eval.session');
  if(id)run(async()=>{session=await request('/api/eval/sessions/'+id);render();});
} catch { /* storage may be blocked */ }
