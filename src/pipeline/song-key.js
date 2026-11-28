/** Conservative identity: keep artist and version labels; normalize only case, width and spacing. */
export function songKey(song = {}) {
  const normalize = (value) => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
  return JSON.stringify([normalize(song.title), normalize(song.artist)]);
}
