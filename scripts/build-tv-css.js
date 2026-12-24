// Generates style-tv.css from style.css for Samsung Tizen 3.0 (Chromium M47):
//  1. Resolves every var(--x) to the dark-theme literal (M47 has no CSS custom properties)
//  2. Expands `inset:` into top/right/bottom/left (M47 has no inset shorthand)
//  3. Appends flex-based fallbacks for every display:grid usage (M47 has no CSS Grid)
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'style.css'), 'utf8');

// ── 1. Collect :root custom properties (dark theme) ──
const vars = {};
const rootBlocks = src.matchAll ? Array.from(src.matchAll(/:root\s*\{([^}]*)\}/g)) : [];
if (!rootBlocks.length) {
  const single = src.match(/:root\s*\{([^}]*)\}/);
  if (single) rootBlocks.push({ 1: single[1] });
}
rootBlocks.forEach((block) => {
  String(block[1] || '').replace(/(--[\w-]+)\s*:\s*([^;]+);/g, (m, name, value) => {
    vars[name] = value.trim();
    return m;
  });
});

// Resolve var() references inside variable values (e.g. --shadow-glow)
function resolveValue(value, depth) {
  if (depth > 10) return value;
  return value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (m, name, fallback) => {
    const v = vars[name] !== undefined ? vars[name] : fallback;
    return v === undefined ? m : resolveValue(v, depth + 1);
  });
}
for (const k of Object.keys(vars)) vars[k] = resolveValue(vars[k], 0);

// ── 2. Replace var() everywhere with dark literals ──
let css = src.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g, (m, name, fallback) => {
  const v = vars[name] !== undefined ? vars[name] : (fallback || '').trim();
  return v || m;
});

// ── 3. Expand inset shorthand ──
css = css.replace(/(^|[;{]\s*)inset\s*:\s*([^;]+);/g, (m, pre, val) => {
  const v = val.trim();
  return `${pre}top:${v};right:${v};bottom:${v};left:${v};`;
});

// ── 4. M47 fallbacks appended at the end (win by source order) ──
const tvFallback = `

/* ============================================================
   Tizen 3.0 / Chromium M47 compatibility layer (generated)
   - No CSS custom properties: all var() resolved above
   - No CSS Grid: grid layouts rebuilt with flex below
   - No inset shorthand: expanded above
   ============================================================ */

/* Root layout: sidebar | main on row 1, player full-width on row 2 */
.app, .app-container {
  display: flex !important;
  flex-wrap: wrap;
  align-items: stretch;
}
.app-container > .sidebar,
.app > .sidebar {
  flex: 0 0 260px;
  width: 260px;
  min-height: 0;
}
.app-container > .main-wrapper,
.app > .main-wrapper {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
}
.app-container > .player,
.app > .player,
.player, .player-bar, #playerRoot {
  flex: 0 0 100%;
  width: 100%;
  display: flex !important;
  align-items: center;
}
.player-center, #playerRoot .player-center { flex: 2 1 0; min-width: 0; }
.player-left, .player-right, #playerRoot .player-left, #playerRoot .player-right { flex: 1 1 0; min-width: 0; }

/* Card grids -> wrapping flex rows */
.genre-grid, .tracks-grid, .grid-container, #view-library .grid-container,
.yt-trend-cards, .tv-trend-cards {
  display: flex !important;
  flex-wrap: wrap;
}
.genre-grid > *, .tracks-grid > *, .grid-container > *,
.yt-trend-cards > *, .tv-trend-cards > * {
  flex: 1 1 200px;
  max-width: 100%;
  margin: 8px;
}

/* List rows -> flex lines */
.track-list-item, .track-list-header {
  display: flex !important;
  align-items: center;
}
.track-list-item > *, .track-list-header > * { flex: 0 0 auto; }
.track-list-item > :nth-child(2), .track-list-item .track-info,
.track-list-header > :nth-child(2) { flex: 2 1 0; min-width: 0; }
.track-list-item > :nth-child(3), .track-list-header > :nth-child(3) { flex: 1 1 0; min-width: 0; }
.track-list-item > :nth-child(4), .track-list-header > :nth-child(4) { flex: 0 0 90px; }

/* Player bar internal columns */
.player .player-controls { display: flex !important; align-items: center; justify-content: center; }

/* Header: logo | search | actions */
.header {
  display: flex !important;
  align-items: center;
}
.header > * { flex: 0 0 auto; }
.header #headerSearch, .header .header-search { flex: 1 1 auto; min-width: 0; }

/* Small fixed-size grid icons -> flex centering */
.profile-button, .header-home-button, .search-loader-orbit {
  display: flex !important;
  align-items: center;
  justify-content: center;
}

/* Dropdown menus -> flex columns */
.profile-menu, .header-audio-modes-menu {
  display: flex !important;
  flex-direction: column;
}
.profile-menu > *, .header-audio-modes-menu > * { flex: 0 0 auto; }

/* Account modal + dialog */
.account-modal {
  display: flex !important;
  align-items: center;
  justify-content: center;
}
.account-dialog {
  display: flex !important;
  flex-direction: column;
  width: 390px;
  max-width: 100%;
}
.account-actions { display: flex !important; }
.account-actions > * { flex: 1 1 0; }

/* Settings rows -> stacked flex */
.settings-row { display: flex !important; flex-direction: column; align-items: stretch; }
.nav-menu { display: flex !important; flex-direction: column; }
.home-section-copy, .playlist-info { display: flex !important; flex-direction: column; }
.playlist-art { display: flex !important; align-items: center; justify-content: center; }

/* Hero / loader decorations that used grid centering */
.search-loader-orbit, .search-discovery-loader { display: flex; align-items: center; justify-content: center; }

/* M47 lacks min()/max()/clamp() — provide literal fallbacks */
.account-dialog { width: 390px; }
body.tv-mode .hero-title { font-size: 52px; }
body.tv-mode .section-title { font-size: 25px; }
.account-dialog, .yt-trend-card, .track-card, .genre-card, .playlist-card {
  max-width: 100%;
}

/* flex gap is unsupported on M47: give grid-converted children breathing room */
.genre-grid > *, .tracks-grid > *, .grid-container > *,
.yt-trend-cards > *, .tv-trend-cards > * { margin: 8px; }

/* Inner flex containers: gap unsupported -> margins on children */
.player .player-left > *, .player .player-right > *,
.player .player-controls > *, .player .progress-container > *,
.player .volume-container > *,
.header .header-actions > *, .header .header-leading > *,
.header-search > *,
.action-bar > *, .playlist-banner > *, .playlist-info > *,
.lyrics-tools > *, .yt-trend-card-meta > *, .track-list-actions > *,
.settings-mode-btns > *, .settings-theme-buttons > *,
.account-actions > *, .profile-menu > *, .header-audio-modes-menu > *,
.mobile-nav > *, .equalizer > *, .search-loader-equalizer > * {
  margin-left: 4px;
  margin-right: 4px;
}
.player .player-left > *:first-child, .player .player-right > *:first-child,
.player .player-controls > *:first-child, .player .progress-container > *:first-child,
.header .header-actions > *:first-child, .header .header-leading > *:first-child,
.header-search > *:first-child, .action-bar > *:first-child,
.playlist-banner > *:first-child, .lyrics-tools > *:first-child,
.yt-trend-card-meta > *:first-child, .track-list-actions > *:first-child,
.settings-mode-btns > *:first-child, .settings-theme-buttons > *:first-child,
.account-actions > *:first-child, .profile-menu > *:first-child,
.header-audio-modes-menu > *:first-child, .mobile-nav > *:first-child,
.equalizer > *:first-child, .search-loader-equalizer > *:first-child {
  margin-left: 0;
}
.player .player-left > *:last-child, .player .player-right > *:last-child,
.player .player-controls > *:last-child, .player .progress-container > *:last-child,
.header .header-actions > *:last-child, .header .header-leading > *:last-child,
.header-search > *:last-child, .action-bar > *:last-child,
.playlist-banner > *:last-child, .lyrics-tools > *:last-child,
.yt-trend-card-meta > *:last-child, .track-list-actions > *:last-child,
.settings-mode-btns > *:last-child, .settings-theme-buttons > *:last-child,
.account-actions > *:last-child, .profile-menu > *:last-child,
.header-audio-modes-menu > *:last-child, .mobile-nav > *:last-child,
.equalizer > *:last-child, .search-loader-equalizer > *:last-child {
  margin-right: 0;
}

/* Modern CSS ignored by M47: safe literal fallbacks */
.hero-title { font-size: 44px; }
.playlist-title { font-size: 38px; }
.track-card-art, .skeleton-art { height: 0; padding-bottom: 100%; }
`;

fs.writeFileSync(path.join(root, 'style-tv.css'), css + tvFallback, 'utf8');
console.log('style-tv.css written:', (css + tvFallback).length, 'bytes,',
  Object.keys(vars).length, 'vars resolved');
