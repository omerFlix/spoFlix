const SPICY_BASE = 'https://api.spicylyrics.org/v1';

function lrcTimestamp(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const secs = total - minutes * 60;
  return `[${String(minutes).padStart(2, '0')}:${secs.toFixed(2).padStart(5, '0')}]`;
}

function normalizeBody(body) {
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

module.exports = async function spicyLyrics(request, response) {
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET');
    response.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const apiKey = process.env.SPICY_LYRICS_SECRET_KEY;
  if (!apiKey) {
    response.status(503).json({ error: 'Spicy Lyrics is not configured' });
    return;
  }

  const title = String(request.query.title || request.query.q || '').trim().slice(0, 200);
  const artist = String(request.query.artist || '').trim().slice(0, 200);
  const duration = Number(request.query.duration) || 0;
  if (!title && !artist) {
    response.status(400).json({ error: 'Missing query' });
    return;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'SpoFlix/1.0'
  };

  try {
    const searchUrl = new URL(`${SPICY_BASE}/tracks/search`);
    if (title && artist) {
      searchUrl.searchParams.set('title', title);
      searchUrl.searchParams.set('artist', artist);
    } else {
      searchUrl.searchParams.set('q', `${title} ${artist}`.trim());
    }
    if (duration > 0) searchUrl.searchParams.set('duration', String(Math.round(duration)));

    const searchResponse = await fetch(searchUrl, { headers });
    if (!searchResponse.ok) {
      console.error('Spicy Lyrics search failed:', searchResponse.status);
      response.status(502).json({ error: 'Lyrics search failed' });
      return;
    }
    const searchData = await searchResponse.json();
    const results = searchData?.Body?.results || [];
    const picked = results.find((item) => item.tier === 'exact') || results[0];
    if (!picked?.id) {
      response.status(404).json({ error: 'lyrics_not_found' });
      return;
    }

    const lyricsResponse = await fetch(`${SPICY_BASE}/lyrics/${encodeURIComponent(picked.id)}`, { headers });
    if (lyricsResponse.status === 404) {
      response.status(404).json({ error: 'lyrics_not_found' });
      return;
    }
    if (!lyricsResponse.ok) {
      console.error('Spicy Lyrics fetch failed:', lyricsResponse.status);
      response.status(502).json({ error: 'Lyrics fetch failed' });
      return;
    }
    const lyricsData = await lyricsResponse.json();
    const normalized = normalizeBody(lyricsData?.Body);
    if (!normalized) {
      response.status(404).json({ error: 'lyrics_not_found' });
      return;
    }

    response.setHeader('Cache-Control', 'public, max-age=300, s-maxage=900');
    response.status(200).json({ ...normalized, source: lyricsData?.Body?.source || 'unknown' });
  } catch (error) {
    console.error('Spicy Lyrics request failed:', error.message);
    response.status(502).json({ error: 'Lyrics service unavailable' });
  }
};
