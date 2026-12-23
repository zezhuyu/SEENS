import { randomUUID } from 'node:crypto';

export function createEvalStore(db) {
  if (!db.readonly) db.exec(`
    CREATE TABLE IF NOT EXISTS eval_sessions (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      profile_version INTEGER NOT NULL, scorer_version TEXT NOT NULL, notes TEXT NOT NULL,
      seed INTEGER NOT NULL, pairs_json TEXT NOT NULL, pool_keys_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS eval_items (
      session_id TEXT NOT NULL REFERENCES eval_sessions(id), item_id INTEGER NOT NULL,
      song_key TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, arm TEXT NOT NULL,
      rank INTEGER NOT NULL, score REAL NOT NULL, familiarity TEXT NOT NULL, source TEXT NOT NULL,
      decision_id INTEGER, availability TEXT NOT NULL, video_id TEXT,
      PRIMARY KEY(session_id,item_id), UNIQUE(session_id,song_key)
    );
    CREATE TABLE IF NOT EXISTS eval_judgments (
      session_id TEXT NOT NULL, item_id INTEGER NOT NULL,
      judgment TEXT NOT NULL CHECK(judgment IN ('like','dislike','neutral','unsure')),
      comparison_item_id INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      note TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(session_id,item_id,comparison_item_id),
      FOREIGN KEY(session_id,item_id) REFERENCES eval_items(session_id,item_id)
    );
  `);
  const get = id => {
    const row = db.prepare('SELECT * FROM eval_sessions WHERE id=?').get(id);
    if (!row) return null;
    const {pairs_json,pool_keys_json,...session} = row;
    return {...session,pairs:JSON.parse(pairs_json),pool_keys:JSON.parse(pool_keys_json),
      items:db.prepare('SELECT * FROM eval_items WHERE session_id=? ORDER BY item_id').all(id),
      judgments:db.prepare('SELECT * FROM eval_judgments WHERE session_id=? ORDER BY created_at,item_id').all(id)};
  };
  const create = db.transaction((pool,sample,seed,notes) => {
    const id = randomUUID();
    db.prepare('INSERT INTO eval_sessions(id,profile_version,scorer_version,notes,seed,pairs_json,pool_keys_json) VALUES (?,?,?,?,?,?,?)')
      .run(id,pool.profile_version,pool.scorer_version,notes,seed,JSON.stringify(sample.pairs),JSON.stringify(sample.pool_keys));
    const insert = db.prepare(`INSERT INTO eval_items VALUES
      (@session_id,@item_id,@song_key,@title,@artist,@arm,@rank,@score,@familiarity,@source,@decision_id,@availability,@video_id)`);
    for (const item of sample.items) insert.run({...item,session_id:id});
    return get(id);
  });
  const judge = db.transaction(j => {
    if (j.comparison_item_id) db.prepare('DELETE FROM eval_judgments WHERE session_id=? AND item_id=? AND comparison_item_id=?')
      .run(j.session_id,j.comparison_item_id,j.item_id);
    db.prepare(`INSERT INTO eval_judgments(session_id,item_id,judgment,comparison_item_id,note)
      VALUES (@session_id,@item_id,@judgment,@comparison_item_id,@note)
      ON CONFLICT(session_id,item_id,comparison_item_id) DO UPDATE SET
      judgment=excluded.judgment,note=excluded.note,created_at=unixepoch()`).run(j);
  });
  const resolve = (sessionId,itemId,videoId) => db.prepare(`UPDATE eval_items SET video_id=?,availability=?
    WHERE session_id=? AND item_id=? AND availability!='available'`)
    .run(videoId,videoId?'available':'unresolved',sessionId,itemId);
  const markUnavailable = (sessionId,itemId) => db.prepare("UPDATE eval_items SET availability='unresolved',video_id=NULL WHERE session_id=? AND item_id=?").run(sessionId,itemId);
  const previouslyJudged = () => db.prepare(`SELECT DISTINCT i.song_key,i.title,i.artist FROM eval_items i
    JOIN eval_judgments j ON j.session_id=i.session_id
    AND (j.item_id=i.item_id OR j.comparison_item_id=i.item_id)`).all();
  const deliveries = () => db.prepare(`SELECT i.song_key,d.id AS decision_id,i.rank
    FROM decision_items i JOIN decisions d ON d.id=i.decision_id
    WHERE i.selected=1 AND i.exclusion_reason IS NULL
      AND (i.resolved_video_id IS NOT NULL OR i.resolved_title IS NOT NULL)
    ORDER BY d.created_at,d.id,i.rank`).all();
  return {get,create,judge,resolve,markUnavailable,previouslyJudged,deliveries};
}
