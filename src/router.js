import { cachedWeather, getWeather } from './weather.js';
import { listeningProfile } from './listening.js';
import { stories, storyContext, isStoryQuestion, savedStory, openingFor } from './song-story.js';
import { generate, getActiveAgentName, isAgentActive, cancelCurrentCall } from './ai/index.js';
import { freshTracks, sessionMix, songKey } from './session-mix.js';
import { REFERENCE_SIZE, findSimilar, getCachedPreferenceReference, getPlaybackPool, refreshPreferenceReference, isRerankerEnabled } from './reranker.js';
import { buildFastSystemPrompt, buildSystemPrompt } from './context.js';
import { buildCachedRerankerSessionWithFallback } from './fast-dj-prompt.js';
import { synthesize } from './tts.js';
import { addMessage, enqueue, enqueueNext, hydrateQueuedTracks, recordSuggestions, getPref, setPref, setSessionContext, setSessionStart, getSessionMood, getQueueTracks, getRecentFeedback, getRecentSkips, getRecentPlays, getRecentCrossSessionSuggestions, getSessionSuggestions, peekNext } from './state.js';
import { broadcast, deliver } from './ws-broadcast.js';
import { resolveTracksOrdered, resolveTracksProgressively } from '../music/resolver.js';
import { readUserJSON } from './paths.js';
import { getSpotifyCharts } from '../music/spotify.js';
import { spotifyMix } from '../music/spotify-mix.js';
import { prewarmTracks } from '../routes/stream-audio.js';
import { callPlugin } from './plugin-runner.js';
import { fetchSongDetail } from './track-context.js';
import { alignIntroToFirstTrack, getTtsDeliveryPolicy, shouldRewriteMusicIntro } from './intro-policy.js';
import { resolveQueueIntent, playbackCommand, allowDjSpeech } from './playback-policy.js';
import { choosePlaylist, isAutomaticPlaylist, resolveSelection } from './playlist-selector.js';
import { buildDecision } from './decision-log.js';
import { getPoolInputs, recordDecision } from './state.js';
import { isAcceptedTuneIn } from './tune-in-policy.js';

// Truncate large text fields in plugin data before sending to the AI.
// Full article bodies / transcripts can be thousands of tokens; summaries are enough.
const LONG_TEXT_FIELDS = new Set(['content', 'body', 'transcript', 'description', 'text', 'lyricsLrc', 'audioBase64']);
const MAX_FIELD_LEN = 300;
function trimPluginData(data) {
  if (Array.isArray(data)) return data.map(trimPluginData);
  if (data && typeof data === 'object') {
    return Object.fromEntries(
      Object.entries(data).map(([k, v]) => {
        if (LONG_TEXT_FIELDS.has(k) && typeof v === 'string' && v.length > MAX_FIELD_LEN)
          return [k, v.slice(0, MAX_FIELD_LEN) + '…'];
        if (typeof v === 'object' && v !== null) return [k, trimPluginData(v)];
        return [k, v];
      })
    );
  }
  return data;
}

// Prevent concurrent AI calls — codex CLI cannot safely run in parallel.
let aiCallInFlight = false;
let aiCallGeneration = 0;
let currentTriggerType = null;

export async function handleInput(input, triggerType = 'user-chat', {
  clientId = null,
  requestId = null,
  recordUserMessage = true,
  playingVideoId = null,
} = {}) {
  const trimmed = input.trim();
  console.log(`[Router:${triggerType}] input received clientId=${clientId ?? 'unknown'} requestId=${requestId ?? 'unknown'} text=${JSON.stringify(trimmed.slice(0, 120))}`);

  const isTuneInRequest = triggerType === 'user-chat' && /^start my listening session\b/i.test(trimmed);
  if (isTuneInRequest) {
    const pendingRequestId = getPref('session.pending_tune_in_request_id', '');
    if (!isAcceptedTuneIn({ requestId, pendingRequestId })) {
      console.warn(`[TuneInGuard] ignored duplicate/unpaired Tune In clientId=${clientId ?? 'unknown'} requestId=${requestId ?? 'unknown'} pending=${pendingRequestId || 'none'}`);
      return { ignored: true, duplicateTuneIn: true };
    }
    setPref('session.pending_tune_in_request_id', '');
    console.log(`[TuneInGuard] accepted initial Tune In requestId=${requestId}`);
  }

  // Direct command — no AI needed
  const action = triggerType === 'user-chat' && playbackCommand(trimmed);
  if (action) {
    deliver('command', { action, requestId }, { clientId });
    return { action, say:null };
  }

  if (aiCallInFlight) {
    if (triggerType === 'user-chat' && currentTriggerType !== 'user-chat') {
      // User clicked Tune In (or sent a message) while a lower-priority background call
      // (daily-plan, auto-refill, scheduler) is in progress — cancel it immediately.
      console.log(`[Router:user-chat] preempting in-flight ${currentTriggerType} call`);
      // Abort is best effort; invalidate the old request before cancellation so
      // late provider results cannot commit to the queue.
      aiCallGeneration++;
      cancelCurrentCall();
      let waited = 0;
      while (aiCallInFlight && waited < 3000) {
        await new Promise(r => setTimeout(r, 50));
        waited += 50;
      }
      if (aiCallInFlight) {
        console.log('[Router:user-chat] preempt timeout — returning busy');
        return { error: 'AI call in progress' };
      }
    } else {
      console.log(`[Router:${triggerType}] skipping — AI call already in flight`);
      return { error: 'AI call in progress' };
    }
  }

  const myGeneration = ++aiCallGeneration;
  aiCallInFlight = true;
  currentTriggerType = triggerType;

  try {

  const isCurrentGeneration = () => aiCallGeneration === myGeneration;
  const abortIfStale = () => {
    if (isCurrentGeneration()) return false;
    console.log(`[Router:${triggerType}] stale generation ${myGeneration} — dropping result`);
    return true;
  };

  const t0 = Date.now();
  const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

  // Session lifecycle: if the last activity was more than 3 hours ago, treat it
  // as a new session (reset dedup slate). Do NOT auto-start the session here —
  // session.started_at is set only when the user explicitly starts a session
  // (via Start Session / Tune In), so the widget correctly shows inactive state
  // when a playlist is pre-generated but no session has been started yet.
  const SESSION_EXPIRY = 3 * 3600;
  const nowSec = Math.floor(Date.now() / 1000);
  const startedAt = parseInt(getPref('session.started_at', '0')) || 0;
  const lastActivity = parseInt(getPref('session.last_activity', '0')) || 0;
  const sessionExpired = startedAt > 0 && lastActivity > 0 && (nowSec - lastActivity) > SESSION_EXPIRY;
  if (sessionExpired) {
    setSessionStart();
    console.log('[Router] Session expired — resetting');
  }
  setPref('session.last_activity', String(nowSec));

  // AI-powered response
  // When the long-running agent is active it manages all conversation memory itself
  // (in ~/.seens/agent/ via Claude session or Codex messages array).
  // Writing to state.db here would duplicate memory in the wrong place.
  const agentActive = isAgentActive();
  // Tune In uses an internal bootstrap prompt to seed the DJ. It is still sent
  // to the agent, but callers can keep that implementation detail out of the
  // user's visible conversation history.
  if (!agentActive && recordUserMessage) addMessage('user', trimmed);

  // Resolve the active song early so similarity requests can inject the track name
  // into the AI prompt — otherwise "this one" is ambiguous when the chat history
  // contains a different artist request immediately before.
  const _earlyPlays  = getRecentPlays(1);
  const _earlyQueued = peekNext();
  const _earlyRaw    = _earlyPlays[0] ?? (_earlyQueued[0] ?? null);
  const earlyActiveSong = _earlyRaw ? {
    title:  _earlyRaw.resolvedTitle  ?? _earlyRaw.resolved_title  ?? _earlyRaw.title  ?? '',
    artist: _earlyRaw.resolvedArtist ?? _earlyRaw.resolved_artist ?? _earlyRaw.artist ?? '',
  } : null;

  const SIMILAR_RE = /\b(similar|like this|same vibe|more like|sounds like|songs like|something like|in the style of|inspired by|vibes? like|remind me of)\b/i;
  const isSimilarEarly = triggerType === 'user-chat' && SIMILAR_RE.test(trimmed);

  // Build the effective prompt — for similarity requests, append the currently
  // playing track so the AI cannot misinterpret "this one" from chat history.
  let effectiveInput = trimmed;
  if (isSimilarEarly && earlyActiveSong?.title) {
    effectiveInput = `${trimmed} [currently playing: "${earlyActiveSong.title}"${earlyActiveSong.artist ? ` by ${earlyActiveSong.artist}` : ''}]`;
    console.log(`[Router:${triggerType}] similar-request — injecting active song into prompt: "${earlyActiveSong.title}"`);
  }

  const askingAboutSong = triggerType === 'user-chat' && !isTuneInRequest && isStoryQuestion(trimmed);
  if (askingAboutSong) {
    const entry = stories.get(playingVideoId);
    const notes = entry?.story ?? await savedStory(playingVideoId);
    const song = entry?.track ?? notes ?? earlyActiveSong;
    effectiveInput = [
      trimmed,
      song && 'The player is on ' + JSON.stringify({title:song.title,artist:song.artist}) + '. Use that for "this song" only.',
      storyContext(notes) || 'No verified story available yet. Say when details are unknown. Distinguish interpretation from documented intent. Never invent scenes or credits.',
      'Answer conversationally in 2–4 sentences. No playlist changes, plugins or quoted lyrics. Return play:[], candidates:[], playIntent:"end".',
    ].filter(Boolean).join('\n');
  }

  const agentName = getActiveAgentName();
  const useFastDjPath = agentName === 'codex' && (triggerType === 'user-chat' || triggerType === 'auto-refill');
  const autonomous = isTuneInRequest || triggerType !== 'user-chat';
  const recent = autonomous ? getRecentPlays(50) : [];
  const { seed, lens } = getSessionMood();
  if (!cachedWeather()) await Promise.race([getWeather().catch(()=>null), new Promise(r=>setTimeout(r,350))]);
  const profile = listeningProfile(cachedWeather(),getPref('mood.energy','auto'));
  const mix = {
    profile,
    seed: [getPref('session.started_at', '0'), seed, lens,profile.place,profile.code].join('/'),
    recent,
    blocked: autonomous ? [
      ...getQueueTracks(), ...recent, ...getRecentSkips(100),
      ...getRecentFeedback(500).filter(track => track.rating === 'dislike'),
      ...getSessionSuggestions(), ...getRecentCrossSessionSuggestions(30, 1000),
    ] : [],
  };
  const reference = getCachedPreferenceReference(REFERENCE_SIZE);
  if (autonomous && !reference.length) refreshPreferenceReference().catch(() => {});
  const isAutoRefill = triggerType === 'auto-refill';
  const spotify = (isTuneInRequest || isAutoRefill) && getPref('spotify.access_token')
    ? spotifyMix({
        charts: await getSpotifyCharts(),
        library: readUserJSON('playlists.json') ?? [],
        discoveries: readUserJSON('discoveries.json') ?? [],
        reference,
      }, mix)
    : [];
  if (abortIfStale()) return { ignored: true };
  const spotifyFirst = spotify.length >= 3;
  const picks = spotifyFirst ? spotify : autonomous ? sessionMix(reference, 8, mix) : reference;
  const rerankerReference = useFastDjPath ? picks.slice(0, 3) : [];
  const systemPrompt = useFastDjPath
    ? buildFastSystemPrompt(triggerType, {
        rerankerReference,
      })
    : await buildSystemPrompt(triggerType, { agentMode: agentActive });
  if (useFastDjPath) console.log(`[Router:${triggerType}] compact prompt: ${systemPrompt.length} chars; reranker reference: ${rerankerReference.length} tracks`);
  console.log(`[Router:${triggerType}] start → recommendation path (${agentName})`);

  let djResponse;
  // Alternate DJ and ranker refills only when Spotify has too few fresh tracks.
  const preferDiscovery = !spotifyFirst && isAutoRefill && getPref('session.last_cached', '0') === '1';
  let cachedSession = (isTuneInRequest || isAutoRefill)
    ? buildCachedRerankerSessionWithFallback(picks, [], 8)
    : null;
  if (spotifyFirst && cachedSession) cachedSession.reason = 'Spotify recommendations with YouTube audio';
  if (cachedSession && isTuneInRequest) cachedSession.play = cachedSession.play.slice(0, 5);
  if (cachedSession && isAutoRefill) {
    cachedSession = {
      ...cachedSession,
      say: '',
      playIntent: 'end',
      reason: spotifyFirst ? cachedSession.reason : 'Cached personalized reranker refill',
    };
  }
  let usedCachedSession = !!cachedSession && !preferDiscovery;
  try {
    if (usedCachedSession) {
      djResponse = cachedSession;
      console.log(`[Router:${triggerType}] ${ts()} ${cachedSession.reason} ready — ${djResponse.play.length} tracks; AI call skipped`);
    } else {
      djResponse = await generate(systemPrompt, effectiveInput);
      console.log(`[Router:${triggerType}] ${ts()} AI pass-1 done`);
    }
    console.log(`[Router:${triggerType}]   tracks=${djResponse.play?.length ?? 0}  say="${djResponse.say?.slice(0, 100)}"`);
    console.log(`[Router:${triggerType}]   pluginCall=${JSON.stringify(djResponse.pluginCall ?? null)}`);
    if (abortIfStale()) return { ignored: true };
  } catch (err) {
    console.error(`[Router:${triggerType}] ${ts()} AI error:`, err.message);
    if (!preferDiscovery || !cachedSession) return { error: err.message };
    if (abortIfStale()) return { ignored: true };
    djResponse = cachedSession;
    usedCachedSession = true;
  }

  if (askingAboutSong) {
    djResponse = { ...djResponse, play:[], candidates:[], playIntent:'end', pluginCall:null, pluginAction:null };
  }

  // ── Plugin two-pass ─────────────────────────────────────────────────────────
  // Pass 1 may return pluginCall — execute it, then re-run AI with the result.
  // If audio_url is null (podcast still generating), poll up to 5× with 4s delay.
  let activePluginName = null;
  let pluginRawAudioUrl = null; // raw audio URL from plugin data — avoids AI mangling file:// paths
  let pluginRawImageUrl = null; // raw image URL from plugin data
  let pluginRawTitle = null;    // raw title from plugin data
  if (djResponse.pluginCall?.plugin && djResponse.pluginCall?.endpoint) {
    const { plugin: pluginName, endpoint, params = {} } = djResponse.pluginCall;
    activePluginName = pluginName;

    // Immediately broadcast the pass-1 "hold on" message so the user sees feedback right away.
    // Pass-2 result will arrive as a second dj-response once the plugin data is ready.
    if (djResponse.say) {
      deliver('dj-response', {
        agent: agentName,
        say: djResponse.say,
        ttsUrl: null,
        play: [],
        firstTrack: null,
        reason: djResponse.reason ?? '',
        segue: '',
        playIntent: 'end',
        trigger: triggerType,
        interim: true,
        requestId,
      }, { clientId });
      console.log(`[Router:${triggerType}] ${ts()} interim pass-1 broadcast: "${djResponse.say.slice(0, 80)}"`);
    }

    try {
      console.log(`[Router:${triggerType}] ${ts()} plugin call → ${pluginName}/${endpoint} params=${JSON.stringify(params)}`);
      let pluginData = await callPlugin(pluginName, endpoint, params);
      console.log(`[Router:${triggerType}] ${ts()} plugin raw response: ${JSON.stringify(pluginData)?.slice(0, 300)}…`);

      // Poll only for single-object results where audio_url is null — the content may still be generating.
      // Arrays (e.g. news_search results) never have audio_url so must not trigger polling.
      const isObject = pluginData !== null && typeof pluginData === 'object' && !Array.isArray(pluginData);
      const MAX_POLLS = 5;
      for (let i = 0; i < MAX_POLLS && isObject && pluginData?.audio_url == null && pluginData?.audioUrl == null; i++) {
        console.log(`[Router:${triggerType}] ${ts()} audio_url null — polling (${i + 1}/${MAX_POLLS})…`);
        await new Promise(r => setTimeout(r, 4_000));
        pluginData = await callPlugin(pluginName, endpoint, params);
        console.log(`[Router:${triggerType}] ${ts()} poll ${i + 1} response: audio_url=${pluginData?.audio_url ?? pluginData?.audioUrl ?? 'null'}`);
      }

      pluginRawAudioUrl = pluginData?.audio_url ?? pluginData?.audioUrl ?? pluginData?.url ?? null;
      pluginRawImageUrl = pluginData?.image_url ?? pluginData?.imageUrl ?? pluginData?.image ?? null;
      pluginRawTitle    = pluginData?.title ?? null;
      console.log(`[Router:${triggerType}] ${ts()} pluginRawAudioUrl="${pluginRawAudioUrl}" imageUrl="${pluginRawImageUrl}" title="${pluginRawTitle}"`);

      // Trim large text fields before sending to AI — full article bodies blow up token count
      const trimmedData = trimPluginData(pluginData);

      const hasAudio = !!pluginRawAudioUrl;
      const hasImage = !!pluginRawImageUrl;
      const pluginContext =
        `[Plugin result from ${pluginName}/${endpoint}]:\n${JSON.stringify(trimmedData, null, 2)}\n\n` +
        `Field mapping — copy values exactly, do not modify:\n` +
        `  audio_url / audioUrl / url → pluginAction.audioUrl\n` +
        `  image_url / imageUrl / image → pluginAction.imageUrl\n` +
        `  title → pluginAction.title\n\n` +
        (hasAudio
          ? `ACTION: Set pluginAction.type="play", pluginAction.audioUrl="${pluginRawAudioUrl}"${hasImage ? `, pluginAction.imageUrl="${pluginRawImageUrl}"` : ''}. Write a brief say introducing the content.\n`
          : hasImage
            ? `ACTION: Set pluginAction.type="rest-piece", pluginAction.imageUrl="${pluginRawImageUrl}", pluginAction.text=<summary of content>. Write a brief say about it.\n`
            : `ACTION: Set pluginAction.type="info". Write a spoken summary of this data directly in the "say" field. Do not say you are fetching — the data is already here.\n`) +
        `Always populate the "say" field with the actual content — never leave it empty, never say you are still fetching.`;

      console.log(`[Router:${triggerType}] ${ts()} running AI pass-2`);
      // Pass-2 system prompt: strip plugin-call instructions (no pluginCall needed now)
      // and Final Reminder (dedup not relevant when responding to fetched data).
      // Keeping them causes the model to re-issue "let me fetch" instead of summarizing.
      const pass2SystemPrompt = systemPrompt
        .split('\n\n---\n\n## Plugins')[0]
        .split('\n\n---\n\n## ⛔ Final Reminder')[0]
        .trimEnd();
      djResponse = await generate(pass2SystemPrompt, `[Data fetched for: "${trimmed}"]\n\n${pluginContext}`);
      console.log(`[Router:${triggerType}] ${ts()} AI pass-2 done`);
      console.log(`[Router:${triggerType}]   pluginAction=${JSON.stringify(djResponse.pluginAction ?? null)}`);
      console.log(`[Router:${triggerType}]   say="${djResponse.say?.slice(0, 100)}"`);
    } catch (err) {
      console.warn(`[Router:${triggerType}] plugin call failed: ${err.message}`);
      console.warn(`[Router:${triggerType}] plugin error stack: ${err.stack?.split('\n').slice(0,3).join(' | ')}`);
      // Run pass-2 with the error so the DJ acknowledges the failure rather than silently saying nothing.
      try {
        const errContext = `[Plugin error for "${trimmed}"]\nThe plugin "${activePluginName}" failed: ${err.message}.\nTell the user the plugin is unavailable and suggest they check that the service is running.`;
        const pass2SystemPrompt = systemPrompt.split('\n\n---\n\n## Plugins')[0].split('\n\n---\n\n## ⛔ Final Reminder')[0].trimEnd();
        djResponse = await generate(pass2SystemPrompt, errContext);
        console.log(`[Router:${triggerType}] plugin error pass-2 say: "${djResponse.say?.slice(0, 100)}"`);
      } catch { /* keep original pass-1 response as last resort */ }
    }
  } else {
    console.log(`[Router:${triggerType}] ${ts()} no pluginCall set by AI — skipping plugin two-pass`);
  }

  // ── Dispatch pluginAction ───────────────────────────────────────────────────
  console.log(`[Router:${triggerType}] ${ts()} dispatch — pluginRawAudioUrl=${pluginRawAudioUrl ? '"' + pluginRawAudioUrl.slice(0,60) + '..."' : 'null'} pluginAction.type=${djResponse.pluginAction?.type ?? 'none'}`);

  // Server-side fallbacks when the AI missed or mis-typed the action.
  // Audio available but AI didn't set type=play → force it.
  if (pluginRawAudioUrl && (!djResponse.pluginAction || djResponse.pluginAction.type !== 'play')) {
    djResponse = {
      ...djResponse,
      pluginAction: {
        ...(djResponse.pluginAction ?? {}),
        type:     'play',
        title:    djResponse.pluginAction?.title ?? pluginRawTitle ?? 'Podcast Episode',
        audioUrl: pluginRawAudioUrl,
        imageUrl: djResponse.pluginAction?.imageUrl ?? pluginRawImageUrl ?? null,
      },
    };
    console.log(`[Router:${triggerType}] pluginAction fallback — forced type=play from raw audio URL`);
  }
  // Image + text but no audio, and AI didn't set type=rest-piece → promote to rest-piece.
  else if (!pluginRawAudioUrl && pluginRawImageUrl &&
           djResponse.pluginAction && djResponse.pluginAction.type === 'info') {
    djResponse = {
      ...djResponse,
      pluginAction: {
        ...djResponse.pluginAction,
        type:     'rest-piece',
        imageUrl: djResponse.pluginAction.imageUrl ?? pluginRawImageUrl,
      },
    };
    console.log(`[Router:${triggerType}] pluginAction fallback — promoted info→rest-piece (image present)`);
  }

  // Shared helper: resolve a relative image URL against the plugin's baseUrl
  async function resolveImageUrl(rawUrl, pluginLabel) {
    if (!rawUrl || /^https?:\/\//.test(rawUrl)) return rawUrl ?? null;
    const { loadPlugins } = await import('./plugin-runner.js');
    const plugin = loadPlugins().find(p => p.name === pluginLabel);
    if (plugin?.baseUrl) return plugin.baseUrl.replace(/\/$/, '') + '/' + rawUrl.replace(/^\//, '');
    return rawUrl;
  }

  if (djResponse.pluginAction) {
    const { type, audioUrl: aiAudioUrl, title, imageUrl, text, sourceUrl } = djResponse.pluginAction;
    const pluginLabel = activePluginName ?? 'plugin';

    // Prefer raw plugin data over AI's copy to avoid URL mangling
    const audioUrl    = pluginRawAudioUrl ?? aiAudioUrl ?? null;
    const resolvedImg = await resolveImageUrl(imageUrl ?? pluginRawImageUrl, pluginLabel);

    if (type === 'play' && audioUrl) {
      // Resolve relative audio URL (e.g. /audio/file.mp3) against plugin's http baseUrl.
      // file:// and http(s):// URLs are kept as-is.
      let resolvedAudio = audioUrl;
      if (audioUrl.startsWith('/')) {
        const { loadPlugins } = await import('./plugin-runner.js');
        const plug = loadPlugins().find(p => p.name === pluginLabel);
        if (plug?.baseUrl && /^https?:\/\//.test(plug.baseUrl)) {
          resolvedAudio = plug.baseUrl.replace(/\/$/, '') + audioUrl;
        }
      }

      // Build stream URL:
      //   file:///absolute/path        →  /api/stream/local?path=...
      //   /absolute/path (no baseUrl)  →  /api/stream/local?path=...
      //   http(s)://...                →  /api/stream/proxy?url=...
      let streamUrl;
      if (resolvedAudio.startsWith('file://')) {
        const filePath = decodeURIComponent(resolvedAudio.slice('file://'.length));
        streamUrl = `/api/stream/local?path=${encodeURIComponent(filePath)}`;
      } else if (resolvedAudio.startsWith('/')) {
        streamUrl = `/api/stream/local?path=${encodeURIComponent(resolvedAudio)}`;
      } else {
        streamUrl = `/api/stream/proxy?url=${encodeURIComponent(resolvedAudio)}`;
      }
      if (!djResponse.say) djResponse = { ...djResponse, say: title || 'Now playing' };
      const pluginTrack = {
        title:          title || 'Podcast Episode',
        artist:         pluginLabel,
        source:         'plugin',
        videoId:        null,
        streamUrl,
        artworkUrl:     resolvedImg,
        resolvedTitle:  title || 'Podcast Episode',
        resolvedArtist: pluginLabel,
      };
      djResponse = { ...djResponse, play: [pluginTrack, ...(djResponse.play ?? [])] };
      console.log(`[Router:${triggerType}] ${ts()} plugin track queued: "${pluginTrack.title}" streamUrl=${streamUrl} artwork=${resolvedImg ?? 'none'}`);

    } else if (type === 'rest-piece') {
      if (!djResponse.say) djResponse = { ...djResponse, say: title || text || 'Check this out' };
      broadcast('plugin-rest-piece', {
        title:     title ?? pluginRawTitle ?? '',
        imageUrl:  resolvedImg,
        text:      text ?? djResponse.say,
        sourceUrl: sourceUrl ?? null,
        source:    pluginLabel,
      });
      console.log(`[Router:${triggerType}] ${ts()} plugin rest-piece: "${title}" imageUrl=${resolvedImg ?? 'none'}`);

    } else if (type === 'info') {
      // AI sometimes puts the summary in pluginAction.text but leaves say empty — use it as fallback.
      if (!djResponse.say && text) {
        djResponse = { ...djResponse, say: text };
        console.log(`[Router:${triggerType}] ${ts()} info fallback — using pluginAction.text as say`);
      }
    }
  }

  // Persist session context if the AI captured new info from this message
  if (djResponse.sessionContext) {
    if (abortIfStale()) return { ignored: true };
    setSessionContext(djResponse.sessionContext);
    broadcast('session-context', { context: djResponse.sessionContext });
  }

  const announcedPick = !usedCachedSession ? djResponse.play?.[0] : null;
  // Note: finalSay may be corrected after resolve — message stored after resolve step

  // ── Resolve tracks + TTS + reranker all in parallel ──────────────────────────
  // Reranker runs alongside resolve/TTS so it never blocks music from starting.
  // Plugin tracks (audioUrl already resolved) are skipped — no point reranking.
  const hasMusicCandidates = djResponse.play?.length > 0 && !djResponse.pluginAction;
  const hasTracks = djResponse.play?.length > 0;
  // Auto-refills queue tracks silently — TTS fires via the transition mechanism (pendingIntroTTS)
  // when the last current song is nearly done. Generating it here would race and steal the intro.
  const shouldSynthesize = !!djResponse.say && allowDjSpeech(triggerType, isTuneInRequest) && !isAutoRefill;
  const introSeed = djResponse.play?.[0];
  const detailPromise = shouldSynthesize && introSeed && !djResponse.pluginCall?.plugin && !isAutoRefill
    ? fetchSongDetail(introSeed).catch(() => null) : Promise.resolve(null);

  // Active song resolved early (before generate()) — reuse here with full camelCase shape.
  const activeSong = earlyActiveSong ? {
    title:          earlyActiveSong.title,
    artist:         earlyActiveSong.artist,
    resolvedTitle:  earlyActiveSong.title,
    resolvedArtist: earlyActiveSong.artist,
  } : null;

  // ── "Similar to current song" intent ─────────────────────────────────────────
  // When the user asks for something similar, query the DB for acoustically close
  // songs and add them directly to djResponse.play (AI pick first, then similar).
  // The taste reranker is NOT used — it would promote frequently-played songs
  // instead of acoustically similar ones, which is the wrong thing here.
  const isSimilarRequest = isSimilarEarly; // detected early to inject active song into AI prompt
  if (isSimilarRequest) {
    if (!activeSong) {
      console.log(`[Router:${triggerType}] ${ts()} similar-song intent — no active song to base similarity on; using AI picks only`);
    } else if (!isRerankerEnabled()) {
      console.log(`[Router:${triggerType}] ${ts()} similar-song intent — reranker disabled; using AI picks only`);
    } else {
      console.log(`[Router:${triggerType}] ${ts()} similar-song intent — enriching playlist from DB for "${activeSong.resolvedTitle}"`);
      const simResults = await findSimilar(
        { title: activeSong.resolvedTitle, artist: activeSong.resolvedArtist },
        20,
      ).catch(() => null);
      if (simResults?.length) {
        const aiKeys  = new Set((djResponse.play ?? []).map(t => `${t.title}___${t.artist ?? ''}`));
        const simFresh = simResults
          .filter(r => !aiKeys.has(`${r.title}___${r.artist ?? ''}`))
          .map(r => ({ title: r.title, artist: r.artist, source: r.source ?? 'any' }));
        djResponse = { ...djResponse, play: [...(djResponse.play ?? []), ...simFresh] };
        console.log(`[Router:${triggerType}] ${ts()} similar-song: added ${simFresh.length} DB similar songs (playlist now ${djResponse.play.length})`);
      } else {
        console.log(`[Router:${triggerType}] ${ts()} similar-song: findSimilar returned no results for "${activeSong.resolvedTitle}" — using AI picks only`);
      }
    }
  }

  const automatic = hasMusicCandidates && isAutomaticPlaylist({
    triggerType, isTuneInRequest, usedCachedSession, isSimilarRequest,
    play: djResponse.play, playIntent: djResponse.playIntent, userText: trimmed,
  });
  const nominations = [...(djResponse.play ?? []), ...(djResponse.candidates ?? [])];
  const poolState = automatic ? await getPlaybackPool(nominations) : {
    poolResult: null, cacheStatus: 'bypass', unavailableReason: isSimilarRequest ? 'similar_request' :
      djResponse.pluginAction ? 'plugin' : 'direct_request',
  };
  if (abortIfStale()) return { ignored: true };
  const poolInputs = getPoolInputs();
  const options = {
    ...poolInputs, pool: poolState.poolResult?.songs ?? [],
    exclusions: [...poolInputs.exclusions, ...(poolState.poolResult?.excluded_keys ?? [])],
    desired: djResponse.play?.length ?? 0,
    discoveryFraction: Number(getPref('radio.discovery_fraction', '0.35')),
    announced: shouldSynthesize ? announcedPick : null,
  };
  const fallbackPlay = automatic && !poolState.poolResult?.songs?.length && autonomous
    ? sessionMix(freshTracks(nominations, mix.blocked), djResponse.play.length, { seed: mix.seed, recent })
    : djResponse.play ?? [];
  const selection = choosePlaylist({ ...poolState, ...options, nominations, play: fallbackPlay, automatic });
  const finalRanked = automatic && !selection.fallback_reason ? selection.selected : null;
  if (automatic) djResponse = { ...djResponse, play: selection.selected.map(t => ({ ...t, source: ['spotify','youtube','any'].includes(t.source) ? t.source : 'any', id: undefined })) };
  const progressiveResolution = !automatic && (triggerType === 'user-chat' || usedCachedSession) && hasMusicCandidates
    ? resolveTracksProgressively(djResponse.play) : null;
  const resolvePromise = automatic
    ? resolveSelection(selection, resolveTracksOrdered, options)
    : progressiveResolution
      ? progressiveResolution.first.then(track => track ? [track] : [])
      : (hasTracks ? resolveTracksOrdered(djResponse.play) : Promise.resolve([]));

  const ttsDelivery = getTtsDeliveryPolicy(triggerType, shouldSynthesize);
  const deferUserTts = ttsDelivery.deferred;
  let ttsResult = { status: deferUserTts ? 'deferred' : 'pending', value: null };
  const ttsPromise = shouldSynthesize && !deferUserTts
    ? synthesize(djResponse.say)
    : Promise.resolve(null);
  ttsPromise.then(
    value => { ttsResult = { status: 'fulfilled', value }; },
    reason => { ttsResult = { status: 'rejected', reason }; },
  );

  const [resolveResult] = await Promise.allSettled([resolvePromise]);

  let resolvedTracks = [];
  const defaultIntent = (triggerType === 'user-chat' && hasTracks) ? 'now' : 'end';
  let intent = resolveQueueIntent({
    triggerType,
    intent: djResponse.playIntent ?? defaultIntent,
    trackCount: djResponse.play?.length ?? 0,
    isTuneInRequest,
    userText: trimmed,
  });

  const addToQueue = (intent === 'now' || intent === 'next') ? enqueueNext : enqueue;

  if (automatic) {
    if (abortIfStale()) return { ignored: true };
    const outcome = resolveResult.status === 'fulfilled' ? resolveResult.value : { resolved: [], failed: selection.selected.map(t => ({...t, exclusion_reason: "resolution_failed"})) };
    resolvedTracks = outcome.resolved;
    if (!resolvedTracks.length && !selection.fallback_reason) selection.fallback_reason = "no_playable_selection";
    const record = buildDecision({ trigger: usedCachedSession ? 'cached-session' : isTuneInRequest ? 'tune-in' : triggerType,
      selection, ...poolState, resolved: resolvedTracks, failed: outcome.failed });
    const decisionId = recordDecision(record);
    resolvedTracks = resolvedTracks.map(t => ({ ...t, decisionId }));
    addToQueue(resolvedTracks);
    djResponse = { ...djResponse, play: resolvedTracks };
    prewarmTracks(resolvedTracks);
  } else if (resolveResult.status === 'fulfilled') {
    if (abortIfStale()) return { ignored: true };
    let resolvedRaw = resolveResult.value;
    // Re-sort resolved tracks to match the FINAL reranker-selected play order.
    const finalPlayOrder = djResponse.play?.length ? djResponse.play : null;
    if (finalPlayOrder?.length) {
      const byId = new Map();
      for (const t of resolvedRaw) {
        const titleKey = `${t.title}___${t.artist}`;
        if (t.uri) byId.set(t.uri, t);
        byId.set(titleKey, t);
      }
      const reordered = finalPlayOrder
        .map(r => byId.get(r.uri) ?? byId.get(`${r.title}___${r.artist}`) ?? null)
        .filter(Boolean);
      // Append any resolved tracks not covered by finalPlayOrder (safety net)
      const reorderedSet = new Set(reordered.map(t => t.uri ?? `${t.title}___${t.artist}`));
      resolvedRaw = [...reordered, ...resolvedRaw.filter(t => !reorderedSet.has(t.uri ?? `${t.title}___${t.artist}`))];
    }
    resolvedTracks = resolvedRaw;
    try {
      const queuedTracks = progressiveResolution
        ? [...resolvedTracks, ...(djResponse.play ?? []).slice(resolvedTracks.length)]
        : resolvedTracks;
      const decisionId = recordDecision(buildDecision({ trigger: triggerType, selection, ...poolState, resolved: resolvedTracks }));
      for (const track of queuedTracks) track.decisionId = decisionId;
      addToQueue(queuedTracks);
      console.log(`[Router:${triggerType}] ${ts()} ${progressiveResolution ? 'first resolve' : 'resolve'} done — ${resolvedTracks.length}/${djResponse.play?.length ?? 0} tracks foreground (intent=${intent})`);
      if (progressiveResolution) {
        deliver('queue-prefilled', {
          play: queuedTracks,
          firstTrack: resolvedTracks[0] ?? null,
          playIntent: intent,
          trigger: triggerType,
          requestId,
        }, { clientId });
      }
      prewarmTracks(resolvedTracks);
      if (progressiveResolution) {
        progressiveResolution.all.then(allTracks => {
          if (abortIfStale()) return;
          const remaining = allTracks.slice(1).filter(Boolean);
          hydrateQueuedTracks(remaining);
          if (intent === 'now' && remaining.length) stories.prime(resolvedTracks[0], remaining[0]);
          prewarmTracks(remaining);
          console.log(`[Router:${triggerType}] ${ts()} background resolve done — ${remaining.length}/${Math.max(0, (djResponse.play?.length ?? 1) - 1)} remaining tracks hydrated`);
        }).catch(err => {
          console.warn(`[Router:${triggerType}] background resolve failed:`, err.message);
        });
      }
    } catch (err) {
      console.warn(`[Router:${triggerType}] ${ts()} enqueue failed:`, err.message);
    }
  } else {
    if (abortIfStale()) return { ignored: true };
    console.warn(`[Router:${triggerType}] ${ts()} resolve failed:`, resolveResult.reason?.message);
    const decisionId = recordDecision(buildDecision({ trigger: triggerType, selection: {...selection, fallback_reason: "resolution_failed"}, ...poolState }));
    try { addToQueue(djResponse.play.map(t => ({ ...t, decisionId }))); } catch {}
  }

  if ((isTuneInRequest || isAutoRefill) && resolvedTracks.length) {
    setPref('session.last_cached', usedCachedSession ? '1' : '0');
  }

  // Unselected candidates were never offered to the listener. Keep them eligible.
  // Remember the requested metadata as well as any differing provider titles.
  const tracksToRecord = freshTracks([
    ...(djResponse.play ?? []),
    ...resolvedTracks.map(t => ({ ...t, title: t.resolvedTitle ?? t.title, artist: t.resolvedArtist ?? t.artist })),
  ]);
  try { recordSuggestions(tracksToRecord); } catch (err) {
    console.warn(`[Router:${triggerType}] recordSuggestions failed:`, err.message);
  }

  // Recovery keeps the first queued song selected while looking for audio.
  const firstTrack = resolvedTracks[0] ?? null;
  if (firstTrack && intent === 'now') {
    stories.prime(firstTrack, resolvedTracks.find(t => t !== firstTrack && t.videoId));
  }

  // Final DJ intro must be based on the actual queued order, not the AI's
  // pre-rerank guess. If the reranker changed the session, ask the DJ to write a
  // fresh intro from the resolved/reranked playlist, then synthesize that text.
  let finalSay = djResponse.say;
  let ttsUrl = null;
  let finalSayChanged = false;

  const trackForIntro = t => ({
    title:  t.resolvedTitle  ?? t.title  ?? '',
    artist: t.resolvedArtist ?? t.artist ?? '',
  });
  const introPlaylist = (resolvedTracks.length ? resolvedTracks : (djResponse.play ?? []))
    .map(trackForIntro)
    .filter(t => t.title);

  const playlistChangedAfterDjDraft = !!finalRanked?.length;

  const opening = firstTrack && intent === 'now' && firstTrack.source !== 'plugin' && shouldSynthesize
    ? {...trackForIntro(firstTrack),videoId:firstTrack.videoId} : null;
  const saved = opening?.videoId
    ? stories.get(opening.videoId)?.story ?? await savedStory(opening.videoId) : null;
  const readyStory = saved && saved.title === opening.title && saved.artist === opening.artist ? saved : null;
  const detail = opening && !readyStory && opening.title === introSeed?.title && opening.artist === introSeed?.artist
    ? await Promise.race([detailPromise, new Promise(resolve=>setTimeout(()=>resolve(null),900))]) : null;
  const trackContext = storyContext(readyStory) || detail;

  const needsIntroRewrite = shouldRewriteMusicIntro({
    firstTrack,
    playlistLength: introPlaylist.length,
    playlistChanged: playlistChangedAfterDjDraft,
    trackContext,
  });

  if (needsIntroRewrite) {
    const trackContextSection = trackContext
      ? [
          '',
          'Background research for the first track — use specific, interesting details naturally.',
          "Weave them into the intro rather than reciting them. Don't open with a fact dump.",
          trackContext,
        ].join('\n')
      : '';

    const introPrompt = playlistChangedAfterDjDraft
      ? [
          'The recommendation engine has reranked the playlist after your first draft.',
          'Write a fresh, concise DJ intro for the FINAL playlist order below.',
          'The first sentence must introduce the first track exactly as the first song.',
          'Do not mention or imply any song outside this final playlist.',
          'Keep the same listener intent and vibe from the original user request.',
          trackContextSection,
          '',
          `Original user request: ${trimmed}`,
          `Previous intro, now stale: ${finalSay ?? ''}`,
          'Final playlist order:',
          ...introPlaylist.slice(0, 12).map((t, i) => `${i + 1}. ${t.title}${t.artist ? ` — ${t.artist}` : ''}`),
          '',
          'Return JSON. Only the say field matters; keep play/candidates empty.',
        ].join('\n')
      : [
          'Rewrite your DJ intro for the track below using the background research provided.',
          'Make it feel informed and personal — 2-3 sentences, warm radio tone.',
          'Introduce the track naturally; weave in one interesting detail from the research.',
          "Don't open with a fact. Don't recite Wikipedia. Make it feel like insider knowledge.",
          trackContextSection,
          '',
          `Track: ${introPlaylist[0]?.title}${introPlaylist[0]?.artist ? ` — ${introPlaylist[0].artist}` : ''}`,
          `Original intro: ${finalSay ?? ''}`,
          '',
          'Return JSON. Only the say field matters; keep play/candidates empty.',
        ].join('\n');

    const introResponse = await generate(systemPrompt, introPrompt).catch(err => {
      console.warn(`[Router:${triggerType}] enriched-intro AI call failed:`, err.message);
      return null;
    });
    if (introResponse?.say && !/…|\.\.\.|Wikipedia notes/i.test(introResponse.say) &&
        /[.!?。！？]["'”’」]?$/u.test(introResponse.say.trim())) {
      finalSay = introResponse.say;
      finalSayChanged = true;
      console.log(`[Router:${triggerType}] ${ts()} enriched intro — say="${finalSay.slice(0, 120)}"`);
    }
  }

  if (opening && (isTuneInRequest || usedCachedSession || (!finalSayChanged && (readyStory || detail)))) {
    const intro = await openingFor(opening, readyStory, detail, finalSay);
    if (abortIfStale()) return { ignored: true };
    finalSayChanged ||= intro !== finalSay;
    finalSay = intro;
  }

  // Safety net: if the generated intro still does not name the actual first
  // playable track, replace it with a deterministic one-track intro rather than
  // allowing stale TTS/text to announce a different song.
  // Run unconditionally (not just when playlistChangedAfterDjDraft) — catches mismatches
  // from any cause: reranking, skips, queue refresh, AI hallucination.
  const alignedIntro = alignIntroToFirstTrack(finalSay, firstTrack);
  if (alignedIntro.changed) {
    finalSay = alignedIntro.say;
    finalSayChanged = true;
    console.log(`[Router:${triggerType}] ${ts()} say/firstTrack mismatch — fallback intro: "${finalSay}"`);
  }

  if (finalSayChanged && shouldSynthesize && !deferUserTts) {
    const corrected = await synthesize(finalSay).catch(err => {
      console.warn(`[Router:${triggerType}] TTS re-synth error:`, err.message);
      return null;
    });
    if (corrected) ttsUrl = corrected.url;
  }

  if (!ttsUrl) {
    if (!finalSayChanged && ttsResult.status === 'fulfilled' && ttsResult.value) {
      ttsUrl = ttsResult.value.url;
      console.log(`[Router:${triggerType}] ${ts()} TTS done → ${ttsUrl}`);
    } else if (!finalSayChanged && ttsResult.status === 'rejected') {
      console.error(`[Router:${triggerType}] ${ts()} TTS error:`, ttsResult.reason?.message);
    } else if (finalSayChanged && shouldSynthesize) {
      console.warn(`[Router:${triggerType}] ${ts()} updated intro has no TTS — suppressing stale pre-rerank audio`);
    }
  }

  djResponse = { ...djResponse, say: finalSay };

  if (!agentActive) addMessage('assistant', finalSay);

  // Record the full queued playlist as a supplementary assistant message so the DJ
  // can answer follow-up questions like "what did you queue?" or "what's next?".
  if (!agentActive && resolvedTracks.length > 0 && triggerType === 'user-chat') {
    const playlistLines = resolvedTracks.slice(0, 20)
      .map((t, i) => `${i + 1}. "${t.resolvedTitle ?? t.title}"${t.resolvedArtist ?? t.artist ? ` by ${t.resolvedArtist ?? t.artist}` : ''}`)
      .join('\n');
    addMessage('assistant', `[Queued playlist:\n${playlistLines}]`);
  }

  console.log(`[Router:${triggerType}] ${ts()} broadcasting — firstTrack="${firstTrack?.resolvedTitle ?? firstTrack?.title ?? 'none'}" videoId=${firstTrack?.videoId ?? 'null'}`);

  if (abortIfStale()) return { ignored: true };

  deliver('dj-response', {
    agent: agentName,
    say: finalSay,
    ttsUrl,
    play: resolvedTracks.length ? resolvedTracks : djResponse.play,
    // Only a foreground user request may nominate a track for immediate
    // playback. Background maintenance still receives the queued tracks, but
    // never a firstTrack that a client could accidentally cold-start.
    firstTrack: triggerType === 'user-chat' ? firstTrack : null,
    reason: djResponse.reason,
    segue: djResponse.segue,
    playIntent: intent,
    trigger: triggerType,   // client uses this to decide immediate vs near-end playback
    ttsPending: ttsDelivery.pending,
    requestId,
  }, { clientId });

  if (deferUserTts && shouldSynthesize) {
    synthesize(finalSay).then(result => {
      console.log(`[Router:${triggerType}] ${ts()} deferred final TTS done → ${result?.url ?? 'null'}`);
      deliver('dj-tts-ready', {
        ttsUrl: result?.url ?? null,
        trigger: triggerType,
        requestId,
      }, { clientId });
    }).catch(err => {
      console.warn(`[Router:${triggerType}] deferred final TTS failed:`, err.message);
      deliver('dj-tts-ready', { ttsUrl: null, trigger: triggerType, requestId }, { clientId });
    });
  }

  // TTS is presentation, not a prerequisite for returning a playable song.
  // If it is still rendering, deliver it as a follow-up event without holding
  // the recommendation API or first-track playback open.
  if (!deferUserTts && !ttsUrl && !finalSayChanged && shouldSynthesize && ttsResult.status === 'pending') {
    ttsPromise.then(result => {
      if (!result?.url) return;
      console.log(`[Router:${triggerType}] ${ts()} deferred TTS done → ${result.url}`);
      deliver('dj-tts-ready', {
        ttsUrl: result.url,
        trigger: triggerType,
        requestId,
      }, { clientId });
    }).catch(err => console.warn(`[Router:${triggerType}] deferred TTS failed:`, err.message));
  }

  return { djResponse, resolvedTracks, ttsUrl, agent: agentName };

  } finally {
    if (aiCallGeneration === myGeneration || currentTriggerType === triggerType) {
      aiCallInFlight = false;
      currentTriggerType = null;
    }
  }
}
