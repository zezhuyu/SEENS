// Queue policy shared by the router and tests. A batch recommendation should
// extend the radio hour; only a focused one/two-track request should jump ahead.
/** @param {{triggerType?: string, intent?: string, trackCount?: number, isTuneInRequest?: boolean, userText?: string}} options */
export function resolveQueueIntent({
  triggerType,
  intent,
  trackCount,
  isTuneInRequest = false,
  userText = '',
} = {}) {
  // Background generations (auto-refill, scheduler, scheduled sessions) are
  // queue maintenance only. They must never prepend a batch or request that
  // the renderer starts a new track.
  if (triggerType !== 'user-chat') return 'end';
  if (isTuneInRequest) return 'now';

  const lower = userText.toLowerCase();
  if (/\b(next|after this|queue(?: it)? up|play next)\b/.test(lower)) return 'next';
  if (/\b(add|save for later|put in(?: the)? queue|add to playlist|later)\b/.test(lower) &&
      !/\bnow\b/.test(lower)) return 'end';

  // A model can misclassify a full playlist request as "now". Never let a
  // multi-track response replace the active queue unless this is Tune In.
  return intent === 'now' && trackCount > 2 ? 'end' : (intent ?? 'now');
}

// Match the entire command. "Play <title> next" is still a queue request.
export function playbackCommand(input) {
  const text = input.toLowerCase().trim().replace(/\s+/g,' ')
    .replace(/[.!?。！？]+$/u,'').replace(/^(?:(?:can|could|would) you )?(?:please )?/, '')
    .replace(/,? please$/, '');
  if (/^(?:(?:play|skip(?: to)?|go to) )?(?:the )?next(?: song| track| one)?$|^skip(?: this)?(?: song| track)?$|^(?:播放|切到)?下一[首曲](?:歌)?$/.test(text)) return 'next';
  if (/^(?:(?:play|go (?:back )?to) )?(?:the )?(?:prev(?:ious)?|last)(?: song| track| one)?$|^go back$|^(?:播放|切到)?上一[首曲](?:歌)?$/.test(text)) return 'previous';
  if (/^(pause|stop)$/.test(text)) return 'pause';
  if (/^(resume|play)$/.test(text)) return 'resume';
  return null;
}

export function allowDjSpeech(trigger, tuneIn) {
  return trigger !== 'auto-refill' && (trigger !== 'user-chat' || tuneIn);
}
