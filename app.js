/* ============================================
   SPOFLIX - Premium Music Streaming App
   ============================================ */

// ── State ──
const state = {
  currentView: 'home', currentTrack: null, queue: [], queueIndex: -1,
  isPlaying: false, isShuffle: false, repeatMode: 0, volume: 0.8, isMuted: false,
  errorCount: 0, maxErrors: 5, trackStartTime: 0, audioReady: false,
  likedSongs: readStoredArray('spoflix_liked'),
  recentlyPlayed: readStoredArray('spoflix_recent'),
  mySongs: [], searchTimeout: null, currentPlaylistTracks: [], youtubeTrendingTracks: [], isSeeking: false,
  playbackMode: 'audio',
  audiusHost: null, currentGenre: null, isLoadingMore: false, loadedTrackIds: new Set(),
  playToken: 0,
  lyricLines: [], lyricTrackId: null, activeLyricIndex: -1, lyricRequestId: 0,
  rawLyricsForAnimation: '',
  lyricsProvider: ['betterlyrics', 'spicy', 'lrclib'].includes(localStorage.getItem('spoflix_lyrics_provider')) ? localStorage.getItem('spoflix_lyrics_provider') : 'betterlyrics',
  audioMode: 'normal',
  audioQuality: localStorage.getItem('spoflix_audio_quality') || 'medium',
  searchQuery: '',
  unplayableYouTubeIds: new Set(),
};

const JAMENDO_AUDIO_FORMATS = {
  low: 'mp31',
  medium: 'mp32',
  high: 'ogg',
  veryHigh: 'flac',
  maximum: 'flac'
};
let sleepTimerTimeout = null;
let sleepTimerInterval = null;
let sleepTimerEndsAt = 0;

if (!JAMENDO_AUDIO_FORMATS[state.audioQuality]) state.audioQuality = 'medium';

function getJamendoAudioFormat(quality = state.audioQuality) {
  return JAMENDO_AUDIO_FORMATS[quality] || JAMENDO_AUDIO_FORMATS.medium;
}

const isTvBrowser = /(SMART-TV|Tizen|Android TV|GoogleTV|BRAVIA|webOS)/i.test(navigator.userAgent || '');

if (!Promise.allSettled) {
  Promise.allSettled = function (values) {
    return Promise.all(Array.from(values, (value) => Promise.resolve(value).then(
      (result) => ({ status: 'fulfilled', value: result }),
      (reason) => ({ status: 'rejected', reason })
    )));
  };
}

function readStoredArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.warn(`Saved data for ${key} could not be read.`, error);
    return [];
  }
}

// ── IndexedDB ──
let db = null;
const DB_NAME = 'SpoflixDB', DB_VERSION = 1;
function initDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = (e) => reject(e);
    request.onsuccess = (e) => { db = e.target.result; resolve(db); };
    request.onupgradeneeded = (e) => {
      if (!e.target.result.objectStoreNames.contains('songs'))
        e.target.result.createObjectStore('songs', { keyPath: 'id', autoIncrement: true });
    };
  });
}
function saveSongToDB(s) { return new Promise((resolve,reject)=>{const t=db.transaction(['songs'],'readwrite'),o=t.objectStore('songs'),r=o.add(s);r.onsuccess=()=>resolve(r.result);r.onerror=e=>reject(e);}); }
function getSongsFromDB() { return new Promise((resolve,reject)=>{const t=db.transaction(['songs'],'readonly'),o=t.objectStore('songs'),r=o.getAll();r.onsuccess=()=>resolve(r.result);r.onerror=e=>reject(e);}); }
function deleteSongFromDB(id) { return new Promise((resolve,reject)=>{const t=db.transaction(['songs'],'readwrite'),o=t.objectStore('songs'),r=o.delete(id);r.onsuccess=()=>resolve();r.onerror=e=>reject(e);}); }

// ── Audio Player & Web Audio API Engine ──
const audio = new Audio();
audio.crossOrigin = 'anonymous';
audio.volume = 1.0; // Ses seviyesi Web Audio GainNode üzerinden yönetilir

let audioContext = null;
let audioSource = null;
let subBassFilter = null;
let bassFilter = null;
let trebleFilter = null;
let audioModeGain = null;
let masterGain = null;
let outputLimiter = null;
let audioAnalyser = null;
let audioMotionFrame = null;
let lyricsAnimationFrame = 0;
let braccatoModulesPromise = null;

// iOS Safari / WebKit Arka Plan Ses Desteği
if ('audioSession' in navigator) {
  try {
    navigator.audioSession.type = 'playback';
  } catch (e) {
    console.warn('audioSession init error:', e);
  }
}

function initAudioEngine() {
  if (audioContext) {
    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }
    return;
  }
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioContext = new AudioCtx();
    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }
    audioSource = audioContext.createMediaElementSource(audio);

    // 1. Sub-bass vuruş filtresi (75 Hz derin bas gücü)
    subBassFilter = audioContext.createBiquadFilter();
    subBassFilter.type = 'peaking';
    subBassFilter.frequency.value = 75;
    subBassFilter.Q.value = 1.3;
    subBassFilter.gain.value = 0;

    // 2. Bas gövdesi filtresi (130 Hz zengin bas)
    bassFilter = audioContext.createBiquadFilter();
    bassFilter.type = 'lowshelf';
    bassFilter.frequency.value = 130;
    bassFilter.gain.value = 0;

    // 3. Tiz filtresi (3400 Hz berraklık)
    trebleFilter = audioContext.createBiquadFilter();
    trebleFilter.type = 'highshelf';
    trebleFilter.frequency.value = 3400;
    trebleFilter.gain.value = 0;

    audioModeGain = audioContext.createGain();
    audioModeGain.gain.value = 1.0;

    masterGain = audioContext.createGain();
    masterGain.gain.value = 1.0;

    // 500%'e kadar gerçek çıkışta patlamayı ve kırpılmayı önleyen sert limiter
    outputLimiter = audioContext.createDynamicsCompressor();
    outputLimiter.threshold.value = -1;
    outputLimiter.knee.value = 3;
    outputLimiter.ratio.value = 20;
    outputLimiter.attack.value = 0.002;
    outputLimiter.release.value = 0.18;

    audioAnalyser = audioContext.createAnalyser();
    audioAnalyser.fftSize = 256;

    // Kaynak → EQ → gerçek çıkış gain'i → analiz → hoparlör.
    audioSource.connect(subBassFilter);
    subBassFilter.connect(bassFilter);
    bassFilter.connect(trebleFilter);
    trebleFilter.connect(audioModeGain);
    audioModeGain.connect(masterGain);
    masterGain.connect(outputLimiter);
    outputLimiter.connect(audioAnalyser);
    audioAnalyser.connect(audioContext.destination);

    applyAudioModeSettings();
    applyVolumeSettings();
  } catch (err) {
    console.warn('initAudioEngine error (fallback native audio):', err);
  }
}

function applyAudioModeSettings() {
  const mode = state.audioMode || 'normal';
  let rate = 1.0;

  if (bassFilter && subBassFilter && trebleFilter && audioModeGain && audioContext) {
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    const now = audioContext.currentTime;
    if (mode === 'bass') {
      subBassFilter.gain.setTargetAtTime(12, now, 0.015);
      bassFilter.gain.setTargetAtTime(14, now, 0.015);
      trebleFilter.gain.setTargetAtTime(1.5, now, 0.015);
      audioModeGain.gain.setTargetAtTime(1.25, now, 0.015);
      rate = 1.0;
    } else if (mode === 'nightcore') {
      subBassFilter.gain.setTargetAtTime(6, now, 0.015);
      bassFilter.gain.setTargetAtTime(9, now, 0.015);
      trebleFilter.gain.setTargetAtTime(11, now, 0.015);
      audioModeGain.gain.setTargetAtTime(1.25, now, 0.015);
      rate = 1.18;
    } else {
      subBassFilter.gain.setTargetAtTime(0, now, 0.015);
      bassFilter.gain.setTargetAtTime(0, now, 0.015);
      trebleFilter.gain.setTargetAtTime(0, now, 0.015);
      audioModeGain.gain.setTargetAtTime(1.0, now, 0.015);
      rate = 1.0;
    }
  }

  audio.playbackRate = rate;
  if (state.playbackMode === 'youtube' && ytPlayer && ytPlayer.setPlaybackRate) {
    ytPlayer.setPlaybackRate(mode === 'nightcore' ? 1.25 : 1);
  }
}

function applyVolumeSettings() {
  initAudioEngine();
  const isYouTube = state.playbackMode === 'youtube';
  const maxVolume = 1;
  state.volume = Math.min(maxVolume, Math.max(0, Number(state.volume) || 0));
  const effectiveGain = state.isMuted ? 0 : state.volume;

  // HTML5 kaynaklarında GainNode gerçek çıkış seviyesini uygular; YouTube iframe'i bu zincire bağlanamaz.
  if (!isYouTube && masterGain && audioContext) {
    try {
      if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
      masterGain.gain.setTargetAtTime(effectiveGain, audioContext.currentTime, 0.025);
      audio.volume = 1;
    } catch (error) {
      console.warn('Web Audio gain uygulanamadı:', error);
      audio.volume = Math.min(1, state.volume);
    }
  } else if (!isYouTube) {
    audio.volume = Math.min(1, state.volume);
  }

  // YouTube IFrame API yalnızca 0–100 kabul eder; iframe sesine Web Audio EQ uygulanamaz.
  if (ytPlayerReady && ytPlayer?.setVolume) {
    ytPlayer.setVolume(state.isMuted ? 0 : Math.min(100, Math.round(state.volume * 100)));
  }

  updateVolumeUI();
}

function toggleAudioModes() {}

function updateAudioModeUI() {
  document.querySelectorAll('.audio-mode-option').forEach((option) => {
    option.classList.toggle('active', option.dataset.audioMode === state.audioMode);
  });
  document.querySelectorAll('.settings-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.audioMode);
  });
  const modeSelect = document.getElementById('settingsAudioModeSelect');
  if (modeSelect) modeSelect.value = state.audioMode;
}

function setAudioMode() { state.audioMode = 'normal'; try { localStorage.removeItem('spoflix_audio_mode'); } catch (_) {} }

function startAudioMotion() {
  initAudioEngine();
  audioContext?.resume?.().catch(() => {});
  cancelAnimationFrame(audioMotionFrame);
  const data = audioAnalyser ? new Uint8Array(audioAnalyser.frequencyBinCount) : null;
  const animate = () => {
    let level = 0.18;
    if (audioAnalyser && data) {
      audioAnalyser.getByteFrequencyData(data);
      level = data.reduce((sum, value) => sum + value, 0) / data.length / 255;
    } else if (state.isPlaying) {
      level = 0.28 + Math.abs(Math.sin(Date.now() / 180)) * 0.2;
    }
    document.documentElement.style.setProperty('--audio-level', level.toFixed(3));
    audioMotionFrame = requestAnimationFrame(animate);
  };
  animate();
}

const TEST_MP3_PLAYLIST = [
  { id: 'test_soundhelix_1', name: 'SoundHelix Song 1', artist: 'SoundHelix', album: 'Test Playlist', artwork: 'https://images.unsplash.com/photo-1493225457124-cac612d2d12f?auto=format&fit=crop&w=600&q=80', artworkSmall: 'https://images.unsplash.com/photo-1493225457124-cac612d2d12f?auto=format&fit=crop&w=300&q=80', previewUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3', duration: 372, isFullSong: true },
  { id: 'test_soundhelix_2', name: 'SoundHelix Song 2', artist: 'SoundHelix', album: 'Test Playlist', artwork: 'https://images.unsplash.com/photo-1501612780327-45045538702b?auto=format&fit=crop&w=600&q=80', artworkSmall: 'https://images.unsplash.com/photo-1501612780327-45045538702b?auto=format&fit=crop&w=300&q=80', previewUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-2.mp3', duration: 374, isFullSong: true },
  { id: 'test_soundhelix_3', name: 'SoundHelix Song 3', artist: 'SoundHelix', album: 'Test Playlist', artwork: 'https://images.unsplash.com/photo-1516280440614-37939bbacd81?auto=format&fit=crop&w=600&q=80', artworkSmall: 'https://images.unsplash.com/photo-1516280440614-37939bbacd81?auto=format&fit=crop&w=300&q=80', previewUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-3.mp3', duration: 365, isFullSong: true },
  { id: 'test_soundhelix_4', name: 'SoundHelix Song 4', artist: 'SoundHelix', album: 'Test Playlist', artwork: 'https://images.unsplash.com/photo-1511379938547-c1f69419868d?auto=format&fit=crop&w=600&q=80', artworkSmall: 'https://images.unsplash.com/photo-1511379938547-c1f69419868d?auto=format&fit=crop&w=300&q=80', previewUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-4.mp3', duration: 362, isFullSong: true },
];
window.TEST_MP3_PLAYLIST = TEST_MP3_PLAYLIST;
function getFallbackTracks() {
  return TEST_MP3_PLAYLIST.map((track) => ({
    ...track,
    artwork: track.artwork || getDefaultArtwork(),
    artworkSmall: track.artworkSmall || track.artwork || getDefaultArtwork(),
  }));
}

// ── Audius API ──
const APP_NAME = 'SpoFliix';
const AUDIUS_HOSTS = ['https://discoveryprovider.audius.co','https://audius-discovery-1.altego.net','https://audius-discovery-2.altego.net','https://audius-discovery-3.altego.net','https://cn1.shakespearetech.com','https://v.monophonic.digital'];
async function getAudiusHost() {
  if (state.audiusHost) return state.audiusHost;
  for (const host of AUDIUS_HOSTS) {
    try {
      const r = await fetch(`${host}/v1/tracks/trending?app_name=${APP_NAME}&limit=1`);
      if (r.ok) { const d = await r.json(); if (d.data&&d.data.length>0) { state.audiusHost=host; return host; } }
    } catch(e) { console.warn(`Host ${host} failed`); }
  }
  state.audiusHost='https://discoveryprovider.audius.co'; return state.audiusHost;
}
async function audiusFetch(e,p={}) {
  const host = await getAudiusHost();
  const url = new URL(`${host}/v1${e}`);
  url.searchParams.append('app_name',APP_NAME);
  for (const[k,v] of Object.entries(p)) url.searchParams.append(k,v);
  try { const r=await fetch(url); if(!r.ok) throw new Error(`HTTP ${r.status}`); return (await r.json()).data; } catch(e) { console.error('Audius error:',e); return []; }
}
function getDefaultArtwork(name, artist) {
  const palettes = [
    ['#1DB954','#16a085'],['#e91e8c','#9b59b6'],['#f39c12','#e74c3c'],
    ['#3498db','#2980b9'],['#8e44ad','#2c3e50'],['#e67e22','#c0392b'],
    ['#27ae60','#2ecc71'],['#2980b9','#8e44ad'],['#c0392b','#e74c3c'],
    ['#16a085','#1DB954']
  ];
  const text = name || artist || '';
  const letter = (text || '♫').trim()[0].toUpperCase();
  const idx = text ? Math.abs([...text].reduce((a,c)=>a+c.charCodeAt(0),0)) % palettes.length : 0;
  const [c1, c2] = palettes[idx];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
    <defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/>
    </linearGradient></defs>
    <rect fill="url(#g)" width="100" height="100"/>
    <text y="64" x="50" text-anchor="middle" font-size="42" font-family="Arial,sans-serif" font-weight="bold" fill="rgba(255,255,255,0.9)">${letter}</text>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
function mapAudiusTrack(track) {
  const art = track.artwork || {};
  // host null/undefined ise fallback yap; async getAudiusHost() cachelenmedi ise bozuk URL olur
  const host = state.audiusHost || 'https://discoveryprovider.audius.co';
  // stream.url alanı artık imzasız/yetkisiz CDN adresleri döndürebiliyor (401).
  // /v1/tracks/{id}/stream endpoint'i her istekte imzalı, çalışır bir adrese 302 verir.
  const url = `${host}/v1/tracks/${track.id}/stream?app_name=${APP_NAME}`;
  return { id:'audius_'+track.id, name:track.title||'Bilinmeyen Şarkı', artist:track.user?.name||'Bilinmeyen Sanatçı', album:track.album||track.genre||'Single', artwork:art['480x480']||art['150x150']||getDefaultArtwork(track.title, track.user?.name), artworkSmall:art['150x150']||art['480x480']||getDefaultArtwork(track.title, track.user?.name), previewUrl:url, duration:track.duration||0, genre:track.genre||'', isFullSong:true };
}
async function searchJamendo(q,l=25) {
  try {
    // Jamendo API doesn't support Turkish characters well - transliterate to Latin
    const latinQuery = q.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/ş/gi, 's').replace(/ı/gi, 'i').replace(/ğ/gi, 'g')
      .replace(/ü/gi, 'u').replace(/ö/gi, 'o').replace(/ç/gi, 'c');
    const url = new URL('https://api.jamendo.com/v3.0/tracks/');
    url.searchParams.set('client_id', 'a58ddd6d');
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', l);
    url.searchParams.set('search', latinQuery);
    const audioFormat = getJamendoAudioFormat();
    url.searchParams.set('audioformat', audioFormat);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).results.filter(t => t.audio).map(t => ({
      id: 'jamendo_' + t.id,
      jamendoTrackId: String(t.id),
      qualityFormat: audioFormat,
      name: t.name || 'Bilinmeyen Şarkı',
      artist: t.artist_name || 'Bilinmeyen Sanatçı',
      album: t.album_name || 'Single',
      artwork: t.album_image || getDefaultArtwork(t.name, t.artist_name),
      artworkSmall: t.album_image || getDefaultArtwork(t.name, t.artist_name),
      previewUrl: t.audio,
      duration: t.duration || 0,
      genre: t.musicinfo?.tags?.genres?.join(', ') || '',
      isFullSong: true
    }));
  } catch (e) { console.error('Jamendo error:', e); return []; }
}
async function fetchJamendoAudioUrl(trackId, quality = state.audioQuality) {
  const url = new URL('https://api.jamendo.com/v3.0/tracks/');
  url.searchParams.set('client_id', 'a58ddd6d');
  url.searchParams.set('format', 'json');
  url.searchParams.set('id', String(trackId));
  url.searchParams.set('limit', '1');
  url.searchParams.set('audioformat', getJamendoAudioFormat(quality));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Jamendo HTTP ${response.status}`);
  const data = await response.json();
  return data.results?.[0]?.audio || '';
}
function getJamendoTrackId(track) {
  if (track?.jamendoTrackId) return String(track.jamendoTrackId);
  const match = /^jamendo_(.+)$/.exec(String(track?.id || ''));
  return match ? match[1] : '';
}
async function searchYouTube(q,l=10) {
  try {
    const url = new URL('/api/youtube', window.location.origin);
    url.searchParams.set('q', String(q || '').slice(0, 150));
    url.searchParams.set('limit', String(Math.max(1, Math.min(25, Number(l) || 10))));
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).items || [];
  } catch (e) { console.error('YouTube search error:', e); return []; }
}
async function getYouTubeTrendingTracks(limit = 25) {
  try {
    const url = new URL('/api/youtube-trending', window.location.origin);
    url.searchParams.set('limit', String(Math.max(1, Math.min(25, Number(limit) || 25))));
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()).items || [];
  } catch (error) {
    console.error('YouTube Türkiye trend listesi yüklenemedi:', error);
    return [];
  }
}
// Kapak görseli eksik şarkıları YouTube'dan eşleştir
async function enrichTracksWithArtwork(tracks, maxBatch = 8) {
  const missing = tracks.filter(t =>
    !t.artwork || t.artwork === getDefaultArtwork() || t.artwork.startsWith('data:image/svg')
  );
  if (!missing.length) return tracks;
  // Batch: en fazla maxBatch şarkı için YouTube'dan thumbnail çek
  const batch = missing.slice(0, maxBatch);
  const results = await Promise.allSettled(
    batch.map(async (track) => {
      try {
        const q = `${track.artist} ${track.name}`;
        const ytResults = await searchYouTube(q, 1);
        if (ytResults && ytResults.length > 0 && ytResults[0].artwork) {
          return { id: track.id, artwork: ytResults[0].artwork, artworkSmall: ytResults[0].artworkSmall || ytResults[0].artwork };
        }
      } catch (e) { /* ignore */ }
      return null;
    })
  );
  const artMap = {};
  results.forEach(r => { if (r.status === 'fulfilled' && r.value) artMap[r.value.id] = r.value; });
  return tracks.map(t => {
    if (artMap[t.id]) return { ...t, artwork: artMap[t.id].artwork, artworkSmall: artMap[t.id].artworkSmall };
    if (!t.artwork || t.artwork.startsWith('data:image/svg')) return { ...t, artwork: getDefaultArtwork(t.name, t.artist), artworkSmall: getDefaultArtwork(t.name, t.artist) };
    return t;
  });
}

function searchDeezer(q,l=25) {
  return new Promise((resolve)=>{
    const cb='deezer_cb_'+Date.now()+'_'+Math.floor(Math.random()*100000),s=document.createElement('script');
    window[cb]=(d)=>{ delete window[cb]; if(s.parentNode) s.parentNode.removeChild(s); if(d&&d.data) resolve(d.data.slice(0,l).map(t=>({ id:'deezer_'+t.id, name:t.title||'Bilinmeyen Şarkı', artist:t.artist?.name||'Bilinmeyen Sanatçı', album:t.album?.title||'Single', artwork:t.album?.cover_xl||t.album?.cover_medium||getDefaultArtwork(t.title, t.artist?.name), artworkSmall:t.album?.cover_small||t.album?.cover_medium||getDefaultArtwork(t.title, t.artist?.name), previewUrl:t.preview||'', duration:t.duration||0, genre:'', isFullSong:false }))); else resolve([]); };
    s.onerror=()=>{ delete window[cb]; if(s.parentNode) s.parentNode.removeChild(s); resolve([]); };
    s.src=`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${l}&output=jsonp&callback=${cb}`;
    document.body.appendChild(s);
    setTimeout(()=>{ if(window[cb]) { delete window[cb]; if(s.parentNode) s.parentNode.removeChild(s); resolve([]); } },10000);
  });
}
const GENRE_MAP = { 'rock':'Rock','hip hop':'Hip-Hop/Rap','jazz':'Jazz/Blues','electronic':'Electronic','r&b':'R&B/Soul','latin':'Latin','k-pop':'K-Pop','indie':'Alternative','classical':'Classical','metal':'Metal','edm':'Dance/House','lofi':'Lo-Fi','reggae':'Reggae','country':'Country','techno':'Techno','ambient':'Ambient','world':'World','blues':'Blues','folk':'Folk','punk':'Punk','reggaeton':'Reggaeton' };
const SEARCH_GENRES = ['pop','türkçe pop','arabic pop','chill vibes','workout','top hits 2024','new music 2024','90s hits','türkçe', 'herems 2.0'];
async function getTrendingTracks(t='week',l=20) {
  try {
    const data = await audiusFetch('/tracks/trending', { time: t, limit: l });
    if (Array.isArray(data) && data.length > 0) return data.map(mapAudiusTrack);
  } catch (e) {
    console.warn('Trending fallback hit:', e);
  }
  return getFallbackTracks().slice(0, l);
}
async function searchAudius(q,l=50) {
  try {
    // Transliterate Turkish characters for better search results
    const latinQuery = q.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/ş/gi, 's').replace(/ı/gi, 'i').replace(/ğ/gi, 'g')
      .replace(/ü/gi, 'u').replace(/ö/gi, 'o').replace(/ç/gi, 'c');
    const data = await audiusFetch('/tracks/search', { query: latinQuery, limit: l });
    if (Array.isArray(data) && data.length > 0) return data.map(mapAudiusTrack);
  } catch (e) {
    console.warn('Audius search fallback hit:', e);
  }
  const term = (q || '').toLowerCase();
  if (!term) return getFallbackTracks().slice(0, l);
  return getFallbackTracks().filter((track) =>
    track.name.toLowerCase().includes(term) || track.artist.toLowerCase().includes(term) || track.album.toLowerCase().includes(term)
  ).slice(0, l);
}
async function getTracksByGenre(g,l=50) {
  if(SEARCH_GENRES.includes(g)) return searchAudius(g,l);
  const ag=GENRE_MAP[g]||g; let t=[];
  try { t = await audiusFetch('/tracks/trending',{genre:ag,limit:l}); } catch (e) { console.warn('Genre fetch failed:', e); }
  if(!Array.isArray(t) || t.length===0) {
    try { t = await audiusFetch('/tracks/search',{query:g,limit:l}); } catch (e) { console.warn('Genre search failed:', e); }
  }
  if(Array.isArray(t) && t.length>0) return t.map(mapAudiusTrack);
  return getFallbackTracks().slice(0, l);
}

// ── Navigation ──
function getTvFocusableElements() {
  const modal = document.querySelector('#settingsModal:not([hidden]), #loginModal:not([hidden])');
  const root = modal || document;
  return Array.from(root.querySelectorAll(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [data-tv-focusable="true"]'
  )).filter((element) => {
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  });
}

function makeTvElementsFocusable(root) {
  if (!isTvBrowser || !root?.querySelectorAll) return;
  root.querySelectorAll('.track-card, .track-list-item, .genre-card, .yt-trend-card').forEach((element) => {
    if (element.hasAttribute('data-tv-focusable')) return;
    element.setAttribute('data-tv-focusable', 'true');
    element.setAttribute('tabindex', '0');
    element.setAttribute('role', 'button');
  });
}

function moveTvFocus(direction) {
  const elements = getTvFocusableElements();
  if (!elements.length) return;

  const current = elements.includes(document.activeElement) ? document.activeElement : null;
  if (!current) {
    focusFirstTvElement(state.currentView);
    return;
  }

  const currentRect = current.getBoundingClientRect();
  const currentX = currentRect.left + currentRect.width / 2;
  const currentY = currentRect.top + currentRect.height / 2;
  let best = null;
  let bestScore = Infinity;

  elements.forEach((candidate) => {
    if (candidate === current) return;
    const rect = candidate.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const primary = direction === 'left' ? currentX - x
      : direction === 'right' ? x - currentX
      : direction === 'up' ? currentY - y
      : y - currentY;
    if (primary <= 1) return;
    const secondary = direction === 'left' || direction === 'right'
      ? Math.abs(y - currentY)
      : Math.abs(x - currentX);
    const score = primary + secondary * 1.35;
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  });

  if (best) {
    best.focus();
    best.scrollIntoView(false);
  }
}

function focusFirstTvElement(view) {
  if (!isTvBrowser) return;
  const viewElement = document.getElementById(`view-${view || state.currentView}`);
  const candidates = getTvFocusableElements();
  const target = (view === 'home' || !view)
    ? document.querySelector('.nav-item[data-view="home"]')
    : viewElement?.querySelector('input:not([disabled]), button:not([disabled]), [data-tv-focusable="true"]');
  const visibleTarget = target && candidates.includes(target) ? target : null;
  (visibleTarget || document.querySelector('.nav-item.active') || candidates[0])?.focus();
}

function initializeTvControls() {
  if (!isTvBrowser) return;
  document.body.classList.add('tv-mode');
  makeTvElementsFocusable(document);
  if (window.MutationObserver) {
    const observer = new MutationObserver((records) => {
      records.forEach((record) => record.addedNodes.forEach((node) => {
        if (node.nodeType === 1) makeTvElementsFocusable(node);
      }));
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

function handleTvRemoteKey(event) {
  if (!isTvBrowser) return false;
  const code = event.keyCode || event.which;
  const key = event.key || '';
  const target = event.target;
  const isTextEntry = target && (
    target.isContentEditable ||
    /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );

  if (key === 'Back' || key === 'GoBack' || key === 'BrowserBack' || key === 'Escape' || code === 10009) {
    const settings = document.getElementById('settingsModal');
    const login = document.getElementById('loginModal');
    const profile = document.getElementById('profileMenu');
    if (settings && !settings.hidden) closeSettings();
    else if (login && !login.hidden) closeLogin();
    else if (profile && !profile.hidden) toggleProfileMenu();
    else if (state.currentView !== 'home') navigateTo('home');
    else return false;
    event.preventDefault();
    setTimeout(() => focusFirstTvElement(state.currentView), 0);
    return true;
  }

  if (isTextEntry) return false;

  const directions = {
    ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
  };
  const direction = directions[key] || ({ 37: 'left', 39: 'right', 38: 'up', 40: 'down' })[code];
  if (direction) {
    if (target?.tagName === 'INPUT' && target.type === 'range') return false;
    event.preventDefault();
    moveTvFocus(direction);
    return true;
  }

  if (key === 'MediaPlayPause' || code === 10252) {
    event.preventDefault();
    togglePlayPause();
    return true;
  }
  if (key === 'MediaPlay' || code === 415) {
    event.preventDefault();
    if (!state.isPlaying) togglePlayPause();
    return true;
  }
  if (key === 'MediaPause' || code === 19) {
    event.preventDefault();
    if (state.isPlaying) togglePlayPause();
    return true;
  }
  if (key === 'MediaTrackNext' || code === 10233) {
    event.preventDefault();
    playNext();
    return true;
  }
  if (key === 'MediaTrackPrevious' || code === 10232) {
    event.preventDefault();
    playPrev();
    return true;
  }
  if (key === 'VolumeUp' || code === 447) {
    event.preventDefault();
    state.volume = Math.min(2, state.volume + 0.05);
    state.isMuted = false;
    applyVolumeSettings();
    return true;
  }
  if (key === 'VolumeDown' || code === 448) {
    event.preventDefault();
    state.volume = Math.max(0, state.volume - 0.05);
    state.isMuted = false;
    applyVolumeSettings();
    return true;
  }
  if (key === 'VolumeMute' || code === 449) {
    event.preventDefault();
    toggleMute();
    return true;
  }

  if (key === 'Enter' || key === 'OK' || code === 13) {
    if (target?.hasAttribute('data-tv-focusable')) {
      event.preventDefault();
      if (!event.repeat) target.click();
      return true;
    }
    return false;
  }

  if (key === ' ' || key === 'Spacebar' || code === 32) {
    if (target?.matches('button, a[href]')) return true;
    if (target?.hasAttribute('data-tv-focusable')) {
      event.preventDefault();
      if (!event.repeat) target.click();
    } else {
      event.preventDefault();
      togglePlayPause();
    }
    return true;
  }

  return false;
}

function navigateTo(v) {
  const _qp = document.getElementById('queuePanel');
  const _qb = document.getElementById('queueBtn');
  if (_qp) { _qp.classList.remove('open'); _qp.setAttribute('aria-hidden', 'true'); }
  if (_qb) _qb.classList.remove('active');
  state.currentView=v;
  document.querySelectorAll('.view').forEach(el=>{el.style.display='none';el.classList.remove('active');});
  const tv=document.getElementById('view-'+v); if(tv) { tv.style.display='block'; tv.classList.add('active'); }
  document.querySelectorAll('.nav-item, .mobile-nav-item').forEach(el=>el.classList.toggle('active',el.dataset.view===v));
  document.getElementById('headerSearch').classList.toggle('active',v==='search');
  updateBgGradient(v); document.getElementById('mainContent').scrollTop=0;
  if(v==='search'){ 
    setTimeout(()=>{
      const si=document.getElementById('searchInput');
      const spi=document.getElementById('searchPageInput');
      if(si && document.activeElement !== si && document.activeElement !== spi) spi.focus();
    },100); 
    populateSearchGenres(); 
  }
  else if(v==='liked') renderLikedSongs();
  else if(v==='library'){ renderRecentlyPlayed(); updateLikedCountDisplay(); }
  else if(v==='upload') renderMySongs();
  if (isTvBrowser) setTimeout(() => focusFirstTvElement(v), 0);
}
function updateBgGradient(v) {
  const g = document.getElementById('mainBgGradient');
  if (g) g.style.background = `linear-gradient(180deg, rgba(var(--accent-rgb), ${v === 'liked' ? '0.2' : '0.14'}) 0%, transparent 100%)`;
}

// ── Search ──
function handleSearch(q) {
  const query = String(q || '').trim();
  clearTimeout(state.searchTimeout);
  const si = document.getElementById('searchInput');
  const spi = document.getElementById('searchPageInput');
  if (si && si.value !== q) si.value = q;
  if (spi && spi.value !== q) spi.value = q;
  if (state.currentView !== 'search') navigateTo('search');

  const results = document.getElementById('searchResults');
  if (!results) return;
  state.searchQuery = query;
  state.currentPlaylistTracks = [];

  document.body.classList.toggle('search-typing', query.length > 0);
  results.classList.remove('search-loading');
  if (query.length < 2) {
    results.innerHTML = '<div class="section-header"><h2 class="section-title">Popüler Aramalar</h2></div><div class="genre-grid" id="searchGenreGrid"></div>';
    populateSearchGenres();
    return;
  }

  state.searchTimeout = setTimeout(async () => {
    if (state.searchQuery !== query) return;
    results.classList.add('search-loading');
    results.innerHTML = '<div class="search-discovery-loader" role="status" aria-label="Şarkılar aranıyor"><div class="search-loader-orbit"><span></span><span></span><span></span><i></i></div><div class="search-loader-copy"><strong>Sesin izini sürüyoruz</strong><span>Şarkılar taranıyor, sonuçlar hazırlanıyor</span><div class="search-loader-equalizer"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div></div></div>';

    const responses = await Promise.allSettled([
      searchYouTube(query, 15),
      searchJamendo(query, 20),
      searchDeezer(query, 20),
      searchAudius(query, 20)
    ]);
    if (state.searchQuery !== query) return;
    results.classList.remove('search-loading');

    const valueOrEmpty = (result) => result.status === 'fulfilled' && Array.isArray(result.value) ? result.value : [];
    const [youtubeTracks, jamendoTracks, deezerTracks, audiusTracks] = responses.map(valueOrEmpty);
    const playableYouTubeTracks = youtubeTracks.filter((track) => !state.unplayableYouTubeIds.has(track.youtubeId));
    if (!playableYouTubeTracks.length) {
      showToast('YouTube araması şu an yanıt vermedi, alternatif kaynaklar listeleniyor.');
    }
    const candidates = playableYouTubeTracks.length >= 3
      ? [...playableYouTubeTracks]
      : [...playableYouTubeTracks, ...audiusTracks, ...jamendoTracks, ...deezerTracks];
    const seen = new Set();
    const tracks = candidates.filter((track) => {
      if (!track || (!track.isFullSong && !String(track.id || '').startsWith('local_'))) return false;
      const key = `${track.artist || ''}|${track.name || ''}`;
      if (!track.name || !track.artist || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 60);

    state.currentPlaylistTracks = tracks;
    state.currentGenre = query;
    renderSearchResults();

    enrichTracksWithArtwork(tracks, 10).then((enriched) => {
      if (state.searchQuery !== query || !enriched.length) return;
      state.currentPlaylistTracks = enriched;
      renderSearchResults();
    }).catch((error) => console.warn('Search artwork lookup failed:', error));
  }, 350);
}

function renderSearchResults() {
  const results = document.getElementById('searchResults');
  if (!results) return;
  const tracks = state.currentPlaylistTracks || [];

  if (!tracks.length) {
    results.classList.remove('search-loading');
    results.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🎧</div>
        <h3 class="empty-state-title">Şarkı bulunamadı</h3>
        <p class="empty-state-text">"${escapeHtml(state.searchQuery || '')}" için sonuç bulunamadı. Başka bir şarkı veya sanatçı deneyin.</p>
      </div>`;
    return;
  }

  results.innerHTML = `
    <div class="section-header" style="margin-top: 16px;">
      <h2 class="section-title">Şarkı Sonuçları</h2>
      <span class="section-see-all">${tracks.length} şarkı</span>
    </div>
    <div class="track-list">
      <div class="track-list-header"><span>#</span><span>Başlık</span><span>Albüm</span><span>Süre</span></div>
      ${tracks.map((track, index) => renderTrackListItem(track, index, 'search')).join('')}
    </div>`;
}
function populateSearchGenres() {
  const grid=document.getElementById('searchGenreGrid'); if(!grid) return;
  grid.innerHTML=[{n:'Pop',c:'genre-pop',e:'🎤',q:'pop'},{n:'Rock',c:'genre-rock',e:'🎸',q:'rock'},{n:'Hip-Hop',c:'genre-hiphop',e:'🎧',q:'hip hop'},{n:'Türkçe',c:'genre-turkish',e:'🇹🇷',q:'türkçe pop'},{n:'Electronic',c:'genre-electronic',e:'🎹',q:'electronic'},{n:'R&B',c:'genre-rnb',e:'🎙️',q:'r&b'},{n:'Jazz',c:'genre-jazz',e:'🎷',q:'jazz'},{n:'K-Pop',c:'genre-kpop',e:'🌸',q:'k-pop'},{n:'Latin',c:'genre-latin',e:'💃',q:'latin'},{n:'Lo-Fi',c:'genre-lofi',e:'🌙',q:'lofi'},{n:'Klasik',c:'genre-classical',e:'🎻',q:'classical'},{n:'Indie',c:'genre-indie',e:'🌟',q:'indie'},{n:'Metal',c:'genre-metal',e:'🤘',q:'metal'},{n:'Reggae',c:'genre-reggae',e:'🌴',q:'reggae'},{n:'Techno',c:'genre-techno',e:'⚡',q:'techno'},{n:'Ambient',c:'genre-ambient',e:'🌌',q:'ambient'}].map(g=>'<div class="genre-card" onclick="loadGenrePlaylist(\''+g.q+'\')"><div class="genre-card-bg '+g.c+'"></div><div class="genre-card-content"><span class="genre-card-title">'+g.n+'</span></div><span class="genre-card-emoji">'+g.e+'</span></div>').join('');
}

// ── Genre/Playlist Loading ──
async function loadGenrePlaylist(genre) {
  navigateTo('playlist'); state.currentGenre=genre; state.loadedTrackIds=new Set();
  const emojis={pop:'🎤',rock:'🎸','hip hop':'🎧',jazz:'🎷',electronic:'🎹','r&b':'🎙️','türkçe pop':'🇹🇷',latin:'💃','k-pop':'🌸',indie:'🌙',classical:'🎻',metal:'🤘','pop hits':'🔥',workout:'💪',edm:'🎉',lofi:'🌙',reggae:'🌴',techno:'⚡',ambient:'🌌','arabic pop':'🎵','herems 2.0':'🔥'};
  const names={pop:'Pop',rock:'Rock Klasikleri','hip hop':'Hip-Hop Vibes',jazz:'Jazz Koleksiyonu',electronic:'Electronic Party','r&b':'R&B Mood','türkçe pop':'Türkçe Pop',latin:'Latin Ateşi','k-pop':'K-Pop Dünyası',indie:'Indie Keşifler',classical:'Klasik Müzik',metal:'Metal Zone','pop hits':'Pop Hits 🔥',workout:'Workout Mix 💪',edm:'EDM Party 🎉',lofi:'Lo-Fi Beats 🌙',reggae:'Reggae Vibes 🌴',techno:'Techno Underground ⚡',ambient:'Ambient Dreams 🌌','arabic pop':'Arabesk 🎵','herems 2.0':'Herems 2.0'};
  const emoji=emojis[genre]||'🎵',name=names[genre]||genre.charAt(0).toUpperCase()+genre.slice(1);
  document.getElementById('playlistEmoji').textContent=emoji; document.getElementById('playlistTitle').textContent=name;
  document.getElementById('playlistArt').style.background='linear-gradient(135deg,var(--bg-tertiary),var(--bg-elevated))';
  const tld=document.getElementById('playlistTrackList'); tld.innerHTML='<div class="loading-spinner"><div class="spinner"></div></div>';
  const lmb=document.getElementById('loadMoreBtn'); if(lmb) lmb.style.display='none';
  const tracks=await getTracksByGenre(genre,50); state.currentPlaylistTracks=tracks;
  tracks.forEach(t=>state.loadedTrackIds.add(t.id)); document.getElementById('playlistCount').textContent=`${tracks.length} şarkı`;
  if(tracks.length===0){ tld.innerHTML='<div class="empty-state"><div class="empty-state-icon">😔</div><h3 class="empty-state-title">Şarkı bulunamadı</h3><p class="empty-state-text">Bu tür için şarkı bulunamadı. Farklı bir tür dene.</p></div>'; return; }
  tld.innerHTML='<div class="track-list"><div class="track-list-header"><span>#</span><span>Başlık</span><span>Albüm</span><span>Süre</span></div>'+tracks.map((t,i)=>renderTrackListItem(t,i, 'playlist')).join('')+'</div>';
  if(lmb) { lmb.style.display='inline-flex'; lmb.textContent='Daha Fazla Yükle'; lmb.disabled=false; }
}
async function loadMoreTracks() {
  if(state.isLoadingMore||!state.currentGenre) return; state.isLoadingMore=true;
  const lmb=document.getElementById('loadMoreBtn'); if(lmb){ lmb.textContent='Yükleniyor...'; lmb.disabled=true; }
  const qs=[state.currentGenre,state.currentGenre+' hits',state.currentGenre+' 2024','popular '+state.currentGenre,'best '+state.currentGenre];
  const idx=Math.floor(state.currentPlaylistTracks.length/50)%qs.length;
  const more=await searchAudius(qs[idx],50); const nt=more.filter(t=>!state.loadedTrackIds.has(t.id));
  nt.forEach(t=>state.loadedTrackIds.add(t.id));
  if(nt.length===0){ if(lmb){ lmb.textContent='Daha fazla şarkı yok'; lmb.disabled=true; } state.isLoadingMore=false; return; }
  const start=state.currentPlaylistTracks.length; state.currentPlaylistTracks=[...state.currentPlaylistTracks,...nt];
  document.getElementById('playlistCount').textContent=`${state.currentPlaylistTracks.length} şarkı`;
  const tl=document.querySelector('#playlistTrackList .track-list'); if(tl) tl.insertAdjacentHTML('beforeend',nt.map((t,i)=>renderTrackListItem(t,start+i, 'playlist')).join(''));
  if(lmb){ lmb.textContent='Daha Fazla Yükle'; lmb.disabled=false; } state.isLoadingMore=false;
}
function playAllPlaylist() { if(state.currentPlaylistTracks.length>0){ state.queue=[...state.currentPlaylistTracks]; state.queueIndex=0; playTrack(state.queue[0]); } }

// ── Track Rendering ──
function renderTrackCard(track,index,gridId) {
  const ip=state.currentTrack&&state.currentTrack.id===track.id&&state.isPlaying;
  const il=state.likedSongs.some(s=>s.id===track.id);
  const likeFill = il ? 'currentColor' : 'none';
  const trackIdStr = String(track.id).replace(/'/g, "\\'");
  return `<div class="track-card ${ip?'playing':''}" onclick="playFromGrid('${gridId}',${index})" data-track-id="${track.id}"><div class="track-card-art"><img src="${track.artwork}" alt="${escapeHtml(track.name)}" loading="lazy" onerror="this.src=getDefaultArtwork()"><button class="track-card-play" onclick="event.stopPropagation();playFromGrid('${gridId}',${index})">${ip?'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>':'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'}</button><button class="card-like-btn ${il?'liked':''}" onclick="event.stopPropagation();toggleLikeById('${trackIdStr}')"><svg viewBox="0 0 24 24" fill="${likeFill}" stroke="currentColor" stroke-width="2"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg></button></div><div class="track-card-info"><div class="track-card-name">${escapeHtml(track.name)}</div><div class="track-card-artist">${escapeHtml(track.artist)}</div></div></div>`;
}
function renderYouTubeTrendingList(tracks) {
  return `<div class="yt-trend-cards">
    ${tracks.map((track, index) => {
      const isPlaying = state.currentTrack?.id === track.id && state.isPlaying;
      const isLiked = state.likedSongs.some((song) => String(song.id) === String(track.id));
      const likeFill = isLiked ? 'currentColor' : 'none';
      const safeId = String(track.id).replace(/[^\w-]/g, '');
      const artwork = escapeHtml(track.artwork || track.artworkSmall || getDefaultArtwork());
      return `<div class="yt-trend-card ${isPlaying ? 'playing' : ''}" onclick="playFromContext('youtubeTrending', ${index})" oncontextmenu="openTrackContextMenu(event, '${safeId}')" data-track-id="${safeId}">
        <div class="yt-trend-card-art">
          <img src="${artwork}" alt="${escapeHtml(track.name)}" loading="lazy" onerror="this.src=getDefaultArtwork()">
          <div class="yt-trend-card-rank">${index + 1}</div>
          <button class="yt-trend-card-play" onclick="event.stopPropagation();playFromContext('youtubeTrending', ${index})" aria-label="Oynat">
            ${isPlaying
              ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>'}
          </button>
        </div>
        <div class="yt-trend-card-body">
          <div class="yt-trend-card-name" title="${escapeHtml(track.name)}">${escapeHtml(track.name)}</div>
          <div class="yt-trend-card-artist" title="${escapeHtml(track.artist)}">${escapeHtml(track.artist)}</div>
          <div class="yt-trend-card-meta">
            <span class="yt-badge-yt">YouTube</span>
            ${track.duration ? `<span class="yt-trend-dur">${formatTime(track.duration)}</span>` : ''}
          </div>
        </div>
        <div class="yt-trend-card-actions">
          <button class="yt-trend-card-like ${isLiked ? 'liked' : ''}" onclick="event.stopPropagation();toggleLikeById('${safeId}')" title="${isLiked ? 'Beğenilenlerden çıkar' : 'Beğen'}" aria-label="Beğen">
            <svg viewBox="0 0 24 24" fill="${likeFill}" stroke="currentColor" stroke-width="2"><path d="M12 21.35 10.55 20C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          </button>
          <button class="track-more-btn" onclick="event.stopPropagation();openTrackContextMenu(event, '${safeId}')" title="Diğer seçenekler" aria-label="Diğer seçenekler">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
          </button>
        </div>
      </div>`;
    }).join('')}
  </div>`;
}
function renderTrackListItem(track, index, context = 'playlist') {
  const isPlaying = state.currentTrack && state.currentTrack.id === track.id;
  const isLiked = state.likedSongs.some((song) => String(song.id) === String(track.id));
  const duration = Number(track.duration) > 0 ? formatTime(Number(track.duration)) : '—';
  const playIndicator = isPlaying && state.isPlaying
    ? '<div class="equalizer"><div class="equalizer-bar"></div><div class="equalizer-bar"></div><div class="equalizer-bar"></div><div class="equalizer-bar"></div></div>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  const trackId = String(track.id || '').replace(/[^\w-]/g, '');
  const artwork = escapeHtml(track.artworkSmall || track.artwork || getDefaultArtwork());
  const likeFill = isLiked ? 'currentColor' : 'none';

  return `<div class="track-list-item ${isPlaying ? 'playing' : ''}" onclick="playFromContext('${context}', ${index})" oncontextmenu="openTrackContextMenu(event, '${trackId}')" data-track-id="${trackId}">
    <div class="track-list-index-cell"><span class="track-list-number">${index + 1}</span><span class="track-list-play-icon">${playIndicator}</span></div>
    <div class="track-list-info">
      <div class="track-list-art"><img src="${artwork}" alt="" loading="lazy" onerror="this.src=getDefaultArtwork()"></div>
      <div class="track-list-text"><div class="track-list-name">${escapeHtml(track.name || 'Bilinmeyen Şarkı')}</div><div class="track-list-artist">${escapeHtml(track.artist || 'Bilinmeyen Sanatçı')}</div></div>
    </div>
    <div class="track-list-album">${escapeHtml(track.album || '')}</div>
    <div class="track-list-actions">
      <button class="track-like-btn ${isLiked ? 'liked' : ''}" onclick="event.stopPropagation();toggleLikeById('${trackId}')" title="${isLiked ? 'Beğenilenlerden çıkar' : 'Beğen'}" aria-label="${isLiked ? 'Beğenilenlerden çıkar' : 'Beğen'}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="${likeFill}" stroke="currentColor" stroke-width="2"><path d="M12 21.35 10.55 20C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
      </button>
      <span class="track-list-duration">${duration}</span>
      <button class="track-more-btn" onclick="event.stopPropagation();openTrackContextMenu(event, '${trackId}')" title="Diğer seçenekler" aria-label="Diğer seçenekler">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
      </button>
    </div>
  </div>`;
}

function playFromContext(context, idx) {
  const queues = {
    search: state.currentPlaylistTracks,
    playlist: state.currentPlaylistTracks,
    youtubeTrending: state.youtubeTrendingTracks,
    liked: state.likedSongs,
    mySongs: state.mySongs
  };
  const tracks = queues[context];
  if (!Array.isArray(tracks) || !Number.isInteger(idx) || idx < 0 || idx >= tracks.length) return;
  state.queue = [...tracks];
  state.queueIndex = idx;
  playTrack(state.queue[idx]);
}

function toggleLikeById(id) {
  const allTracks = [...state.youtubeTrendingTracks, ...state.currentPlaylistTracks, ...state.likedSongs, ...state.mySongs, ...state.recentlyPlayed];
  if (state.currentTrack) allTracks.push(state.currentTrack);
  const track = allTracks.find(t => String(t.id) === String(id));
  if (track) toggleLikeTrack(track);
}
function renderSkeletonCards(c) { return Array(c).fill('').map(()=>'<div class="skeleton-card"><div class="skeleton skeleton-art"></div><div class="skeleton skeleton-text"></div><div class="skeleton skeleton-text-sm"></div></div>').join(''); }

// ── Playback ──
function updatePlayerUI() {
  const player = document.querySelector('.player');
  const t=state.currentTrack;
  if (!t) { player?.classList.add('player-hidden'); player?.style.removeProperty('display'); return; }
  player?.classList.remove('player-hidden');
  player?.style.removeProperty('display');
  document.getElementById('playerTrackName').textContent=t.name;
  document.getElementById('playerTrackArtist').textContent=t.artist;
  const ai=document.getElementById('playerArtImg'); ai.src=t.artworkSmall||t.artwork; ai.onerror=function(){this.src=getDefaultArtwork();};
  document.getElementById('playerArt').classList.toggle('playing',state.isPlaying);
  document.getElementById('iconPlay').style.display=state.isPlaying?'none':'block';
  document.getElementById('iconPause').style.display=state.isPlaying?'block':'none';
  const il=state.likedSongs.some(s=>s.id===t.id);
  const lb=document.getElementById('playerLikeBtn'); lb.classList.toggle('liked',il);
  lb.innerHTML=il?'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>':'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
  document.title=t.name+' - '+t.artist+' | Spoflix';
  if('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.name,
        artist: t.artist,
        album: t.album || 'SpoFlix',
        artwork: [
          { src: t.artworkSmall || t.artwork || getDefaultArtwork(), sizes: '150x150', type: 'image/jpeg' },
          { src: t.artwork || getDefaultArtwork(), sizes: '480x480', type: 'image/jpeg' },
          { src: t.artwork || getDefaultArtwork(), sizes: '512x512', type: 'image/jpeg' }
        ]
      });
      navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => { if (!state.isPlaying) togglePlayPause(); });
      navigator.mediaSession.setActionHandler('pause', () => { if (state.isPlaying) togglePlayPause(); });
      navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
      navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined) {
          if (state.playbackMode === 'youtube' && ytPlayer?.seekTo) ytPlayer.seekTo(details.seekTime, true);
          else audio.currentTime = details.seekTime;
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const skip = details.seekOffset || 10;
        if (state.playbackMode === 'youtube' && ytPlayer?.seekTo) ytPlayer.seekTo(Math.max(0, ytPlayer.getCurrentTime() - skip), true);
        else audio.currentTime = Math.max(0, audio.currentTime - skip);
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const skip = details.seekOffset || 10;
        if (state.playbackMode === 'youtube' && ytPlayer?.seekTo) ytPlayer.seekTo(ytPlayer.getCurrentTime() + skip, true);
        else audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + skip);
      });
    } catch (e) {
      console.warn('mediaSession error:', e);
    }
  }
}
async function toggleLyrics() {
  const qp = document.getElementById('queuePanel');
  const qBtn = document.getElementById('queueBtn');
  if (qp && qp.classList.contains('open')) {
    qp.classList.remove('open');
    qp.setAttribute('aria-hidden', 'true');
    if (qBtn) qBtn.classList.remove('active');
  }
  const panel = document.getElementById('lyricsPanel');
  if (!panel) return;
  const opening = !panel.classList.contains('open');
  panel.classList.toggle('open', opening);
  if (opening) startKaraokeLoop(); else { stopKaraokeLoop(); panel.classList.remove('is-fullscreen'); }
  document.getElementById('lyricsBtn')?.classList.toggle('active', opening);
  panel.setAttribute('aria-hidden', String(!opening));
  if (!opening || !state.currentTrack) return;
  if (state.lyricTrackId === state.currentTrack.id && state.lyricLines && state.lyricLines.length > 0) return;
  loadLyricsForTrack(state.currentTrack);
}
async function loadLyricsForTrack(track) {
  const panel = document.getElementById('lyricsPanel');
  const title = document.getElementById('lyricsTitle');
  const content = document.getElementById('lyricsContent');
  if (!panel || !title || !content || !track) return;
  const requestId = ++state.lyricRequestId;
  const lyricTrackId = track.id;
  title.textContent = track.name;
  setLyricsBadge('Yükleniyor...', 'loading');
    content.innerHTML = '<div class="lyrics-loading">Şarkı sözleri yükleniyor...</div>';
  state.lyricLines = [];
  state.rawLyricsForAnimation = '';
  cancelAnimationFrame(lyricsAnimationFrame);
  state.lyricTrackId = lyricTrackId;
  state.activeLyricIndex = -1;
  // AbortController yoksa (Tizen 3.0 / Chromium M47) sinyalsiz devam et.
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;
  const timeoutId = setTimeout(() => { if (controller) controller.abort(); }, 12000);
  try {
    const trackName = String(track.name || '').replace(/\s*\|.*$/i, '').replace(/\s*[-–]\s*(official|music video|audio).*$/i, '').trim();
    const artistName = String(track.artist || '').replace(/\s*(official|vevo|records|channel).*$/i, '').trim();
    let lyrics = null;
    let credit = '';
    let rawLyricsForAnimation = '';

    const proxyUrl = new URL('/api/lyrics', window.location.origin);
    proxyUrl.searchParams.set('provider', state.lyricsProvider);
    proxyUrl.searchParams.set('s', trackName);
    proxyUrl.searchParams.set('a', artistName);
    proxyUrl.searchParams.set('al', track.album || '');
    proxyUrl.searchParams.set('d', String(Math.max(0, Math.round(Number(track.duration) || 0))));
    if (track.youtubeId) proxyUrl.searchParams.set('videoId', track.youtubeId);
    const response = await fetch(proxyUrl, signal ? { signal } : undefined);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'Şarkı sözleri servisine ulaşılamadı.');

    if (state.lyricsProvider === 'betterlyrics') {
      if (data.ttml || data.lyrics && !data.syncedLyrics) {
        rawLyricsForAnimation = data.ttml || data.lyrics;
        state.lyricLines = parseTtmlLyrics(rawLyricsForAnimation);
      } else if (data.syncedLyrics) {
        rawLyricsForAnimation = data.syncedLyrics;
        state.lyricLines = parseSyncedLyrics(data.syncedLyrics);
      } else if (data.plainLyrics?.trim()) {
        setLyricsBadge('Düz metin', 'plain');
        content.innerHTML = `<div class="lyrics-plain">${escapeHtml(data.plainLyrics.trim()).replace(/\\n/g, '<br>')}</div><div class="lyrics-note">${escapeHtml(data._source || 'Zaman kodlu söz bulunamadı.')}</div>`;
      }
      if (data._source) credit = `<div class="lyrics-note">${escapeHtml(data._source)}</div>`;
      if (!state.lyricLines.length && !data.plainLyrics?.trim()) throw new Error('Better Lyrics ve yedek kaynaklarda söz bulunamadı.');
    } else {
      if (data.syncedLyrics) {
        rawLyricsForAnimation = data.syncedLyrics;
        state.lyricLines = parseSyncedLyrics(data.syncedLyrics);
      }
      else if (data.plainLyrics?.trim()) {
        setLyricsBadge('Düz metin', 'plain');
        content.innerHTML = `<div class="lyrics-plain">${escapeHtml(data.plainLyrics.trim()).replace(/\\n/g, '<br>')}</div><div class="lyrics-note">Zaman kodlu söz bulunamadı.</div>`;
      } else throw new Error('Bu parça için söz bulunamadı.');
      if (data._source) credit = `<div class="lyrics-note">${escapeHtml(data._source)}</div>`;
    }

    if (requestId !== state.lyricRequestId || state.currentTrack?.id !== lyricTrackId) return;
    if (state.lyricLines.length) {
      state.rawLyricsForAnimation = rawLyricsForAnimation;
      // Tizen 3.0 (M47): customElements ve remote import() yok — klasik
      // senkronize söz görünümüne düş.
      const enhanced = !isTvBrowser && rawLyricsForAnimation ? await renderBraccatoLyrics(rawLyricsForAnimation, requestId) : false;
      if (requestId !== state.lyricRequestId || state.currentTrack?.id !== lyricTrackId) return;
      if (enhanced) {
        setLyricsBadge('Canlı senkron', 'sync');
      } else {
        renderLyrics();
        syncLyrics(getPlaybackTime());
      }
    }
    if (credit) content.insertAdjacentHTML('beforeend', credit);
  } catch (error) {
    if (requestId === state.lyricRequestId) {
      setLyricsBadge('Söz yok', 'empty');
      content.innerHTML = `<div class="lyrics-empty">${escapeHtml(error.message || 'Bu şarkı için söz bulunamadı.')}</div>`;
    }
  } finally {
    clearTimeout(timeoutId);
  }
}
function parseTtmlLyrics(raw) {
  try {
    const xml = new DOMParser().parseFromString(raw, 'application/xml');
    if (xml.querySelector('parsererror')) return [];
    const toSeconds = value => {
      if (!value) return null;
      const v = String(value).trim();
      if (/^\d+(?:\.\d+)?s$/.test(v)) return parseFloat(v);
      const parts = v.split(':').map(Number);
      if (parts.some(Number.isNaN)) return null;
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      return null;
    };
    const lines = [];
    xml.querySelectorAll('p').forEach(p => {
      const text = (p.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      let time = toSeconds(p.getAttribute('begin'));
      if (time === null) {
        const timedChild = [...p.querySelectorAll('[begin]')].find(node => toSeconds(node.getAttribute('begin')) !== null);
        if (timedChild) time = toSeconds(timedChild.getAttribute('begin'));
      }
      if (time !== null) lines.push({ time, text });
    });
    return lines.sort((a,b) => a.time - b.time);
  } catch (error) {
    console.warn('TTML lyrics parse failed:', error);
    return [];
  }
}
function findMatchingLyrics(results, trackName, artistName) {
  if (!Array.isArray(results)) return null;
  const normalize = (value) => (value || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  const title = normalize(trackName);
  const artist = normalize(artistName);
  const titleWords = title.split(' ').filter(word => word.length > 2);
  const artistWords = artist.split(' ').filter(word => word.length > 2);
  return results
    .filter(item => item.plainLyrics || item.syncedLyrics)
    .map(item => {
      const resultTitle = normalize(item.trackName || item.name);
      const resultArtist = normalize(item.artistName || item.artist);
      const titleMatches = titleWords.filter(word => resultTitle.includes(word)).length;
      const artistMatches = artistWords.filter(word => resultArtist.includes(word)).length;
      const exactTitle = resultTitle === title ? 5 : 0;
      return { item, score: exactTitle + titleMatches + artistMatches * 2 };
    })
    .filter(candidate => candidate.score >= 2)
    .sort((a, b) => b.score - a.score)[0]?.item || null;
}
// Tizen 3.0 (Chromium M47) parse-safe dynamic import: keeps `import()`
// out of the source so the TV bundle stays syntactically valid there.
const dynamicImport = (specifier) => new Function('s', 'return import(s)')(specifier);

function parseSyncedLyrics(rawLyrics) {
  const stampRe = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  const lines = [];
  String(rawLyrics || '').split('\n').forEach((line) => {
    const matches = [];
    let match;
    stampRe.lastIndex = 0;
    while ((match = stampRe.exec(line)) !== null) matches.push(match);
    const text = line.replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '').trim();
    if (!text) return;
    matches.forEach((m) => {
      lines.push({
        time: Number(m[1]) * 60 + Number(m[2]) + Number(`0.${m[3] || '0'}`),
        text,
      });
    });
  });
  return lines.sort((a, b) => a.time - b.time);
}
async function loadBraccatoStyles() {
  const base = 'https://cdn.jsdelivr.net/npm/@braccato/core@1.22.0/dist/styles/';
  const files = ['variables.css', 'lyrics.css', 'instrumental.css'];
  for (const file of files) {
    const id = 'braccato-style-' + file;
    if (document.getElementById(id)) continue;
    await new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = base + file;
      link.onload = resolve;
      link.onerror = () => {
        link.remove();
        reject(new Error('Braccato stil dosyası yüklenemedi: ' + file));
      };
      document.head.appendChild(link);
    });
  }
}
async function loadBraccatoModules() {
  if (!braccatoModulesPromise) {
    braccatoModulesPromise = Promise.all([
      dynamicImport('https://esm.sh/@braccato/core@1.22.0/element'),
      dynamicImport('https://esm.sh/@braccato/parsers@0.4.3'),
      loadBraccatoStyles()
    ]).then(([, parsers]) => {
      if (!customElements.get('braccato-lyrics')) {
        throw new Error('Braccato lyrics bileşeni kaydedilemedi.');
      }
      return { parsers };
    }).catch((error) => {
      braccatoModulesPromise = null;
      throw error;
    });
  }
  return braccatoModulesPromise;
}
async function renderBraccatoLyrics(rawLyrics, requestId) {
  const content = document.getElementById('lyricsContent');
  if (!content || !rawLyrics) return false;
  try {
    const { parsers } = await loadBraccatoModules();
    if (requestId !== state.lyricRequestId) return false;
    const detectParser = parsers.detectParser || parsers.default?.detectParser;
    if (typeof detectParser !== 'function') throw new Error('Braccato parser bulunamadı.');
    const parser = detectParser(rawLyrics);
    if (!parser?.parse) throw new Error('Şarkı sözü formatı desteklenmiyor.');

    const element = document.createElement('braccato-lyrics');
    element.className = 'braccato-lyrics';
    element.setAttribute('aria-label', 'Senkronize şarkı sözleri');
    element.style.display = 'block';
    element.style.height = '100%';
    element.style.minHeight = '0';
    element.style.overflowY = 'auto';
    element.host = { getScrollElement: () => element };
    element.addEventListener('braccato:error', (event) => {
      console.error('Braccato renderer error:', event.detail?.phase, event.detail?.error);
    });
    element.lyrics = parser.parse(rawLyrics, Math.max(0, Number(state.currentTrack?.duration) || 0) * 1000);
    if (!element.lyrics?.length) throw new Error('Animasyon için zaman kodlu söz bulunamadı.');

    const seekFromWord = (event) => {
      const seconds = Number(event.detail?.timeS);
      if (!Number.isFinite(seconds)) return;
      seekPlaybackTo(seconds);
    };
    const notifyUserScroll = () => element.renderer?.noteUserScroll?.();
    element.addEventListener('braccato:line-click', seekFromWord);
    element.addEventListener('scroll', notifyUserScroll, { passive: true });
    content.replaceChildren(element);

    cancelAnimationFrame(lyricsAnimationFrame);
    let lastTime = -1;
    const tick = () => {
      if (!element.isConnected || requestId !== state.lyricRequestId) return;
      const currentTime = getPlaybackTime();
      if (Math.abs(currentTime - lastTime) > 0.015) {
        element.currentTime = currentTime;
        lastTime = currentTime;
      }
      const isActuallyPlaying = state.playbackMode === 'youtube'
        ? Boolean(ytPlayer?.getPlayerState && ytPlayer.getPlayerState() === 1)
        : !audio.paused;
      element.playing = isActuallyPlaying;
      lyricsAnimationFrame = requestAnimationFrame(tick);
    };
    tick();
    return true;
  } catch (error) {
    console.info('Braccato kullanılamadı; klasik söz görünümüne dönülüyor:', error);
    cancelAnimationFrame(lyricsAnimationFrame);
    return false;
  }
}
function seekPlaybackTo(seconds) {
  const target = Math.max(0, Number(seconds) || 0);
  if (state.playbackMode === 'youtube' && ytPlayer?.seekTo) {
    ytPlayer.seekTo(target, true);
  } else {
    audio.currentTime = target;
  }
  syncLyrics(target);
}

let karaokeRafId = null;

function buildLyricWordsHtml(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '&nbsp;';
  return words.map((word, wIdx) =>
    `<span class="lyric-word" data-word-index="${wIdx}" data-word-weight="${Math.max(1, word.length)}">${escapeHtml(word)}</span>`
  ).join(' ');
}


function setLyricsBadge(label, mode) {
  const syncEl = document.querySelector('#lyricsPanel .lyrics-sync-status');
  if (!syncEl) return;
  syncEl.textContent = label || '';
  syncEl.style.display = label ? '' : 'none';
  syncEl.classList.toggle('is-plain', mode === 'plain');
  syncEl.classList.toggle('is-empty', mode === 'empty');
  syncEl.classList.toggle('is-loading', mode === 'loading');
}

function renderLyrics() {
  cancelAnimationFrame(lyricsAnimationFrame);
  stopKaraokeLoop();
  const content = document.getElementById('lyricsContent');
  setLyricsBadge((state.lyricLines && state.lyricLines.length) ? 'Canlı senkron' : 'Söz yok', (state.lyricLines && state.lyricLines.length) ? 'sync' : 'empty');
  if (!content) return;
  content.innerHTML = state.lyricLines.map((line, index) =>
    `<button type="button" class="lyric-line" data-lyric-index="${index}" onclick="seekToLyric(${line.time})">${buildLyricWordsHtml(line.text)}</button>`
  ).join('');
  startKaraokeLoop();
}

function getPlaybackTime() {
  if (state.playbackMode === 'youtube' && ytPlayer?.getCurrentTime) return Number(ytPlayer.getCurrentTime()) || 0;
  return Number(audio.currentTime) || 0;
}

function updateLineWordProgress(lineEl, progress) {
  const wordEls = lineEl.querySelectorAll('.lyric-word');
  if (!wordEls.length) return;
  let totalWeight = 0;
  const weights = [];
  for (let i = 0; i < wordEls.length; i += 1) {
    const w = Math.max(1, Number(wordEls[i].dataset.wordWeight) || 1) + 0.6;
    weights.push(w);
    totalWeight += w;
  }
  let elapsedWeight = Math.max(0, Math.min(1, progress)) * totalWeight;
  for (let i = 0; i < wordEls.length; i += 1) {
    const w = weights[i];
    const el = wordEls[i];
    if (elapsedWeight >= w) {
      el.style.setProperty('--word-fill', '100%');
      el.classList.add('is-word-done');
      el.classList.remove('is-word-active');
    } else if (elapsedWeight > 0) {
      const pct = Math.max(0, Math.min(100, (elapsedWeight / w) * 100));
      el.style.setProperty('--word-fill', pct.toFixed(1) + '%');
      el.classList.add('is-word-active');
      el.classList.remove('is-word-done');
    } else {
      el.style.setProperty('--word-fill', '0%');
      el.classList.remove('is-word-active', 'is-word-done');
    }
    elapsedWeight -= w;
  }
}

function resetLineWords(lineEl, markDone) {
  const wordEls = lineEl.querySelectorAll('.lyric-word');
  for (let i = 0; i < wordEls.length; i += 1) {
    wordEls[i].style.setProperty('--word-fill', markDone ? '100%' : '0%');
    wordEls[i].classList.toggle('is-word-done', Boolean(markDone));
    wordEls[i].classList.remove('is-word-active');
  }
}

function syncLyrics(currentTime) {
  if (!state.lyricLines.length || state.lyricTrackId !== state.currentTrack?.id) return;
  if (state.playbackMode === 'audio' && audio.paused) return;
  const lyricTime = Number(currentTime) || 0;
  let nextIndex = -1;
  for (let index = 0; index < state.lyricLines.length; index += 1) {
    if (state.lyricLines[index].time <= lyricTime + 0.08) nextIndex = index;
    else break;
  }
  const changed = nextIndex !== state.activeLyricIndex;
  if (changed) state.activeLyricIndex = nextIndex;
  const lines = document.querySelectorAll('#lyricsPanel .lyric-line');
  lines.forEach((line, index) => {
    const isActive = index === nextIndex;
    const isPast = nextIndex >= 0 && index < nextIndex;
    const isUpcoming = nextIndex >= 0 && index > nextIndex;
    line.classList.toggle('active', isActive);
    line.classList.toggle('is-past', isPast);
    line.classList.toggle('is-upcoming', isUpcoming);
    if (isActive && nextIndex >= 0) {
      const start = state.lyricLines[index].time;
      const rawNext = state.lyricLines[index + 1]?.time;
      const dur = rawNext !== undefined ? Math.min(9.5, Math.max(1.1, rawNext - start)) : 4.2;
      const progress = Math.max(0, Math.min(1, (lyricTime - start) / dur));
      line.style.setProperty('--lyric-progress', progress.toFixed(3));
      updateLineWordProgress(line, progress);
      if (changed) line.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    } else if (changed || line.dataset.syncedState !== (isPast ? 'past' : 'future')) {
      line.style.removeProperty('--lyric-progress');
      resetLineWords(line, isPast);
      line.dataset.syncedState = isPast ? 'past' : 'future';
    }
  });
}

function startKaraokeLoop() {
  stopKaraokeLoop();
  const panel = document.getElementById('lyricsPanel');
  if (!panel || !panel.classList.contains('open')) return;
  const tick = () => {
    const openPanel = document.getElementById('lyricsPanel');
    if (!openPanel || !openPanel.classList.contains('open') || !state.lyricLines.length) {
      karaokeRafId = null;
      return;
    }
    if (state.isPlaying) {
      syncLyrics(getPlaybackTime());
    }
    karaokeRafId = requestAnimationFrame(tick);
  };
  karaokeRafId = requestAnimationFrame(tick);
}

function stopKaraokeLoop() {
  if (karaokeRafId) {
    cancelAnimationFrame(karaokeRafId);
    karaokeRafId = null;
  }
}

function toggleLyricsFullscreen() {
  const panel = document.getElementById('lyricsPanel');
  const btn = document.getElementById('lyricsExpandBtn');
  if (!panel) return;
  const next = panel.classList.toggle('is-fullscreen');
  if (btn) {
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-pressed', String(next));
    btn.title = next ? 'Küçült' : 'Tam ekran sözler';
  }
  const active = panel.querySelector('.lyric-line.active');
  if (active) setTimeout(() => active.scrollIntoView({ behavior: 'smooth', block: 'center' }), 180);
}

function applyBoardMode(enabled) {
  document.body.classList.toggle('board-mode', Boolean(enabled));
  const btn = document.getElementById('boardModeBtn');
  if (btn) {
    btn.classList.toggle('active', Boolean(enabled));
    btn.setAttribute('aria-pressed', String(Boolean(enabled)));
    btn.title = enabled ? 'Normal Moda Dön' : 'Akıllı Tahta Modu';
  }
}

function toggleBoardMode() {
  const next = !document.body.classList.contains('board-mode');
  applyBoardMode(next);
  try { localStorage.setItem('spoflix_board_mode', next ? '1' : '0'); } catch (_) {}
  showToast(next ? 'Akıllı Tahta Modu açık — büyük dokunmatik arayüz' : 'Normal moda dönüldü');
}

(function initBoardModePreference() {
  try {
    if (localStorage.getItem('spoflix_board_mode') === '1') {
      applyBoardMode(true);
    }
  } catch (_) {}
}());
function seekToLyric(time) {
  seekPlaybackTo(time);
}
function updatePlayingStates() {
  const _pr = document.getElementById('playerRoot');
  if (_pr) _pr.classList.toggle('is-playing', Boolean(state.isPlaying));
  const _pa = document.getElementById('playerArt');
  if (_pa) _pa.classList.toggle('playing', Boolean(state.isPlaying));
  document.querySelectorAll('.track-card,.track-list-item').forEach(el=>{el.classList.toggle('playing',state.currentTrack&&String(state.currentTrack.id)===String(el.dataset.trackId));});
}
function playNext() {
  if(state.queue.length===0) return;
  if(state.repeatMode===2) { audio.currentTime=0; audio.play(); return; }
  if(state.isShuffle) state.queueIndex=Math.floor(Math.random()*state.queue.length);
  else { state.queueIndex++; if(state.queueIndex>=state.queue.length) { if(state.repeatMode===1) state.queueIndex=0; else { state.queueIndex=state.queue.length-1; audio.pause(); state.isPlaying=false; updatePlayerUI(); return; } } }
  playTrack(state.queue[state.queueIndex]);
}
function playPrev() {
  if(state.queue.length===0) return;
  if(audio.currentTime>3) { audio.currentTime=0; return; }
  state.queueIndex--; if(state.queueIndex<0) state.queueIndex=state.repeatMode===1?state.queue.length-1:0;
  playTrack(state.queue[state.queueIndex]);
}
function toggleShuffle() { state.isShuffle=!state.isShuffle; document.getElementById('btnShuffle').classList.toggle('active',state.isShuffle); showToast(state.isShuffle?'Karıştırma açık':'Karıştırma kapalı'); }
function toggleRepeat() {
  state.repeatMode=(state.repeatMode+1)%3;
  const btn=document.getElementById('btnRepeat'); btn.classList.toggle('active',state.repeatMode>0);
  showToast(['Tekrar kapalı','Tümünü tekrarla','Bir şarkıyı tekrarla'][state.repeatMode]);
  if(state.repeatMode===2) { btn.innerHTML='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg><span style="position:absolute;font-size:9px;font-weight:800;top:50%;left:50%;transform:translate(-50%,-50%);">1</span>'; btn.style.position='relative'; }
  else { btn.innerHTML='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg>'; btn.style.position=''; }
}
function playFromGrid(gid,idx) { const gd=window['_gridData_'+gid]||[]; if(gd.length>0) { state.queue=[...gd]; state.queueIndex=idx; playTrack(state.queue[state.queueIndex]); } }
function playFromPlaylist(idx) { state.queue=[...state.currentPlaylistTracks]; state.queueIndex=idx; playTrack(state.queue[state.queueIndex]); }

function getEventClientX(e) {
  if (e.touches && e.touches.length > 0) return e.touches[0].clientX;
  if (e.changedTouches && e.changedTouches.length > 0) return e.changedTouches[0].clientX;
  return e.clientX || 0;
}

// ── Volume ──
let isDraggingVolume = false;
function startVolumeDrag(e) {
  if (e && e.cancelable && (e.pointerType === 'touch' || e.type === 'touchstart')) e.preventDefault();
  isDraggingVolume = true;
  updateVolumeFromEvent(e);
  window.addEventListener('pointermove', handleVolumeDrag, { passive: false });
  window.addEventListener('pointerup', stopVolumeDrag);
  window.addEventListener('pointercancel', stopVolumeDrag);
  window.addEventListener('mousemove', handleVolumeDrag);
  window.addEventListener('mouseup', stopVolumeDrag);
  window.addEventListener('touchmove', handleVolumeDrag, { passive: false });
  window.addEventListener('touchend', stopVolumeDrag);
  window.addEventListener('touchcancel', stopVolumeDrag);
}
function handleVolumeDrag(e) {
  if (isDraggingVolume) {
    if (e.cancelable) e.preventDefault();
    updateVolumeFromEvent(e);
  }
}
function stopVolumeDrag() {
  isDraggingVolume = false;
  window.removeEventListener('pointermove', handleVolumeDrag);
  window.removeEventListener('pointerup', stopVolumeDrag);
  window.removeEventListener('pointercancel', stopVolumeDrag);
  window.removeEventListener('mousemove', handleVolumeDrag);
  window.removeEventListener('mouseup', stopVolumeDrag);
  window.removeEventListener('touchmove', handleVolumeDrag);
  window.removeEventListener('touchend', stopVolumeDrag);
  window.removeEventListener('touchcancel', stopVolumeDrag);
}
// ── Progress Bar ──
function startSeek(e) {
  if (e && e.cancelable && (e.pointerType === 'touch' || e.type === 'touchstart')) e.preventDefault();
  state.isSeeking = true;
  const duration = (state.playbackMode === 'youtube' && ytPlayer?.getDuration) ? (Number(ytPlayer.getDuration()) || 0) : (audio.duration || 0);
  const onMove = (evt) => {
    if (!state.isSeeking) return;
    if (evt.cancelable) evt.preventDefault();
    const bar = document.getElementById('progressBar');
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const cx = getEventClientX(evt);
    const ratio = Math.max(0, Math.min(1, (cx - rect.left) / rect.width));
    document.getElementById('progressFill').style.width = `${ratio * 100}%`;
    document.getElementById('currentTime').textContent = formatTime(ratio * duration);
  };
  const onUp = (evt) => {
    state.isSeeking = false;
    seekTo(evt);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('touchmove', onMove);
    window.removeEventListener('touchend', onUp);
    window.removeEventListener('touchcancel', onUp);
  };
  window.addEventListener('pointermove', onMove, { passive: false });
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('touchmove', onMove, { passive: false });
  window.addEventListener('touchend', onUp);
  window.addEventListener('touchcancel', onUp);
}

(function bindLegacyTouchSliders() {
  var vb = document.getElementById('volumeBar');
  if (vb) vb.addEventListener('touchstart', startVolumeDrag, { passive: false });
  var pb = document.getElementById('progressBar');
  if (pb) pb.addEventListener('touchstart', startSeek, { passive: false });
}());

audio.addEventListener('canplay', () => { state.audioReady = true; });

// Mobilde arka planda kesintisiz geçiş: setTimeout olmadan anında sonraki şarkıya geç
audio.addEventListener('ended', () => {
  if (state.playbackMode !== 'audio' || !state.currentTrack?.previewUrl) return;
  if (state.repeatMode === 2) {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  state.errorCount = 0;
  playNext();
});

audio.addEventListener('error', (e) => {
  if (state.playbackMode !== 'audio' || !state.currentTrack?.previewUrl) return;
  const failedToken = state.playToken;
  const failedTrackId = state.currentTrack.id;
  console.warn('Audio error:', e);
  state.errorCount++;
  if (state.errorCount < state.maxErrors) {
    showToast('Şarkı yüklenemedi, sonraki deneniyor...');
    setTimeout(() => {
      if (failedToken !== state.playToken || state.currentTrack?.id !== failedTrackId || state.playbackMode !== 'audio') return;
      playNext();
    }, 1000);
  } else {
    showToast('Çok fazla hata oluştu.');
    state.isPlaying = false;
    updatePlayerUI();
    state.errorCount = 0;
  }
});

// ── Likes ──
function toggleLikeCurrent() { if(state.currentTrack) toggleLikeTrack(state.currentTrack); }
function toggleLikeTrack(track) {
  const idx=state.likedSongs.findIndex(s=>s.id===track.id);
  if(idx>=0) { state.likedSongs.splice(idx,1); showToast('Beğenilenlerden çıkarıldı'); } else { state.likedSongs.unshift(track); showToast('Beğenilenlere eklendi'); document.querySelectorAll(`[data-track-id="${track.id}"] .yt-trend-card-like, [data-track-id="${track.id}"] .track-like-btn`).forEach(el => { el.classList.remove('pop-anim'); void el.offsetWidth; el.classList.add('pop-anim'); }); }
  localStorage.setItem('spoflix_liked',JSON.stringify(state.likedSongs)); 
  updatePlayerUI(); updateLikedCountDisplay(); updateLikeButtons(track.id);
  if(state.currentView==='liked') renderLikedSongs();
}
function updateLikeButtons(trackId) {
  const isLiked = state.likedSongs.some(s => String(s.id) === String(trackId));
  const fill = isLiked ? 'currentColor' : 'none';
  document.querySelectorAll(`[data-track-id="${trackId}"] .track-like-btn, [data-track-id="${trackId}"] .card-like-btn, [data-track-id="${trackId}"] .yt-trend-card-like, [data-track-id="${trackId}"] .youtube-trend-like`).forEach(btn => {
    btn.classList.toggle('liked', isLiked);
    const svg = btn.querySelector('svg');
    if (svg) svg.setAttribute('fill', fill);
  });
}
function renderLikedSongs() {
  const c=document.getElementById('likedSongsList'),ce=document.getElementById('likedSongsCount'),pb=document.getElementById('playLikedBtn'),ab=document.getElementById('likedActionBar');
  ce.textContent=`${state.likedSongs.length} şarkı`;
  if(state.likedSongs.length===0) { if(pb) pb.classList.add('is-hidden'); if(ab) ab.style.display='none'; c.innerHTML='<div class="empty-state"><div class="empty-state-icon">❤️</div><h3 class="empty-state-title">Beğendiğin şarkılar burada görünür</h3><p class="empty-state-text">Şarkıları beğenmeye başla, burada toplanacaklar.</p></div>'; return; }
  if(pb) pb.classList.remove('is-hidden');
  if(ab) ab.style.display='flex';
  c.innerHTML='<div class="track-list"><div class="track-list-header"><span>#</span><span>Başlık</span><span>Albüm</span><span>Süre</span></div>'+state.likedSongs.map((t,i)=>renderTrackListItem(t,i, 'liked')).join('')+'</div>';
  syncLikedPlayButton();
}
function playLikedSongs() { if(state.likedSongs.length>0){ state.queue=[...state.likedSongs]; state.queueIndex=0; playTrack(state.queue[0]); } }
function updateLikedCountDisplay() { const el=document.getElementById('likedCount'); if(el) el.textContent=`${state.likedSongs.length} şarkı`; }
function addToRecentlyPlayed(track) { state.recentlyPlayed=state.recentlyPlayed.filter(t=>t.id!==track.id); state.recentlyPlayed.unshift(track); if(state.recentlyPlayed.length>50) state.recentlyPlayed=state.recentlyPlayed.slice(0,50); localStorage.setItem('spoflix_recent',JSON.stringify(state.recentlyPlayed)); }
function renderRecentlyPlayed() {
  const grid=document.getElementById('recentlyPlayedGrid');
  if(state.recentlyPlayed.length===0) { grid.innerHTML='<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">🎧</div><h3 class="empty-state-title">Henüz bir şey dinlemedin</h3><p class="empty-state-text">Müzik dinlemeye başla, son dinlediklerin burada görünecek.</p></div>'; return; }
  window._gridData_recentlyPlayedGrid=state.recentlyPlayed.slice(0,12);
  grid.innerHTML=state.recentlyPlayed.slice(0,12).map((t,i)=>renderTrackCard(t,i,'recentlyPlayedGrid')).join('');
}
function showToast(msg) { const t=document.getElementById('toast'); t.textContent=msg; t.classList.remove('tv-playback-error', 'youtube-playback-fallback'); t.classList.add('show'); clearTimeout(t._timeout); t._timeout=setTimeout(()=>t.classList.remove('show'),2500); }
function showYoutubePlaybackFallback(track, errorCode) {
  const toast = document.getElementById('toast');
  if (!toast || !track?.youtubeId) return;
  if ([5, 100, 101, 150].includes(Number(errorCode))) state.unplayableYouTubeIds.add(track.youtubeId);
  while (toast.firstChild) toast.removeChild(toast.firstChild);
  const message = document.createElement('span');
  const messages = {
    2: 'YouTube video bilgisi geçersiz.',
    5: 'YouTube oynatıcı bu videoyu başlatamadı.',
    100: 'Video kaldırılmış, gizli ya da erişime kapalı.',
    101: 'Video sahibi uygulama içinde oynatmaya izin vermiyor.',
    150: 'Video sahibi uygulama içinde oynatmaya izin vermiyor.',
    153: 'YouTube oynatıcı bağlantıyı doğrulayamadı.'
  };
  message.className = 'youtube-fallback-message';
  message.textContent = messages[errorCode] || 'Bu video uygulama içinde çalınamadı.';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'youtube-fallback-action';
  button.textContent = 'Uygun sürüm ara';
  button.addEventListener('click', () => {
    const query = `${track.artist || ''} ${track.name || ''}`.trim();
    toast.classList.remove('show', 'tv-playback-error', 'youtube-playback-fallback');
    navigateTo('search');
    handleSearch(query);
  });
  toast.appendChild(message);
  toast.appendChild(button);
  toast.classList.add('show', 'youtube-playback-fallback');
  if (isTvBrowser) toast.classList.add('tv-playback-error');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => toast.classList.remove('show', 'tv-playback-error', 'youtube-playback-fallback'), 15000);
  setTimeout(() => button.focus(), 0);
}
function formatTime(s) { if(!s||isNaN(s)||s<0) return '0:00'; const total=Math.floor(s),h=Math.floor(total/3600),m=Math.floor((total%3600)/60),sec=total%60; return h>0?(h+':'+String(m).padStart(2,'0')+':'+String(sec).padStart(2,'0')):(m+':'+String(sec).padStart(2,'0')); }
function escapeHtml(s) { if(!s) return ''; const d=document.createElement('div'); d.textContent=s; return d.innerHTML; }
function createHeroParticles() { const c=document.getElementById('heroParticles'); if(!c) return; c.innerHTML=''; for(let i=0;i<20;i++){ const p=document.createElement('div'); p.className='hero-particle'; p.style.left=Math.random()*100+'%'; p.style.top=Math.random()*100+'%'; p.style.animationDelay=Math.random()*6+'s'; p.style.animationDuration=(4+Math.random()*4)+'s'; p.style.width=(2+Math.random()*4)+'px'; p.style.height=p.style.width; c.appendChild(p); } }
function applyTheme(themeName = 'dark') {
  // Tizen 3.0 CSS'i değişkenleri çözemediği için TV'de koyu tema sabit.
  const theme = isTvBrowser ? 'dark' : (themeName === 'light' ? 'light' : 'dark');
  document.body.classList.toggle('theme-light', theme === 'light');
  document.body.dataset.theme = theme;
  localStorage.setItem('spoflix_theme', theme);

  const themeIcon = document.getElementById('themeIcon');
  if (themeIcon) {
    themeIcon.innerHTML = theme === 'light'
      ? '<path d="M12 3.75a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0V4.5a.75.75 0 0 1 .75-.75zm0 13.5a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75zm7.5-6.75h-1.5a.75.75 0 0 1 0-1.5h1.5a.75.75 0 0 1 0 1.5zm-15 0h-1.5a.75.75 0 0 1 0-1.5h1.5a.75.75 0 0 1 0 1.5zm12.2 5.75 1.06-1.06a.75.75 0 1 1 1.06 1.06l-1.06 1.06a.75.75 0 1 1-1.06-1.06zm-9.4-9.4 1.06-1.06a.75.75 0 1 1 1.06 1.06L9.36 6.36a.75.75 0 1 1-1.06-1.06zm0 9.4a.75.75 0 1 1 1.06 1.06L8.36 17.64a.75.75 0 1 1-1.06-1.06zm9.4-9.4a.75.75 0 1 1 1.06 1.06L17.64 8.36a.75.75 0 1 1-1.06-1.06zM12 7.5A4.5 4.5 0 1 1 12 16.5A4.5 4.5 0 0 1 12 7.5z"/>'
      : '<path d="M21 12.8A9 9 0 0 1 11.2 3a9 9 0 1 0 9.8 9.8z"/>';
  }
}

function toggleTheme() {
  const nextTheme = document.body.classList.contains('theme-light') ? 'dark' : 'light';
  applyTheme(nextTheme);
}

function initTheme() {
  try {
    const savedTheme = localStorage.getItem('spoflix_theme');
    applyTheme(savedTheme === 'light' ? 'light' : 'dark');
  } catch (e) {
    applyTheme('dark');
  }
}
function getAccount() {
  try { return JSON.parse(localStorage.getItem('spoflix_account') || 'null'); } catch (error) { return null; }
}
function updateAccountUI() {
  const account = getAccount();
  const name = document.getElementById('profileName');
  const status = document.getElementById('profileStatus');
  const initial = document.getElementById('profileInitial');
  const loginButton = document.getElementById('profileLoginButton');
  const logoutButton = document.getElementById('profileLogoutButton');
  if (!name || !status || !initial || !loginButton || !logoutButton) return;
  name.textContent = account?.name || 'Misafir';
  status.textContent = account ? 'Yerel hesap' : 'Hesap açılmadı';
  initial.textContent = (account?.name || 'U').charAt(0).toUpperCase();
  loginButton.hidden = Boolean(account);
  logoutButton.hidden = !account;
}
function toggleProfileMenu() {
  const menu = document.getElementById('profileMenu');
  const button = document.getElementById('profileButton');
  if (!menu || !button) return;
  menu.hidden = !menu.hidden;
  button.setAttribute('aria-expanded', String(!menu.hidden));
  updateAccountUI();
}
function openLogin() {
  document.getElementById('profileMenu').hidden = true;
  document.getElementById('loginModal').hidden = false;
  const error = document.getElementById('accountError');
  if (error) error.textContent = '';
  document.getElementById('accountName').focus();
}
function closeLogin() { document.getElementById('loginModal').hidden = true; }
function showAccountError(message) {
  const error = document.getElementById('accountError');
  if (error) error.textContent = message;
  showToast(message);
}
function login() {
  const name = document.getElementById('accountName').value.trim();
  const account = getAccount();
  if (!name) { showAccountError('Kullanıcı adını yaz.'); return; }
  if (!account || account.name.toLowerCase() !== name.toLowerCase()) {
    showAccountError('Bu kullanıcı bulunamadı. Önce Hesap oluştur butonuna bas.');
    return;
  }
  updateAccountUI();
  closeLogin();
  showToast(`Hoş geldin, ${name}`);
}
function createAccount() {
  const name = document.getElementById('accountName').value.trim();
  if (!name) { showAccountError('Hesap oluşturmak için kullanıcı adı yaz.'); return; }
  try {
    localStorage.setItem('spoflix_account', JSON.stringify({ name }));
    updateAccountUI();
    closeLogin();
    showToast(`${name} hesabı oluşturuldu.`);
  } catch (error) {
    showAccountError('Hesap kaydedilemedi. Tarayıcı depolama iznini kontrol et.');
  }
}
function logout() {
  localStorage.removeItem('spoflix_account');
  document.getElementById('profileMenu').hidden = true;
  updateAccountUI();
  showToast('Hesaptan çıkış yapıldı.');
}
function openSettings() {
  const modal = document.getElementById('settingsModal');
  if (!modal) return;
  modal.hidden = false;
  syncSettingsUI();
}
function closeSettings() {
  const modal = document.getElementById('settingsModal');
  if (modal) modal.hidden = true;
}
function setLyricsProvider(provider) {
  if (!['betterlyrics', 'spicy', 'lrclib'].includes(provider)) return;
  state.lyricsProvider = provider;
  localStorage.setItem('spoflix_lyrics_provider', provider);
  const label = provider === 'betterlyrics' ? 'Better Lyrics' : provider === 'spicy' ? 'Spicy Lyrics' : 'LRCLIB';
  showToast(`Şarkı sözü kaynağı: ${label}`);
  if (state.currentTrack && document.getElementById('lyricsPanel')?.classList.contains('open')) {
    loadLyricsForTrack(state.currentTrack);
  }
}

function syncSettingsUI() {
  const volume = document.getElementById('settingsVolume');
  const value = document.getElementById('settingsVolumeValue');
  const muteButton = document.getElementById('settingsMuteButton');
  const volumeLimit = 100;
  const basePct = Math.min(volumeLimit, Math.round(state.volume * 100));
  if (volume) volume.value = String(basePct);
  if (value) value.textContent = state.isMuted ? 'Sessiz' : `${basePct}%`;
  if (muteButton) {
    muteButton.textContent = state.isMuted ? 'Açık' : 'Kapalı';
    muteButton.setAttribute('aria-pressed', String(state.isMuted));
  }
  const qualitySelect = document.getElementById('settingsAudioQuality');
  if (qualitySelect) qualitySelect.value = state.audioQuality;
  const lyricsSelect = document.getElementById('settingsLyricsProvider');
  if (lyricsSelect) lyricsSelect.value = state.lyricsProvider;
  updateSleepTimerStatus();
  updateAudioModeUI();
}

function setSettingsVolume(value) {
  const num = Number(value);
  initAudioEngine();
  state.isMuted = false;
  state.volume = Math.max(0, Math.min(1, num / 100));

  applyVolumeSettings();
}

function toggleSettingsMute() {
  toggleMute();
  syncSettingsUI();
}
function setSettingsTheme(theme) {
  applyTheme(theme);
  showToast(theme === 'light' ? 'Açık tema seçildi.' : 'Koyu tema seçildi.');
}
function updateSleepTimerStatus() {
  const status = document.getElementById('sleepTimerStatus');
  const select = document.getElementById('sleepTimerSelect');
  const remaining = Math.max(0, Math.ceil((sleepTimerEndsAt - Date.now()) / 1000));
  if (status) status.textContent = remaining ? `Kalan ${formatTime(remaining)}` : 'Kapalı';
  if (select && !remaining && !sleepTimerTimeout) select.value = '0';
}
function setSleepTimer(minutes) {
  const duration = Math.max(0, Number(minutes) || 0);
  clearTimeout(sleepTimerTimeout);
  clearInterval(sleepTimerInterval);
  sleepTimerTimeout = null;
  sleepTimerInterval = null;
  sleepTimerEndsAt = 0;
  if (!duration) {
    updateSleepTimerStatus();
    showToast('Uyku zamanlayıcısı kapatıldı.');
    return;
  }
  sleepTimerEndsAt = Date.now() + duration * 60 * 1000;
  sleepTimerInterval = setInterval(updateSleepTimerStatus, 1000);
  sleepTimerTimeout = setTimeout(() => {
    clearInterval(sleepTimerInterval);
    sleepTimerInterval = null;
    sleepTimerTimeout = null;
    sleepTimerEndsAt = 0;
    if (state.playbackMode === 'youtube' && ytPlayerReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
    else audio.pause();
    state.isPlaying = false;
    updatePlayerUI();
    const _pr = document.getElementById('playerRoot');
  if (_pr) _pr.classList.toggle('is-playing', Boolean(state.isPlaying));
  updatePlayingStates();
  if (typeof syncLikedPlayButton === 'function') syncLikedPlayButton();
  if (typeof renderQueuePanel === 'function' && document.getElementById('queuePanel')?.classList.contains('open')) renderQueuePanel();
    updateSleepTimerStatus();
    showToast('Uyku zamanlayıcısı müziği durdurdu.');
  }, duration * 60 * 1000);
  updateSleepTimerStatus();
  showToast(`${duration} dakika sonra müzik duracak.`);
}
async function setAudioQuality(quality) {
  if (!JAMENDO_AUDIO_FORMATS[quality]) return;
  state.audioQuality = quality;
  localStorage.setItem('spoflix_audio_quality', quality);
  const qualitySelect = document.getElementById('settingsAudioQuality');
  if (qualitySelect) qualitySelect.value = quality;

  const track = state.currentTrack;
  const jamendoId = getJamendoTrackId(track);
  if (!jamendoId || state.playbackMode !== 'audio') {
    showToast('Kalite tercihi kaydedildi. Bu kaynağın kalitesini yayın sağlayıcısı belirliyor.');
    return;
  }

  const myToken = state.playToken;
  const wasPlaying = state.isPlaying;
  const oldTime = audio.currentTime || 0;
  showToast('Seçilen ses kalitesi uygulanıyor...');
  try {
    const streamUrl = await fetchJamendoAudioUrl(jamendoId, quality);
    if (myToken !== state.playToken) return;
    if (!streamUrl) throw new Error('Bu parça için seçilen ses biçimi bulunamadı.');

    track.jamendoTrackId = jamendoId;
    track.qualityFormat = getJamendoAudioFormat(quality);
    track.previewUrl = streamUrl;
    audio.pause();
    state.isPlaying = false;
    const audioSrc = '/api/stream?url=' + encodeURIComponent(streamUrl);
    audio.addEventListener('loadedmetadata', () => {
      if (myToken !== state.playToken) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.min(oldTime, Math.max(0, audio.duration - 0.25));
      }
      if (wasPlaying) {
        audio.play().then(() => {
          if (myToken !== state.playToken) return;
          state.isPlaying = true;
          updatePlayerUI();
          updatePlayingStates();
        }).catch(() => {
          if (myToken !== state.playToken) return;
          state.isPlaying = false;
          updatePlayerUI();
        });
      }
      updatePlayerUI();
      showToast(`Ses biçimi uygulandı: ${track.qualityFormat.toUpperCase()}`);
    }, { once: true });
    audio.src = audioSrc;
    audio.load();
  } catch (error) {
    console.warn('Jamendo audio quality change failed:', error);
    showToast(error.message || 'Ses kalitesi değiştirilemedi.');
  }
}
function resetSettings() {
  setSettingsVolume(80);
  setAudioQuality('medium');
  setSleepTimer(0);
  setLyricsProvider('betterlyrics');
  state.isMuted = false;
  applyTheme('dark');
  syncSettingsUI();
  showToast('Ayarlar sıfırlandı.');
}

// ── Ortak Klasör & Yükleme İşlemleri ──
function toggleSingleUploadForm() {
  const container = document.getElementById('singleUploadContainer');
  const icon = document.getElementById('uploadToggleIcon');
  if (!container) return;
  const isHidden = container.style.display === 'none' || !container.style.display;
  container.style.display = isHidden ? 'block' : 'none';
  if (icon) icon.textContent = isHidden ? '▲' : '▼';
}

function triggerFolderSelect() {
  const input = document.getElementById('folderAudioInput');
  if (input) input.click();
}

async function handleFolderSelect(input) {
  const files = Array.from(input.files || []);
  if (files.length === 0) return;

  const audioFiles = files.filter(f => {
    const ext = f.name.slice(((f.name.lastIndexOf('.') - 1) >>> 0) + 2).toLowerCase();
    return ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'webm'].includes(ext) || (f.type && f.type.startsWith('audio/'));
  });

  if (audioFiles.length === 0) {
    showToast('Seçilen klasörde ses (MP3/WAV vb.) dosyası bulunamadı.');
    input.value = '';
    return;
  }

  const progress = document.getElementById('folderUploadProgress');
  const progressText = document.getElementById('folderProgressText');
  const progressCount = document.getElementById('folderProgressCount');
  const progressFill = document.getElementById('folderProgressFill');

  if (progress) progress.style.display = 'block';
  showToast(`${audioFiles.length} şarkı taranıyor ve aktarılıyor...`);

  let addedCount = 0;
  for (let i = 0; i < audioFiles.length; i++) {
    const file = audioFiles[i];
    try {
      let baseName = file.name.replace(/\.[^/.]+$/, "").trim();
      baseName = baseName.replace(/^\d+[\s.-]+/, '').trim();

      let artist = 'Ortak Sanatçı';
      let title = baseName;

      if (baseName.includes(' - ')) {
        const parts = baseName.split(' - ');
        artist = parts[0].trim();
        title = parts.slice(1).join(' - ').trim();
      } else if (baseName.includes(' – ')) {
        const parts = baseName.split(' – ');
        artist = parts[0].trim();
        title = parts.slice(1).join(' – ').trim();
      }

      const audioBlob = await fileToBlob(file);
      const duration = await getAudioDuration(file);
      const art = getDefaultArtwork();

      await saveSongToDB({
        name: title || file.name,
        artist: artist || 'Ortak Sanatçı',
        album: 'Ortak Klasör',
        artwork: art,
        artworkSmall: art,
        audioBlob: audioBlob,
        duration: duration || 0
      });
      addedCount++;
    } catch (err) {
      console.warn(`Dosya kaydedilemedi (${file.name}):`, err);
    }

    const pct = Math.round(((i + 1) / audioFiles.length) * 100);
    if (progressFill) progressFill.style.width = `${pct}%`;
    if (progressCount) progressCount.textContent = `${pct}%`;
    if (progressText) progressText.textContent = `${i + 1} / ${audioFiles.length} şarkı aktarıldı...`;
  }

  if (progress) progress.style.display = 'none';
  input.value = '';
  showToast(`${addedCount} şarkı Ortak Klasör'e eklendi! 🎉`);
  await loadMySongsFromDB();
  renderMySongs();
}

function playAllCustomSongs() {
  if (state.mySongs.length > 0) {
    state.queue = [...state.mySongs];
    state.queueIndex = 0;
    playTrack(state.queue[0]);
  } else {
    showToast('Ortak klasörde henüz şarkı yok.');
  }
}

async function exportSharedFolder() {
  try {
    const songs = await getSongsFromDB();
    if (!songs || songs.length === 0) {
      showToast('Dışa aktarılacak şarkı bulunamadı.');
      return;
    }
    showToast('Ortak klasör paketi hazırlanıyor...');
    const exportData = [];
    for (const s of songs) {
      const b64 = await new Promise((res) => {
        const reader = new FileReader();
        reader.onloadend = () => res(reader.result);
        reader.readAsDataURL(s.audioBlob);
      });
      exportData.push({
        name: s.name,
        artist: s.artist,
        album: s.album || 'Ortak Klasör',
        artwork: s.artwork,
        artworkSmall: s.artworkSmall,
        duration: s.duration,
        audioData: b64
      });
    }
    const jsonStr = JSON.stringify({ app: 'SpoFlix', version: 1, exportDate: new Date().toISOString(), songs: exportData });
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `spoflix_ortak_klasor_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('Ortak Klasör paketi indirildi 📥');
  } catch (err) {
    console.error('Export error:', err);
    showToast('Dışa aktarma sırasında hata oluştu.');
  }
}

function triggerImportSharedFolder() {
  const input = document.getElementById('importSharedInput');
  if (input) input.click();
}

async function handleImportSharedFolder(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  showToast('Ortak klasör paketi okunuyor...');
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const songs = Array.isArray(parsed) ? parsed : (parsed.songs || []);
    if (songs.length === 0) {
      showToast('Paket içinde şarkı bulunamadı.');
      input.value = '';
      return;
    }
    let importedCount = 0;
    for (const s of songs) {
      let audioBlob = null;
      if (s.audioData) {
        const res = await fetch(s.audioData);
        audioBlob = await res.blob();
      } else if (s.audioBlob) {
        audioBlob = s.audioBlob;
      }
      if (audioBlob) {
        await saveSongToDB({
          name: s.name,
          artist: s.artist,
          album: s.album || 'Ortak Klasör',
          artwork: s.artwork || getDefaultArtwork(),
          artworkSmall: s.artworkSmall || getDefaultArtwork(),
          audioBlob: audioBlob,
          duration: s.duration || 0
        });
        importedCount++;
      }
    }
    input.value = '';
    showToast(`${importedCount} şarkı Ortak Klasör'e içe aktarıldı! 🎉`);
    await loadMySongsFromDB();
    renderMySongs();
  } catch (err) {
    console.error('Import error:', err);
    showToast('Paket içe aktarılırken hata oluştu.');
    input.value = '';
  }
}

function handleFileSelect(input,labelId) { document.getElementById(labelId).textContent=input.files&&input.files[0]?input.files[0].name:'Seçilmedi'; }
function getAudioDuration(file) { return new Promise((resolve)=>{const u=URL.createObjectURL(file),ta=new Audio(u);ta.addEventListener('loadedmetadata',()=>{resolve(Math.round(ta.duration));URL.revokeObjectURL(u);});ta.addEventListener('error',()=>{resolve(0);URL.revokeObjectURL(u);});}); }
function fileToBlob(file) { return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=e=>resolve(new Blob([e.target.result],{type:file.type}));r.onerror=e=>reject(e);r.readAsArrayBuffer(file);}); }

async function handleSongUpload(e) {
  e.preventDefault(); const title=document.getElementById('songTitle').value.trim(),artist=document.getElementById('songArtist').value.trim(),af=document.getElementById('songAudioFile').files[0],cf=document.getElementById('songCoverFile').files[0];
  if(!af){showToast('Lütfen bir ses dosyası seçin!');return;} showToast('Şarkı işleniyor...');
  try {
    const ab=await fileToBlob(af); let art=getDefaultArtwork();
    if(cf){ const cb=await fileToBlob(cf); art=await new Promise((resolve)=>{const r=new FileReader();r.onloadend=()=>resolve(r.result);r.readAsDataURL(cb);}); }
    const dur=await getAudioDuration(af); await saveSongToDB({name:title,artist:artist,album:'Ortak Klasör',artwork:art,artworkSmall:art,audioBlob:ab,duration:dur});
    showToast('Şarkı eklendi! 🎉'); document.getElementById('uploadForm').reset(); document.getElementById('audioFileName').textContent='Seçilmedi'; document.getElementById('coverFileName').textContent='Seçilmedi';
    await loadMySongsFromDB(); renderMySongs();
  } catch(err){console.error('Upload error:',err);showToast('Şarkı yüklenirken hata oluştu.');}
}
async function loadMySongsFromDB() { try { const songs=await getSongsFromDB(); state.mySongs=songs.map(s=>{const u=URL.createObjectURL(s.audioBlob);return{id:'local_'+s.id,dbId:s.id,name:s.name,artist:s.artist,album:s.album||'Ortak Klasör',artwork:s.artwork,artworkSmall:s.artworkSmall,previewUrl:u,duration:s.duration};}); } catch(err){console.error('Load custom songs error:',err);} }

function renderMySongs() {
  const c=document.getElementById('mySongsList'); 
  const ce=document.getElementById('mySongsCount'); 
  const playAllBtn = document.getElementById('playAllCustomBtn');
  if (ce) ce.textContent=state.mySongs.length+' şarkı';
  if (playAllBtn) playAllBtn.style.display = state.mySongs.length > 0 ? 'inline-flex' : 'none';
  if(!c) return;
  if(state.mySongs.length===0){ 
    c.innerHTML='<div class="empty-state" style="padding:40px 0;"><div class="empty-state-icon">📂</div><h3 class="empty-state-title">Ortak klasörde henüz şarkı yok</h3><p class="empty-state-text">Yukarıdaki "Ortak Klasör Seç" butonuna basarak bilgisayarından veya telefonundan bir müzik klasörü ekle!</p></div>'; 
    return; 
  }
  const html=state.mySongs.map((track,i)=>{
    const ip=state.currentTrack&&state.currentTrack.id===track.id;
    const il=state.likedSongs.some(s=>s.id===track.id);
    const d=formatTime(track.duration);
    const isPlayingIcon=ip&&state.isPlaying?'<div class="equalizer"><div class="equalizer-bar"></div><div class="equalizer-bar"></div><div class="equalizer-bar"></div><div class="equalizer-bar"></div></div>':'<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    const likeFill=il?'currentColor':'none';
    const trackIdStr = String(track.id).replace(/'/g, "\\'");
    return `<div class="track-list-item ${ip?'playing':''}" onclick="playFromContext('mySongs', ${i})" data-track-id="${track.id}"><div><span class="track-list-number">${i+1}</span><span class="track-list-play-icon">${isPlayingIcon}</span></div><div class="track-list-info"><div class="track-list-art"><img src="${track.artwork}" alt="" loading="lazy"></div><div class="track-list-text"><div class="track-list-name">${escapeHtml(track.name)}</div><div class="track-list-artist">${escapeHtml(track.artist)}</div></div></div><div class="track-list-album">${escapeHtml(track.album||'')}</div><div style="display:flex;align-items:center;gap:8px;justify-content:flex-end;"><button class="track-like-btn ${il?'liked':''}" onclick="event.stopPropagation();toggleLikeById('${trackIdStr}')" title="Beğen"><svg width="16" height="16" viewBox="0 0 24 24" fill="${likeFill}" stroke="currentColor" stroke-width="2"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg></button><button class="track-delete-btn" onclick="event.stopPropagation();removeCustomSong(${track.dbId})" title="Sil"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg></button><span class="track-list-duration">${d}</span></div></div>`;
  }).join('');
  c.innerHTML='<div class="track-list"><div class="track-list-header"><span>#</span><span>Başlık</span><span>Albüm</span><span>Süre</span></div>'+html+'</div>';
}
async function removeCustomSong(dbId) {
  try {
    await deleteSongFromDB(dbId); showToast('Şarkı başarıyla silindi 🗑️');
    await loadMySongsFromDB(); renderMySongs();
    if (state.currentTrack && state.currentTrack.dbId === dbId) { audio.pause(); state.isPlaying = false; updatePlayerUI(); }
  } catch (err) { console.error('Delete error:', err); showToast('Şarkı silinirken bir hata oluştu.'); }
}
async function initApp() {
  initializeTvControls();
  createHeroParticles();
  initTheme();
  updateAudioModeUI();
  localStorage.removeItem('spoflix_lyric_offsets');
  updateAccountUI();
  try { await initDatabase(); await loadMySongsFromDB(); } catch(e) { console.error('DB init failed:',e); }
  const grid = document.getElementById('turkeyTrendGrid');
  if (grid) grid.innerHTML = '<div class="loading-spinner"><div class="spinner"></div></div>';
  state.youtubeTrendingTracks = await getYouTubeTrendingTracks(25);
  if (grid) {
    grid.innerHTML = state.youtubeTrendingTracks.length
      ? renderYouTubeTrendingList(state.youtubeTrendingTracks)
      : '<p class="youtube-trend-empty">YouTube Türkiye trendleri şu anda yüklenemedi.</p>';
  }
  if (isTvBrowser) setTimeout(() => focusFirstTvElement('home'), 0);
  updateLikedCountDisplay();
  applyVolumeSettings();
  startEzanWatcher();
}
// ── EZAN (İSTANBUL NAMAZ VAKİTLERİ) BİLDİRİMİ ──
const EZAN_PRAYERS = [
  { key: 'Fajr', label: 'İmsak' },
  { key: 'Dhuhr', label: 'Öğle' },
  { key: 'Asr', label: 'İkindi' },
  { key: 'Maghrib', label: 'Akşam' },
  { key: 'Isha', label: 'Yatsı' },
];
let ezanTimings = null;
let ezanDateKey = '';
let ezanNotified = new Set();

function ezanTodayKey() {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${now.getFullYear()}`;
}

async function loadEzanTimings() {
  const key = ezanTodayKey();
  if (ezanTimings && ezanDateKey === key) return ezanTimings;
  try {
    const url = `https://api.aladhan.com/v1/timings/${key}?latitude=41.0082&longitude=28.9784&method=13`;
    const response = await fetch(url);
    const data = await response.json();
    if (data?.data?.timings) {
      ezanTimings = data.data.timings;
      ezanDateKey = key;
      try {
        ezanNotified = new Set(JSON.parse(localStorage.getItem(`spoflix_ezan_${key}`) || '[]'));
      } catch (e) { ezanNotified = new Set(); }
      return ezanTimings;
    }
  } catch (error) {
    console.warn('Ezan vakitleri alınamadı:', error);
  }
  return null;
}

function showEzanNotification(prayerLabel) {
  let box = document.getElementById('ezanNotification');
  if (!box) {
    box = document.createElement('div');
    box.id = 'ezanNotification';
    box.className = 'ezan-notification';
    box.innerHTML = `
      <span class="ezan-icon">🕌</span>
      <div class="ezan-text"><strong>Ezan Vakti</strong><span id="ezanPrayerName"></span></div>
      <button type="button" class="ezan-close" onclick="document.getElementById('ezanNotification').classList.remove('show')" aria-label="Kapat">✕</button>`;
    document.body.appendChild(box);
  }
  const nameEl = document.getElementById('ezanPrayerName');
  if (nameEl) nameEl.textContent = `${prayerLabel} ezanı okundu`;
  box.classList.add('show');
  clearTimeout(box._hideTimer);
  box._hideTimer = setTimeout(() => box.classList.remove('show'), 60000);
}

function pauseForEzan() {
  if (state.playbackMode === 'youtube' && ytPlayerReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
  else if (audio && !audio.paused) audio.pause();
  state.isPlaying = false;
  updatePlayerUI();
  updatePlayingStates();
}

async function checkEzanTime() {
  const timings = await loadEzanTimings();
  if (!timings) return;
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  for (const prayer of EZAN_PRAYERS) {
    const raw = String(timings[prayer.key] || '');
    const match = /^(\d{1,2}):(\d{2})/.exec(raw);
    if (!match) continue;
    const prayerMinutes = Number(match[1]) * 60 + Number(match[2]);
    if (nowMinutes >= prayerMinutes && nowMinutes < prayerMinutes + 15 && !ezanNotified.has(prayer.key)) {
      ezanNotified.add(prayer.key);
      try {
        localStorage.setItem(`spoflix_ezan_${ezanDateKey}`, JSON.stringify([...ezanNotified]));
      } catch (e) { /* yoksay */ }
      showEzanNotification(prayer.label);
      pauseForEzan();
    }
  }
}

function startEzanWatcher() {
  checkEzanTime();
  setInterval(checkEzanTime, 30000);
}

document.addEventListener('keydown',(e)=>{
  if (handleTvRemoteKey(e)) return;
  if(e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA') return;
  switch(e.code) {
    case 'Space': e.preventDefault(); togglePlayPause(); break;
    case 'ArrowRight': if(e.shiftKey) playNext(); else audio.currentTime=Math.min(audio.currentTime+5,audio.duration); break;
    case 'ArrowLeft': if(e.shiftKey) playPrev(); else audio.currentTime=Math.max(audio.currentTime-5,0); break;
    case 'ArrowUp': e.preventDefault(); initAudioEngine(); state.volume=Math.min(state.playbackMode==='youtube'?1:2, state.volume+0.05); state.isMuted=false; applyVolumeSettings(); break;
    case 'ArrowDown': e.preventDefault(); initAudioEngine(); state.volume=Math.max(0, state.volume-0.05); state.isMuted=false; applyVolumeSettings(); break;
    case 'KeyM': toggleMute(); break;
    case 'KeyS': if(e.ctrlKey){ e.preventDefault(); navigateTo('search'); } break;
  }
});
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initApp);
else initApp();

// İlk kullanıcı etkileşiminde Web Audio API AudioContext'ini anında uyandır
const unlockAudioOnGesture = () => {
  initAudioEngine();
  if (audioContext && audioContext.state === 'suspended') {
    audioContext.resume().catch(() => {});
  }
};
document.addEventListener('click', unlockAudioOnGesture, { once: true, passive: true });
document.addEventListener('keydown', unlockAudioOnGesture, { once: true, passive: true });
document.addEventListener('touchstart', unlockAudioOnGesture, { once: true, passive: true });

// Menü dışına tıklandığında ses modları dropdown'ını kapat
document.addEventListener('click', (e) => {
  const headerMenu = document.getElementById('headerAudioModesMenu');
  const headerBtn = document.getElementById('headerAudioModesBtn');
  if (headerMenu && !headerMenu.hidden && !headerMenu.contains(e.target) && !headerBtn?.contains(e.target)) {
    headerMenu.hidden = true;
    headerBtn?.setAttribute('aria-expanded', 'false');
  }
});
// ── 1. YOUTUBE FALLBACK PLAYER SİSTEMİ ──
let ytPlayer = null;
let ytPlayerReady = false;
let ytTimeInterval = null;
let pendingYoutubeTrack = null;

const tag = document.createElement('script');
tag.src = "https://www.youtube.com/iframe_api";
const firstScriptTag = document.getElementsByTagName('script')[0];
firstScriptTag.parentNode.insertBefore(tag, firstScriptTag);

function onYouTubeIframeAPIReady() {
  const ytContainer = document.createElement('div');
  ytContainer.id = 'ytplayer-container';
  ytContainer.style.position = 'fixed';
  ytContainer.style.left = '-20000px';
  ytContainer.style.top = '-20000px';
  ytContainer.style.width = '200px';
  ytContainer.style.height = '200px';
  document.body.appendChild(ytContainer);

  ytPlayer = new YT.Player('ytplayer-container', {
    height: '200',
    width: '200',
    videoId: '',
    playerVars: { 'autoplay': 1, 'controls': 0, 'disablekb': 1, 'playsinline': 1, 'origin': window.location.origin },
    events: {
      'onReady': () => { 
        ytPlayerReady = true; 
        ytPlayer.unMute();
        ytPlayer.setVolume(state.isMuted ? 0 : state.volume * 100); 
        const pendingTrack = pendingYoutubeTrack;
        pendingYoutubeTrack = null;
        if (pendingTrack && state.currentTrack?.id === pendingTrack.id) playTrack(pendingTrack);
      },
      'onStateChange': onYtPlayerStateChange,
      'onError': (event) => {
        const expectedVideoId = state.currentTrack?.youtubeId;
        const failedVideoId = event.target?.getVideoData?.().video_id;
        if (!expectedVideoId || (failedVideoId && failedVideoId !== expectedVideoId)) return;
        clearInterval(ytTimeInterval);
        state.isPlaying = false;
        updatePlayerUI();
        updatePlayingStates();
        console.warn('YouTube embed playback failed:', event.data, expectedVideoId);
        showYoutubePlaybackFallback(state.currentTrack, event.data);
      },
      'onAutoplayBlocked': () => {
        if (!state.currentTrack?.youtubeId) return;
        state.isPlaying = false;
        updatePlayerUI();
        updatePlayingStates();
        showYoutubePlaybackFallback(state.currentTrack);
      },
    }
  });
  const hideYouTubePlayer = () => {
    const frame = document.getElementById('ytplayer-container');
    if (!frame) return;
    frame.style.setProperty('position', 'fixed', 'important');
    frame.style.setProperty('left', '-20000px', 'important');
    frame.style.setProperty('top', '-20000px', 'important');
    frame.style.setProperty('width', '200px', 'important');
    frame.style.setProperty('height', '200px', 'important');
    frame.style.setProperty('opacity', '0', 'important');
    frame.style.setProperty('pointer-events', 'none', 'important');
  };
  hideYouTubePlayer();
  setInterval(hideYouTubePlayer, 1000);
}

function onYtPlayerStateChange(event) {
  const expectedVideoId = state.currentTrack?.youtubeId;
  const eventVideoId = event.target?.getVideoData?.().video_id;
  if (!expectedVideoId || (eventVideoId && eventVideoId !== expectedVideoId)) return;

  if (event.data === YT.PlayerState.PLAYING) {
    state.audioReady = true;
    state.isPlaying = true;
    if (ytPlayer.setPlaybackRate) ytPlayer.setPlaybackRate(state.audioMode === 'nightcore' ? 1.25 : 1);
    document.getElementById('totalTime').textContent = formatTime(ytPlayer.getDuration());
    applyVolumeSettings();
    
    clearInterval(ytTimeInterval);
    ytTimeInterval = setInterval(() => {
      if(!state.isSeeking && state.isPlaying && state.playbackMode === 'youtube') {
        const c = ytPlayer.getCurrentTime();
        const d = ytPlayer.getDuration();
        if(d > 0) {
          document.getElementById('progressFill').style.width = `${(c/d)*100}%`;
          document.getElementById('currentTime').textContent = formatTime(c);
        }
        syncLyrics(c);
      }
    }, 500);
  } else if (event.data === YT.PlayerState.ENDED) {
    clearInterval(ytTimeInterval);
    playNext();
  } else if (event.data === YT.PlayerState.PAUSED) {
    state.isPlaying = false;
  }
}

// ── 2. OYNATMA VE KONTROL FONKSİYONLARI ──
function stopCurrentPlayback() {
  audio.pause();
  if (ytPlayerReady && ytPlayer?.stopVideo) ytPlayer.stopVideo();
  clearInterval(ytTimeInterval);
  state.isPlaying = false;
  state.audioReady = false;
  document.getElementById('currentTime').textContent = '0:00';
  document.getElementById('totalTime').textContent = '0:00';
  document.getElementById('progressFill').style.width = '0%';
}

async function playTrack(track) {
  if(!track) {
    state.errorCount++;
    if(state.errorCount < state.maxErrors) setTimeout(() => playNext(), 500);
    return;
  }
  pendingYoutubeTrack = null;

  // Her çağrıya benzersiz bir "token" ver. audio.play() gibi asenkron
  // işlemler tamamlandığında token hala en güncel mi diye kontrol edilecek.
  // Böylece araya başka bir şarkı seçimi girdiyse (kullanıcı hızlı tıkladıysa),
  // eski/bayat isteğin sonucu yeni şarkının üzerine yazamaz.
  const myToken = ++state.playToken;
  stopCurrentPlayback();

  state.currentTrack = track; 
  state.audioReady = false; 
  state.trackStartTime = Date.now();
  state.lyricLines = [];
  state.lyricTrackId = track.id;
  state.activeLyricIndex = -1;
  const lyricsPanel = document.getElementById('lyricsPanel');
  if (lyricsPanel?.classList.contains('open')) {
    loadLyricsForTrack(track);
  }
  
  const shouldPlay = true;
  initAudioEngine();
  applyAudioModeSettings();
  applyVolumeSettings();
  
  if (track.previewUrl) {
    state.playbackMode = 'audio';
    const jamendoId = getJamendoTrackId(track);
    const desiredFormat = getJamendoAudioFormat();
    if (jamendoId && track.qualityFormat !== desiredFormat) {
      try {
        const selectedUrl = await fetchJamendoAudioUrl(jamendoId);
        if (myToken !== state.playToken) return;
        if (selectedUrl) {
          track.jamendoTrackId = jamendoId;
          track.qualityFormat = desiredFormat;
          track.previewUrl = selectedUrl;
        }
      } catch (error) {
        console.warn('Selected Jamendo quality could not be loaded:', error);
      }
    }
    if (myToken !== state.playToken) return;
    let audioSrc = track.previewUrl;
    if ((audioSrc.startsWith('http://') || audioSrc.startsWith('https://')) && !audioSrc.includes('/api/stream')) {
      audioSrc = '/api/stream?url=' + encodeURIComponent(track.previewUrl);
    }
    audio.src = audioSrc;
    audio.currentTime = 0;
    if (shouldPlay) {
      audio.play().then(() => {
        if (myToken !== state.playToken) return;
        state.isPlaying = true;
        startAudioMotion();
        updatePlayerUI();
        updatePlayingStates();
      }).catch(e => {
        if (myToken !== state.playToken) return;
        console.warn('audio.play() failed:', e);
        state.isPlaying = false;
        updatePlayerUI();
      });
      state.isPlaying = true;
    }
  } else if (ytPlayerReady && ytPlayer) {
    state.playbackMode = 'youtube';
    document.getElementById("totalTime").textContent = "0:00";
    document.getElementById("currentTime").textContent = "0:00";
    document.getElementById("progressFill").style.width = "0%";
    
    if (!track.youtubeId) {
      state.isPlaying = false;
      showToast('Bu şarkı için YouTube videosu bulunamadı.');
      updatePlayerUI();
      updatePlayingStates();
      return;
    }
    ytPlayer.loadVideoById(track.youtubeId);
    ytPlayer.unMute();
    ytPlayer.setVolume(state.isMuted ? 0 : Math.min(100, state.volume * 100));
    if (shouldPlay) {
      ytPlayer.playVideo();
      state.isPlaying = true;
    }
  } else if (track.youtubeId) {
    state.playbackMode = 'youtube';
    state.isPlaying = false;
    pendingYoutubeTrack = track;
    showToast('YouTube oynatıcı hazırlanıyor...');
    updatePlayerUI();
    updatePlayingStates();
    setTimeout(() => {
      if (pendingYoutubeTrack?.id === track.id && state.currentTrack?.id === track.id) {
        pendingYoutubeTrack = null;
        showToast('YouTube oynatıcı hazır değil. Biraz sonra tekrar dene.');
        updatePlayerUI();
      }
    }, 10000);
  } else {
    state.playbackMode = 'audio';
    state.isPlaying = false;
    showToast('Bu şarkı için oynatılabilir kaynak bulunamadı.');
    updatePlayerUI();
  }
  updatePlayerUI(); 
  addToRecentlyPlayed(track); 
  updatePlayingStates();
}

function togglePlayPause() {
  if(!state.currentTrack) { 
    if(state.queue.length > 0) playTrack(state.queue[0]); 
    return; 
  }
  
  if(state.isPlaying) { 
    if(state.playbackMode === 'youtube' && ytPlayer) ytPlayer.pauseVideo();
    else audio.pause(); 
    state.isPlaying = false; 
    document.documentElement.style.setProperty('--audio-level', '0.08');
  } else { 
    initAudioEngine();
    if(state.playbackMode === 'youtube' && ytPlayer) ytPlayer.playVideo();
    else audio.play().catch(e => console.warn('Play error:', e)); 
    state.isPlaying = true; 
    startAudioMotion();
  }
  updatePlayerUI(); 
  updatePlayingStates();
}

function seekTo(e) {
  if(!state.currentTrack) return;
  const bar = document.getElementById('progressBar');
  if (!bar) return;
  const rect = bar.getBoundingClientRect();
  const cx = getEventClientX(e);
  const ratio = Math.max(0, Math.min(1, (cx - rect.left) / rect.width));
  
  if(state.playbackMode === 'youtube' && ytPlayer) {
    ytPlayer.seekTo(ratio * ytPlayer.getDuration(), true);
  } else {
    audio.currentTime = ratio * (audio.duration || 0);
  }
}

// ── 3. SES VE İLERLEME ÇUBUĞU (PROGRESS BAR) GÜNCELLEMELERİ ──
function updateVolumeFromEvent(e) {
  const bar = document.getElementById('volumeBar');
  if (!bar) return;
  const rect = bar.getBoundingClientRect();
  const cx = getEventClientX(e);
  const ratio = Math.max(0, Math.min(1.0, (cx - rect.left) / rect.width));
  
  initAudioEngine();
  state.volume = ratio;
 
  state.isMuted = false; 
  applyVolumeSettings();
}

function toggleMute() {
  initAudioEngine();
  state.isMuted = !state.isMuted;
  applyVolumeSettings();
}

function updateVolumeIcon() {
  const high = document.getElementById('iconVolumeHigh');
  const mute = document.getElementById('iconVolumeMuted');
  const isSilent = state.isMuted || state.volume === 0;
  if (high) high.style.display = isSilent ? 'none' : 'block';
  if (mute) mute.style.display = isSilent ? 'block' : 'none';
}

let _lastYtBoostWarn = 0;
function warnIfYouTubeLimit(reason) {
  if (state.playbackMode !== 'youtube') return;
  const now = Date.now();
  if (now - _lastYtBoostWarn < 5000) return;
  _lastYtBoostWarn = now;
  showToast(reason);
}
function updateVolumeUI() {
  const badge = document.getElementById('volumeBadge');
  const fill = document.getElementById('volumeFill');
  const basePct = Math.round(state.volume * 100);
  if (fill) fill.style.width = state.isMuted ? '0%' : `${Math.min(100, basePct)}%`;
  if (badge) {
    badge.textContent = state.isMuted ? 'MUTE' : `${basePct}%`;
    badge.classList.remove('is-boosted');
  }
  updateVolumeIcon();
  syncSettingsUI();
}

audio.addEventListener('timeupdate', () => { 
  if(state.isSeeking || state.playbackMode === 'youtube') return; 
  const c = audio.currentTime;
  const d = audio.duration || 0; 
  if(d > 0){ 
    document.getElementById('progressFill').style.width = `${(c / d) * 100}%`; 
    document.getElementById('currentTime').textContent = formatTime(c); 
    document.getElementById('totalTime').textContent = formatTime(d); 

    // Kilit ekranı / bildirim çubuğu süre göstergesi
    if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession && c <= d) {
      try {
        navigator.mediaSession.setPositionState({
          duration: d,
          playbackRate: audio.playbackRate || 1,
          position: Math.min(c, d)
        });
      } catch(e) {}
    }
  }
  syncLyrics(c);
});

// Sayfa arka plana geçtiğinde ve geri geldiğinde ses motoru koruması
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (audioContext && audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }
  }
});

/* ==========================================================================
   SpoFlix v2 — Sağ-Tık Menüsü, Sıradakiler (Queue), Karıştır & Sırala
   ========================================================================== */
let _ctxTrackId = null;
const _sortModes = { liked: 0, playlist: 0 };
const _sortLabels = ['Varsayılan', 'A–Z', 'Süre'];

function findTrackById(id) {
  const all = [
    ...(state.youtubeTrendingTracks || []),
    ...(state.currentPlaylistTracks || []),
    ...(state.likedSongs || []),
    ...(state.mySongs || []),
    ...(state.recentlyPlayed || []),
    ...(state.queue || [])
  ];
  if (state.currentTrack) all.push(state.currentTrack);
  return all.find(t => t && String(t.id) === String(id)) || null;
}

function openTrackContextMenu(event, trackId) {
  event.preventDefault();
  event.stopPropagation();
  const menu = document.getElementById('trackContextMenu');
  if (!menu) return;
  const track = findTrackById(trackId);
  if (!track) return;
  _ctxTrackId = trackId;

  const isLiked = state.likedSongs.some(s => String(s.id) === String(trackId));
  const likeBtn = document.getElementById('ctxLikeBtn');
  const likeText = document.getElementById('ctxLikeText');
  if (likeBtn) likeBtn.classList.toggle('is-liked', isLiked);
  if (likeText) likeText.textContent = isLiked ? 'Beğenilenlerden kaldır' : 'Beğen';

  menu.hidden = false;
  const rect = event.currentTarget && event.type === 'click'
    ? event.currentTarget.getBoundingClientRect()
    : { right: event.clientX, left: event.clientX, bottom: event.clientY, top: event.clientY };

  const x = event.type === 'click' ? rect.left - 180 : event.clientX;
  const y = event.type === 'click' ? rect.bottom + 6 : event.clientY;
  const maxX = window.innerWidth - 224;
  const maxY = window.innerHeight - 200;
  menu.style.left = Math.max(12, Math.min(x, maxX)) + 'px';
  menu.style.top = Math.max(12, Math.min(y, maxY)) + 'px';
}

function closeTrackContextMenu() {
  const menu = document.getElementById('trackContextMenu');
  if (menu) menu.hidden = true;
  _ctxTrackId = null;
}

function contextMenuAction(action) {
  const track = _ctxTrackId ? findTrackById(_ctxTrackId) : null;
  closeTrackContextMenu();
  if (!track) return;
  if (action === 'play') {
    state.queue = [track, ...state.queue.filter(t => String(t.id) !== String(track.id))];
    state.queueIndex = 0;
    playTrack(track);
  } else if (action === 'queue') {
    if (!state.queue.some(t => String(t.id) === String(track.id))) {
      state.queue.push(track);
    }
    showToast('Sıraya eklendi');
    renderQueuePanel();
  } else if (action === 'lyrics') {
    if (!state.currentTrack || String(state.currentTrack.id) !== String(track.id)) {
      state.queue = [track, ...state.queue.filter(t => String(t.id) !== String(track.id))];
      state.queueIndex = 0;
      playTrack(track);
    }
    const panel = document.getElementById('lyricsPanel');
    if (panel && !panel.classList.contains('open')) toggleLyrics();
  } else if (action === 'like') {
    toggleLikeTrack(track);
  }
}

function toggleQueue() {
  const panel = document.getElementById('queuePanel');
  const lyrics = document.getElementById('lyricsPanel');
  const btn = document.getElementById('queueBtn');
  if (!panel) return;
  const willOpen = !panel.classList.contains('open');
  if (willOpen && lyrics) {
    lyrics.classList.remove('open');
    lyrics.setAttribute('aria-hidden', 'true');
    const lBtn = document.getElementById('lyricsBtn');
    if (lBtn) lBtn.classList.remove('active');
  }
  panel.classList.toggle('open', willOpen);
  panel.setAttribute('aria-hidden', String(!willOpen));
  if (btn) btn.classList.toggle('active', willOpen);
  if (willOpen) renderQueuePanel();
}

function renderQueuePanel() {
  const list = document.getElementById('queueList');
  const badge = document.getElementById('queueCountBadge');
  if (!list) return;
  const q = state.queue || [];
  if (badge) badge.textContent = `${q.length} şarkı`;
  if (q.length === 0) {
    list.innerHTML = '<div class="empty-state" style="padding:28px 12px;"><p class="empty-state-text">Sırada şarkı yok.</p></div>';
    return;
  }
  list.innerHTML = q.map((t, i) => {
    const active = i === state.queueIndex;
    const art = escapeHtml(t.artworkSmall || t.artwork || getDefaultArtwork());
    return `<div class="queue-item ${active ? 'active' : ''}" onclick="playFromQueue(${i})">
      <img src="${art}" alt="" onerror="this.src=getDefaultArtwork()">
      <div class="queue-item-info">
        <div class="queue-item-title">${escapeHtml(t.name || 'Bilinmeyen')}</div>
        <div class="queue-item-artist">${escapeHtml(t.artist || '')}</div>
      </div>
    </div>`;
  }).join('');
}

function playFromQueue(idx) {
  if (!state.queue || idx < 0 || idx >= state.queue.length) return;
  state.queueIndex = idx;
  playTrack(state.queue[idx]);
  renderQueuePanel();
}

function shuffleAndPlay(context) {
  const src = context === 'liked' ? [...state.likedSongs] : [...state.currentPlaylistTracks];
  if (!src.length) return;
  for (let i = src.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [src[i], src[j]] = [src[j], src[i]];
  }
  state.queue = src;
  state.queueIndex = 0;
  playTrack(state.queue[0]);
  showToast('Karışık çalma başlatıldı');
}

function cycleSort(context) {
  _sortModes[context] = (_sortModes[context] + 1) % _sortLabels.length;
  const mode = _sortModes[context];
  const btn = document.getElementById(context === 'liked' ? 'likedSortBtn' : 'playlistSortBtn');
  if (btn) {
    const span = btn.querySelector('span');
    if (span) span.textContent = _sortLabels[mode];
  }
  const arr = context === 'liked' ? state.likedSongs : state.currentPlaylistTracks;
  if (mode === 1) arr.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'tr'));
  else if (mode === 2) arr.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
  if (context === 'liked') {
    renderLikedSongs();
  } else {
    const tld = document.getElementById('playlistTrackList');
    if (tld) tld.innerHTML = '<div class="track-list"><div class="track-list-header"><span>#</span><span>Başlık</span><span>Albüm</span><span>Süre</span></div>' + arr.map((t, i) => renderTrackListItem(t, i, 'playlist')).join('') + '</div>';
  }
}

function syncLikedPlayButton() {
  const btn = document.getElementById('playLikedBtn');
  if (!btn) return;
  const playIcon = btn.querySelector('.icon-play');
  const pauseIcon = btn.querySelector('.icon-pause');
  const isLikedPlaying = state.isPlaying && state.currentTrack && state.likedSongs.some(s => String(s.id) === String(state.currentTrack.id));
  if (playIcon) playIcon.style.display = isLikedPlaying ? 'none' : 'block';
  if (pauseIcon) pauseIcon.style.display = isLikedPlaying ? 'block' : 'none';
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('#trackContextMenu') && !e.target.closest('.track-more-btn')) {
    closeTrackContextMenu();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeTrackContextMenu();
});
document.addEventListener('scroll', () => closeTrackContextMenu(), true);


/* Liquid Glass Specular Pointer Glare */
(function initLiquidGlassPointer() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    document.addEventListener('pointermove', function (e) {
        var card = e.target && e.target.closest ? e.target.closest('.yt-trend-card, .track-card') : null;
        if (!card) return;
        var rect = card.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        card.style.setProperty('--mx', ((e.clientX - rect.left) / rect.width * 100).toFixed(1) + '%');
        card.style.setProperty('--my', ((e.clientY - rect.top) / rect.height * 100).toFixed(1) + '%');
    }, { passive: true });
}());


/* ============================================================================
   Global YouTube Cover Auto-Recovery (fixes 404 maxresdefault & 120x90 stubs)
   ============================================================================ */
(function initCoverAutoRecovery() {
  function extractYtId(url) {
    if (!url || typeof url !== 'string') return '';
    var m = url.match(/i\.ytimg\.com\/vi(?:_webp)?\/([a-zA-Z0-9_-]{6,15})\//);
    return m ? m[1] : '';
  }

  function nextFallbackUrl(img) {
    var src = img.getAttribute('src') || img.src || '';
    var vid = extractYtId(src);
    if (!vid) return null;
    var step = Number(img.dataset.coverFallbackStep || '0');
    var candidates = [
      'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg',
      'https://i.ytimg.com/vi/' + vid + '/mqdefault.jpg',
      'https://i.ytimg.com/vi/' + vid + '/default.jpg'
    ];
    while (step < candidates.length) {
      var next = candidates[step];
      step += 1;
      if (next !== src) {
        img.dataset.coverFallbackStep = String(step);
        return next;
      }
    }
    return null;
  }

  document.addEventListener('error', function (e) {
    var el = e.target;
    if (!el || el.tagName !== 'IMG') return;
    var next = nextFallbackUrl(el);
    if (next) {
      el.src = next;
    } else if (!el.dataset.defaultApplied && typeof getDefaultArtwork === 'function') {
      el.dataset.defaultApplied = '1';
      el.src = getDefaultArtwork();
    }
  }, true);

  document.addEventListener('load', function (e) {
    var el = e.target;
    if (!el || el.tagName !== 'IMG') return;
    // Catch YouTube's infamous 120x90 grey "no thumbnail" stub
    var src = el.getAttribute('src') || el.src || '';
    if (src.indexOf('i.ytimg.com/vi/') !== -1 && el.naturalWidth > 0 && el.naturalWidth <= 120) {
      var next = nextFallbackUrl(el);
      if (next && src.indexOf('/default.jpg') === -1) {
        el.src = next;
      }
    }
    el.classList.add('is-loaded');
  }, true);
}());

/* ============================================================================
   Animated Typewriter Search Placeholder & Typing Micro-Interactions
   ============================================================================ */
(function initTypewriterSearch() {
  var input = document.getElementById('searchInput');
  if (!input) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var phrases = [
    'Semicenk ara...',
    'Manifest Snap ara...',
    'Lvbel C5 ara...',
    'Motive ara...',
    'Şarkı, sanatçı veya albüm ara...'
  ];
  var pIdx = 0;
  var cIdx = 0;
  var deleting = false;
  var paused = false;

  input.addEventListener('focus', function () { paused = true; });
  input.addEventListener('blur', function () { paused = input.value.length > 0; });
  input.addEventListener('input', function () {
    paused = input.value.length > 0;
    var wrap = document.getElementById('headerSearch');
    if (wrap) wrap.classList.toggle('search-typing', input.value.length > 0);
  });

  function step() {
    if (!paused && document.activeElement !== input && !input.value) {
      var word = phrases[pIdx];
      if (!deleting) {
        cIdx += 1;
        input.setAttribute('placeholder', word.slice(0, cIdx) + '|');
        if (cIdx >= word.length) {
          deleting = true;
          return setTimeout(step, 1750);
        }
        return setTimeout(step, 72 + Math.random() * 45);
      } else {
        cIdx -= 1;
        input.setAttribute('placeholder', word.slice(0, Math.max(0, cIdx)) + '|');
        if (cIdx <= 0) {
          deleting = false;
          pIdx = (pIdx + 1) % phrases.length;
          return setTimeout(step, 380);
        }
        return setTimeout(step, 38);
      }
    }
    return setTimeout(step, 600);
  }
  setTimeout(step, 1100);
}());


/* ============================================================================
   Lyrics Stage Sync (Blurred Album-Art Backdrop + Bottom Frosted Pill & Scrubber)
   ============================================================================ */
function syncLyricsStageUI() {
  var panel = document.getElementById('lyricsPanel');
  if (!panel) return;
  var track = state.currentTrack;
  if (track) {
    var art = track.artwork || track.artworkSmall || '';
    if (art) {
      panel.style.setProperty('--lyrics-bg-art', 'url("' + art.replace(/"/g, '') + '")');
    }
    var tEl = document.getElementById('lyricsStageTrack');
    var aEl = document.getElementById('lyricsStageArtist');
    if (tEl) tEl.textContent = track.name || 'SpoFlix';
    if (aEl) aEl.textContent = track.artist || '';
    var stageLikeBtn = document.getElementById('lyricsStageLikeBtn');
    if (stageLikeBtn) {
      var isLikedNow = Array.isArray(state.likedSongs) && state.likedSongs.some(function (s) { return String(s.id) === String(track.id); });
      stageLikeBtn.classList.toggle('liked', isLikedNow);
      stageLikeBtn.setAttribute('aria-pressed', String(isLikedNow));
      stageLikeBtn.title = isLikedNow ? 'Beğenilenlerden kaldır' : 'Beğen';
    }
  }
  var ip = document.getElementById('lyricsIconPlay');
  var ipause = document.getElementById('lyricsIconPause');
  if (ip && ipause) {
    ip.style.display = state.isPlaying ? 'none' : 'block';
    ipause.style.display = state.isPlaying ? 'block' : 'none';
  }
  var cur = getPlaybackTime ? getPlaybackTime() : 0;
  var dur = (state.playbackMode === 'youtube' && ytPlayer?.getDuration)
    ? (Number(ytPlayer.getDuration()) || 0)
    : (Number(audio.duration) || 0);
  var fill = document.getElementById('lyricsStageFill');
  if (fill && dur > 0) {
    fill.style.width = Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2) + '%';
  }
  var cEl = document.getElementById('lyricsStageCurrent');
  var dEl = document.getElementById('lyricsStageTotal');
  if (cEl && typeof formatTime === 'function') cEl.textContent = formatTime(cur);
  if (dEl && typeof formatTime === 'function') dEl.textContent = formatTime(dur);
}

function seekFromLyricsBar(e) {
  var bar = document.getElementById('lyricsStageBar');
  if (!bar) return;
  var rect = bar.getBoundingClientRect();
  var cx = (e.touches && e.touches[0]) ? e.touches[0].clientX : e.clientX;
  var ratio = Math.max(0, Math.min(1, (cx - rect.left) / Math.max(1, rect.width)));
  var dur = (state.playbackMode === 'youtube' && ytPlayer?.getDuration)
    ? (Number(ytPlayer.getDuration()) || 0)
    : (Number(audio.duration) || 0);
  if (dur > 0 && typeof seekPlaybackTo === 'function') {
    seekPlaybackTo(ratio * dur);
    syncLyricsStageUI();
  }
}

setInterval(function () {
  var panel = document.getElementById('lyricsPanel');
  if (panel && panel.classList.contains('open')) {
    syncLyricsStageUI();
  }
}, 250);
