// Keep the app's existing root-relative API, media and websocket URLs inside
// /seens when the page is served through the tailnet gateway.
(() => {
  const prefix = '/seens';
  if (location.pathname !== prefix && !location.pathname.startsWith(prefix + '/')) return;

  const NativeURL = window.URL;
  const addPrefix = (value, base) => {
    if (value instanceof NativeURL) value = value.href;
    if (typeof value !== 'string' || !value || value.startsWith('//') || value.startsWith('#') ||
        /^(data|blob|javascript|mailto|tel):/i.test(value)) return value;
    let url;
    try { url = new NativeURL(value, base || location.href); } catch { return value; }
    const sameHost = url.origin === location.origin ||
      (url.protocol === 'wss:' && location.protocol === 'https:' && url.host === location.host);
    if (!sameHost || url.pathname === prefix || url.pathname.startsWith(prefix + '/')) return value;
    url.pathname = prefix + url.pathname;
    if (value.startsWith('/')) return url.pathname + url.search + url.hash;
    if (/^(https?:|wss?:)/i.test(value)) return url.href;
    return value;
  };

  window.fetch = ((nativeFetch) => (input, init) => {
    if (input instanceof Request) {
      const url = addPrefix(input.url);
      return nativeFetch(url === input.url ? input : new Request(url, input), init);
    }
    return nativeFetch(addPrefix(input), init);
  })(window.fetch.bind(window));

  window.URL = new Proxy(NativeURL, {
    construct(target, args) {
      if (args.length) args[0] = addPrefix(args[0], args[1] || location.href);
      return Reflect.construct(target, args, target);
    },
  });

  for (const [prototype, property] of [
    [HTMLImageElement.prototype, 'src'], [HTMLMediaElement.prototype, 'src'],
    [HTMLScriptElement.prototype, 'src'], [HTMLLinkElement.prototype, 'href'],
    [HTMLAnchorElement.prototype, 'href'], [HTMLFormElement.prototype, 'action'],
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
    if (!descriptor || !descriptor.set || !descriptor.configurable) continue;
    Object.defineProperty(prototype, property, {
      ...descriptor,
      set(value) { descriptor.set.call(this, addPrefix(value)); },
    });
  }

  for (const name of ['WebSocket', 'EventSource']) {
    const Native = window[name];
    if (!Native) continue;
    window[name] = new Proxy(Native, {
      construct(target, args) {
        args[0] = addPrefix(args[0]);
        return Reflect.construct(target, args, target);
      },
    });
  }
})();

// A failed recording is still the requested song. Retry once automatically and keep manual retry available.
window.alternateRecording = async function(track) {
  if (!track || track.retried || track.source === 'plugin') return null;
  const title = track.resolvedTitle ?? track.resolved_title ?? track.title;
  const artist = track.resolvedArtist ?? track.resolved_artist ?? track.artist;
  if (!title || !artist) return null;
  try {
    const response = await fetch('/api/stream/alternative', {
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({title,artist,durationMs:track.durationMs ?? track.duration_ms,videoId:track.videoId ?? track.video_id}),
      signal:AbortSignal.timeout(30000),
    });
    if (!response.ok) return null;
    const {videoId,streamUrl} = await response.json();
    if (!videoId || !streamUrl) return null;
    return {...track, videoId, streamUrl, video_id:videoId, stream_url:streamUrl, retried:true};
  } catch { return null; }
};

// Play always acts on the current selection. Only ended and Next own navigation.
window.resumeSelection = async function(audio, track, retry, blocked) {
  if (!track) return;
  if (!(track.streamUrl || track.stream_url || track.previewUrl) || !audio.src || audio.error) {
    return retry();
  }
  const replay = audio.ended;
  if (replay) audio.currentTime = 0;
  try {
    await audio.play();
    if (replay && Number.isSafeInteger(track.playId)) {
      // Register only after playback starts successfully. Retrying the request
      // for the old occurrence returns the same new occurrence on the server.
      const response = await fetch('/api/next', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ replayPlayId: track.playId }),
      }).then(res => res.ok ? res.json() : null).catch(() => null);
      if (Number.isSafeInteger(response?.playId)) track.playId = response.playId;
    }
  }
  catch (error) {
    if (error.name === 'NotAllowedError') blocked();
    else if (error.name !== 'AbortError') return retry();
  }
};
