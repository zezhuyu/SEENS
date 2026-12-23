import express from "express";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const { version } = createRequire(import.meta.url)("../package.json");
let gitId = null;
try {
  gitId = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 500, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
} catch { /* packaged app may not have a Git checkout */ }
import { getHealth, getLaunchIdentity, calibrateTaste, traceRecording } from "../src/reranker.js";
import { canonicalSongId } from "../src/recording-identity.js";

const router = express.Router();

router.get("/status", async (_req, res) => {
  const health = await getHealth();
  const launch = getLaunchIdentity();
  res.json({ launch_kind: launch.launch_kind ?? health?.launch_kind ?? null,
    source_path: launch.source_path ?? health?.source_path ?? null, status: health?.status ?? "unavailable",
    profile_version: health?.profile_version ?? null, scorer_version: health?.scorer_version ?? null,
    radio_build: process.env.SEENS_BUILD_ID ?? version, radio_git: gitId });
});
router.get("/decisions", async (req, res) => {
  const { listDecisions } = await import("../src/state.js");
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 20));
  res.json(listDecisions(limit));
});
router.get("/decisions/:id", async (req, res) => {
  const { getDecision } = await import("../src/state.js");
  const id = Number(req.params.id);
  const decision = Number.isSafeInteger(id) && getDecision(id);
  return decision ? res.json(decision) : res.sendStatus(404);
});

router.post("/calibrate", async (req, res) => {
  const { positives = [], negatives = [] } = req.body ?? {};
  if (![positives, negatives].every(group => Array.isArray(group) &&
      group.every(song => song && canonicalSongId(song)))) {
    return res.status(400).json({ error: "Invalid calibration recordings" });
  }
  try {
    const result = await calibrateTaste(positives, negatives);
    if (!result) return res.status(503).json({ error: "Reranker unavailable" });
    return res.json(result);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

router.get("/trace", async (req, res) => {
  const parts = typeof req.query.song === 'string' ? req.query.song.split('|') : [];
  if (parts.length !== 2 || parts.some(p => !p.trim() || p.length > 250))
    return res.status(400).json({error:'Expected title|artist'});
  const [title,artist] = parts;
  const key = canonicalSongId({title,artist});
  if (!key) return res.status(400).json({error:'Invalid recording'});
  try {
    const trace = await traceRecording(title,artist);
    if (!trace) return res.status(503).json({error:'Reranker unavailable'});
    const {default:db} = await import('../src/state.js');
    const decisions = db.prepare(`SELECT d.*,i.rank,i.song_key,i.score,i.source,i.selected,
      i.breakdown_json,i.adjustments_json,i.exclusion_reason,i.resolved_video_id
      FROM decision_items i JOIN decisions d ON d.id=i.decision_id
      WHERE i.song_key=? ORDER BY d.id DESC LIMIT 20`).all(key).map(row=>({
        ...row,breakdown:JSON.parse(row.breakdown_json??'{}'),adjustments:JSON.parse(row.adjustments_json??'{}')
      }));
    const playback = db.prepare('SELECT * FROM plays ORDER BY id DESC').all()
      .filter(p=>canonicalSongId(p)===key||trace.aliases.some(a=>a.provider_id===p.track_id));
    res.json({...trace,decisions,playback});
  } catch(err) { res.status(502).json({error:err.message}); }
});

export default router;
