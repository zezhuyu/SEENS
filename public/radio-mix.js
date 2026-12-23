// Shared by the home-screen and desktop players. One music deck changes
// sources at the natural end while the independent DJ deck keeps speaking.
window.createRadioMix = function(music, voice, volume) {
  let context, musicGain, voiceGain, timer, generation = 0;
  let wantPlaying = false;
  let level = .55, speaking = false, outgoing = false, waiting = false;
  const bed = .13;
  const target = () => volume * level * (speaking ? bed : 1);

  function fade(value, seconds, tail = 0) {
    clearInterval(timer);
    const gain = musicGain?.gain;
    if (gain) {
      const now = context.currentTime;
      const start = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(start,now);
      if (seconds) gain.linearRampToValueAtTime(value,now+seconds);
      else gain.setValueAtTime(value,now);
      if (tail) gain.linearRampToValueAtTime(0,now+seconds+tail);
      return;
    }
    const start = music.volume, began = performance.now();
    if (!seconds) { music.volume = value; return; }
    timer = setInterval(()=>{
      const t = (performance.now()-began)/1000;
      if (t < seconds) music.volume = start + (value-start)*t/seconds;
      else if (t < seconds+tail) music.volume = value*(1-(t-seconds)/tail);
      else { music.volume = tail ? 0 : value; clearInterval(timer); }
    },20);
  }
  function apply(seconds) {
    const remaining = (music.duration-music.currentTime)/music.playbackRate;
    const tail = outgoing && remaining > seconds && Number.isFinite(remaining) ? remaining-seconds : 0;
    fade(waiting ? 0 : target(),seconds,tail);
  }
  function setVolume(value) {
    volume = Math.min(1,Math.max(0,value));
    if (voiceGain) voiceGain.gain.value = volume;
    else voice.volume = volume;
    apply(0.04);
  }
  function keepAlive() {
    // iOS suspends Web Audio when the app goes to the home screen unless the
    // page declares itself a media-playback session; resume if it was cut anyway.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    if (!context || context.keepAliveBound) return;
    context.keepAliveBound = true;
    const revive = () => {
      if (context.state !== 'running') context.resume().catch(()=>{});
      if (wantPlaying && music.paused && !music.ended && music.src) music.play().catch(()=>{});
    };
    context.addEventListener('statechange',revive);
    document.addEventListener('visibilitychange',revive);
    window.addEventListener('pageshow',revive);
  }
  function unlock() {
    // iPhone media elements can ignore volume writes. Use Web Audio gain
    // controls for both sources, created within the Tune In gesture.
    if (!context && (/iPhone|iPod|iPad/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))) {
      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        context = new Audio();
        const route = element => {
          const node = context.createGain();
          node.connect(context.destination);
          context.createMediaElementSource(element).connect(node);
          element.volume = 1;
          return node;
        };
        musicGain = route(music);
        voiceGain = route(voice);
      } catch { /* Native element volume remains available on other browsers. */ }
    }
    context?.resume().catch(()=>{});
    keepAlive();
    setVolume(volume);
  }
  function play() {
    context?.resume().catch(()=>{});
    if (!waiting) return;
    waiting = false;
    apply(speaking ? 1.4 : .65);
  }
  music.addEventListener('playing',()=>{ wantPlaying = true; play(); });
  music.addEventListener('pause',()=>{ if (document.visibilityState === 'visible') wantPlaying = false; });
  function track(id) {
    const token = ++generation;
    outgoing = false;
    waiting = true;
    level = .55;
    fade(0,0);
    if (!/^[\w-]{11}$/.test(id || '')) return;
    fetch('/api/stream/level/'+id).then(r=>r.ok ? r.json() : null).then(data=>{
      if (token !== generation || !(data?.gain > 0 && data.gain <= 1)) return;
      level = data.gain;
      if (!waiting && !outgoing) apply(.65);
    }).catch(()=>{});
  }
  function speak(transition = false) {
    context?.resume().catch(()=>{});
    speaking = true;
    outgoing = transition;
    apply(.28);
  }
  function finish() {
    speaking = outgoing = false;
    apply(1.65);
  }
  function reset() {
    generation++;
    speaking = outgoing = waiting = false;
    apply(0);
  }
  setVolume(volume);
  return {track,speak,finish,reset,setVolume,unlock,get outgoing(){return outgoing;}};
};
