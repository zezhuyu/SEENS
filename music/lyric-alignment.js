// The album clock is useful between vocal cues, but an edit can change its
// offset abruptly. Only use lines whose start is heard in the recording.
function normalize(text) {
  return typeof text === 'string'
    ? text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    : '';
}

function findAnchors(lines, segments) {
  // Join words to match a line across Whisper segment boundaries. Do not
  // infer a start partway through a phrase with no timestamp there.
  let speech = '';
  const starts = new Map();
  for (const { time, text } of segments) {
    const key = normalize(text);
    if (!key) continue;
    starts.set(speech.length, time);
    speech += key;
  }

  const keys = lines.map(line => normalize(line.text));
  const album = keys.join('');
  const unique = [];
  const repeats = [];
  for (const [index, key] of keys.entries()) {
    const min = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(key) ? 4 : 8;
    if (key.length < min) continue;
    // A recognizable prefix survives transcription errors at the end.
    const cue = key.slice(0, Math.max(min, Math.ceil(key.length * 0.65)));
    const matches = [];
    for (let pos = speech.indexOf(cue); pos !== -1; pos = speech.indexOf(cue, pos + 1)) {
      if (!starts.has(pos)) continue;
      const time = starts.get(pos);
      matches.push({ index, time, offset: time - lines[index].time });
    }
    if (matches.length === 1 && album.indexOf(cue) === album.lastIndexOf(cue)) unique.push(matches[0]);
    else if (matches.length) repeats.push(matches);
  }
  // A single spurious match must not shift the song. Require corroboration
  // from a nearby line in the same order with a similar measured delay.
  const anchors = unique.filter((a, i) => unique.slice(Math.max(0, i - 2), i + 3).some(b =>
    (a.index - b.index) * (a.time - b.time) > 0 && Math.abs(a.offset - b.offset) <= 2
  ));
  if (anchors.length < 3) return [];

  // Repeated choruses can occupy most of the song. They can confirm an
  // established delay, but must never introduce one or bridge a known cut.
  for (const matches of repeats) {
    const index = matches[0].index;
    const next = anchors.findIndex(a => a.index > index);
    const before = next < 0 ? anchors.at(-1) : anchors[next - 1];
    const after = anchors[next];
    if (before && after && Math.abs(after.offset - before.offset) > 2) continue;
    const consistent = matches.filter(m =>
      (!before || (before.time < m.time && Math.abs(before.offset - m.offset) <= 1.5)) &&
      (!after || (after.time > m.time && Math.abs(after.offset - m.offset) <= 1.5))
    );
    if (consistent.length === 1) anchors.splice(next < 0 ? anchors.length : next, 0, consistent[0]);
  }
  return anchors;
}

/**
 * Align timestamped lyrics to word or phrase starts in the playback audio.
 * All times are seconds. A null result means show plain lyrics instead.
 */
export function alignLyrics(lines, segments, duration = Infinity) {
  if (!(duration > 0) || !Array.isArray(lines) || !Array.isArray(segments)) return null;
  const valid = (line, i, list) => Number.isFinite(line?.time) && line.time >= 0 &&
    (!i || line.time >= list[i - 1].time);
  if (!lines.every(valid) || !segments.every(valid)) return null;

  const words = segments.flatMap(s => s.words?.length ? s.words : [s]);
  const cues = words.every(valid) ? words : segments;
  const anchors = findAnchors(lines, cues.filter(s => s.time < duration));
  if (anchors.length < 3 || anchors.some((a, i) => i && a.time <= anchors[i - 1].time)) return null;
  const first = anchors[0], last = anchors.at(-1);
  const span = lines[last.index].time - lines[first.index].time;
  if (span < (lines.at(-1).time - lines[0].time) * 0.4) return null;

  const result = [];
  let right = 0;
  for (const [index, line] of lines.entries()) {
    while (right < anchors.length && anchors[right].index < index) right++;
    const before = anchors[right - 1] ?? first;
    const after = anchors[right] ?? last;
    let time;
    if (index === after.index) {
      time = after.time;
    } else {
      // No evidence for where an edit occurred between these anchors.
      // Omit ambiguous lines instead of stretching them across a cut.
      if (Math.abs(after.offset - before.offset) > 2) continue;
      const start = lines[before.index].time;
      const interval = lines[after.index].time - start;
      const fraction = interval ? (line.time - start) / interval : 0;
      time = line.time + before.offset + fraction * (after.offset - before.offset);
    }
    if (time >= 0 && time < duration) result.push({ time, text: line.text });
  }
  return result;
}

// MMS can force even unrelated text onto audio. Require an ordered series of
// confident line starts, and agreement with nearby LRC offsets when available.
export function performanceLines(lines, rows, duration = Infinity) {
  if (!rows?.length || lines.length !== rows.length) return null;
  const timed = Number.isFinite(lines[0]?.time);
  const points = [];
  for (const [i, row] of rows.entries()) {
    if (!row.length || !row.every(([, , start,end,score],j) =>
      start>=0 && end>start && end<=duration+.05 && end-start<=10 && score>=0 &&
      (!j || start>=row[j-1][3]))) continue;
    const confidence = row.reduce((sum,w)=>sum+w[4],0)/row.length;
    if (confidence < (timed ? .13 : .23)) continue;
    const time = row[0][2];
    points.push({i,time,offset:timed ? time-lines[i].time : 0});
  }
  const anchors = points.filter((p,i) => !timed || points.some((q,j) =>
    i!==j && Math.abs(p.i-q.i)<=5 && Math.abs(p.offset-q.offset)<1.6));
  if (anchors.some((p,i) => i && p.time <= anchors[i-1].time)) return null;
  const total = lines.filter(l=>l.text.trim()).length;
  if (anchors.length < Math.max(3,total*(timed ? .25 : .55)) ||
      anchors.at(-1).i-anchors[0].i < total*.45) return null;
  const result = [];
  let cursor = 0;
  for (const [i,line] of lines.entries()) {
    while (cursor < anchors.length && anchors[cursor].i < i) cursor++;
    const left = anchors[cursor-1] ?? anchors[0];
    const right = anchors[cursor] ?? anchors.at(-1);
    const exact = right.i === i;
    if (!exact && (!timed || Math.abs(left.offset-right.offset)>2)) {
      result.push({text:line.text,time:null});
      continue;
    }
    const ratio = right.i === left.i ? 0 : (i-left.i)/(right.i-left.i);
    const time = exact ? right.time : line.time+left.offset+ratio*(right.offset-left.offset);
    if (time<0 || time>=duration || (!exact && ((left.i<i && time<=left.time) || (right.i>i && time>=right.time)))) {
      result.push({text:line.text,time:null});
      continue;
    }
    const chars = Array.from(line.text);
    const words = exact ? rows[i].flatMap(([a,b,start,end,score]) => {
      if (score < .08 || end-start>5 || start>=duration) return [];
      return [{start,end,from:chars.slice(0,a).join('').length,to:chars.slice(0,b).join('').length}];
    }) : [];
    result.push({time,text:line.text,...(words.length ? {words} : {})});
  }
  return result;
}

// Keep the provider's spelling and punctuation. Only attach measured word
// boundaries when the entire recognized phrase agrees with the line.
export function withRecognizedWords(lines, segments) {
  const speech = segments.flatMap(s => s.words || []).filter(w => normalize(w.text));
  return lines.map((line, i) => {
    const until = Math.min(lines[i+1]?.time ?? Infinity, line.time + 12);
    const heard = speech.filter(w => w.time >= line.time && w.time < until);
    const tokens = [...line.text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu)];
    if (!heard.length || heard.length !== tokens.length || heard.some((w,j) =>
      normalize(w.text) !== normalize(tokens[j][0]) || !(w.end > w.time && w.end-w.time <= 5) ||
      (j && w.time < heard[j-1].end))) return line;
    const words = heard.map((w,j) => ({
      start:w.time, end:w.end, from:tokens[j].index, to:tokens[j].index + tokens[j][0].length,
    }));
    return {...line, words};
  });
}

// The local draft and its word timestamps come from the same recognition pass.
// Match exact text spans, including languages that do not separate words with spaces.
export function draftLyrics(segments) {
  return segments.filter(s => s.text?.trim() && Number.isFinite(s.time) && s.time >= 0)
    .map(segment => {
      const text = segment.text.trim();
      let cursor = 0;
      const words = [];
      for (const word of segment.words ?? []) {
        const token = word.text?.trim();
        if (!token || !Number.isFinite(word.time) || !Number.isFinite(word.end) ||
            word.time < 0 || word.end <= word.time || word.end - word.time > 5 ||
            word.time < (words.at(-1)?.end ?? 0)) continue;
        const from = text.indexOf(token,cursor);
        if (from < 0) continue;
        cursor = from + token.length;
        words.push({from,to:cursor,start:word.time,end:word.end});
      }
      return {time:segment.time,text,...(words.length ? {words} : {})};
    }).sort((a,b)=>a.time-b.time);
}
