// Same-origin lyrics gateway: providers never need browser CORS access.
const USER_AGENT = 'SpoFlix/1.1 (lyrics lookup)';
const SPICY_BASE = 'https://api.spicylyrics.org/v1';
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
function cleanTrackMeta(rawTrack, rawArtist) {
  let track = String(rawTrack || '').trim();
  let artist = String(rawArtist || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();

  // Remove YouTube suffixes/tags after | or in brackets/parens
  track = track
    .split(/\s*\|\s*/)[0]
    .replace(/\((?:official|music|dance|lyric|lyrics|audio|video|visualizer|live|mv|hd|4k|tiktok|slowed|reverb|sped up|nightcore|remastered|remix|prod\.|feat\.|ft\.)[^)]*\)/gi, ' ')
    .replace(/\[(?:official|music|dance|lyric|lyrics|audio|video|visualizer|live|mv|hd|4k|tiktok|slowed|reverb|sped up|nightcore|remastered|remix|prod\.|feat\.|ft\.|iphone[^\]]*)[^\]]*\]/gi, ' ')
    .replace(/\b(?:official\s+(?:music\s+|dance\s+|lyric\s+)?video|official\s+audio|lyric\s+video|lyrics|visualizer|hd|4k)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // If title is "Artist - Song", extract real artist & clean song title
  const dashMatch = /^([^-–—]{2,40})\s*[-–—]\s*(.+)$/.exec(track);
  if (dashMatch) {
    const left = dashMatch[1].trim();
    const right = dashMatch[2].trim();
    if (right.length >= 2) {
      if (!artist || norm(artist) === norm(left) || /youtube|channel|music|official/i.test(artist)) {
        artist = left;
      }
      track = right;
    }
  }
  return { track: track || String(rawTrack || '').trim(), artist };
}

async function lrclib(rawTrack, rawArtist, duration) {
  const cleaned = cleanTrackMeta(rawTrack, rawArtist);
  const track = cleaned.track;
  const artist = cleaned.artist;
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
  if (ranked[0]?.score >= 7) return ranked[0].item;
  // Fallback: free-text search with cleaned track + artist
  const qUrl = new URL('https://lrclib.net/api/search');
  qUrl.searchParams.set('q', `${artist} ${track}`.trim());
  const qRes = await fetchJson(qUrl);
  if (qRes.response.ok && Array.isArray(qRes.data)) {
    const qRanked = qRes.data.map(item => ({ item, score: scoreMatch(item, track, artist) }))
      .sort((a, b) => b.score - a.score);
    if (qRanked[0]?.score >= 5) return qRanked[0].item;
  }
  return null;
}
function lrcTimestamp(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const secs = total - minutes * 60;
  return `[${String(minutes).padStart(2, '0')}:${secs.toFixed(2).padStart(5, '0')}]`;
}
function normalizeSpicyBody(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.Type === 'Line' && Array.isArray(body.Content)) {
    const lines = body.Content
      .map((item) => ({ time: item.StartTime, text: String(item.Text || '').trim() }))
      .filter((line) => line.text);
    if (!lines.length) return null;
    return { syncedLyrics: lines.map((line) => `${lrcTimestamp(line.time)}${line.text}`).join('\n') };
  }
  if (body.Type === 'Syllable' && Array.isArray(body.Content)) {
    const lines = body.Content
      .map((item) => {
        const group = item.Lead || {};
        let text = '';
        for (const syllable of group.Syllables || []) {
          text += syllable.Text || '';
          if (syllable.IsPartOfWord === false) text += ' ';
        }
        return { time: group.StartTime ?? item.StartTime ?? 0, text: text.trim() };
      })
      .filter((line) => line.text);
    if (!lines.length) return null;
    return { syncedLyrics: lines.map((line) => `${lrcTimestamp(line.time)}${line.text}`).join('\n') };
  }
  if (body.Type === 'Static' && Array.isArray(body.Lines)) {
    const plain = body.Lines.map((line) => line.Text || '').join('\n').trim();
    return plain ? { plainLyrics: plain } : null;
  }
  return null;
}
async function spicyLyrics(track, artist, duration) {
  const apiKey = process.env.SPICY_LYRICS_SECRET_KEY;
  if (!apiKey) throw Object.assign(new Error('Spicy Lyrics API anahtarı tanımlı değil (SPICY_LYRICS_SECRET_KEY).'), { status: 503 });
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': USER_AGENT
  };
  const searchUrl = new URL(`${SPICY_BASE}/tracks/search`);
  if (track && artist) {
    searchUrl.searchParams.set('title', track);
    searchUrl.searchParams.set('artist', artist);
  } else {
    searchUrl.searchParams.set('q', `${track} ${artist}`.trim());
  }
  if (duration > 0) searchUrl.searchParams.set('duration', String(Math.round(duration)));
  const searchResult = await fetchJson(searchUrl, headers);
  if (!searchResult.response.ok) throw Object.assign(new Error('Spicy Lyrics arama servisine ulaşılamadı.'), { status: 502 });
  const results = searchResult.data?.Body?.results || [];
  const picked = results.find((item) => item.tier === 'exact') || results[0];
  if (!picked?.id) throw Object.assign(new Error('Spicy Lyrics bu parça için eşleşme bulamadı.'), { status: 404 });
  const lyricsResult = await fetchJson(`${SPICY_BASE}/lyrics/${encodeURIComponent(picked.id)}`, headers);
  if (lyricsResult.response.status === 404) throw Object.assign(new Error('Spicy Lyrics bu parça için söz bulamadı.'), { status: 404 });
  if (!lyricsResult.response.ok) throw Object.assign(new Error('Spicy Lyrics söz servisine ulaşılamadı.'), { status: 502 });
  const normalized = normalizeSpicyBody(lyricsResult.data?.Body);
  if (!normalized) throw Object.assign(new Error('Spicy Lyrics bu parça için söz bulamadı.'), { status: 404 });
  return { ...normalized, _source: `Spicy Lyrics · ${lyricsResult.data?.Body?.source || picked.tier || 'match'}` };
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
    if (provider === 'spicy') {
      try {
        const data = await spicyLyrics(track, artist, duration);
        return json(res, 200, data);
      } catch (spicyError) {
        const fallback = await lrclib(track, artist, duration);
        if (fallback) return json(res, 200, { ...fallback, _source: `LRCLIB yedeği (Spicy: ${spicyError.message})` });
        throw spicyError;
      }
    }
    if (provider === 'lrclib' || provider === 'auto') {
      const data = await lrclib(track, artist, duration);
      if (data) return json(res, 200, data);
      if (provider === 'auto') {
        const spicy = await spicyLyrics(track, artist, duration).catch(() => null);
        if (spicy) return json(res, 200, spicy);
      }
      return json(res, 404, { error: 'LRCLIB bu parça için güvenilir eşleşme bulamadı.' });
    }
    return json(res, 400, { error: 'Unsupported lyrics provider' });
  } catch (error) {
    console.error('Lyrics proxy error:', error);
    return json(res, error.status || 502, { error: error.message || 'Şarkı sözleri servisine şu anda ulaşılamıyor.' });
  }
};
