// Keep this normalization aligned with reranker/identity.py and the shared vectors.
function normalize(value) {
  return typeof value === 'string'
    ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    : '';
}

export function canonicalSongId(track) {
  const title = normalize(track?.title);
  const artist = normalize(track?.artist);
  return title && artist ? `lib:${title}___${artist}` : null;
}
