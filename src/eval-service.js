import db from './state.js';
import { createEvalStore } from './eval-store.js';
import { createEvalRouter } from '../routes/eval.js';
import { getEvaluationPool, calibrateTaste } from './reranker.js';
import { canonicalSongId } from './recording-identity.js';
import { resolveTracksOrdered } from '../music/resolver.js';
import { getAudioUrl } from '../routes/stream-audio.js';

export default createEvalRouter({
  store:createEvalStore(db),
  getInputs:()=>({
    heard:db.prepare('SELECT title,artist FROM plays').all().map(canonicalSongId).filter(Boolean),
    excluded:db.prepare("SELECT title,artist FROM feedback WHERE rating='dislike'").all().map(canonicalSongId).filter(Boolean),
  }),
  getPool:getEvaluationPool,
  resolveRecording:async item=>{
    try {
      const [track]=await resolveTracksOrdered([{title:item.title,artist:item.artist,source:'any'}]);
      if(!track?.videoId||!await getAudioUrl(track.videoId)) return null;
      return track.videoId;
    } catch { return null; }
  },
  calibrate:calibrateTaste,
});
