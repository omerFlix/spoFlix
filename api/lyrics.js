// Vercel serverless proxy for lyric providers.
// Keeps browser requests same-origin (avoids provider CORS restrictions).
const USER_AGENT = 'SpoFlix/1.0 (lyrics lookup)';
function json(res, status, body) {
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=3600');
  res.status(status).json(body);
}
async function lrclib(track, artist, duration) {
  const exact = new URL('https://lrclib.net/api/get');
  exact.searchParams.set('track_name', track);
  exact.searchParams.set('artist_name', artist);
  if (duration > 0) exact.searchParams.set('duration', String(duration));
  let response = await fetch(exact, { headers: { 'User-Agent': USER_AGENT } });
  if (response.ok) return await response.json();
  const search = new URL('https://lrclib.net/api/search');
  search.searchParams.set('track_name', track);
  search.searchParams.set('artist_name', artist);
  const searchResponse = await fetch(search, { headers: { 'User-Agent': USER_AGENT } });
  if (!searchResponse.ok) return null;
  const results = await searchResponse.json();
  if (!Array.isArray(results) || !results.length) return null;
  const norm = value => String(value || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const t = norm(track), a = norm(artist);
  return results.map(item => {
    const title = norm(item.trackName), by = norm(item.artistName);
    const score = (title === t ? 4 : title.includes(t) || t.includes(title) ? 2 : 0) +
      (by === a ? 4 : by.includes(a) || a.includes(by) ? 2 : 0);
    return { item, score };
  }).sort((x,y) => y.score - x.score)[0]?.score >= 4
    ? results.map(item => {
        const title = norm(item.trackName), by = norm(item.artistName);
        const score = (title === t ? 4 : title.includes(t) || t.includes(title) ? 2 : 0) +
          (by === a ? 4 : by.includes(a) || a.includes(by) ? 2 : 0);
        return { item, score };
      }).sort((x,y) => y.score - x.score)[0].item
    : results[0];
}
module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
  const provider = String(req.query.provider || 'lrclib').toLowerCase();
  const track = String(req.query.s || '').trim().slice(0, 200);
  const artist = String(req.query.a || '').trim().slice(0, 200);
  const album = String(req.query.al || '').trim().slice(0, 200);
  const duration = Math.max(0, Math.min(3600, Number(req.query.d) || 0));
  if (!track || !artist) return json(res, 400, { error: 'Track and artist are required' });
  try {
    if (provider === 'betterlyrics') {
      const url = new URL('https://api.betterlyrics.org/getLyrics');
      url.searchParams.set('s', track);
      url.searchParams.set('a', artist);
      url.searchParams.set('al', album);
      url.searchParams.set('d', String(duration));
      if (req.query.videoId) url.searchParams.set('videoId', String(req.query.videoId).slice(0, 100));
      const upstream = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (upstream.ok) {
        const data = await upstream.json();
        if (data?.ttml || data?.lyrics) return json(res, 200, data);
      }
      // Better Lyrics may return 401 when its cache has no entry / API access is restricted.
      const fallback = await lrclib(track, artist, duration);
      if (fallback?.syncedLyrics || fallback?.plainLyrics) return json(res, 200, fallback);
      return json(res, 404, { error: 'Better Lyrics ve LRCLIB bu parça için söz bulamadı.' });
    }
    if (provider === 'lrclib') {
      const data = await lrclib(track, artist, duration);
      if (data?.syncedLyrics || data?.plainLyrics) return json(res, 200, data);
      return json(res, 404, { error: 'LRCLIB bu parça için söz bulamadı.' });
    }
    return json(res, 400, { error: 'Unsupported lyrics provider' });
  } catch (error) {
    console.error('Lyrics proxy error:', error);
    return json(res, 502, { error: 'Şarkı sözleri servisine şu anda ulaşılamıyor.' });
  }
};
