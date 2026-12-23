// Bind the system controls to the music element, not DJ speech or queue announcements.
function bindNowPlaying(audio, track, next, resume = () => audio.play().catch(()=>{})) {
  const session = navigator.mediaSession;
  if (!session || !window.MediaMetadata || !track || !audio) return;
  const title = track.resolvedTitle || track.resolved_title || track.title || 'Seens Radio';
  const artist = track.resolvedArtist || track.resolved_artist || track.artist || '';
  const cover = track.artworkUrl || track.artwork_url;
  /** @type {MediaImage[]} */
  const artwork = [{src:new URL('./icons/icon-512.png',location.href).href, sizes:'512x512', type:'image/png'}];
  if (typeof cover === 'string' && cover.startsWith('https://')) artwork.unshift({src:cover});
  const info = {title,artist,album:track.albumName || 'Seens Radio'};
  try { session.metadata = new MediaMetadata({...info,artwork}); }
  catch { session.metadata = new MediaMetadata(info); }
  const update = () => {
    session.playbackState = audio.paused || audio.ended ? 'paused' : 'playing';
    const {duration,currentTime,playbackRate} = audio;
    if (Number.isFinite(duration) && duration > 0 && playbackRate > 0) {
      try { session.setPositionState?.({duration,position:Math.min(duration,Math.max(0,currentTime)),playbackRate}); } catch {}
    }
  };
  const events = ['loadedmetadata','durationchange','playing','pause','seeked','ratechange','ended'];
  events.forEach(name=>audio.addEventListener(name,update));
  const actions = {
    play:resume,
    pause:()=>audio.pause(),
    nexttrack:next,
    previoustrack:()=>{ audio.currentTime = 0; },
    seekto:({seekTime})=>{
      if (Number.isFinite(seekTime) && Number.isFinite(audio.duration))
        audio.currentTime = Math.min(audio.duration,Math.max(0,seekTime));
    },
  };
  function bind(clear) {
    for (const [action,handler] of Object.entries(actions)) {
      try { session.setActionHandler(/** @type {MediaSessionAction} */ (action),clear ? null : handler); } catch {}
    }
  }
  bind(false);
  update();
  return () => {
    events.forEach(name=>audio.removeEventListener(name,update));
    bind(true);
    try { session.setPositionState?.(); } catch {}
    session.metadata = null;
    session.playbackState = 'none';
  };
}
Object.assign(window,{bindNowPlaying});
