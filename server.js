import { config as dotenvConfig } from 'dotenv';
import express from 'express';
import expressWs from 'express-ws';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { ensureUserDir, seedUserDirFromBundle } from './src/paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env using an absolute path so it works whether cwd is '/', the home
// directory, or anywhere else (as happens when launched from Finder/Electron).
const result = dotenvConfig({ path: path.join(__dirname, '.env') });
if (result.error) {
  console.warn('[Server] .env not found at', path.join(__dirname, '.env'), '— using existing process.env');
} else {
  console.log('[Server] .env loaded from', path.join(__dirname, '.env'));
}

// SEENS_* names are the public app configuration. Keep PORT/HOST as legacy
// fallbacks so existing development and service configurations still work.
// Publish the selected values through the legacy names before route modules are
// loaded because OAuth and device-stream helpers read PORT during import.
const PORT = parseInt(process.env.SEENS_PORT ?? process.env.PORT ?? '7477', 10);
const HOST = process.env.SEENS_IP ?? process.env.HOST ?? '0.0.0.0';
process.env.PORT = String(PORT);
process.env.HOST = HOST;

// Ensure required dirs exist before any module touches them.
// In Electron, SEENS_DATA_DIR points to ~/Library/Application Support/seens-radio/
const DATA_DIR    = process.env.SEENS_DATA_DIR ?? path.join(__dirname, 'data');
const TTS_DIR     = process.env.SEENS_DATA_DIR ? path.join(process.env.SEENS_DATA_DIR, 'tts-cache') : path.join(__dirname, 'tts-cache');
fs.mkdirSync(DATA_DIR,  { recursive: true });
fs.mkdirSync(TTS_DIR,   { recursive: true });
seedUserDirFromBundle();
ensureUserDir();

const app = express();
expressWs(app);

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// CORS for local PWA dev
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

// ─── Static files ─────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.use('/tts', express.static(TTS_DIR));

// ─── Routes ───────────────────────────────────────────────────────────────────
const { default: streamAudioRoute }  = await import('./routes/stream-audio.js');
const { default: chatRoute }         = await import('./routes/chat.js');
const { default: nowRoute }          = await import('./routes/now.js');
const { default: nextRoute }         = await import('./routes/next.js');
const { default: tasteRoute }        = await import('./routes/taste.js');
const { default: planRoute }         = await import('./routes/plan.js');
const { default: settingsRoute }     = await import('./routes/settings.js');
const { default: rerankerRoute }     = await import('./routes/reranker.js');
const { default: transitionRoute }   = await import('./routes/transition.js');
const { default: guideRoute }        = await import('./routes/guide.js');
const { default: restPieceRoute }    = await import('./routes/rest-piece.js');
const { default: restNarrateRoute }  = await import('./routes/rest-narrate.js');
const { default: restChatRoute }     = await import('./routes/rest-chat.js');
const { default: upnpRoute }         = await import('./routes/upnp.js');
const { default: airplayRoute }      = await import('./routes/airplay.js');
const { default: feedbackRoute }     = await import('./routes/feedback.js');
const { default: notifyRoute }       = await import('./routes/notify.js');
const { default: pluginsRoute }          = await import('./routes/plugins.js');
const { default: musicConnectorsRoute }  = await import('./routes/music-connectors.js');
const { default: widgetRoute }           = await import('./routes/widget.js');
const { default: endSessionRoute }       = await import('./routes/end-session.js');
const { default: voiceRoute }             = await import('./routes/voice.js');
const streamHandler                  = (await import('./routes/stream.js')).default;

app.use('/api/stream', streamAudioRoute);
app.use('/api/chat', chatRoute);
app.use('/api/now', nowRoute);
app.use('/api/next', nextRoute);
app.use('/api/taste', tasteRoute);
app.use('/api/plan', planRoute);
app.use('/api/settings', settingsRoute);
app.use('/api/reranker', rerankerRoute);
app.use('/api/eval', (await import('./src/eval-service.js')).default);
app.use('/api/transition', transitionRoute);
app.use('/api/guide', guideRoute);
app.use('/api/rest-piece', restPieceRoute);
app.use('/api/rest-narrate', restNarrateRoute);
app.use('/api/rest-chat', restChatRoute);
app.use('/api/upnp', upnpRoute);
app.use('/api/airplay', airplayRoute);
app.use('/api/feedback', feedbackRoute);
app.use('/api/notify', notifyRoute);
app.use('/api/plugins', pluginsRoute);
app.use('/api/music-connectors', musicConnectorsRoute);
app.use('/api/widget', widgetRoute);
app.use('/api/end-session', endSessionRoute);
app.post('/api/voice/transcribe', express.raw({ type: 'audio/wav', limit: '8mb' }), voiceRoute);
app.ws('/stream', streamHandler);

// Apple Music user token endpoint (POSTed from MusicKit JS in the browser)
app.post('/api/apple-token', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token required' });
  const { saveUserToken } = await import('./auth/apple-auth.js');
  saveUserToken(token);
  const { scheduleConnectedLibrarySync } = await import('./music/sync.js');
  scheduleConnectedLibrarySync('apple');
  res.json({ ok: true });
});

// On-demand music sync
app.post('/api/sync', async (req, res) => {
  try {
    const { syncAll } = await import('./music/sync.js');
    res.json({ ok: true, message: 'Sync started' });
    await syncAll({ force: true }); // run after response
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// OAuth initiation routes (open in popup from Settings UI)
app.get('/api/auth/spotify', async (req, res) => {
  try {
    const { generatePKCE, getAuthUrl } = await import('./auth/spotify-auth.js');
    const { verifier, challenge } = generatePKCE();
    // Store verifier temporarily in prefs so callback server can retrieve it
    const { setPref } = await import('./src/state.js');
    setPref('spotify.pkce_verifier', verifier);
    res.redirect(getAuthUrl(challenge));
  } catch (err) { res.status(500).send(err.message); }
});

app.get('/api/auth/youtube', async (req, res) => {
  try {
    const { getAuthUrl } = await import('./auth/youtube-auth.js');
    res.redirect(getAuthUrl());
  } catch (err) { res.status(500).send(err.message); }
});

// OAuth callbacks (redirect_uri registered with each provider as http://localhost:8080/callback/*)
app.get('/callback/spotify', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('<h2>Error: no code</h2>');
  try {
    const { exchangeCode } = await import('./auth/spotify-auth.js');
    const { getPref } = await import('./src/state.js');
    const verifier = getPref('spotify.pkce_verifier');
    await exchangeCode(code, verifier);
    const { scheduleConnectedLibrarySync } = await import('./music/sync.js');
    scheduleConnectedLibrarySync('spotify');
    res.send('<h2>✓ Spotify connected!</h2><script>window.close()</script>');
  } catch (err) { res.send(`<h2>Error: ${err.message}</h2>`); }
});

app.get('/callback/youtube', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('<h2>Error: no code</h2>');
  try {
    const { exchangeCode } = await import('./auth/youtube-auth.js');
    await exchangeCode(code);
    const { scheduleConnectedLibrarySync } = await import('./music/sync.js');
    scheduleConnectedLibrarySync('youtube');
    res.send('<h2>✓ YouTube connected!</h2><script>window.close()</script>');
  } catch (err) { res.send(`<h2>Error: ${err.message}</h2>`); }
});

app.get('/api/auth/google', async (req, res) => {
  try {
    const { getAuthUrl } = await import('./auth/google-calendar-auth.js');
    res.redirect(getAuthUrl());
  } catch (err) { res.status(500).send(err.message); }
});

app.get('/api/auth/microsoft', async (req, res) => {
  try {
    const { getAuthUrl } = await import('./auth/microsoft-auth.js');
    res.redirect(getAuthUrl());
  } catch (err) { res.status(500).send(err.message); }
});

app.get('/callback/google', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('<h2>Error: no code</h2>');
  try {
    const { exchangeCode } = await import('./auth/google-calendar-auth.js');
    await exchangeCode(code);
    res.send('<h2>✓ Google Calendar connected!</h2><script>window.close()</script>');
  } catch (err) { res.send(`<h2>Error: ${err.message}</h2>`); }
});

app.get('/callback/microsoft', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('<h2>Error: no code</h2>');
  try {
    const { exchangeCode } = await import('./auth/microsoft-auth.js');
    await exchangeCode(code);
    res.send('<h2>✓ Microsoft Calendar connected!</h2><script>window.close()</script>');
  } catch (err) { res.send(`<h2>Error: ${err.message}</h2>`); }
});

// IP-based geolocation fallback (used when browser geolocation is unavailable)
app.get('/api/location', async (req, res) => {
  try {
    const r = await fetch('http://ip-api.com/json/?fields=status,city,regionName,country,lat,lon');
    const data = await r.json();
    if (data.status === 'success') {
      return res.json({ city: data.city, region: data.regionName, country: data.country, lat: data.lat, lon: data.lon });
    }
  } catch {}
  res.status(503).json({ error: 'Location detection unavailable' });
});

app.get('/api/ready', (req, res) => {
  res.json({ app: 'seens-radio', ready: true });
});

app.get('/api/weather', async (req, res) => {
  try {
    const { getWeather } = await import('./src/weather.js');
    const weather = await getWeather();
    res.json({ weather });
  } catch (error) {
    console.warn('[Weather] API failed:', error.message);
    res.status(503).json({ weather: null, error: 'weather unavailable' });
  }
});


// Skip to a specific queue position (used by tray menu)
app.post('/api/queue/skip-to', async (req, res) => {
  const index = parseInt(req.body?.index ?? '0', 10);
  if (index > 0) {
    const { skipToIndex } = await import('./src/state.js');
    skipToIndex(index);
  }
  res.json({ ok: true });
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────
globalThis.SEENS_SERVER_READY = new Promise((resolve, reject) => {
  const server = app.listen(PORT, HOST, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : PORT;
    globalThis.SEENS_SERVER_PORT = actualPort;
    process.env.PORT = String(actualPort);
    console.log(`\n🎙  Seens Radio listening on ${HOST}:${actualPort}\n`);

    // Start the long-running AI agent subprocess — must be first so all
    // subsequent generate() calls route to the persistent session.
    if (process.env.SEENS_BACKGROUND_TASKS !== '0') import('./src/ai/AgentClient.js').then(({ agent }) => {
      agent.start()
        .then(() => agent.reset())
        .then(() => console.log('[Server] AI conversation reset for fresh app session'))
        .catch(err => console.error('[Server] AI agent failed to start:', err.message));
    });

    // Auto-spawn reranker subprocess if it was enabled in a previous session.
    import('./src/reranker.js').then(({ isRerankerEnabled, enableReranker }) => {
      if (isRerankerEnabled()) enableReranker();
    });

    // On startup, always reset session state — a session ends when the server
    // restarts (the DJ has stopped). This also clears the queue so leftover
    // tracks from a previous session don't appear before the user starts a new one.
    import('./src/state.js').then(({ clearSession }) => {
      clearSession();
      console.log('[Server] Session reset on startup — ready for new session');
    });

    if (process.env.SEENS_BACKGROUND_TASKS !== '0') {
      // Start scheduler after server is up
      import('./src/scheduler.js').then(({ startScheduler }) => startScheduler());

      // Background location auto-refresh (runs immediately, then every hour)
      import('./src/location.js').then(({ startLocationRefresh }) => startLocationRefresh());

      // Proactive OAuth token refresh — keeps Spotify/YouTube/Google/Microsoft tokens
      // perpetually valid so scheduled sessions never hit an expired token.
      import('./src/token-refresh.js').then(({ startTokenRefresh }) => startTokenRefresh());

      // Refresh connected Spotify/YouTube/Apple libraries daily so taste and
      // reranker candidates reflect current listening habits.
      import('./music/sync.js').then(({ startPeriodicSync }) => startPeriodicSync());

      // TTS cache pruning once a day
      import('./src/tts.js').then(({ pruneCache }) => {
        pruneCache();
        setInterval(pruneCache, 24 * 60 * 60 * 1000);
      });

    }

    // Hot-reload .env — re-read when the file is manually edited so keys take
    // effect immediately without a server restart.
    try {
      fs.watch(path.join(__dirname, '.env'), () => {
        const r = dotenvConfig({ path: path.join(__dirname, '.env'), override: true });
        if (!r.error) console.log('[Server] .env reloaded');
      });
    } catch { /* file may not exist yet */ }

    // Hot-reload plugins.json — broadcast to all connected clients when the file
    // changes so the Settings panel refreshes without a restart or manual reload.
    import('./src/paths.js').then(({ userPath }) => {
      import('./src/ws-broadcast.js').then(({ broadcast }) => {
        const pluginsFile = userPath('plugins.json');
        let debounce = null;
        try {
          fs.watch(pluginsFile, () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => {
              console.log('[Server] plugins.json changed — notifying clients');
              broadcast('plugins-changed', {});
            }, 200);
          });
        } catch {
          // File may not exist yet; watcher will be set up when first plugin is saved
        }
      });
    });

    resolve(actualPort);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && process.versions.electron) {
      globalThis.SEENS_SERVER_PORT = PORT;
      process.env.PORT = String(PORT);
      console.warn(`[Server] Port ${PORT} already in use — reusing existing local server`);
      resolve(PORT);
      return;
    }
    console.error('[Server] listen failed:', err);
    reject(err);
  });
});

process.on('SIGINT', () => { console.log('\n[Server] Shutting down'); process.exit(0); });
process.on('SIGTERM', () => { console.log('\n[Server] Shutting down'); process.exit(0); });
