import { cachedWeather, getWeather } from './weather.js';
import { listeningProfile } from './listening.js';
import { stories, storyContext, isStoryQuestion, savedStory, openingFor } from './song-story.js';
import { generate, getActiveAgentName, isAgentActive, cancelCurrentCall } from './ai/index.js';
import { freshTracks, sessionMix, songKey } from './session-mix.js';
import { REFERENCE_SIZE, rerank, findSimilar, getCachedPreferenceReference, recommend, isRerankerEnabled } from './reranker.js';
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
  if (spotifyFirst) cachedSession.reason = 'Spotify recommendations with YouTube audio';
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

  // Protect the no-ranker and timeout paths before starting resolution.
  if (autonomous && !usedCachedSession && !djResponse.pluginAction && djResponse.play?.length) {
    const count = djResponse.play.length;
    const eligibleSongs = response => freshTracks([
      ...(response.play ?? []), ...(response.candidates ?? []),
    ], mix.blocked);
    let eligible = eligibleSongs(djResponse);
    if (!eligible.length && cachedSession) {
      djResponse = cachedSession;
      usedCachedSession = true;
      eligible = cachedSession.play;
    } else if (!eligible.length) {
      try {
        djResponse = await generate(systemPrompt, effectiveInput + '\nAll previous choices were repeats. Pick different songs by different artists.');
      } catch (err) {
        return { error: err.message };
      }
      if (abortIfStale()) return { ignored: true };
      eligible = eligibleSongs(djResponse);
      if (!eligible.length) return { error: 'No fresh tracks available for this session.' };
    }
    const play = sessionMix(eligible, count, { seed: mix.seed, recent });
    const selected = new Set(play.map(songKey));
    djResponse = { ...djResponse, play, candidates: eligible.filter(t => !selected.has(songKey(t))) };
  }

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

  // ── Expand candidate pool for reranker ────────────────────────────────────────
  // Merge play + candidates (DJ nominates extra songs without speaking about them).
  // The intro is aligned to the winning track after resolution.
  //
  // When the model returns no candidates (gpt-5.4-mini often ignores the instruction),
  // auto-supplement from the DB using findSimilar on play[0] so the reranker always
  // has a meaningful pool to score — server-side fallback, doesn't rely on model compliance.
  const extraCandidates = djResponse.candidates ?? [];
  let rerankerPool = djResponse.play ?? [];
  if (hasMusicCandidates && extraCandidates.length > 0) {
    const seen = new Set(rerankerPool.map(t => `${t.title}___${t.artist ?? ''}`));
    const fresh = extraCandidates.filter(t => !seen.has(`${t.title}___${t.artist ?? ''}`));
    rerankerPool = [...rerankerPool, ...fresh];
    console.log(`[Router:${triggerType}] ${ts()} reranker pool: ${rerankerPool.length} (${djResponse.play?.length ?? 0} play + ${fresh.length} candidates)`);
  } else if (hasMusicCandidates && !usedCachedSession && isRerankerEnabled() && triggerType !== 'user-chat') {
    // Model returned no candidates — auto-expand the pool so the reranker has
    // enough songs to score. Run both DB sources in parallel (fast KNN lookups,
    // no model inference) and merge unique results.
    const seedTrack = djResponse.play[0];
    const [similarResults, recommendResults] = await Promise.all([
      findSimilar({ title: seedTrack.title, artist: seedTrack.artist ?? '' }, 15).catch(() => null),
      recommend(15).catch(() => null),
    ]);

    const seen = new Set(rerankerPool.map(t => `${t.title}___${t.artist ?? ''}`));
    const merged = [];
    const sources = [];
    for (const [results, label] of [[similarResults, 'findSimilar'], [recommendResults, 'recommend']]) {
      if (!results?.length) continue;
      const fresh = results.filter(r => !seen.has(`${r.title}___${r.artist ?? ''}`))
        .map(r => ({ title: r.title, artist: r.artist, source: r.source ?? 'any' }));
      for (const t of fresh) { seen.add(`${t.title}___${t.artist ?? ''}`); merged.push(t); }
      if (fresh.length) sources.push(`${fresh.length} via ${label}`);
    }

    if (merged.length) {
      rerankerPool = [...rerankerPool, ...merged];
      console.log(`[Router:${triggerType}] ${ts()} reranker pool: ${rerankerPool.length} (${djResponse.play?.length ?? 0} play + ${sources.join(', ')} DB auto-candidates)`);
    } else {
      console.log(`[Router:${triggerType}] ${ts()} reranker pool: ${rerankerPool.length} (no DB candidates — reranker not seeded or no taste data yet)`);
    }
  }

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

  rerankerPool = freshTracks(rerankerPool, mix.blocked);

  // Decide whether the taste reranker should run.
  //   • Background auto-fill / DJ recommendation → always rerank (improves variety)
  //   • user-chat (any kind) → skip taste reranker; the DJ's picks and the
  //     findSimilar enrichment above already serve the user's explicit intent.
  const shouldRerank = hasMusicCandidates && isRerankerEnabled() &&
    triggerType !== 'user-chat' && !usedCachedSession;

  // Reranker is optional. Give it a short foreground budget; if it is cold,
  // unavailable, crashed, or slow, keep the DJ-generated playlist/intro instead
  // of holding playback for the full model/RPC timeout.
  const RERANK_SOFT_TIMEOUT_MS = 20_000;
  const optionalRerank = shouldRerank
    ? new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          console.warn(`[Router:${triggerType}] ${ts()} reranker soft-timeout — using DJ playlist directly`);
          resolve(null);
        }, RERANK_SOFT_TIMEOUT_MS);
        rerank(rerankerPool)
          .then(result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
          })
          .catch(err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            console.warn(`[Router:${triggerType}] ${ts()} reranker unavailable — using DJ playlist directly:`, err.message);
            resolve(null);
          });
      })
    : Promise.resolve(null);

  const progressiveResolution = (triggerType === 'user-chat' || usedCachedSession) && hasMusicCandidates
    ? resolveTracksProgressively(djResponse.play)
    : null;
  const resolvePromise = progressiveResolution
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

  console.log(`[Router:${triggerType}] ${ts()} starting resolve + TTS + optional reranker in parallel${progressiveResolution ? ' (first track foreground; queue background)' : ''}${!shouldSynthesize ? ' (TTS skipped — text-only Q&A)' : ''}`);
  const [resolveResult, rerankResult] = await Promise.allSettled([
    resolvePromise,
    optionalRerank,
  ]);

  // ── Apply reranker ordering to resolved tracks ────────────────────────────────
  // The reranker owns the final playable order. Earlier versions locked play[0]
  // because the DJ intro was generated before reranking, but that made the UI
  // ignore the top reranker result. We now reorder the queue by reranker score and
  // correct the spoken intro later if the first playable track changes.

  // ── Score threshold + retry loop ─────────────────────────────────────────────
  // Songs are filtered by reranker_score >= threshold (configurable via settings).
  // When no fill songs pass (and trigger is background), DJ is re-called up to
  // RERANK_MAX_RETRIES times. After all retries, the reranker DB fallback fires.
  // The top reranked playable song is allowed to become first.

  const RERANK_MAX_RETRIES = 3;
  const _thresholdRaw = getPref('reranker.score_threshold', null);
  const scoreThreshold = _thresholdRaw !== null ? parseFloat(_thresholdRaw) : null;

  function _applyThreshold(ranked) {
    if (!ranked?.length) return [];
    // Keep the reranker's real top songs, including AI candidates and DB
    // auto-candidates. We resolve the final reranked playlist after scoring, so
    // candidates are playable instead of serving as score-only context.
    const fill = ranked;
    if (scoreThreshold === null) return fill;        // no threshold — return all
    return fill.filter(t => (t.reranker_score ?? 0) >= scoreThreshold);
  }

  // First attempt result
  let finalDjResponse = djResponse;
  let finalRanked     = null;
  let dbFallbackSongs = null;   // set when DB recommend() was used — needs fresh resolve

  if (rerankResult.status === 'fulfilled' && rerankResult.value?.length) {
    const ranked    = rerankResult.value;
    const playLen   = djResponse.play?.length ?? ranked.length;
    const aiOrder    = (djResponse.play ?? []).slice(0, 5).map(t => `"${t.title}"`).join(' → ');
    const rerankOrder = ranked.slice(0, 5).map(t => `"${t.title}"`).join(' → ');
    const dropped    = ranked.length - playLen;
    console.log(`[Router:${triggerType}] ${ts()} reranker done — pool ${ranked.length} → keep ${playLen}${dropped > 0 ? ` (dropped ${dropped} low-score)` : ''} | AI order: ${aiOrder}`);
    console.log(`[Router:${triggerType}] ${ts()} reranker done — top: "${ranked[0]?.title}" by ${ranked[0]?.artist} | reranked: ${rerankOrder}`);

    let qualifiedFill = _applyThreshold(ranked);

    // Retry loop: only for background triggers (not user-chat, where the user explicitly asked)
    const canRetry = triggerType !== 'user-chat' && scoreThreshold !== null;
    if (qualifiedFill.length === 0 && canRetry) {
      const rejectedSongs = new Set(rerankerPool.map(songKey));
      let retries = 1;

      while (retries < RERANK_MAX_RETRIES && qualifiedFill.length === 0) {
        console.log(`[Router:${triggerType}] ${ts()} reranker: no songs above threshold ${scoreThreshold} — retry ${retries}/${RERANK_MAX_RETRIES - 1}`);
        const rejectedList = [...rejectedSongs].slice(0, 20).join(', ');
        const retryMsg = (
          `The recommendation engine rejected all previous candidates (scores below threshold). ` +
          `Please suggest a completely different set of songs. ` +
          `Avoid these previously rejected songs: ${rejectedList}. ` +
          `Build a full session with play list and plenty of candidates.`
        );
        let retryDjResponse;
        try {
          retryDjResponse = await generate(systemPrompt, retryMsg);
        } catch (err) {
          console.warn(`[Router:${triggerType}] retry AI call failed:`, err.message);
          break;
        }
        const retryPool = freshTracks([
          ...(retryDjResponse.play ?? []), ...(retryDjResponse.candidates ?? []),
        ], mix.blocked).filter(t => !rejectedSongs.has(songKey(t)));
        if (!retryPool.length) {
          retries++;
          continue;
        }

        const retryRanked = await rerank(retryPool).catch(() => null);
        if (retryRanked?.length) {
          qualifiedFill = _applyThreshold(retryRanked);
          if (qualifiedFill.length > 0) {
            finalDjResponse = retryDjResponse;
            console.log(`[Router:${triggerType}] ${ts()} retry ${retries} succeeded — ${qualifiedFill.length} songs above threshold`);
          }
        }
        for (const t of retryPool) rejectedSongs.add(songKey(t));
        retries++;
      }

      // DB fallback: ask reranker to recommend from its own library
      if (qualifiedFill.length === 0) {
        console.log(`[Router:${triggerType}] ${ts()} all retries exhausted — falling back to reranker DB recommendation`);
        const dbSongs = freshTracks(await recommend(Math.max(REFERENCE_SIZE, playLen)).catch(() => null) ?? [], mix.blocked);
        if (dbSongs?.length) {
          qualifiedFill = dbSongs.map(s => ({ title: s.title, artist: s.artist, source: s.source ?? 'any', reranker_score: s.reranker_score }));
          dbFallbackSongs = qualifiedFill;   // flag for re-resolve after loop
          console.log(`[Router:${triggerType}] ${ts()} DB fallback: ${qualifiedFill.length} songs from reranker library — will search + download via yt-dlp`);
        } else {
          console.warn(`[Router:${triggerType}] ${ts()} DB fallback empty — using raw reranked list`);
          qualifiedFill = ranked;
        }
      }
    }

    const finalPlay = sessionMix(qualifiedFill, playLen, mix);
    finalDjResponse = { ...finalDjResponse, play: finalPlay };
    finalRanked = ranked;

  } else if (rerankResult.status === 'rejected') {
    console.warn(`[Router:${triggerType}] reranker skipped:`, rerankResult.reason?.message);
  }

  // Use finalDjResponse from here on (may differ from original djResponse after retries)
  djResponse = finalDjResponse;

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

  // If reranker changed the final playlist, resolve that final order now. The
  // parallel resolve above only covered the original DJ play[] list, before
  // candidates/DB recommendations were allowed to win.
  const needsFreshResolve = (finalRanked?.length || dbFallbackSongs?.length) && djResponse.play?.length;
  if (needsFreshResolve) {
    try {
      if (abortIfStale()) return { ignored: true };
      console.log(`[Router:${triggerType}] ${ts()} resolving final reranked playlist (${djResponse.play.length} songs) via yt-dlp`);
      resolvedTracks = await resolveTracksOrdered(djResponse.play);
      if (abortIfStale()) return { ignored: true };
      addToQueue(resolvedTracks);
      console.log(`[Router:${triggerType}] ${ts()} final reranked resolve done — ${resolvedTracks.length}/${djResponse.play?.length ?? 0} tracks queued (intent=${intent})`);
      prewarmTracks(resolvedTracks);
    } catch (err) {
      console.warn(`[Router:${triggerType}] ${ts()} final reranked resolve failed:`, err.message);
      try { addToQueue(djResponse.play.map(t => ({ source: t.source ?? 'any', title: t.title, artist: t.artist ?? '', uri: null }))); } catch {}
    }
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
    try { addToQueue(djResponse.play.map(t => ({ source: t.source ?? 'any', title: t.title, artist: t.artist ?? '', uri: null }))); } catch {}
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
