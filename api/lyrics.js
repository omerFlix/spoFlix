// Same-origin lyrics gateway: providers never need browser CORS access.
const USER_AGENT = 'SpoFlix/1.1 (lyrics lookup)';
function json(res, status, body) {
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=3600');
  res.setHeader('Access-Control-Allow-Origin', '*');
  return res.status(status).json(body);
}
const norm = value => String(value || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function scoreMatch(item, track, artist) {
  const title = norm(item.trackName || item.song);
  const by = norm(item.artistName || item.artist);
  const t = norm(track), a = norm(artist);
  const titleScore = title === t ? 6 : title && t && (title.includes(t) || t.includes(title)) ? 3 : 0;
  const artistScore = by === a ? 5 : by && a && (by.includes(a) || a.includes(by)) ? 2 : 0;
  return titleScore + artistScore;
}
async function fetchJson(url, headers = {}, timeout = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: controller.signal });
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}
    return { response, data, raw };
  } finally { clearTimeout(timer); }
}
async function lrclib(track, artist, duration) {
  const exact = new URL('https://lrclib.net/api/get');
  exact.searchParams.set('track_name', track);
  exact.searchParams.set('artist_name', artist);
  if (duration > 0) exact.searchParams.set('duration', String(duration));
  const exactResult = await fetchJson(exact);
  if (exactResult.response.ok && (exactResult.data?.syncedLyrics || exactResult.data?.plainLyrics)) return exactResult.data;
  const search = new URL('https://lrclib.net/api/search');
  search.searchParams.set('track_name', track);
  search.searchParams.set('artist_name', artist);
  const result = await fetchJson(search);
  if (!result.response.ok || !Array.isArray(result.data)) return null;
  const ranked = result.data.map(item => ({ item, score: scoreMatch(item, track, artist) }))
    .sort((a, b) => b.score - a.score);
  // Never return a loosely related first result: wrong lyrics are worse than no lyrics.
  return ranked[0]?.score >= 8 ? ranked[0].item : null;
}
async function betterLyrics(track, artist, album, duration, videoId) {
  const base = new URL('https://api.betterlyrics.org/getLyrics');
  for (const [key, value] of Object.entries({ s: track, a: artist, al: album, d: String(duration) })) base.searchParams.set(key, value);
  if (videoId) base.searchParams.set('videoId', videoId);
  const headers = process.env.BETTER_LYRICS_API_KEY ? { 'X-API-Key': process.env.BETTER_LYRICS_API_KEY } : {};
  const primary = await fetchJson(base, headers);
  if (primary.response.ok && (primary.data?.ttml || primary.data?.lyrics)) {
    return { ...primary.data, _source: 'Better Lyrics' };
  }
  // Kugou's line-synced endpoint does not require an API key on cache misses.
  const kugou = new URL('https://api.betterlyrics.org/kugou/getLyrics');
  for (const [key, value] of Object.entries({ s: track, a: artist, al: album, d: String(duration) })) kugou.searchParams.set(key, value);
  const alt = await fetchJson(kugou);
  if (alt.response.ok && (alt.data?.lyrics || alt.data?.syncedLyrics)) {
    return { syncedLyrics: alt.data.syncedLyrics || alt.data.lyrics, _source: 'Better Lyrics · Kugou' };
  }
  const fallback = await lrclib(track, artist, duration);
  if (fallback) return { ...fallback, _source: 'LRCLIB yedeği' };
  const message = primary.data?.message || primary.data?.error || '';
  if (primary.response.status === 401) throw Object.assign(new Error('Better Lyrics bu şarkıyı önbelleğinde bulamadı ve yeni sorgu için API anahtarı istiyor. Kugou ve LRCLIB yedeklerinde de sonuç yok.'), { status: 404 });
  throw Object.assign(new Error(message || 'Better Lyrics ve yedek kaynaklarda söz bulunamadı.'), { status: 404 });
}
async function appleLyrics(track, artist, album, duration, suppliedId) {
  let appleId = String(suppliedId || '').trim();
  if (!/^\d+$/.test(appleId)) {
    const search = new URL('https://itunes.apple.com/search');
    search.searchParams.set('term', [track, artist].filter(Boolean).join(' '));
    search.searchParams.set('entity', 'song');
    search.searchParams.set('limit', '12');
    const found = await fetchJson(search);
    if (!found.response.ok) throw new Error('Apple Music katalog araması şu anda başarısız.');
    const ranked = (found.data?.results || []).map(item => ({ item, score: scoreMatch(item, track, artist) }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    if (!best || best.score < 8) throw Object.assign(new Error('Apple Music kataloğunda yeterince iyi eşleşme bulunamadı.'), { status: 404 });
    appleId = String(best.item.trackId);
  }
  const lookup = new URL('https://unison.betterlyrics.org/lyrics');
  lookup.searchParams.set('apple_music', appleId);
  if (track) lookup.searchParams.set('song', track);
  if (artist) lookup.searchParams.set('artist', artist);
  if (album) lookup.searchParams.set('album', album);
  if (duration > 0) lookup.searchParams.set('duration', String(duration));
  let result = await fetchJson(lookup, {}, 12000);
  if ((!result.response.ok || !result.data?.success || !result.data?.data?.lyrics) && result.response.status === 503) {
    await new Promise(resolve => setTimeout(resolve, 1200));
    result = await fetchJson(lookup, {}, 12000);
  }
  // If the catalog ID cannot resolve yet, use Unison's exact song/artist matcher.
  if (!result.response.ok || !result.data?.success || !result.data?.data?.lyrics) {
    const byName = new URL('https://unison.betterlyrics.org/lyrics');
    byName.searchParams.set('song', track);
    byName.searchParams.set('artist', artist);
    if (album) byName.searchParams.set('album', album);
    if (duration > 0) byName.searchParams.set('duration', String(duration));
    result = await fetchJson(byName, {}, 12000);
  }
  if (!result.response.ok || !result.data?.success || !result.data?.data?.lyrics) {
    throw Object.assign(new Error(result.data?.hint || 'Apple Music eşleşmesi için Unison üzerinde söz bulunamadı.'), { status: 404 });
  }
  return { ...result.data.data, _source: 'Unison · Apple Music eşleşmesi', appleMusicId: appleId };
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
      const data = await betterLyrics(track, artist, album, duration, String(req.query.videoId || '').slice(0, 100));
      return json(res, 200, data);
    }
    if (provider === 'applemusic') {
      const data = await appleLyrics(track, artist, album, duration, req.query.appleMusicId);
      return json(res, 200, data);
    }
    if (provider === 'lrclib') {
      const data = await lrclib(track, artist, duration);
      if (data) return json(res, 200, data);
      return json(res, 404, { error: 'LRCLIB bu parça için güvenilir eşleşme bulamadı.' });
    }
    return json(res, 400, { error: 'Unsupported lyrics provider' });
  } catch (error) {
    console.error('Lyrics proxy error:', error);
    return json(res, error.status || 502, { error: error.message || 'Şarkı sözleri servisine şu anda ulaşılamıyor.' });
  }
};
