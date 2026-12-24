const { Readable } = require('node:stream');

const ALLOWED_HOSTS = [
  'audius.co',
  'audius-content.com',
  'altego.net',
  'deezer.com',
  'dzcdn.net',
  'googlevideo.com',
  'jamendo.com',
  'jamendo.net',
  'monophonic.digital',
  'open-audio-validator.com',
  'r2.cloudflarestorage.com',
  'shakespearetech.com',
  'soundhelix.com'
];

function isAllowedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return ALLOWED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function parseAllowedUrl(value) {
  let url;
  try { url = new URL(value); } catch (error) { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !isAllowedHost(url.hostname)) return null;
  return url;
}

// YouTube Music / YouTube ses akışı: InnerTube ANDROID istemcisi API anahtarı
// gerektirmeden çözülmemiş (cipher'sız) googlevideo URL'leri döndürür.
// googlevideo URL'leri isteği yapan IP'ye bağlı olduğundan çözümleme ve indirme
// aynı fonksiyon çağrısında yapılır; sonuç kısa süreli olarak önbelleğe alınır.
const ytmusicCache = new Map();
const YTMUSIC_CACHE_TTL = 50 * 60 * 1000;

// Data merkezi IP'leri bazı InnerTube istemcilerinde bot kontrolüne takılabiliyor;
// bu yüzden anahtarsız çalışan istemciler sırayla denenir.
const YTMUSIC_CLIENTS = [
  { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, deviceMake: 'Google', deviceModel: 'Pixel 7', osName: 'Android', osVersion: '13' },
  { clientName: 'ANDROID_VR', clientVersion: '1.65.10', androidSdkVersion: 32, deviceMake: 'Google', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L' },
  { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '17.5.1' },
  { clientName: 'TVHTML5_SIMPLY', clientVersion: '2.0', deviceMake: 'Samsung', deviceModel: 'SmartTV2022', userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3804.0/6.0 TV Safari/537.36' }
];

async function fetchPlayerPayload(videoId, client) {
  const upstream = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': client.userAgent || 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip'
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: client.clientName,
          clientVersion: client.clientVersion,
          hl: 'tr',
          gl: 'TR',
          ...(client.androidSdkVersion ? { androidSdkVersion: client.androidSdkVersion } : {}),
          ...(client.deviceMake ? { deviceMake: client.deviceMake, deviceModel: client.deviceModel } : {}),
          ...(client.osName ? { osName: client.osName, osVersion: client.osVersion } : {})
        }
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true
    }),
    signal: AbortSignal.timeout(15000)
  });
  return upstream.json().catch(() => null);
}

async function resolveYouTubeMusicAudio(videoId) {
  const cached = ytmusicCache.get(videoId);
  if (cached && cached.expiry > Date.now()) return cached;

  let lastError = 'no-response';
  for (const client of YTMUSIC_CLIENTS) {
    try {
      const data = await fetchPlayerPayload(videoId, client);
      const status = data?.playabilityStatus?.status;
      if (!data || (status && status !== 'OK')) {
        lastError = 'unplayable:' + (status || 'empty');
        continue;
      }
      const formats = [
        ...(data.streamingData?.adaptiveFormats || []),
        ...(data.streamingData?.formats || [])
      ].filter((format) => format.url && String(format.mimeType || '').startsWith('audio/'));
      if (!formats.length) { lastError = 'no-audio-format'; continue; }

      formats.sort((a, b) => {
        const aMp4 = String(a.mimeType || '').includes('mp4') ? 0 : 1;
        const bMp4 = String(b.mimeType || '').includes('mp4') ? 0 : 1;
        if (aMp4 !== bMp4) return aMp4 - bMp4;
        return (b.bitrate || 0) - (a.bitrate || 0);
      });

      const best = formats[0];
      const entry = {
        url: best.url,
        mime: String(best.mimeType || 'audio/mp4').split(';')[0],
        expiry: Date.now() + YTMUSIC_CACHE_TTL
      };
      if (ytmusicCache.size > 200) ytmusicCache.clear();
      ytmusicCache.set(videoId, entry);
      return entry;
    } catch (error) {
      lastError = error.message;
    }
  }
  throw new Error(lastError);
}

module.exports = async function streamProxy(request, response) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.setHeader('Allow', 'GET, HEAD');
    response.status(405).end('Method not allowed');
    return;
  }

  let targetUrl = parseAllowedUrl(request.query.url);
  let forcedMime = null;
  if (!targetUrl && request.query.ytmusic) {
    const videoId = String(request.query.ytmusic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
    if (!videoId) {
      response.status(400).end('Unsupported audio URL');
      return;
    }
    try {
      const resolved = await resolveYouTubeMusicAudio(videoId);
      targetUrl = parseAllowedUrl(resolved.url);
      forcedMime = resolved.mime;
    } catch (error) {
      console.warn('YouTube Music resolve failed:', videoId, error.message);
      response.status(502).end('YouTube Music stream unavailable');
      return;
    }
  }
  if (!targetUrl) {
    response.status(400).end('Unsupported audio URL');
    return;
  }

  const range = request.headers.range;
  if (range && !/^bytes=\d*-\d*$/.test(range)) {
    response.status(416).end('Invalid byte range');
    return;
  }

  try {
    let upstream;
    let url = targetUrl;
    for (let redirects = 0; redirects <= 4; redirects += 1) {
      upstream = await fetch(url, {
        method: request.method,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          Accept: '*/*',
          ...(range ? { Range: range } : {})
        },
        signal: AbortSignal.timeout(60000)
      });

      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get('location');
      if (!location || redirects === 4) {
        response.status(502).end('Audio redirect failed');
        return;
      }
      url = parseAllowedUrl(new URL(location, url).href);
      if (!url) {
        response.status(502).end('Unsupported audio redirect');
        return;
      }
    }

    if (!upstream || !upstream.ok && upstream.status !== 206) {
      response.status(upstream?.status || 502).end('Audio stream unavailable');
      return;
    }

    response.status(upstream.status);
    response.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
    response.setHeader('Content-Type', forcedMime || upstream.headers.get('content-type') || 'audio/mpeg');
    response.setHeader('Cache-Control', 'no-store');
    for (const name of ['content-length', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value) response.setHeader(name, value);
    }

    if (request.method === 'HEAD' || !upstream.body) {
      response.end();
      return;
    }
    Readable.fromWeb(upstream.body).on('error', () => response.destroy()).pipe(response);
  } catch (error) {
    console.error('Audio stream proxy failed:', error.message);
    if (!response.headersSent) response.status(502).end('Audio stream failed');
    else response.destroy();
  }
};
