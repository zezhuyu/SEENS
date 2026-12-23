import { canonicalSongId } from './recording-identity.js';
import { songKey } from './session-mix.js';
import { buildRepeatInputs } from './repeat-policy.js';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Use SEENS_DATA_DIR (set by Electron to userData) so writes land in
// ~/Library/Application Support/seens-radio/ instead of inside the app bundle.
const DATA_DIR = process.env.SEENS_DATA_DIR ?? path.join(__dirname, '../data');
const DB_PATH = path.join(DATA_DIR, 'state.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);

// ─── Schema ───────────────────────────────────────────────────────────────────
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS messages (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    role     TEXT NOT NULL,
    content  TEXT NOT NULL,
    ts       INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS plays (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id  TEXT,
    source    TEXT NOT NULL,
    title     TEXT NOT NULL,
    artist    TEXT,
    played_at INTEGER NOT NULL DEFAULT (unixepoch()),
    outcome_sent INTEGER NOT NULL DEFAULT 0,
    replay_of INTEGER
  );

  CREATE TABLE IF NOT EXISTS queue (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    position        INTEGER NOT NULL,
    track_id        TEXT,
    source          TEXT NOT NULL,
    title           TEXT NOT NULL,
    artist          TEXT,
    uri             TEXT,
    video_id        TEXT,
    stream_url      TEXT,
    preview_url     TEXT,
    artwork_url     TEXT,
    resolved_title  TEXT,
    resolved_artist TEXT,
    added_at        INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS prefs (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS plan (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    date          TEXT NOT NULL UNIQUE,
    schedule_json TEXT NOT NULL,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- Every track the DJ has ever suggested (used to avoid repetition)
  CREATE TABLE IF NOT EXISTS suggestions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id     TEXT,
    title        TEXT NOT NULL,
    artist       TEXT NOT NULL DEFAULT '',
    suggested_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- User like / dislike feedback per track (upserted by title+artist)
  CREATE TABLE IF NOT EXISTS feedback (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT,
    title      TEXT NOT NULL,
    artist     TEXT NOT NULL DEFAULT '',
    rating     TEXT NOT NULL CHECK(rating IN ('like','dislike')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE(title, artist)
  );

  -- Tracks the user manually skipped (next/prev button while playing)
  CREATE TABLE IF NOT EXISTS skips (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT,
    title      TEXT NOT NULL,
    artist     TEXT NOT NULL DEFAULT '',
    skipped_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
`);

// ─── Migrations ───────────────────────────────────────────────────────────────
// Add columns that may not exist in older DB files
const playCols = db.prepare("PRAGMA table_info(plays)").all().map(r => r.name);
if (!playCols.includes('outcome_sent')) {
  db.exec('ALTER TABLE plays ADD COLUMN outcome_sent INTEGER NOT NULL DEFAULT 0');
}
if (!playCols.includes('outcome')) db.exec('ALTER TABLE plays ADD COLUMN outcome TEXT');
if (!playCols.includes('listen_frac')) db.exec('ALTER TABLE plays ADD COLUMN listen_frac REAL');
if (!playCols.includes('replay_of')) db.exec('ALTER TABLE plays ADD COLUMN replay_of INTEGER');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS plays_replay_of ON plays(replay_of) WHERE replay_of IS NOT NULL');
const queueCols = db.prepare("PRAGMA table_info(queue)").all().map(r => r.name);
if (!queueCols.includes('duration_ms')) db.exec('ALTER TABLE queue ADD COLUMN duration_ms INTEGER');
for (const col of ['video_id', 'stream_url', 'preview_url', 'artwork_url', 'resolved_title', 'resolved_artist']) {
  if (!queueCols.includes(col)) {
    db.exec(`ALTER TABLE queue ADD COLUMN ${col} TEXT`);
    console.log(`[DB] Migrated: added queue.${col}`);
  }
}

if (!playCols.includes('decision_id')) db.exec('ALTER TABLE plays ADD COLUMN decision_id INTEGER');
if (!queueCols.includes('decision_id')) db.exec('ALTER TABLE queue ADD COLUMN decision_id INTEGER');
if (!queueCols.includes('decision_song_key')) db.exec('ALTER TABLE queue ADD COLUMN decision_song_key TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY, trigger TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    profile_version INTEGER, scorer_version TEXT, pool_size INTEGER NOT NULL,
    fallback_reason TEXT, cache_status TEXT
  );
  CREATE TABLE IF NOT EXISTS decision_items (
    decision_id INTEGER NOT NULL REFERENCES decisions(id), rank INTEGER NOT NULL,
    song_key TEXT NOT NULL, source TEXT, score REAL, adjustments_json TEXT, breakdown_json TEXT,
    selected INTEGER NOT NULL, exclusion_reason TEXT, resolved_video_id TEXT, resolved_title TEXT,
    PRIMARY KEY(decision_id, rank)
  );
`);
export const recordDecision = db.transaction(record => {
  const id = Number(db.prepare(`INSERT INTO decisions
    (trigger,profile_version,scorer_version,pool_size,fallback_reason,cache_status)
    VALUES (@trigger,@profile_version,@scorer_version,@pool_size,@fallback_reason,@cache_status)`).run(record).lastInsertRowid);
  const insert = db.prepare(`INSERT INTO decision_items
    (decision_id,rank,song_key,source,score,adjustments_json,breakdown_json,selected,exclusion_reason,resolved_video_id,resolved_title)
    VALUES (@decision_id,@rank,@song_key,@source,@score,@adjustments_json,@breakdown_json,@selected,@exclusion_reason,@resolved_video_id,@resolved_title)`);
  for (const item of record.items) insert.run({...item, decision_id: id});
  return id;
});
export function listDecisions(limit = 20) {
  return db.prepare('SELECT * FROM decisions ORDER BY id DESC LIMIT ?').all(limit);
}
export function getDecision(id) {
  const decision = db.prepare('SELECT * FROM decisions WHERE id=?').get(id);
  return decision ? {...decision, items: db.prepare('SELECT * FROM decision_items WHERE decision_id=? ORDER BY rank').all(id)} : null;
}
export function updateDecisionRecording(row, videoId, title) {
  if (row.decision_id) db.prepare('UPDATE decision_items SET resolved_video_id=?, resolved_title=? WHERE decision_id=? AND song_key=?')
    .run(videoId ?? null, title ?? null, row.decision_id, row.decision_song_key);
}
export function markDecisionUnavailable(row) {
  if (row.decision_id) db.prepare("UPDATE decision_items SET selected=0, exclusion_reason='unavailable' WHERE decision_id=? AND song_key=?")
    .run(row.decision_id, row.decision_song_key);
}
export function getPoolInputs() {
  const plays = db.prepare('SELECT title,artist,played_at,outcome,listen_frac FROM plays ORDER BY played_at DESC,id DESC').all();
  const nowSec = Math.floor(Date.now() / 1000);
  const startedAt = parseInt(getPref('session.started_at', '0')) || 0;
  const since = startedAt > 0 ? startedAt : nowSec - 3 * 3600;
  const { penalties } = buildRepeatInputs(plays, nowSec, startedAt);
  const sessionPlays = plays.filter(p => p.played_at >= since);
  const heard = plays.map(canonicalSongId).filter(Boolean);
  const known = new Set(heard);
  const dislikes = db.prepare("SELECT title,artist FROM feedback WHERE rating='dislike'").all();
  const suggested = getRecentSuggestions(2000).filter(t => !known.has(canonicalSongId(t))).slice(0, 200);
  const queued = getQueueTracks();
  const artistCounts = {};
  for (const track of queued.slice(-9)) {
    const artist = track.artist?.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (artist) artistCounts[artist] = (artistCounts[artist] ?? 0) + 1;
  }
  return { recent: sessionPlays, repeatPenalties: penalties, heard: plays, exclusions: [...queued, ...dislikes], suggested, artistCounts };
}

// ─── Prefs ────────────────────────────────────────────────────────────────────
export function getPref(key, fallback = null) {
  const row = db.prepare('SELECT value FROM prefs WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setPref(key, value) {
  db.prepare('INSERT OR REPLACE INTO prefs (key, value) VALUES (?, ?)').run(key, String(value));
}

// ─── Messages ─────────────────────────────────────────────────────────────────
export function addMessage(role, content) {
  db.prepare('INSERT INTO messages (role, content) VALUES (?, ?)').run(role, content);
}

export function getRecentMessages(limit = 10) {
  return db.prepare('SELECT role, content FROM messages ORDER BY id DESC LIMIT ?').all(limit).reverse();
}

const SESSION_MOODS  = ['nostalgic','energetic','dreamy','melancholic','uplifting','introspective','euphoric','raw'];
const SESSION_LENSES = ['deep cut','B-side','underrated gem','recent release','live version era','debut album feel'];
const MOOD_LABELS = {
  nostalgic: 'nostalgic',
  energetic: 'high energy',
  dreamy: 'dreamy',
  melancholic: 'melancholic',
  uplifting: 'happy',
  introspective: 'reflective',
  euphoric: 'euphoric',
  raw: 'raw',
  calm: 'calm',
  focused: 'focused',
};

// Mark the start of a new listening session (recorded as unix epoch in prefs)
export function setSessionStart() {
  setPref('session.playback_history', '[]');
  setPref('session.started_at', String(Math.floor(Date.now() / 1000)));
  setPref('session.context', '');
  // Pick a mood seed once per session so recommendations stay tonally consistent.
  for (const [key, choices] of Object.entries({'session.mood_seed': SESSION_MOODS, 'session.mood_lens': SESSION_LENSES})) {
    const previous = getPref(key);
    const available = choices.filter(choice => choice !== previous);
    setPref(key, available[Math.floor(Math.random() * available.length)]);
  }
}

export function getSessionMood() {
  return {
    seed: getPref('session.mood_seed') || SESSION_MOODS[new Date().getMinutes() % SESSION_MOODS.length],
    lens: getPref('session.mood_lens') || SESSION_LENSES[Math.floor(new Date().getSeconds() / 10) % SESSION_LENSES.length],
  };
}

export function getSessionMoodLabel() {
  const energyPref = getPref('mood.energy', 'auto');
  if (energyPref && energyPref !== 'auto') {
    return MOOD_LABELS[energyPref] ?? energyPref;
  }
  const { seed } = getSessionMood();
  return MOOD_LABELS[seed] ?? seed;
}

// DJ-extracted summary of what the user is doing / their mood for this session
export function getSessionContext() {
  return getPref('session.context', '') || null;
}

export function setSessionContext(context) {
  if (typeof context === 'string' && context.trim()) {
    setPref('session.context', context.trim());
  }
}

// All messages since the current session started (falls back to recent messages if no session marked)
export function getSessionMessages(max = 30) {
  const startedAt = parseInt(getPref('session.started_at', '0')) || 0;
  if (!startedAt) return getRecentMessages(max);
  return db.prepare(
    'SELECT role, content FROM messages WHERE ts >= ? ORDER BY id DESC LIMIT ?'
  ).all(startedAt, max).reverse();
}

// ─── Queue ────────────────────────────────────────────────────────────────────

// All tracks currently in the queue (not yet played) — used to prevent re-suggestions
export function getQueueTracks() {
  return db.prepare('SELECT title, artist FROM queue ORDER BY position ASC').all();
}

const QUEUE_INSERT_SQL = `
  INSERT INTO queue
    (position, track_id, source, title, artist, uri, video_id, stream_url, preview_url, artwork_url, resolved_title, resolved_artist, duration_ms, decision_id, decision_song_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

function insertTrack(stmt, pos, t) {
  stmt.run(
    pos,
    t.id ?? null,
    t.source ?? 'any',
    t.resolvedTitle ?? t.title,
    t.resolvedArtist ?? t.artist ?? null,
    t.uri ?? null,
    t.videoId ?? null,
    t.streamUrl ?? null,
    t.previewUrl ?? null,
    t.artworkUrl ?? null,
    t.resolvedTitle ?? null,
    t.resolvedArtist ?? null,
    t.durationMs ?? null,
    t.decisionId ?? t.decision_id ?? null,
    t.selection_key ?? t.decision_song_key ?? canonicalSongId(t),
  );
}

// A resolved YouTube track and a Spotify nomination can describe the same song.
// A front insertion promotes an existing request. Appends keep its original place.
function uniqueQueueTracks(tracks, front) {
  const queued = db.prepare('SELECT * FROM queue').all();
  const seen = new Set();
  const result = [];
  for (const track of tracks) {
    const key = songKey({title:track.resolvedTitle ?? track.title,artist:track.resolvedArtist ?? track.artist});
    if (seen.has(key) || (track.videoId && seen.has(track.videoId))) continue;
    seen.add(key);
    if (track.videoId) seen.add(track.videoId);
    const matches = queued.filter(row => songKey(row) === key || (track.videoId && row.video_id === track.videoId));
    if (matches.length && !front) continue;
    for (const row of matches) db.prepare('DELETE FROM queue WHERE id = ?').run(row.id);
    const playable = matches.find(row => row.stream_url || row.preview_url);
    result.push(playable && !track.streamUrl && !track.previewUrl ? {
      ...track,videoId:playable.video_id,streamUrl:playable.stream_url,previewUrl:playable.preview_url,
      artworkUrl:playable.artwork_url,
    } : track);
  }
  return result;
}

// Replace only the original, still-queued occurrence at its existing position.
export const replaceUnavailableQueueItem = db.transaction((row, replacement, record = null) => {
  const current = db.prepare('SELECT * FROM queue WHERE id=? AND video_id IS ?').get(row.id, row.video_id ?? null);
  if (!current) return false;
  if (replacement) {
    const duplicate = db.prepare('SELECT * FROM queue WHERE id != ?').all(row.id).some(other =>
      canonicalSongId(other) === canonicalSongId(replacement) ||
      (replacement.videoId && other.video_id === replacement.videoId));
    if (duplicate) return false;
  }
  if (!removeQueueItem(row.id, row.video_id ?? null)) return false;
  if (record) {
    const decisionId = recordDecision(record);
    if (replacement) replacement = {...replacement, decisionId};
  }
  markDecisionUnavailable(row);
  if (replacement) insertTrack(db.prepare(QUEUE_INSERT_SQL), current.position, replacement);
  return true;
});

export function enqueue(tracks) {
  tracks = uniqueQueueTracks(tracks,false);
  const maxRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM queue').get();
  let pos = Number(maxRow.m);
  const insert = db.prepare(QUEUE_INSERT_SQL);
  for (const t of tracks) insertTrack(insert, ++pos, t);
}

// Insert tracks at the front of the queue (before existing items)
export const enqueueNext = db.transaction(tracks => {
  tracks = uniqueQueueTracks(tracks,true);
  if (!tracks.length) return;
  const minRow = db.prepare('SELECT COALESCE(MIN(position), 1) AS m FROM queue').get();
  let pos = Number(minRow.m) - tracks.length;
  const insert = db.prepare(QUEUE_INSERT_SQL);
  for (const t of tracks) insertTrack(insert, pos++, t);
});

export function hydrateQueuedTracks(tracks) {
  const update = db.prepare(`
    UPDATE queue SET
      track_id = ?, source = ?, title = ?, artist = ?, uri = ?, video_id = ?,
      stream_url = ?, preview_url = ?, artwork_url = ?, resolved_title = ?, resolved_artist = ?, duration_ms = ?
    WHERE lower(title) = lower(?) AND lower(COALESCE(artist, '')) = lower(?)
  `);
  for (const track of tracks) {
    const row = db.prepare("SELECT decision_id, decision_song_key FROM queue WHERE lower(title)=lower(?) AND lower(COALESCE(artist,''))=lower(?)").get(track.title, track.artist ?? '');
    if (row?.decision_id) updateDecisionRecording(row, track.videoId, track.resolvedTitle ?? track.title);
    update.run(
      track.id ?? null,
      track.source ?? 'any',
      track.resolvedTitle ?? track.title,
      track.resolvedArtist ?? track.artist ?? null,
      track.uri ?? null,
      track.videoId ?? null,
      track.streamUrl ?? null,
      track.previewUrl ?? null,
      track.artworkUrl ?? null,
      track.resolvedTitle ?? null,
      track.resolvedArtist ?? null,
      track.durationMs ?? null,
      track.title,
      track.artist ?? '',
    );
  }
}

function playbackHistory() {
  try { return JSON.parse(getPref('session.playback_history','[]')); } catch { return []; }
}

export const previousTrack = db.transaction(() => {
  const history = playbackHistory();
  if (history.length < 2) return null;
  const current = history.pop();
  const previous = history.at(-1);
  enqueueNext([current]);
  setPref('session.playback_history', JSON.stringify(history));
  const { lastInsertRowid } = db.prepare('INSERT INTO plays (track_id, source, title, artist, decision_id) VALUES (?, ?, ?, ?, ?)').run(
    previous.id, previous.source, previous.resolvedTitle ?? previous.title, previous.resolvedArtist ?? previous.artist, previous.decisionId ?? previous.decision_id ?? null
  );
  return { ...previous, playId: Number(lastInsertRowid) };
});

export const dequeue = db.transaction(() => {
  const row = db.prepare('SELECT * FROM queue ORDER BY position ASC LIMIT 1').get();
  if (!row) return null;
  db.prepare('DELETE FROM queue WHERE id = ?').run(row.id);
  const { lastInsertRowid } = db.prepare('INSERT INTO plays (track_id, source, title, artist, decision_id) VALUES (?, ?, ?, ?, ?)').run(
    row.track_id, row.source, row.resolved_title ?? row.title, row.resolved_artist ?? row.artist, row.decision_id
  );
  // Normalize snake_case DB columns → camelCase for the player
  const track = {
    ...row,
    playId: Number(lastInsertRowid),
    videoId:        row.video_id,
    durationMs:     row.duration_ms,
    streamUrl:      row.stream_url,
    previewUrl:     row.preview_url,
    artworkUrl:     row.artwork_url,
    resolvedTitle:  row.resolved_title  ?? row.title,
    resolvedArtist: row.resolved_artist ?? row.artist,
  };
  if (track.streamUrl || track.previewUrl) {
    const history = playbackHistory();
    history.push({...track,id:row.track_id});
    setPref('session.playback_history', JSON.stringify(history.slice(-30)));
  }
  return track;
});

export function peekNext(limit = 2) {
  return db.prepare('SELECT * FROM queue ORDER BY position ASC LIMIT ?').all(limit);
}

export function clearQueue() {
  db.prepare('DELETE FROM queue').run();
}

// Clear queue + reset session state — called when the user ends a session.
export function clearSession() {
  setPref('session.playback_history', '[]');
  db.prepare('DELETE FROM queue').run();
  db.prepare("INSERT OR REPLACE INTO prefs (key, value) VALUES ('session.started_at', '0')").run();
  db.prepare("INSERT OR REPLACE INTO prefs (key, value) VALUES ('session.context', '')").run();
}

// Drop one upcoming song, only while it still has the recording that failed to load.
export function removeQueueItem(id, videoId = null) {
  return db.prepare('DELETE FROM queue WHERE id = ? AND video_id IS ?').run(id, videoId).changes === 1;
}

// Remove the first n items from the queue so the item at index n becomes next
export function skipToIndex(n) {
  if (n <= 0) return;
  const rows = db.prepare('SELECT id FROM queue ORDER BY position ASC LIMIT ?').all(n);
  if (!rows.length) return;
  const placeholders = rows.map(() => '?').join(',');
  db.prepare(`DELETE FROM queue WHERE id IN (${placeholders})`).run(rows.map(r => r.id));
}

// ─── Plays ────────────────────────────────────────────────────────────────────
export function getRecentPlays(limit = 20) {
  return db.prepare('SELECT * FROM plays ORDER BY played_at DESC, id DESC LIMIT ?').all(limit);
}

// ─── Suggestions ─────────────────────────────────────────────────────────────
export function recordSuggestions(tracks) {
  const stmt = db.prepare('INSERT INTO suggestions (video_id, title, artist) VALUES (?, ?, ?)');
  for (const t of tracks) {
    stmt.run(
      t.videoId ?? t.video_id ?? null,
      t.resolvedTitle ?? t.title,
      t.resolvedArtist ?? t.artist ?? '',
    );
  }
}

// Returns deduplicated recent suggestions (latest first, by title+artist)
export function getRecentSuggestions(limit = 60) {
  return db.prepare(`
    SELECT title, artist FROM (
      SELECT title, artist, MAX(suggested_at) AS last
      FROM suggestions
      GROUP BY lower(title), lower(artist)
      ORDER BY last DESC
    ) LIMIT ?
  `).all(limit);
}

// All unique suggestions made in the current session (since session.started_at).
// Falls back to today's suggestions when no session has been started.
// Used as the strict same-session dedup block — the AI must never repeat these.
export function getSessionSuggestions() {
  const startedAt = parseInt(getPref('session.started_at', '0')) || 0;
  if (!startedAt) return getTodaySuggestions();
  return db.prepare(`
    SELECT title, artist FROM (
      SELECT title, artist, MAX(suggested_at) AS last
      FROM suggestions
      WHERE suggested_at >= ?
      GROUP BY lower(title), lower(artist)
      ORDER BY last DESC
    )
  `).all(startedAt);
}

// All unique suggestions made today (local time)
export function getTodaySuggestions() {
  return db.prepare(`
    SELECT title, artist FROM (
      SELECT title, artist, MAX(suggested_at) AS last
      FROM suggestions
      WHERE date(suggested_at, 'unixepoch', 'localtime') = date('now', 'localtime')
      GROUP BY lower(title), lower(artist)
      ORDER BY last DESC
    )
  `).all();
}

// Suggestions before the current session, going back N days — hard block to prevent cross-session repeats.
// Uses session.started_at as the cutoff so same-day earlier sessions are also covered.
export function getRecentCrossSessionSuggestions(days = 7, limit = 300) {
  const sessionStart = parseInt(getPref('session.started_at', '0')) || Math.floor(Date.now() / 1000);
  const cutoff = sessionStart - days * 86400;
  return db.prepare(`
    SELECT title, artist FROM (
      SELECT title, artist, MAX(suggested_at) AS last
      FROM suggestions
      WHERE suggested_at < ?
        AND suggested_at >= ?
      GROUP BY lower(title), lower(artist)
      ORDER BY last DESC
    ) LIMIT ?
  `).all(sessionStart, cutoff, limit);
}

// Suggestions older than 7 days before the current session — softer signal, style awareness only
export function getCrossSessionSuggestions(limit = 75) {
  const sessionStart = parseInt(getPref('session.started_at', '0')) || Math.floor(Date.now() / 1000);
  const cutoff = sessionStart - 7 * 86400;
  return db.prepare(`
    SELECT title, artist FROM (
      SELECT title, artist, MAX(suggested_at) AS last
      FROM suggestions
      WHERE suggested_at < ?
      GROUP BY lower(title), lower(artist)
      ORDER BY last DESC
    ) LIMIT ?
  `).all(cutoff, limit);
}

// Feedback aggregated by artist — stronger signal than per-track lists
// Includes skip counts as a soft-negative signal alongside explicit dislikes
export function getArtistFeedback() {
  return db.prepare(`
    SELECT
      artist,
      SUM(CASE WHEN rating = 'like'    THEN 1 ELSE 0 END) AS likes,
      SUM(CASE WHEN rating = 'dislike' THEN 1 ELSE 0 END) AS dislikes
    FROM feedback
    WHERE trim(artist) != ''
    GROUP BY lower(trim(artist))
    ORDER BY likes DESC, dislikes DESC
  `).all();
}

// ─── Rest Pieces ──────────────────────────────────────────────────────────────
// Rolling list of recently shown rest pieces stored in prefs as JSON.
export function recordRestPiece({ title, artist, cat }) {
  let recent = [];
  try { recent = JSON.parse(getPref('rest.recent_pieces', '[]')); } catch {}
  recent.push({ title, artist, cat });
  setPref('rest.recent_pieces', JSON.stringify(recent.slice(-30))); // keep last 30
}

export function getRecentRestPieces() {
  try { return JSON.parse(getPref('rest.recent_pieces', '[]')); } catch { return []; }
}

export function recordSkip({ videoId, title, artist }) {
  db.prepare('INSERT INTO skips (video_id, title, artist) VALUES (?, ?, ?)')
    .run(videoId ?? null, title, artist ?? '');
}

// Most-skipped tracks recently — strong signal to avoid similar music
export function getRecentSkips(limit = 30) {
  return db.prepare(`
    SELECT title, artist, COUNT(*) AS skip_count
    FROM skips
    WHERE skipped_at >= unixepoch() - 7 * 86400
    GROUP BY lower(title), lower(artist)
    ORDER BY skip_count DESC
    LIMIT ?
  `).all(limit);
}

// ─── Feedback ─────────────────────────────────────────────────────────────────
export function recordFeedback({ videoId, title, artist, rating }) {
  db.prepare(`
    INSERT INTO feedback (video_id, title, artist, rating)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(title, artist) DO UPDATE
      SET rating = excluded.rating, video_id = excluded.video_id, created_at = unixepoch()
  `).run(videoId ?? null, title, artist ?? '', rating);
}

export function getRecentFeedback(limit = 40) {
  return db.prepare(
    'SELECT title, artist, rating FROM feedback ORDER BY created_at DESC LIMIT ?'
  ).all(limit);
}

// ─── Plan ─────────────────────────────────────────────────────────────────────
export function savePlan(date, schedule) {
  db.prepare('INSERT OR REPLACE INTO plan (date, schedule_json) VALUES (?, ?)').run(date, JSON.stringify(schedule));
}

export function getTodayPlan() {
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare('SELECT * FROM plan WHERE date = ?').get(today);
  return row ? JSON.parse(row.schedule_json) : null;
}

// ─── Temporal plays profile ───────────────────────────────────────────────────
// Analyzes plays history to find what the user listens to at each time of day
// and day of week — surfaces as a human-readable profile for the DJ prompt.

function _timeBucket(hour, dow) {
  // dow: 0=Sun, 1=Mon … 6=Sat (JS getDay())
  const day = (dow === 0 || dow === 6) ? 'Weekend' : 'Weekday';
  let slot;
  if      (hour >= 6  && hour < 10) slot = 'Morning (6–10am)';
  else if (hour >= 10 && hour < 14) slot = 'Midday (10am–2pm)';
  else if (hour >= 14 && hour < 18) slot = 'Afternoon (2–6pm)';
  else if (hour >= 18 && hour < 22) slot = 'Evening (6–10pm)';
  else                               slot = 'Late Night (10pm–6am)';
  return `${day} ${slot}`;
}

export function getTemporalPlaysProfile() {
  // Pull plays from the last 60 days with local-time hour + day-of-week
  const rows = db.prepare(`
    SELECT artist,
      CAST(strftime('%H', datetime(played_at, 'unixepoch', 'localtime')) AS INTEGER) AS hour,
      CAST(strftime('%w', datetime(played_at, 'unixepoch', 'localtime')) AS INTEGER) AS dow
    FROM plays
    WHERE played_at >= unixepoch() - 60 * 86400
      AND artist IS NOT NULL AND trim(artist) != ''
  `).all();

  if (!rows.length) return null;

  // Count plays per artist per bucket
  const bucketMap = new Map();
  for (const { artist, hour, dow } of rows) {
    const key = _timeBucket(hour, dow);
    if (!bucketMap.has(key)) bucketMap.set(key, new Map());
    const artists = bucketMap.get(key);
    const a = artist.trim();
    artists.set(a, (artists.get(a) ?? 0) + 1);
  }

  // Sort buckets in a natural time order
  const order = [
    'Weekday Morning (6–10am)', 'Weekday Midday (10am–2pm)',
    'Weekday Afternoon (2–6pm)', 'Weekday Evening (6–10pm)', 'Weekday Late Night (10pm–6am)',
    'Weekend Morning (6–10am)', 'Weekend Midday (10am–2pm)',
    'Weekend Afternoon (2–6pm)', 'Weekend Evening (6–10pm)', 'Weekend Late Night (10pm–6am)',
  ];
  const sorted = [...bucketMap.entries()].sort(
    ([a], [b]) => (order.indexOf(a) - order.indexOf(b))
  );

  const lines = [];
  for (const [bucket, artists] of sorted) {
    const top = [...artists.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([a]) => a);
    if (top.length) lines.push(`- **${bucket}**: ${top.join(', ')}`);
  }

  return lines.length ? lines.join('\n') : null;
}

// Only a known occurrence can be finalized. The conditional update claims it once.
export function getPlay(id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return db.prepare('SELECT * FROM plays WHERE id = ?').get(id) ?? null;
}

// Replaying the same ended selection creates a new occurrence without dequeuing.
export const replayPlay = db.transaction(id => {
  const original = getPlay(id);
  if (!original || !canonicalSongId(original)) return null;
  const existing = db.prepare('SELECT * FROM plays WHERE replay_of = ?').get(id);
  if (existing) return { play: existing, created: false };
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO plays (track_id, source, title, artist, replay_of, decision_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(original.track_id, original.source, original.title, original.artist, id, original.decision_id);
  return { play: getPlay(Number(lastInsertRowid)), created: true };
});

export function claimPlayOutcome(id, outcome = null, listenFrac = null) {
  const frac = Number.isFinite(listenFrac) ? Math.max(0, Math.min(1, listenFrac)) : null;
  return db.prepare('UPDATE plays SET outcome_sent = 1, outcome = ?, listen_frac = ? WHERE id = ? AND outcome_sent = 0')
    .run(outcome, outcome === 'complete' && frac == null ? 1 : frac, id).changes === 1;
}

export default db;
