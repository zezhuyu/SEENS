// Only the phone compares saved places. Keep one previous fix in memory for speed.
window.createListening = function(clientId, notify) {
  const labels = {home:'Home',school:'School',office:'Office',road:'On the road',room:'Room',
    stationary:'Stationary',unknown:'Place uncertain',off:'Using saved city'};
  let places = {};
  try { places = JSON.parse(localStorage.getItem('radio.places') || '{}') || {}; } catch {}
  let enabled = localStorage.getItem('radio.follow') === '1';
  let mode = 'auto', last = null, version = 0, request, busy = false;
  let status = enabled ? 'Ready for the next song' : labels.off;
  const state = () => ({enabled,mode,places:Object.keys(places),status,busy});
  const show = message => { status = message; notify(state()); };
  const distance = (a,b) => 111195*Math.hypot(a.lat-b.lat,(a.lon-b.lon)*Math.cos(a.lat*Math.PI/180));
  function infer(point) {
    const elapsed = last ? (point.time-last.time)/1000 : 0;
    if (point.accuracy > 500) return 'unknown';
    if (point.speed >= 5 && point.accuracy <= 100) return 'road';
    const nearby = Object.keys(places).filter(k=>point.accuracy<=100 && distance(point,places[k])<=150);
    if (nearby.length) return nearby.length === 1 ? nearby[0] : 'unknown';
    if (elapsed >= 10 && elapsed < 900 && last.accuracy <= 500) {
      const traveled = distance(point,last);
      if ((traveled-point.accuracy-last.accuracy)/elapsed >= 5) return 'road';
      if (traveled < 80 && Math.max(point.accuracy,last.accuracy)<=100) return 'stationary';
    }
    return 'unknown';
  }
  async function publish(place,point,token,message) {
    const body = {clientId,place};
    if (point) {
      body.lat = Math.round(point.lat*20)/20;
      body.lon = Math.round(point.lon*20)/20;
    }
    request = new AbortController();
    try {
      const res = await fetch('/api/settings/listening',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(body),signal:request.signal});
      if (token !== version) return;
      if (!res.ok) throw Error();
      show(message || labels[place]+' · '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}));
      window.dispatchEvent(new Event('seens-location'));
    } catch { if (token === version) show('DJ update failed. Check your connection.'); }
  }
  async function refresh(action = '',label = '') {
    if (!action && (busy || (!enabled && mode === 'auto') || document.hidden)) return;
    const token = ++version;
    request?.abort();
    busy = false;
    if (action === 'stop') {
      last = null;
      mode = 'auto';
      if (enabled) return publish('off',null,token,'Ready for the next song');
      return publish('off',null,token,labels.off);
    }
    if (action === 'toggle') {
      enabled = !enabled;
      localStorage.setItem('radio.follow',enabled?'1':'0');
      if (!enabled) last = null;
    }
    if (action === 'mode') mode = label;
    if (action === 'forget') {
      delete places[label];
      localStorage.setItem('radio.places',JSON.stringify(places));
    }
    if (!enabled) return publish(mode==='auto'?'off':mode,null,token,'');
    busy = true;
    show('Checking your location…');
    let point;
    try {
      const fix = await new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(resolve,reject,
        {enableHighAccuracy:true,maximumAge:0,timeout:10000}));
      if (token !== version) return;
      const {latitude:lat,longitude:lon,accuracy,speed} = fix.coords;
      point = {lat,lon,accuracy,speed,time:fix.timestamp};
    } catch (err) {
      if (token !== version) return;
      busy = false;
      const denied = err.code === 1 || !navigator.geolocation;
      if (denied) { enabled = false; last = null; localStorage.removeItem('radio.follow'); }
      return publish(mode==='auto'?'off':mode,null,token,denied ?
        'Location unavailable. Allow access in Settings or select a place manually.' : 'Location timed out. Using your saved city.');
    }
    busy = false;
    let message;
    if (action === 'save') {
      if (point.accuracy > 100) message = 'Too imprecise to save. Try again with Precise Location.';
      else {
        places[label] = {lat:point.lat,lon:point.lon};
        localStorage.setItem('radio.places',JSON.stringify(places));
        mode = 'auto';
      }
    }
    const place = mode === 'auto' ? infer(point) : mode;
    last = point;
    await publish(place,point,token,message);
  }
  return {state,refresh};
};
