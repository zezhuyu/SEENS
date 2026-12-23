import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const norm = text => String(text ?? '').normalize('NFKC').toLowerCase()
  .replace(/\(.*?\)|\[.*?\]|（.*?）|【.*?】/g, ' ')
  .replace(/\b(feat|ft|featuring|official|audio|video|remastered|live|lyrics?)\b.*$/i, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, '');

// Accept a result only when the title is the same song and the artist names overlap;
// a wrong cover is worse than the video thumbnail.
export function pickArtwork(results, title, artist) {
  const wantTitle = norm(title);
  const wantArtist = norm(artist);
  if (!wantTitle) return null;
  for (const item of results ?? []) {
    const url = item?.artworkUrl100;
    if (typeof url !== 'string' || !url.startsWith('https://')) continue;
    if (norm(item.trackName) !== wantTitle) continue;
    const got = norm(item.artistName);
    if (wantArtist && got && !(got.includes(wantArtist) || wantArtist.includes(got))) continue;
    return url.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/i, '/600x600bb.jpg');
  }
  return null;
}

export async function searchItunes(title, artist, { fetcher = fetch, countries = ['us', 'cn'] } = {}) {
  for (const country of countries) {
    const term = encodeURIComponent(`${title} ${artist}`.slice(0, 200));
    try {
      const response = await fetcher(`https://itunes.apple.com/search?term=${term}&entity=song&limit=10&country=${country}`,
        { signal: AbortSignal.timeout(6000) });
      if (!response.ok) continue;
      const found = pickArtwork((await response.json()).results, title, artist);
      if (found) return found;
    } catch { /* try the next storefront */ }
  }
  return null;
}

// Hits live a month, misses a day, so unusual uploads do not hammer the lookup.
export function createArtworkCache(dir, search = searchItunes) {
  return async function artworkFor(id, title, artist) {
    const file = join(dir, id + '.json');
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.title === title && saved.artist === artist &&
          Date.now() - saved.time < (saved.url ? 30 : 1) * 86400000) return saved.url;
    } catch { /* not cached */ }
    const url = await search(title, artist);
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify({ time: Date.now(), title, artist, url })).catch(() => {});
    return url;
  };
}
