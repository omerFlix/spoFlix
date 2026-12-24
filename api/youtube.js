function durationInSeconds(value) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value || '');
  if (!match) return 0;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

function parseLengthText(text) {
  if (!text) return 0;
  const parts = String(text).trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function extractYtInitialData(html) {
  const markers = [
    'var ytInitialData = ',
    'window["ytInitialData"] = ',
    'ytInitialData = '
  ];
  for (const marker of markers) {
    const start = html.indexOf(marker);
    if (start === -1) continue;
    const jsonStart = start + marker.length;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = jsonStart; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(jsonStart, i + 1));
          } catch (_) {
            break;
          }
        }
      }
    }
  }
  return null;
}

function collectVideoRenderers(node, out, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;
  if (node.videoRenderer && node.videoRenderer.videoId) {
    out.push(node.videoRenderer);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectVideoRenderers(item, out, limit);
      if (out.length >= limit) return;
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === 'videoRenderer' && node[key]?.videoId) {
      out.push(node[key]);
      if (out.length >= limit) return;
    } else if (typeof node[key] === 'object') {
      collectVideoRenderers(node[key], out, limit);
      if (out.length >= limit) return;
    }
  }
}

async function searchViaYouTubeHtml(query, limit) {
  const url = new URL('https://www.youtube.com/results');
  url.searchParams.set('search_query', query);
  url.searchParams.set('hl', 'tr');
  url.searchParams.set('gl', 'TR');

  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
      'Accept': 'text/html,application/xhtml+xml'
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`YT HTML HTTP ${res.status}`);
  const html = await res.text();
  const data = extractYtInitialData(html);
  if (!data) throw new Error('ytInitialData not found');

  const renderers = [];
  collectVideoRenderers(data, renderers, limit * 2);

  const seen = new Set();
  const items = [];
  for (const v of renderers) {
    const videoId = v.videoId;
    if (!videoId || seen.has(videoId)) continue;
    // Canlı yayın ve Shorts dışı müzik videolarını önceliklendir
    const isLive = (v.badges || []).some((b) =>
      String(b?.metadataBadgeRenderer?.style || '').includes('LIVE')
    );
    if (isLive) continue;
    seen.add(videoId);

    const title =
      v.title?.runs?.map((r) => r.text).join('') ||
      v.title?.simpleText ||
      'Bilinmeyen Video';
    const artist =
      v.ownerText?.runs?.map((r) => r.text).join('') ||
      v.longBylineText?.runs?.map((r) => r.text).join('') ||
      v.shortBylineText?.runs?.map((r) => r.text).join('') ||
      'YouTube';
    const lengthText =
      v.lengthText?.simpleText ||
      v.lengthText?.runs?.map((r) => r.text).join('') ||
      '';
    const thumbs = v.thumbnail?.thumbnails || [];
    const artwork = thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const artworkSmall = thumbs[0]?.url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

    items.push({
      id: `youtube_${videoId}`,
      youtubeId: videoId,
      name: title,
      artist,
      album: 'YouTube',
      artwork,
      artworkSmall,
      previewUrl: '',
      duration: parseLengthText(lengthText),
      source: 'youtube',
      isFullSong: true
    });
    if (items.length >= limit) break;
  }
  return items;
}

async function searchViaPiped(query, limit) {
  const hosts = [
    'https://pipedapi.kavin.rocks',
    'https://api.piped.yt'
  ];
  for (const host of hosts) {
    try {
      const url = new URL('/search', host);
      url.searchParams.set('q', query);
      url.searchParams.set('filter', 'music_songs');
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const data = await res.json();
      const raw = Array.isArray(data.items) ? data.items : [];
      const items = raw
        .map((item) => {
          const match = /(?:v=|\/)([a-zA-Z0-9_-]{11})(?:[&?]|$)/.exec(item.url || '');
          const videoId = match ? match[1] : '';
          if (!videoId) return null;
          return {
            id: `youtube_${videoId}`,
            youtubeId: videoId,
            name: item.title || 'Bilinmeyen Video',
            artist: item.uploaderName || 'YouTube',
            album: 'YouTube',
            artwork: item.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            artworkSmall: item.thumbnail || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
            previewUrl: '',
            duration: Number(item.duration) > 0 ? Number(item.duration) : 0,
            source: 'youtube',
            isFullSong: true
          };
        })
        .filter(Boolean)
        .slice(0, limit);
      if (items.length) return items;
    } catch (_) {
      // sonraki host'u dene
    }
  }
  return [];
}

async function searchViaOfficialApi(query, limit, apiKey) {
  const url = new URL('https://www.googleapis.com/youtube/v3/search');
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('type', 'video');
  url.searchParams.set('maxResults', String(limit));
  url.searchParams.set('q', query);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('videoEmbeddable', 'true');
  url.searchParams.set('videoSyndicated', 'true');

  const upstream = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!upstream.ok) throw new Error(`YT API HTTP ${upstream.status}`);
  const data = await upstream.json();
  const searchItems = (data.items || []).filter((item) => item.id?.videoId);

  const durations = new Map();
  if (searchItems.length) {
    try {
      const detailsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
      detailsUrl.searchParams.set('part', 'contentDetails');
      detailsUrl.searchParams.set('id', searchItems.map((item) => item.id.videoId).join(','));
      detailsUrl.searchParams.set('key', apiKey);
      const detailsResponse = await fetch(detailsUrl, { signal: AbortSignal.timeout(5000) });
      if (detailsResponse.ok) {
        const details = await detailsResponse.json();
        for (const video of details.items || []) {
          durations.set(video.id, durationInSeconds(video.contentDetails?.duration));
        }
      }
    } catch (_) {}
  }

  return searchItems.map((item) => ({
    id: `youtube_${item.id.videoId}`,
    youtubeId: item.id.videoId,
    name: item.snippet.title,
    artist: item.snippet.channelTitle,
    album: 'YouTube',
    artwork: item.snippet.thumbnails?.high?.url || '',
    artworkSmall: item.snippet.thumbnails?.medium?.url || '',
    previewUrl: '',
    duration: durations.get(item.id.videoId) || 0,
    source: 'youtube',
    isFullSong: true
  }));
}

module.exports = async function youtubeSearch(request, response) {
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET');
    response.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const query = String(request.query.q || '').trim().slice(0, 150);
  const limit = Math.max(1, Math.min(25, Number(request.query.limit) || 15));
  if (!query) {
    response.status(400).json({ error: 'Missing query' });
    return;
  }

  const apiKey = process.env.YOUTUBE_DATA_API_KEY;
  let items = [];
  let source = 'none';

  // 1) Öncelik: Kotasız doğrudan YouTube HTML araması (kota harcamaz!)
  try {
    items = await searchViaYouTubeHtml(query, limit);
    if (items.length) source = 'youtube-html';
  } catch (err) {
    console.warn('Quota-free YT HTML search failed:', err.message);
  }

  // 2) Yedek: Piped Music API (kotasız)
  if (!items.length) {
    try {
      items = await searchViaPiped(query, limit);
      if (items.length) source = 'piped';
    } catch (err) {
      console.warn('Piped search failed:', err.message);
    }
  }

  // 3) Son yedek: Resmi YouTube Data API v3 (anahtar tanımlıysa)
  if (!items.length && apiKey) {
    try {
      items = await searchViaOfficialApi(query, limit, apiKey);
      if (items.length) source = 'youtube-api';
    } catch (err) {
      console.warn('Official YT API fallback failed:', err.message);
    }
  }

  response.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
  if (!items.length) {
    response.status(502).json({ error: 'YouTube search returned no results', items: [] });
    return;
  }
  response.status(200).json({ items, provider: source });
};
