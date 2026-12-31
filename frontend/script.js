'use strict';

/* ==========================================================================
   2-Key Tiles — frontend engine
   ========================================================================== */

// Backend URL. Local servers run on port 8000. On a hosted copy, set
// window.API_BASE before script.js loads to point at the backend.
const API_BASE = (typeof window.API_BASE === 'string' ? window.API_BASE : '').replace(/\/+$/, '') ||
  ((location.hostname === '127.0.0.1' || location.hostname === 'localhost') ? 'http://127.0.0.1:8000' : '');

const PERFECT_WINDOW = 0.055;   // ±55 ms
const GOOD_WINDOW = 0.110;      // ±110 ms
const MIN_GAP = 0.14;           // used by the offline onset analyzer
const DEFAULT_FONT = 'system-ui, "Segoe UI", sans-serif';

// Ten built-in theme templates. bg = three canvas background stops (top, middle,
// bottom), ambient = "r,g,b" glow colour, lanes = tile colours from left to right.
const THEMES = [
  {
    id: 'midnight', name: 'Midnight Classic',
    bg: ['#000000', '#000000', '#050506'], ambient: '255,255,255',
    lanes: ['#ffffff', '#d9dde4'], text: '#f5f5f7', muted: '#9a9aa6',
  },
  {
    id: 'cyber', name: 'Cyber Neon',
    bg: ['#030a1e', '#061230', '#0a1a44'], ambient: '0,110,255',
    lanes: ['#22e1ff', '#ff2bd6'], text: '#eaf3ff', muted: '#8ea2c8',
  },
  {
    id: 'heaven', name: 'Lost in Heaven',
    bg: ['#0d0a19', '#141024', '#1c1632'], ambient: '130,90,220',
    lanes: ['#c9c6e6', '#9a86d6'], text: '#ece9fb', muted: '#9c94bd',
  },
  {
    id: 'crimson', name: 'Crimson Telemetry',
    bg: ['#090909', '#0e0e10', '#131316'], ambient: '255,40,40',
    lanes: ['#ff2e2e', '#f2f2f2'], text: '#f4f4f4', muted: '#a1a1a8',
    sharp: true, divider: 'rgba(255,255,255,0.18)',
  },
  {
    id: 'sakura', name: 'Sakura Dusk',
    bg: ['#24142b', '#34203c', '#45294e'], ambient: '255,150,200',
    lanes: ['#ffb0d2', '#fff0dc'], text: '#fdf1f7', muted: '#c6a8bd',
  },
  {
    id: 'terminal', name: 'Retro Terminal',
    bg: ['#020a05', '#03110a', '#041810'], ambient: '0,255,120',
    lanes: ['#39ff88', '#00d084'], text: '#d8ffe8', muted: '#6fae8a',
    font: '"Consolas", "Courier New", monospace',
  },
  {
    id: 'oceanic', name: 'Oceanic Synth',
    bg: ['#02101f', '#041c33', '#082b4a'], ambient: '0,150,255',
    lanes: ['#1ee0c8', '#2aa8ff'], text: '#e6f6ff', muted: '#7fa3bf',
  },
  {
    id: 'golden', name: 'Golden Hour',
    bg: ['#17110d', '#221812', '#2e2118'], ambient: '255,160,60',
    lanes: ['#ffb347', '#ffeccb'], text: '#fff2df', muted: '#b9a58d',
  },
  {
    id: 'matcha', name: 'Matcha Minimal',
    bg: ['#18201a', '#202a22', '#283429'], ambient: '140,190,130',
    lanes: ['#9fd49a', '#f1efe4'], text: '#eef4ea', muted: '#9aa896',
  },
  {
    id: 'mono', name: 'Monochrome Flash',
    bg: ['#17191d', '#212429', '#2b2f35'], ambient: '255,255,255',
    lanes: ['#ffffff', '#4a505a'], text: '#f5f6f8', muted: '#a3a9b3',
    flash: '#ffffff',
  },
];

const THEME_KEY = '2keytiles.theme.v1';    // browser storage key for theme + photo
const PHOTO_STORE_MAX = 1500000;           // largest photo data URL kept in storage

const themeState = {
  id: 'cyber',
  dim: 55,            // photo dim, percent (0 to 90)
  blur: 8,            // photo blur, CSS px (0 to 24)
  dataUrl: '',        // photo data URL saved in the browser ('' when none)
  name: '',           // file name of the custom photo
};
let photoImg = null;       // decoded photo (may be session-only when too large)
let photoCache = null;     // pre-blurred offscreen canvas of the photo
let photoCacheKey = '';
let photoSeq = 0;          // changes when the photo changes

const LANES_MIN = 2;
const LANES_MAX = 8;
const KEYS_2_LANES = [['KeyZ', 'KeyD'], ['KeyX', 'KeyK']];
const KEY_ROW_8 = ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK'];
let keyMap = {};
const keysDown = new Set();  // keyboard codes and mouse buttons that are down now
const RELEASE_GRACE = 0.12;  // seconds before a hold end where release still counts

// Long-tile rules for local files (same numbers as the backend analyzer).
const HOLD_MIN_S = 0.45;     // shortest hold (seconds) that becomes a long tile
const HOLD_MAX_S = 2.0;      // longest hold (seconds)
const HOLD_SUSTAIN = 0.45;   // sound must stay above this share of its onset peak
const HOLD_SPACING_S = 1.2;  // minimum seconds between two hold starts
const HOLD_GAP_S = 0.15;     // gap kept between a hold end and the next note in its lane

const BEST_KEY = '2keytiles.best.v1';  // browser storage key for best runs
const MILESTONE_STEP = 25;             // combo flash every N hits

function toHex(rgb) {
  return '#' + rgb
    .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
    .join('');
}

function hexToRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function themeById(id) {
  return THEMES.find((t) => t.id === id) || THEMES[0];
}

function currentTheme() {
  return themeById(themeState.id);
}

// Font stack for canvas text: themes can set their own (Retro Terminal).
function uiFont() {
  return currentTheme().font || DEFAULT_FONT;
}

// Colour for a lane: blended across the active theme's lane colours.
function laneColor(lane, lanes) {
  const stops = currentTheme().lanes;
  if (lanes <= 1 || stops.length === 1) return stops[0];
  const t = (lane / (lanes - 1)) * (stops.length - 1);
  const i = Math.min(Math.floor(t), stops.length - 2);
  const f = t - i;
  const a = hexToRgb(stops[i]);
  const b = hexToRgb(stops[i + 1]);
  return toHex([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
}

// Colour of lane glow, hit line and key caps (some themes flash white).
function hitColor(lane, lanes) {
  return currentTheme().flash || laneColor(lane, lanes);
}

// Keyboard codes that hit a lane.
function laneKeyCodes(lane, lanes) {
  if (lanes === 2) return KEYS_2_LANES[lane];
  return [KEY_ROW_8[lane]];
}

// Key letters shown on tiles, key caps and the legend for a lane.
function laneKeyLabels(lane, lanes) {
  if (lanes === 2) return lane === 0 ? ['Z', 'D'] : ['X', 'K'];
  return [KEY_ROW_8[lane].slice(3)];
}

function laneGlyph(lane, lanes) {
  return laneKeyLabels(lane, lanes)[0];
}

function rebuildKeyMap() {
  keyMap = {};
  const lanes = state.lanes;
  for (let i = 0; i < lanes; i++) {
    for (const code of laneKeyCodes(i, lanes)) keyMap[code] = i;
  }
}

function resetLaneArrays() {
  state.laneNotes = Array.from({ length: state.lanes }, () => []);
  state.laneCursor = new Array(state.lanes).fill(0);
}

const $ = (id) => document.getElementById(id);

const canvas = $('game');
const ctx = canvas.getContext('2d');
const landingEl = $('landing');
const resultsEl = $('results');
const statusEl = $('statusOverlay');
const pauseEl = $('pauseMenu');

/* --------------------------------------------------------------------------
   Themes: preset templates, custom photo, saved settings
   -------------------------------------------------------------------------- */
// Push the active theme into CSS variables and the canvas colour helpers.
function applyTheme() {
  const t = currentTheme();
  const root = document.documentElement.style;
  const p = hexToRgb(t.bg[2]);
  root.setProperty('--bg', t.bg[0]);
  root.setProperty('--bg2', t.bg[2]);
  root.setProperty('--panel', `rgba(${p[0]}, ${p[1]}, ${p[2]}, 0.9)`);
  root.setProperty('--panel-solid', t.bg[2]);
  root.setProperty('--text', t.text);
  root.setProperty('--muted', t.muted);
  root.setProperty('--lane0', t.lanes[0]);
  root.setProperty('--lane1', t.lanes[t.lanes.length - 1]);
  root.setProperty('--font-ui', t.font || DEFAULT_FONT);
  document.querySelectorAll('.theme-card').forEach((card) => {
    const on = card.dataset.theme === t.id;
    card.classList.toggle('active', on);
    card.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  renderLegend();
}

// Save theme, photo sliders and photo in the browser. If the photo is too big
// for storage (quota error), keep the settings and drop the photo copy.
function saveTheme() {
  const base = { theme: themeState.id, dim: themeState.dim, blur: themeState.blur };
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify({ ...base, photo: themeState.dataUrl || '' }));
    return true;
  } catch (e) {
    try {
      localStorage.setItem(THEME_KEY, JSON.stringify({ ...base, photo: '' }));
    } catch (e2) { /* storage is blocked */ }
    return !themeState.dataUrl;
  }
}

function loadTheme() {
  let data = null;
  try { data = JSON.parse(localStorage.getItem(THEME_KEY) || 'null'); } catch (e) { data = null; }
  if (!data || typeof data !== 'object') return;
  if (THEMES.some((t) => t.id === data.theme)) themeState.id = data.theme;
  const dim = Number(data.dim);
  if (Number.isFinite(dim)) themeState.dim = Math.max(0, Math.min(90, dim));
  const blur = Number(data.blur);
  if (Number.isFinite(blur)) themeState.blur = Math.max(0, Math.min(24, blur));
  if (typeof data.photo === 'string' && data.photo.startsWith('data:image/')) {
    themeState.dataUrl = data.photo;
    setPhotoImage(data.photo);
  }
}

// Load a photo data URL into the canvas background.
function setPhotoImage(src) {
  const img = new Image();
  img.onload = () => {
    photoImg = img;
    photoSeq++;
    refreshPhotoCache();
    updatePhotoUI();
  };
  img.onerror = () => {
    photoImg = null;
    themeState.dataUrl = '';
    photoSeq++;
    refreshPhotoCache();
    updatePhotoUI();
  };
  img.src = src;
}

function setPhotoMsg(text) {
  const el = $('photoMsg');
  if (el) el.textContent = text || '';
}

function updatePhotoUI() {
  const dimEl = $('photoDim');
  if (!dimEl) return;
  dimEl.value = String(themeState.dim);
  $('photoDimVal').textContent = themeState.dim + '%';
  $('photoBlur').value = String(themeState.blur);
  $('photoBlurVal').textContent = themeState.blur + ' px';
  $('photoName').textContent = photoImg ? (themeState.name || 'Custom photo') : 'No photo';
  $('photoClearBtn').disabled = !photoImg && !themeState.dataUrl;
}

// Pre-blur the photo into an offscreen canvas at the current stage size. The
// frame loop then draws it in one call, so the blur costs nothing per frame.
function refreshPhotoCache() {
  const blur = Math.max(0, Math.min(24, themeState.blur));
  const key = W + 'x' + H + 'x' + blur + 'x' + photoSeq;
  if (!photoImg || !photoImg.naturalWidth || W < 2 || H < 2) {
    photoCache = null;
    photoCacheKey = '';
    return;
  }
  if (photoCache && photoCacheKey === key) return;
  const off = document.createElement('canvas');
  off.width = W;
  off.height = H;
  const c = off.getContext('2d');
  const iw = photoImg.naturalWidth;
  const ih = photoImg.naturalHeight;
  c.imageSmoothingQuality = 'high';

  // Soft fill first: a zoomed, blurred copy covers the whole stage, so no empty
  // bars show at the sides. Padding hides the blurred edge.
  const pad = blur * 2;
  const cover = Math.max((W + pad * 2) / iw, (H + pad * 2) / ih);
  c.filter = `blur(${Math.min(48, blur + 18)}px)`;
  c.drawImage(photoImg, (W - iw * cover) / 2, (H - ih * cover) / 2, iw * cover, ih * cover);

  // Then the main photo: fit the whole image inside the stage, so nothing is cut off.
  const fit = Math.min(W / iw, H / ih);
  const dw = iw * fit;
  const dh = ih * fit;
  c.filter = `blur(${blur}px)`;
  c.drawImage(photoImg, (W - dw) / 2, (H - dh) / 2, dw, dh);
  photoCache = off;
  photoCacheKey = key;
}

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('read failed'));
    fr.readAsDataURL(file);
  });
}

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('bad image'));
    img.src = src;
  });
}

// Smaller JPEG copy of an image, used when the original is too large to store.
function shrinkImage(img, maxSide, quality) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const scale = Math.min(1, maxSide / Math.max(iw, ih));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(iw * scale));
  cv.height = Math.max(1, Math.round(ih * scale));
  const c = cv.getContext('2d');
  c.imageSmoothingQuality = 'high';
  c.drawImage(img, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', quality);
}

async function handlePhotoFile(file) {
  if (!file) return;
  setPhotoMsg('');
  if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
    setPhotoMsg('Use a PNG, JPG or WEBP image.');
    return;
  }
  try {
    const raw = await readFileDataUrl(file);
    if (!raw || !raw.startsWith('data:image/')) throw new Error('bad image');
    const img = await loadImageEl(raw);
    let stored = raw;
    if (stored.length > PHOTO_STORE_MAX) stored = shrinkImage(img, 1600, 0.8);
    if (stored.length > PHOTO_STORE_MAX) stored = shrinkImage(img, 1100, 0.65);
    const tooBig = stored.length > PHOTO_STORE_MAX;
    photoImg = img;  // full quality for this session
    photoSeq++;
    themeState.dataUrl = tooBig ? '' : stored;
    themeState.name = file.name || 'Custom photo';
    refreshPhotoCache();
    updatePhotoUI();
    if (tooBig) {
      setPhotoMsg('This photo is too large to save. It is used now, but it will be gone after a reload.');
      saveTheme();
    } else if (!saveTheme()) {
      setPhotoMsg('The browser will not save this photo. It is used now, but it will be gone after a reload.');
    }
  } catch (err) {
    setPhotoMsg('Could not load that image. Use a PNG, JPG or WEBP file.');
  }
}

function clearPhoto() {
  photoImg = null;
  photoSeq++;
  themeState.dataUrl = '';
  themeState.name = '';
  photoCache = null;
  photoCacheKey = '';
  setPhotoMsg('');
  const input = $('photoInput');
  if (input) input.value = '';
  updatePhotoUI();
  saveTheme();
}

function buildThemeGrid() {
  const grid = $('themeGrid');
  if (!grid) return;
  grid.innerHTML = '';
  for (const t of THEMES) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card';
    card.dataset.theme = t.id;
    card.title = t.name;

    const prev = document.createElement('span');
    prev.className = 'theme-preview';
    prev.style.background = `linear-gradient(180deg, ${t.bg[0]}, ${t.bg[2]})`;

    const tileCols = t.lanes.length === 1 ? [t.lanes[0], t.lanes[0]] : [t.lanes[0], t.lanes[t.lanes.length - 1]];
    for (const col of tileCols) {
      const tile = document.createElement('span');
      tile.className = 'tp-lane';
      tile.style.background = `linear-gradient(180deg, ${col}, ${hexA(col, 0.72)})`;
      tile.style.color = col;
      if (t.sharp) tile.style.borderRadius = '2px 2px 0 0';
      prev.appendChild(tile);
    }
    const line = document.createElement('span');
    line.className = 'tp-line';
    line.style.background = `linear-gradient(90deg, ${t.lanes[0]}, ${t.lanes[t.lanes.length - 1]})`;
    prev.appendChild(line);

    const name = document.createElement('span');
    name.className = 'theme-name';
    name.textContent = t.name;

    card.appendChild(prev);
    card.appendChild(name);
    card.addEventListener('click', () => selectTheme(t.id));
    grid.appendChild(card);
  }
}

function selectTheme(id) {
  if (!THEMES.some((t) => t.id === id)) return;
  themeState.id = id;
  applyTheme();
  saveTheme();
}

function themesOpen() {
  const el = $('themeMenu');
  return !!el && !el.classList.contains('hidden');
}

function openThemes() {
  updatePhotoUI();
  setPhotoMsg('');
  applyTheme();
  $('themeMenu').classList.remove('hidden');
}

function closeThemes() {
  $('themeMenu').classList.add('hidden');
}

/* --------------------------------------------------------------------------
   Canvas layout
   -------------------------------------------------------------------------- */
let W = 0;
let H = 0;
let DPR = 1;

const L = {
  playX: 0,
  playW: 0,
  laneW: 0,
  gap: 14,
  hitY: 0,
  tileH: 96,
};

function computeLayout() {
  const lanes = state.lanes;
  L.gap = lanes <= 2 ? 14 : (lanes <= 4 ? 10 : 8);
  const wanted = Math.max(760, lanes * 124 + (lanes - 1) * L.gap);
  L.playW = Math.min(Math.max(W - 48, 260), Math.min(wanted, 980));
  L.playX = (W - L.playW) / 2;
  L.laneW = (L.playW - L.gap * (lanes - 1)) / lanes;
  L.tileH = Math.max(66, Math.min(104, H * 0.135));
  L.hitY = H - Math.max(104, Math.min(136, H * 0.17));
}

function laneX(lane) {
  return L.playX + lane * (L.laneW + L.gap);
}

function resize() {
  const rect = canvas.getBoundingClientRect();
  W = Math.max(1, rect.width);
  H = Math.max(1, rect.height);
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  computeLayout();
  refreshPhotoCache();
}

/* --------------------------------------------------------------------------
   Game state
   -------------------------------------------------------------------------- */
const state = {
  mode: 'idle',          // 'demo' | 'local' | 'youtube' | 'remote'
  lanes: 2,              // 2..8, chosen on the start screen
  lyrics: null,          // { synced: true, lines: [{ time, text }] } or null
  title: '',
  running: false,
  paused: false,
  finished: false,
  started: false,        // used by YouTube mode (first PLAYING state seen)
  notes: [],
  laneNotes: [[], []],
  laneCursor: [0, 0],
  holding: [],           // per lane: the long note that is held now (or null)
  score: 0,
  combo: 0,
  maxCombo: 0,
  perfect: 0,
  good: 0,
  miss: 0,
  particles: [],
  floaters: [],
  milestone: null,       // combo flash shown in the middle of the field
  flashes: [0, 0],
  scrollSpeed: 420,
  offsetMs: 0,
  duration: 1,
  clock: null,           // () => seconds, synced to the active audio source
  ytPlayer: null,
  lastFrame: 0,
};

// Info needed to replay the current chart.
let lastRun = null;      // { mode, title, notes, duration, buffer? }

/* --------------------------------------------------------------------------
   Audio plumbing (Web Audio for demo + local files)
   -------------------------------------------------------------------------- */
let audioCtx = null;
let bufferSource = null;

function getCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function stopBufferAudio() {
  if (bufferSource) {
    try {
      bufferSource.onended = null;
      bufferSource.stop();
    } catch (e) { /* already stopped */ }
    try { bufferSource.disconnect(); } catch (e) { /* noop */ }
    bufferSource = null;
  }
}

/* --------------------------------------------------------------------------
   Offline onset analyzer for uploaded MP3/WAV (pure Web Audio + JS)
   -------------------------------------------------------------------------- */
function analyzeBuffer(buffer, lanes) {
  const sr = buffer.sampleRate;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const n = buffer.length;
  const hop = Math.max(1, Math.floor(sr * 0.01)); // 10 ms frames
  const frames = Math.floor(n / hop);
  if (frames < 20) return [];
  const fps = sr / hop;

  const energy = new Float32Array(frames);
  const diffE = new Float32Array(frames);
  let totalEnergy = 0;

  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    const end = Math.min(n, start + hop);
    let e = 0;
    let d = 0;
    let prev = start > 0 ? 0 : 0;
    for (let i = start; i < end; i++) {
      const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      e += s * s;
      const df = s - prev;
      d += df * df;
      prev = s;
    }
    const len = Math.max(1, end - start);
    energy[f] = e / len;
    diffE[f] = d / len;
    totalEnergy += energy[f];
  }
  const meanEnergy = totalEnergy / frames;
  if (meanEnergy <= 0) return [];

  // Onset strength: positive rise in log-energy (fast rise vs 2-frame baseline).
  const flux = new Float32Array(frames);
  let maxFlux = 0;
  for (let f = 2; f < frames; f++) {
    const a = Math.log10(energy[f] * 1000 + 1e-6);
    const b = Math.log10(energy[f - 1] * 1000 + 1e-6);
    const c = Math.log10(energy[f - 2] * 1000 + 1e-6);
    const v = Math.max(0, a - c) + 0.35 * Math.max(0, a - b);
    flux[f] = v;
    if (v > maxFlux) maxFlux = v;
  }
  if (maxFlux <= 0) return [];

  // Light smoothing to avoid double peaks.
  const smooth = new Float32Array(frames);
  for (let f = 1; f < frames - 1; f++) {
    smooth[f] = (flux[f - 1] + flux[f] * 2 + flux[f + 1]) * 0.25;
  }

  // Short-time loudness: a loud onset that stays loud becomes a long tile.
  function holdLength(time) {
    const f0 = Math.round(time * fps);
    if (f0 < 0 || f0 + 3 >= frames) return 0;
    let peak = 0;
    for (let k = 0; k < 3; k++) peak = Math.max(peak, energy[f0 + k]);
    if (peak <= 1e-6) return 0;
    const thresh = peak * HOLD_SUSTAIN;
    let j = f0 + 3;
    const limit = Math.min(frames - 1, f0 + Math.floor(HOLD_MAX_S * fps));
    while (j <= limit && energy[j] >= thresh) j++;
    const len = (j - f0) / fps;
    return len >= HOLD_MIN_S ? len : 0;
  }

  const win = Math.round(fps * 0.25);
  const candidates = [];
  let lastTime = -1e9;

  for (let f = 3; f < frames - 2; f++) {
    const v = smooth[f];
    if (v <= 0) continue;

    // Local maximum within ±30 ms.
    let isMax = true;
    for (let k = -3; k <= 3; k++) {
      if (k !== 0 && smooth[f + k] > v) { isMax = false; break; }
    }
    if (!isMax) continue;

    // Compare with local mean flux.
    let s = 0;
    let c = 0;
    for (let k = -win; k <= win; k++) {
      const idx = f + k;
      if (idx >= 0 && idx < frames) { s += smooth[idx]; c++; }
    }
    const localMean = s / Math.max(1, c);
    if (v < localMean * 1.55) continue;
    if (v < maxFlux * 0.16) continue;
    if (energy[f] < meanEnergy * 0.1) continue;

    const time = f / fps;
    if (time - lastTime < MIN_GAP) continue;
    lastTime = time;

    // Brightness heuristic: high-frequency content vs total energy.
    const dE = (diffE[Math.max(0, f - 1)] + diffE[f] + diffE[Math.min(frames - 1, f + 1)]) / 3;
    const ratio = dE / (energy[f] + 1e-9);
    const strength = Math.max(0.25, Math.min(1, (v / maxFlux) * 1.15));
    candidates.push({ time, strength, ratio, hold: holdLength(time) });
  }

  if (candidates.length === 0) return [];

  // Split lanes by brightness: darkest hits go to lane 0, brightest to the last lane.
  const laneCount = Math.max(LANES_MIN, Math.min(LANES_MAX, (lanes | 0) || 2));
  const byRatio = candidates
    .map((c, index) => ({ index, ratio: c.ratio }))
    .sort((a, b) => a.ratio - b.ratio);
  const laneOf = new Array(candidates.length);
  byRatio.forEach((item, rank) => {
    laneOf[item.index] = Math.min(laneCount - 1, Math.floor((rank / candidates.length) * laneCount));
  });

  const notes = [];
  let prevLane = -1;
  let prevTime = -1e9;
  candidates.forEach((c, i) => {
    let lane = laneOf[i];
    // Rapid consecutive hits move to a neighbouring lane.
    if (prevLane === lane && c.time - prevTime < 0.30) {
      lane = lane < laneCount - 1 ? lane + 1 : lane - 1;
    }
    notes.push({
      time: Math.round(c.time * 1000) / 1000,
      lane,
      strength: Math.round(c.strength * 1000) / 1000,
      _hold: c.hold,
    });
    prevLane = lane;
    prevTime = c.time;
  });

  // Long tiles: keep holds apart, fit each hold before the next note in its
  // lane, and stop before the end of the song.
  const nextInLane = new Array(notes.length).fill(Infinity);
  const nextSeen = new Array(laneCount).fill(Infinity);
  for (let i = notes.length - 1; i >= 0; i--) {
    nextInLane[i] = nextSeen[notes[i].lane];
    nextSeen[notes[i].lane] = notes[i].time;
  }
  const holdEnd = new Array(laneCount).fill(-Infinity);
  let lastHoldStart = -Infinity;
  const songEnd = buffer.duration;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const cand = n._hold;
    delete n._hold;
    if (!(cand > 0)) continue;
    if (n.time - lastHoldStart < HOLD_SPACING_S) continue;
    if (n.time < holdEnd[n.lane] + 0.2) continue;
    const len = Math.min(cand, HOLD_MAX_S, nextInLane[i] - n.time - HOLD_GAP_S, songEnd - n.time - 0.3);
    if (len < HOLD_MIN_S) continue;
    n.duration = Math.round(len * 1000) / 1000;
    holdEnd[n.lane] = n.time + len;
    lastHoldStart = n.time;
  }
  return notes;
}

/* --------------------------------------------------------------------------
   Demo track: synthesized Web Audio beat (rendered offline, then played)
   -------------------------------------------------------------------------- */
async function buildDemo(lanes) {
  const sr = 44100;
  const bpm = 120;
  const spb = 60 / bpm;
  const bars = 18;
  const dur = bars * 4 * spb;

  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OAC(2, Math.ceil(sr * dur), sr);

  // Shared noise buffer.
  const noise = off.createBuffer(1, Math.floor(sr * 0.4), sr);
  const nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  const master = off.createGain();
  master.gain.value = 0.72;
  const comp = off.createDynamicsCompressor();
  if (comp) {
    master.connect(comp);
    comp.connect(off.destination);
  } else {
    master.connect(off.destination);
  }

  function kick(t, gain = 1) {
    const o = off.createOscillator();
    const g = off.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(165, t);
    o.frequency.exponentialRampToValueAtTime(44, t + 0.16);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.95 * gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    o.connect(g);
    g.connect(master);
    o.start(t);
    o.stop(t + 0.32);
  }

  function noiseHit(t, opts) {
    const type = opts.type || 'highpass';
    const freq = opts.freq || 7000;
    const gain = opts.gain || 0.2;
    const decay = opts.decay || 0.05;
    const s = off.createBufferSource();
    s.buffer = noise;
    s.loop = true;
    const f = off.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = opts.q || 0.7;
    const g = off.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    s.connect(f);
    f.connect(g);
    g.connect(master);
    s.start(t, Math.random() * 0.2);
    s.stop(t + decay + 0.03);
  }

  function snare(t, gain = 1) {
    noiseHit(t, { type: 'bandpass', freq: 1900, q: 0.8, gain: 0.55 * gain, decay: 0.16 });
    const o = off.createOscillator();
    const g = off.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(200, t);
    o.frequency.exponentialRampToValueAtTime(130, t + 0.09);
    g.gain.setValueAtTime(0.32 * gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
    o.connect(g);
    g.connect(master);
    o.start(t);
    o.stop(t + 0.15);
  }

  function hat(t, gain = 1) {
    noiseHit(t, { type: 'highpass', freq: 7500, gain: 0.17 * gain, decay: 0.045 });
  }

  function bass(t, freq, len, gain = 0.24) {
    const o = off.createOscillator();
    const f = off.createBiquadFilter();
    const g = off.createGain();
    o.type = 'sawtooth';
    o.frequency.value = freq;
    f.type = 'lowpass';
    f.frequency.setValueAtTime(720, t);
    f.frequency.exponentialRampToValueAtTime(180, t + len);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(f);
    f.connect(g);
    g.connect(master);
    o.start(t);
    o.stop(t + len + 0.03);
  }

  function lead(t, freq, len, gain = 0.14) {
    const o = off.createOscillator();
    const o2 = off.createOscillator();
    const f = off.createBiquadFilter();
    const g = off.createGain();
    o.type = 'square';
    o2.type = 'sawtooth';
    o.frequency.value = freq;
    o2.frequency.value = freq * 1.005;
    f.type = 'lowpass';
    f.frequency.setValueAtTime(2600, t);
    f.frequency.exponentialRampToValueAtTime(900, t + len);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(f);
    o2.connect(f);
    f.connect(g);
    g.connect(master);
    o.start(t);
    o2.start(t);
    o.stop(t + len + 0.03);
    o2.stop(t + len + 0.03);
  }

  const note = (time, lane, strength, duration) => {
    const out = {
      time: Math.round(time * 1000) / 1000,
      lane,
      strength,
    };
    if (duration && duration > 0.1) out.duration = Math.round(duration * 1000) / 1000;
    return out;
  };

  const bassRoots = [55, 55, 65.41, 65.41, 82.41, 73.42, 65.41, 55, 55, 82.41];
  const melody = [659.25, 783.99, 880.0, 783.99, 659.25, 587.33, 523.25, 587.33];

  const notes = [];
  // Demo lane layout: kick -> lane 0, snare -> last lane, lead -> inner lanes.
  const lastLane = lanes - 1;
  const innerLanes = Math.max(0, lanes - 2);
  const leadLane = (bar, slot) => (innerLanes > 0 ? 1 + ((bar * 2 + slot) % innerLanes) : 1);

  for (let b = 0; b < bars; b++) {
    const bt = b * 4 * spb;
    const st = (s) => bt + (s * spb) / 2; // eighth-note grid
    const root = bassRoots[b % bassRoots.length];
    const m = (s) => melody[(b * 2 + s) % melody.length];

    // Hats on every eighth.
    for (let s = 0; s < 8; s++) hat(st(s), s % 2 === 0 ? 0.85 : 0.55);

    if (b < 2) {
      // Intro: kick only -> easy left taps.
      kick(st(0));
      kick(st(4));
      bass(bt, root, spb * 1.6);
      bass(st(4), root, spb * 1.4);
      notes.push(note(st(0), 0, 0.95), note(st(4), 0, 0.9));
      continue;
    }

    if (b === 8 || b === 9) {
      // Breakdown: sparse kicks + soft snare.
      kick(st(0));
      kick(st(4));
      snare(st(6), 0.7);
      bass(bt, root, spb * 1.8);
      bass(st(4), root * 1.5, spb * 1.4);
      notes.push(note(st(0), 0, 1), note(st(4), 0, 0.9), note(st(6), lastLane, 0.75));
      hat(st(7), 0.95);
      continue;
    }

    const odd = b % 2 === 1;
    kick(st(0));
    kick(st(4));
    snare(st(2));
    snare(st(6));
    bass(bt, root, spb * 1.6);
    bass(st(4), root * 1.5, spb * 1.4);
    lead(st(1), m(1), spb * 0.42);
    lead(st(5), m(5), spb * 0.42);

    notes.push(
      note(st(0), 0, 0.95),
      note(st(1), leadLane(b, 0), 0.65),
      note(st(2), lastLane, 0.85),
      note(st(4), 0, 1),
      note(st(5), leadLane(b, 1), 0.7),
      note(st(6), lastLane, 0.9)
    );

    if (odd) {
      // Groove B: extra low lead + off-beat kick.
      kick(st(7));
      lead(st(3), m(3) * 0.5, spb * 0.4, 0.16);
      bass(st(3), root * 2, spb * 0.5, 0.14);
      notes.push(note(st(3), 0, 0.7));
      if (b % 4 === 3) {
        // Long tile: a held lead tone in the last lane.
        lead(st(7), m(7), spb * 0.9, 0.16);
        notes.push(note(st(7), lastLane, 0.85, spb * 0.8));
      } else {
        notes.push(note(st(7), 0, 0.9));
      }
    }
  }

  notes.sort((a, b) => a.time - b.time);
  const buffer = await off.startRendering();
  return { buffer, notes, duration: dur };
}

/* --------------------------------------------------------------------------
   YouTube IFrame API
   -------------------------------------------------------------------------- */
let ytApiPromise = null;

function loadYouTubeAPI() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') {
        try { prev(); } catch (e) { /* noop */ }
      }
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => {
      ytApiPromise = null;
      reject(new Error('Could not load the YouTube player. Check your internet connection.'));
    };
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

function extractVideoId(input) {
  if (!input) return null;
  const raw = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  let u;
  try {
    u = new URL(raw.includes('://') ? raw : 'https://' + raw);
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const valid = (id) => (id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null);

  if (host === 'youtu.be') {
    return valid(u.pathname.slice(1).split('/')[0]);
  }
  if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    const v = u.searchParams.get('v');
    if (v) return valid(v);
    const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
    if (m) return valid(m[1]);
  }
  return null;
}

function detectSource(input) {
  if (!input) return null;
  const raw = input.trim();
  if (/^spotify:track:[A-Za-z0-9]{22}$/i.test(raw)) return 'spotify';
  let u;
  try {
    u = new URL(raw.includes('://') ? raw : 'https://' + raw);
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'open.spotify.com' || host === 'play.spotify.com' || host === 'spotify.com') {
    return 'spotify';
  }
  return extractVideoId(raw) ? 'youtube' : null;
}

function createYTPlayer(videoId, handlers) {
  const host = $('ytFrameHost');
  host.innerHTML = '';
  const el = document.createElement('div');
  host.appendChild(el);
  return new window.YT.Player(el, {
    width: '100%',
    height: '100%',
    videoId,
    playerVars: {
      autoplay: 1,
      controls: 1,
      rel: 0,
      playsinline: 1,
      modestbranding: 1,
      iv_load_policy: 3,
    },
    events: handlers,
  });
}

function destroyYT() {
  if (state.ytPlayer) {
    try { state.ytPlayer.destroy(); } catch (e) { /* noop */ }
    state.ytPlayer = null;
  }
  $('ytFrameHost').innerHTML = '';
}

function safeYTState() {
  if (!state.ytPlayer) return -1;
  try { return state.ytPlayer.getPlayerState(); } catch (e) { return -1; }
}

/* --------------------------------------------------------------------------
   Run lifecycle
   -------------------------------------------------------------------------- */
function zeroCounters() {
  state.score = 0;
  state.combo = 0;
  state.maxCombo = 0;
  state.perfect = 0;
  state.good = 0;
  state.miss = 0;
  state.particles = [];
  state.floaters = [];
  state.milestone = null;
  state.flashes = new Array(state.lanes).fill(0);
  state.holding = new Array(state.lanes).fill(null);
}

function resetRun(notes, duration, clock, title, mode, lyrics) {
  state.mode = mode;
  state.title = title;
  const maxLane = state.lanes - 1;
  state.notes = notes
    .slice()
    .sort((a, b) => a.time - b.time)
    .map((n) => ({
      time: n.time,
      lane: Math.max(0, Math.min(maxLane, Number(n.lane) | 0)),
      strength: typeof n.strength === 'number' ? Math.max(0.2, Math.min(1, n.strength)) : 0.8,
      duration: typeof n.duration === 'number' && n.duration > 0.05 ? Math.min(10, n.duration) : 0,
      state: 'pending',
      grade: null,
    }));
  resetLaneArrays();
  for (const n of state.notes) state.laneNotes[n.lane].push(n);
  state.lyrics = lyrics && lyrics.synced && Array.isArray(lyrics.lines) && lyrics.lines.length ? lyrics : null;
  zeroCounters();
  state.duration = duration > 0 ? duration : 1;
  state.clock = clock;
  state.running = true;
  state.finished = false;
  state.started = true;
  state.paused = false;
  pauseEl.classList.add('hidden');
  hideStatus();
  setProgress(0);
  updateHUD();
}

function finishRun() {
  if (!state.running || state.finished) return;
  state.running = false;
  state.finished = true;
  state.paused = false;
  pauseEl.classList.add('hidden');

  if (state.mode !== 'youtube') stopBufferAudio();
  if (state.mode === 'youtube' && state.ytPlayer) {
    try { state.ytPlayer.pauseVideo(); } catch (e) { /* noop */ }
  }

  hideStatus();
  setProgress(1);

  const judged = state.perfect + state.good + state.miss;
  const acc = judged ? (state.perfect * 100 + state.good * 70) / judged : 0;

  $('resTrack').textContent = state.title || '';
  $('resScore').textContent = state.score.toLocaleString('en-US');
  $('resCombo').textContent = String(state.maxCombo);
  $('resAcc').textContent = acc.toFixed(1) + '%';
  $('resPerfect').textContent = String(state.perfect);
  $('resGood').textContent = String(state.good);
  $('resMiss').textContent = String(state.miss);

  // Rank, badges and the saved best run for this song, lane count and mode.
  const rank = rankFor(acc);
  const rankEl = $('resRank');
  rankEl.textContent = rank;
  rankEl.className = 'rank-letter rank-' + rank;
  $('resBadge').classList.toggle('hidden', !(state.miss === 0 && judged > 0));
  const saved = updateBest(state.title, state.mode, state.score, state.maxCombo, Math.round(acc * 10) / 10, rank);
  $('resNewBest').classList.toggle('hidden', !(saved.isNew && state.score > 0));
  $('resBest').textContent =
    'Best: ' + (Number(saved.best.score) || 0).toLocaleString('en-US') +
    ' · ' + (Number(saved.best.acc) || 0).toFixed(1) + '%' +
    ' · ' + (Number(saved.best.combo) || 0) + ' max combo';

  $('quitBtn').classList.add('hidden');
  $('pauseBtn').classList.add('hidden');
  resultsEl.classList.remove('hidden');
  updateHUD();
}

function quitToMenu() {
  stopBufferAudio();
  destroyYT();
  state.running = false;
  state.finished = false;
  state.started = false;
  state.paused = false;
  pauseEl.classList.add('hidden');
  state.mode = 'idle';
  state.notes = [];
  resetLaneArrays();
  state.clock = null;
  state.lyrics = null;
  lastRun = null;
  keysDown.clear();

  zeroCounters();
  hideStatus();
  setProgress(0);
  updateHUD();
  resultsEl.classList.add('hidden');
  $('ytPanel').classList.add('hidden');
  $('quitBtn').classList.add('hidden');
  $('pauseBtn').classList.add('hidden');
  $('nowPlaying').textContent = '';
  landingEl.classList.remove('hidden');
}

// Pause or resume the current run. The clock and audio stop while paused.
function setPaused(p) {
  p = !!p;
  if (p === state.paused) return;
  if (p) {
    if (!state.running || state.finished || state.mode === 'idle') return;
    state.paused = true;
    keysDown.clear();  // held keys do not carry over the pause
    if (state.mode === 'youtube') {
      try { if (state.ytPlayer) state.ytPlayer.pauseVideo(); } catch (e) { /* noop */ }
    } else if (audioCtx && audioCtx.state === 'running') {
      audioCtx.suspend().catch(() => {});
    }
    hideStatus();
    $('pauseTrack').textContent = state.title || '';
    pauseEl.classList.remove('hidden');
  } else {
    state.paused = false;
    if (state.mode === 'youtube') {
      try { if (state.ytPlayer) state.ytPlayer.playVideo(); } catch (e) { /* noop */ }
    } else if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    pauseEl.classList.add('hidden');
  }
}

function playAgain() {
  resultsEl.classList.add('hidden');
  if (!lastRun) {
    quitToMenu();
    return;
  }

  if (lastRun.mode === 'youtube') {
    if (!state.ytPlayer) {
      quitToMenu();
      return;
    }
    // Wait for the player to report PLAYING again; the loop restarts the run.
    state.started = false;
    state.running = false;
    state.finished = false;
    state.clock = null;
    state.notes = [];
    resetLaneArrays();
    zeroCounters();
    updateHUD();
    setProgress(0);
    $('quitBtn').classList.remove('hidden');
    $('pauseBtn').classList.remove('hidden');
    showStatus('Restarting…');
    try {
      state.ytPlayer.seekTo(0, true);
      state.ytPlayer.playVideo();
    } catch (e) { /* noop */ }
    return;
  }

  startBufferPlayback(lastRun.buffer, lastRun.notes, lastRun.title, lastRun.mode, lastRun.lyrics);
}

/* --------------------------------------------------------------------------
   Buffer playback (demo + local files)
   -------------------------------------------------------------------------- */
function startBufferPlayback(buffer, notes, title, mode, lyrics) {
  const ac = getCtx();
  stopBufferAudio();

  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.connect(ac.destination);

  const t0 = ac.currentTime + 0.15;
  src.start(t0);
  bufferSource = src;

  const duration = buffer.duration;
  lastRun = { mode, title, notes, duration, buffer, lyrics: lyrics || null };

  destroyYT();
  $('ytPanel').classList.add('hidden');
  landingEl.classList.add('hidden');
  resultsEl.classList.add('hidden');
  $('nowPlaying').textContent = title;
  $('quitBtn').classList.remove('hidden');
  $('pauseBtn').classList.remove('hidden');

  resetRun(notes, duration, () => ac.currentTime - t0, title, mode, lyrics);

  src.onended = () => {
    if (bufferSource === src && state.running) finishRun();
  };
}

/* --------------------------------------------------------------------------
   YouTube start
   -------------------------------------------------------------------------- */
async function startYouTube(videoId, title, notes, duration, audioUrl, lyrics) {
  try {
    await loadYouTubeAPI();
  } catch (err) {
    // The YouTube player script did not load: use the backend audio if we have it.
    if (audioUrl) {
      await startRemoteAudio(audioUrl, title, notes, duration, lyrics);
      return;
    }
    throw err;
  }

  stopBufferAudio();
  destroyYT();

  landingEl.classList.add('hidden');
  resultsEl.classList.add('hidden');
  $('ytPanel').classList.remove('hidden');
  $('nowPlaying').textContent = title;
  $('quitBtn').classList.remove('hidden');
  $('pauseBtn').classList.remove('hidden');

  state.mode = 'youtube';
  state.title = title;
  state.running = false;
  state.finished = false;
  state.started = false;
  state.clock = null;
  state.notes = [];
  resetLaneArrays();
  zeroCounters();
  updateHUD();
  setProgress(0);
  showStatus('Loading YouTube player…');

  lastRun = { mode: 'youtube', title, notes, duration: duration || 1, audioUrl: audioUrl || null, lyrics: lyrics || null };

  const player = createYTPlayer(videoId, {
    onReady: () => {
      state.ytPlayer = player;
      try {
        player.setVolume(100);
        player.playVideo();
      } catch (e) { /* noop */ }
    },
    onStateChange: (ev) => {
      if (ev.data === 0) {
        if (state.running) finishRun();
      }
    },
    onError: (ev) => {
      handleYTError(ev.data);
    },
  });
  state.ytPlayer = player;
}

function handleYTError(code) {
  const map = {
    2: 'Invalid video ID.',
    5: 'This video cannot play in an embedded player.',
    100: 'Video not found or removed.',
    101: 'The owner does not allow embedded playback.',
    150: 'The owner does not allow embedded playback.',
  };
  const reason = map[code] || 'Unknown playback error.';
  const info = lastRun;

  // Embedding blocked or failed: play the analyzed audio from the backend instead.
  if (info && info.audioUrl) {
    startRemoteAudio(info.audioUrl, info.title, info.notes, info.duration, info.lyrics);
    return;
  }

  quitToMenu();
  setLandingMsg('YouTube error: ' + reason + ' Try another link.');
}

/* --------------------------------------------------------------------------
   Backend audio playback (used when a YouTube video blocks embedding)
   -------------------------------------------------------------------------- */
async function startRemoteAudio(audioUrl, title, notes, duration, lyrics) {
  const fullUrl = /^https?:/i.test(audioUrl) ? audioUrl : API_BASE + audioUrl;

  // Leave YouTube mode first so the game loop stops polling the player.
  stopBufferAudio();
  destroyYT();
  state.mode = 'remote';
  state.running = false;
  state.finished = false;
  state.started = false;
  state.clock = null;
  state.notes = [];
  resetLaneArrays();
  state.lyrics = null;
  lastRun = null;

  landingEl.classList.add('hidden');
  resultsEl.classList.add('hidden');
  $('ytPanel').classList.add('hidden');
  $('nowPlaying').textContent = title;
  $('quitBtn').classList.remove('hidden');
  zeroCounters();
  updateHUD();
  setProgress(0);
  showStatus('Embed blocked — loading audio…');

  try {
    const ac = getCtx();
    const res = await fetch(fullUrl);
    if (!res.ok) throw new Error('audio request failed (' + res.status + ').');
    const raw = await res.arrayBuffer();
    showStatus('Decoding audio…');
    const audioBuf = await ac.decodeAudioData(raw);
    startBufferPlayback(audioBuf, notes, title, 'remote', lyrics || null);
  } catch (err) {
    quitToMenu();
    setLandingMsg('Playback failed: ' + ((err && err.message) || 'unknown error'));
  }
}

function startYTClock() {
  const player = state.ytPlayer;
  const info = lastRun;
  if (!player || !info) return;
  let dur = 0;
  try { dur = player.getDuration(); } catch (e) { dur = 0; }
  resetRun(
    info.notes,
    dur && dur > 1 ? dur : info.duration,
    () => {
      try { return state.ytPlayer ? state.ytPlayer.getCurrentTime() : 0; } catch (e) { return 0; }
    },
    info.title,
    'youtube',
    info.lyrics
  );
}

/* --------------------------------------------------------------------------
   Judgment
   -------------------------------------------------------------------------- */
function updateHUD() {
  $('score').textContent = state.score.toLocaleString('en-US');
  $('combo').textContent = String(state.combo);
  const judged = state.perfect + state.good + state.miss;
  const acc = judged ? (state.perfect * 100 + state.good * 70) / judged : 100;
  $('accuracy').textContent = acc.toFixed(1) + '%';
  const comboEl = document.querySelector('.stat.combo');
  if (comboEl) comboEl.classList.toggle('hot', state.combo >= 10);
}

function setProgress(p) {
  const clamped = Math.max(0, Math.min(1, p));
  $('progressBar').style.width = (clamped * 100).toFixed(2) + '%';
}

function showStatus(text) {
  $('statusText').textContent = text;
  statusEl.classList.remove('hidden');
}

function hideStatus() {
  statusEl.classList.add('hidden');
}

function addFloater(text, lane, color) {
  const x = laneX(lane) + L.laneW / 2;
  const y = L.hitY - L.tileH * 0.42;
  state.floaters.push({
    text,
    x,
    y,
    color,
    life: 0.62,
    max: 0.62,
    rise: 98,
    size: text === 'MISS' ? 27 : 32,
  });
}

function burst(lane, count, color) {
  const x0 = laneX(lane);
  for (let i = 0; i < count; i++) {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.15;
    const speed = 130 + Math.random() * 340;
    state.particles.push({
      x: x0 + (0.18 + Math.random() * 0.64) * L.laneW,
      y: L.hitY - 10 - Math.random() * L.tileH * 0.55,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life: 0.32 + Math.random() * 0.4,
      max: 0.72,
      size: 2 + Math.random() * 3.4,
      color,
    });
  }
}

// Letter rank from accuracy: S 95%+, A 90%+, B 80%+, C 70%+, D below.
function rankFor(acc) {
  if (acc >= 95) return 'S';
  if (acc >= 90) return 'A';
  if (acc >= 80) return 'B';
  if (acc >= 70) return 'C';
  return 'D';
}

/* Saved best runs, kept in the browser (localStorage). One record for each
   song title + lane count + mode. */
function loadBests() {
  try {
    const raw = localStorage.getItem(BEST_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

function saveBests(map) {
  try { localStorage.setItem(BEST_KEY, JSON.stringify(map)); } catch (e) { /* storage is blocked */ }
}

function updateBest(title, mode, score, combo, acc, rank) {
  const map = loadBests();
  const key = mode + '|' + state.lanes + '|' + (title || '');
  const prev = map[key] && typeof map[key] === 'object' ? map[key] : null;
  const prevScore = prev ? Number(prev.score) || 0 : 0;
  const isNew = score > prevScore;
  const best = isNew ? { score, combo, acc, rank } : (prev || { score: 0, combo: 0, acc: 0, rank: 'D' });
  if (isNew) {
    map[key] = best;
    const keys = Object.keys(map);
    if (keys.length > 200) {
      // Keep the table small: drop the lowest scores.
      keys.sort((a, b) => (Number(map[a].score) || 0) - (Number(map[b].score) || 0));
      for (const k of keys.slice(0, keys.length - 200)) delete map[k];
    }
    saveBests(map);
  }
  return { best, isNew };
}

// Soft hit sound made with Web Audio. Perfect is brighter than Good.
let hitBus = null;

function playHitSound(grade, lane) {
  try {
    const ac = getCtx();
    if (ac.state !== 'running') return;
    if (!hitBus) {
      hitBus = ac.createGain();
      hitBus.gain.value = 0.55;
      hitBus.connect(ac.destination);
    }
    const t = ac.currentTime;
    const laneT = lane / Math.max(1, state.lanes - 1);
    const base = 620 * Math.pow(2, laneT * 0.8);
    const freq = grade === 'perfect' ? base * 1.5 : base * 1.15;
    const peak = grade === 'perfect' ? 0.16 : 0.09;

    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(freq, t);
    o.frequency.exponentialRampToValueAtTime(freq * 1.5, t + 0.055);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    o.connect(g);
    g.connect(hitBus);
    o.start(t);
    o.stop(t + 0.14);
  } catch (e) { /* sound is optional */ }
}

// Add one hit to the combo. Every MILESTONE_STEP hits shows a combo flash.
function addCombo() {
  state.combo++;
  if (state.combo > state.maxCombo) state.maxCombo = state.combo;
  if (state.combo > 0 && state.combo % MILESTONE_STEP === 0) {
    state.milestone = { text: state.combo + ' COMBO', life: 0.95, max: 0.95 };
  }
}

function missNote(note) {
  if (note.state !== 'pending') return;
  note.state = 'missed';
  state.miss++;
  state.combo = 0;
  addFloater('MISS', note.lane, '#ff4d6d');
  updateHUD();
}

function press(lane) {
  state.flashes[lane] = 1;
  if (!state.running || state.paused) return;

  if (state.mode === 'youtube') {
    if (safeYTState() !== 1) return;
  }

  // A long note in this lane is already held: ignore a second press.
  if (state.holding[lane]) return;

  const t = state.clock() + state.offsetMs / 1000;
  const arr = state.laneNotes[lane];
  let c = state.laneCursor[lane];

  // Skip already judged notes.
  while (c < arr.length && arr[c].state !== 'pending') c++;

  // Expire stale notes first so one press never counts twice.
  while (c < arr.length && arr[c].state === 'pending' && t > arr[c].time + GOOD_WINDOW) {
    missNote(arr[c]);
    c++;
  }
  state.laneCursor[lane] = c;

  if (c < arr.length) {
    const note = arr[c];
    const dt = t - note.time;
    if (dt >= -GOOD_WINDOW && dt <= GOOD_WINDOW) {
      const abs = Math.abs(dt);
      state.laneCursor[lane] = c + 1;
      addCombo();
      const bonus = Math.min(state.combo, 100) * 2;
      const isHold = note.duration > 0;

      if (isHold) {
        // Head of a long tile: the tail is judged when the key is released or
        // when the tail reaches the hit line.
        note.grade = abs <= PERFECT_WINDOW ? 'perfect' : 'good';
        note.state = 'holding';
        state.holding[lane] = note;
      } else {
        note.state = 'hit';
      }

      if (abs <= PERFECT_WINDOW) {
        state.perfect++;
        state.score += 300 + bonus;
        addFloater('PERFECT', lane, '#ffd166');
        burst(lane, isHold ? 8 : 14, laneColor(lane, state.lanes));
        playHitSound('perfect', lane);
      } else {
        state.good++;
        state.score += 150 + bonus;
        addFloater('GOOD', lane, '#7dd3fc');
        burst(lane, isHold ? 5 : 7, laneColor(lane, state.lanes));
        playHitSound('good', lane);
      }
      state.flashes[lane] = 1;
      updateHUD();
      return;
    }
  }

  // Pressed on an empty lane (or far too early).
  state.miss++;
  state.combo = 0;
  addFloater('MISS', lane, '#ff4d6d');
  updateHUD();
}

// Finish the tail of a held long note with a second judgment.
function completeHold(note, lane) {
  if (!note || note.state !== 'holding') return;
  note.state = 'done';
  if (state.holding[lane] === note) state.holding[lane] = null;
  addCombo();
  const bonus = Math.min(state.combo, 100) * 2;
  const color = laneColor(lane, state.lanes);
  if (note.grade === 'good') {
    state.good++;
    state.score += 150 + bonus;
    addFloater('GOOD', lane, '#7dd3fc');
    burst(lane, 7, color);
    playHitSound('good', lane);
  } else {
    state.perfect++;
    state.score += 300 + bonus;
    addFloater('PERFECT', lane, '#ffd166');
    burst(lane, 14, color);
    playHitSound('perfect', lane);
  }
  state.flashes[lane] = 1;
  updateHUD();
}

// The key came up too early: the long note breaks.
function breakHold(note, lane) {
  if (!note || note.state !== 'holding') return;
  note.state = 'missed';
  if (state.holding[lane] === note) state.holding[lane] = null;
  state.miss++;
  state.combo = 0;
  addFloater('MISS', lane, '#ff4d6d');
  updateHUD();
}

// The player released the key for a lane (or lost focus).
function release(lane) {
  const note = state.holding[lane];
  if (!note || note.state !== 'holding' || !state.running || !state.clock) return;
  const t = state.clock() + state.offsetMs / 1000;
  if (t >= note.time + note.duration - RELEASE_GRACE) completeHold(note, lane);
  else breakHold(note, lane);
}

// True when any key or mouse button for this lane is still down.
function isLaneHeld(lane) {
  const lanes = state.lanes;
  for (const code of laneKeyCodes(lane, lanes)) {
    if (keysDown.has(code)) return true;
  }
  if (lane === 0 && keysDown.has('Mouse0')) return true;
  if (lane === lanes - 1 && keysDown.has('Mouse2')) return true;
  return false;
}

/* --------------------------------------------------------------------------
   Update loop
   -------------------------------------------------------------------------- */
function update(dt) {
  if (state.paused) return;
  for (let lane = 0; lane < state.lanes; lane++) {
    state.flashes[lane] = Math.max(0, state.flashes[lane] - dt * 4.5);
  }

  // Particles.
  const ps = state.particles;
  for (let i = ps.length - 1; i >= 0; i--) {
    const p = ps[i];
    p.life -= dt;
    if (p.life <= 0) { ps.splice(i, 1); continue; }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vy += 950 * dt;
    p.vx *= 0.985;
  }

  // Floating texts.
  const fs = state.floaters;
  for (let i = fs.length - 1; i >= 0; i--) {
    const f = fs[i];
    f.life -= dt;
    if (f.life <= 0) { fs.splice(i, 1); continue; }
    f.y -= f.rise * dt;
  }

  if (state.milestone) {
    state.milestone.life -= dt;
    if (state.milestone.life <= 0) state.milestone = null;
  }

  // YouTube mode: follow the player state.
  if (state.mode === 'youtube' && lastRun && lastRun.mode === 'youtube') {
    const ytState = safeYTState();
    if (ytState === 0) {
      if (state.running) finishRun();
      return;
    }
    if (ytState === 1) {
      if (!state.started) {
        startYTClock();
      }
    } else {
      if (!state.started) {
        showStatus(ytState === 3 ? 'Buffering…' : 'Waiting for playback…');
      } else if (state.running) {
        showStatus(ytState === 3 ? 'Buffering…' : 'Paused — press play on the video to resume');
      }
      return;
    }
  }

  if (!state.running || !state.clock) return;

  const raw = state.clock();
  if (raw >= state.duration - 0.03) {
    finishRun();
    return;
  }

  const t = raw + state.offsetMs / 1000;

  // Complete held tiles when their tail reaches the hit line.
  for (let lane = 0; lane < state.lanes; lane++) {
    const h = state.holding[lane];
    if (!h) continue;
    state.flashes[lane] = Math.max(state.flashes[lane], 0.7);
    if (t >= h.time + h.duration) completeHold(h, lane);
  }

  // Auto-miss notes that fell past the hit line.
  for (let lane = 0; lane < state.lanes; lane++) {
    const arr = state.laneNotes[lane];
    let c = state.laneCursor[lane];
    while (c < arr.length && arr[c].state !== 'pending') c++;
    while (c < arr.length && arr[c].state === 'pending' && t > arr[c].time + GOOD_WINDOW) {
      missNote(arr[c]);
      c++;
    }
    state.laneCursor[lane] = c;
  }

  setProgress(raw / state.duration);
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */
function hexA(hex, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${a})`;
}

function rr(x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawTile(x, y, w, h, color, strength, glyph) {
  ctx.save();
  const rad = currentTheme().sharp ? 4 : 14;
  rr(x, y, w, h, rad);
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, hexA(color, 0.5 + 0.3 * strength));
  g.addColorStop(0.45, hexA(color, 0.88));
  g.addColorStop(1, hexA(color, 0.62 + 0.2 * strength));
  ctx.shadowColor = hexA(color, 0.85);
  ctx.shadowBlur = 16;
  ctx.fillStyle = g;
  ctx.fill();

  ctx.shadowBlur = 0;
  // Top highlight bar.
  rr(x + 7, y + 6, w - 14, 5, 3);
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.fill();

  // Side sheen.
  const sg = ctx.createLinearGradient(x, y, x + w, y);
  sg.addColorStop(0, 'rgba(255,255,255,0.16)');
  sg.addColorStop(0.42, 'rgba(255,255,255,0)');
  rr(x, y, w, h, rad);
  ctx.fillStyle = sg;
  ctx.fill();

  // Glyph.
  ctx.fillStyle = 'rgba(8,10,20,0.42)';
  ctx.font = `900 ${Math.round(h * 0.34)}px ${uiFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(glyph || '', x + w / 2, y + h / 2 + 2);
  ctx.restore();
}

function drawHoldTail(x, w, topY, bottomY, color, active) {
  if (bottomY - topY < 2) return;
  const inset = Math.max(8, w * 0.14);
  const bx = x + inset;
  const bw = Math.max(6, w - inset * 2);
  ctx.save();
  rr(bx, topY, bw, bottomY - topY, 12);
  const g = ctx.createLinearGradient(0, topY, 0, bottomY);
  if (active) {
    g.addColorStop(0, hexA(color, 0.35));
    g.addColorStop(1, hexA(color, 0.9));
  } else {
    g.addColorStop(0, hexA(color, 0.16));
    g.addColorStop(0.6, hexA(color, 0.34));
    g.addColorStop(1, hexA(color, 0.5));
  }
  ctx.fillStyle = g;
  ctx.shadowColor = hexA(color, active ? 0.9 : 0.45);
  ctx.shadowBlur = active ? 18 : 8;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.lineWidth = active ? 2 : 1.5;
  ctx.strokeStyle = hexA(color, active ? 0.9 : 0.55);
  ctx.stroke();

  // Bright core line down the middle of the tail.
  ctx.beginPath();
  ctx.moveTo(bx + bw / 2, topY + 8);
  ctx.lineTo(bx + bw / 2, bottomY);
  ctx.lineWidth = Math.max(2, bw * 0.12);
  ctx.strokeStyle = active ? 'rgba(255,255,255,0.75)' : hexA(color, 0.55);
  ctx.stroke();
  ctx.restore();
}

function draw(now) {
  const hasClock = !!state.clock;
  const t = hasClock ? state.clock() + state.offsetMs / 1000 : 0;

  // Background: theme gradient, then the optional photo, then theme glow.
  const th = currentTheme();
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, th.bg[0]);
  bg.addColorStop(0.6, th.bg[1]);
  bg.addColorStop(1, th.bg[2]);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  if (photoImg) {
    if (!photoCache) refreshPhotoCache();
    if (photoCache) ctx.drawImage(photoCache, 0, 0, W, H);
    const dim = Math.max(0, Math.min(90, themeState.dim)) / 100;
    if (dim > 0) {
      ctx.fillStyle = `rgba(0,0,0,${dim})`;
      ctx.fillRect(0, 0, W, H);
    }
  }

  const pulse = 0.5 + 0.5 * Math.sin(now / 900);
  const amb = ctx.createRadialGradient(W / 2, H * 0.34, 10, W / 2, H * 0.34, Math.max(W, H) * 0.62);
  amb.addColorStop(0, `rgba(${th.ambient},${0.1 + pulse * 0.04})`);
  amb.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = amb;
  ctx.fillRect(0, 0, W, H);

  const divider = th.divider || 'rgba(255,255,255,0.07)';
  const tileRad = th.sharp ? 4 : 14;

  // Lane backgrounds.
  for (let lane = 0; lane < state.lanes; lane++) {
    const x = laneX(lane);
    const c = hitColor(lane, state.lanes);
    const f = state.flashes[lane];
    ctx.fillStyle = 'rgba(255,255,255,0.026)';
    ctx.fillRect(x, 0, L.laneW, H);

    // Soft glow that runs down the lane while the key is pressed.
    if (f > 0.01) {
      const fg = ctx.createLinearGradient(0, 0, 0, L.hitY);
      fg.addColorStop(0, hexA(c, 0));
      fg.addColorStop(1, hexA(c, 0.16 * f));
      ctx.fillStyle = fg;
      ctx.fillRect(x, 0, L.laneW, L.hitY);
    }

    // Edges.
    ctx.strokeStyle = divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, H);
    ctx.moveTo(x + L.laneW - 0.5, 0);
    ctx.lineTo(x + L.laneW - 0.5, H);
    ctx.stroke();

    // Zone below the hit line.
    const zg = ctx.createLinearGradient(0, L.hitY, 0, H);
    zg.addColorStop(0, hexA(c, 0.1 + f * 0.36));
    zg.addColorStop(1, hexA(c, 0));
    ctx.fillStyle = zg;
    ctx.fillRect(x, L.hitY, L.laneW, H - L.hitY);
  }

  // Receptor outlines at the hit line.
  for (let lane = 0; lane < state.lanes; lane++) {
    const x = laneX(lane) + 4;
    const w = L.laneW - 8;
    const c = hitColor(lane, state.lanes);
    const f = state.flashes[lane];
    rr(x, L.hitY - L.tileH, w, L.tileH, tileRad);
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexA(c, 0.2 + f * 0.66);
    ctx.stroke();
    if (f > 0.01) {
      ctx.save();
      ctx.shadowColor = c;
      ctx.shadowBlur = 24 * f;
      ctx.fillStyle = hexA(c, 0.1 * f);
      ctx.fill();
      ctx.restore();
    }
  }

  // Hit line.
  ctx.save();
  ctx.shadowBlur = 16;
  for (let lane = 0; lane < state.lanes; lane++) {
    const x = laneX(lane);
    const c = hitColor(lane, state.lanes);
    const f = state.flashes[lane];
    ctx.shadowColor = c;
    ctx.fillStyle = hexA(c, 0.55 + f * 0.45);
    ctx.fillRect(x, L.hitY - 2, L.laneW, 4);
  }
  ctx.restore();

  // Tiles and hold tails.
  if (hasClock && state.notes.length) {
    const tileH = L.tileH;
    const hitCenter = L.hitY - tileH / 2;
    for (let lane = 0; lane < state.lanes; lane++) {
      const arr = state.laneNotes[lane];
      const x = laneX(lane) + 4;
      const w = L.laneW - 8;
      const color = laneColor(lane, state.lanes);

      // Tail of the tile that is held now (it shrinks while the key is down).
      const held = state.holding[lane];
      if (held && held.state === 'holding') {
        const topY = hitCenter - (held.time + held.duration - t) * state.scrollSpeed;
        drawHoldTail(x, w, topY, hitCenter, color, true);
      }

      for (let i = state.laneCursor[lane]; i < arr.length; i++) {
        const n = arr[i];
        if (n.state !== 'pending') continue;
        const y = L.hitY - tileH - (n.time - t) * state.scrollSpeed;
        if (y > H + 24) break;
        if (y + tileH < -24) continue;
        if (n.duration > 0) {
          const topY = hitCenter - (n.time + n.duration - t) * state.scrollSpeed;
          drawHoldTail(x, w, topY, y + tileH / 2, color, false);
        }
        drawTile(x, y, w, tileH, color, n.strength, laneGlyph(lane, state.lanes));
      }
    }
  }

  // Key caps below the hit line.
  for (let lane = 0; lane < state.lanes; lane++) {
    const cx = laneX(lane) + L.laneW / 2;
    const c = hitColor(lane, state.lanes);
    const f = state.flashes[lane];
    const kw = Math.min(58, Math.max(26, L.laneW - 14));
    const kh = 32;
    const ky = L.hitY + 20;

    rr(cx - kw / 2, ky, kw, kh, 9);
    ctx.fillStyle = hexA(c, 0.1 + f * 0.36);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = hexA(c, 0.4 + f * 0.6);
    ctx.stroke();

    ctx.fillStyle = `rgba(255,255,255,${0.62 + f * 0.38})`;
    ctx.font = `800 15px ${uiFont()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(laneGlyph(lane, state.lanes), cx, ky + kh / 2 + 1);

    if (L.laneW >= 150 && H - (ky + kh) > 30) {
      ctx.fillStyle = 'rgba(139,147,173,0.7)';
      ctx.font = `600 11px ${uiFont()}`;
      let hint;
      if (state.lanes === 2) {
        hint = lane === 0 ? 'Z / D · Left Click' : 'X / K · Right Click';
      } else {
        hint = laneGlyph(lane, state.lanes);
        if (lane === 0) hint += ' · Left Click';
        else if (lane === state.lanes - 1) hint += ' · Right Click';
      }
      ctx.fillText(hint, cx, ky + kh + 16);
    }
  }

  // Particles.
  for (const p of state.particles) {
    const a = Math.max(0, p.life / p.max);
    ctx.globalAlpha = a;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size * (0.5 + 0.5 * a), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Floating hit feedback.
  for (const f of state.floaters) {
    const k = Math.max(0, f.life / f.max);
    const scale = 1 + (1 - k) * 0.18;
    ctx.save();
    ctx.globalAlpha = Math.min(1, k * 1.5);
    ctx.font = `900 ${Math.round(f.size * scale)}px ${uiFont()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = f.color;
    ctx.shadowBlur = 18;
    ctx.fillStyle = f.color;
    ctx.fillText(f.text, f.x, f.y);
    ctx.restore();
  }

  // Combo milestone flash in the middle of the field.
  if (state.milestone) {
    const m = state.milestone;
    const k = Math.max(0, m.life / m.max);
    const pop = 1 + (1 - k) * 0.22;
    ctx.save();
    ctx.globalAlpha = Math.min(1, k * 2.2);
    ctx.font = `900 ${Math.round(54 * pop)}px ${uiFont()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = '#ffd166';
    ctx.shadowBlur = 30;
    ctx.fillStyle = '#fff3c4';
    ctx.fillText(m.text, W / 2, H * 0.3);
    ctx.restore();
  }

  // Synced lyrics: karaoke line near the top of the playfield.
  if (hasClock && state.lyrics) drawLyrics(t);
}

function drawLyrics(t) {
  const lines = state.lyrics.lines;
  if (!lines.length) return;

  // Last line whose time is <= t (binary search).
  let lo = 0;
  let hi = lines.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (idx < 0) idx = 0;

  const cur = lines[idx];
  const next = lines[idx + 1];
  const since = t - cur.time;
  const until = (next ? next.time : cur.time + 6) - t;
  let alpha = 1;
  if (since < 0.2) alpha = Math.max(0.3, since / 0.2);
  if (until < 0.25) alpha *= Math.max(0.3, until / 0.25);

  const maxW = Math.min(W - 60, L.playW + 40);
  const cy = 66;

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  let size = 22;
  ctx.font = `800 ${size}px ${uiFont()}`;
  let tw = ctx.measureText(cur.text).width;
  while (tw > maxW && size > 13) {
    size -= 1;
    ctx.font = `800 ${size}px ${uiFont()}`;
    tw = ctx.measureText(cur.text).width;
  }

  // Dark pill behind the current line so tiles do not hide the text.
  rr(W / 2 - tw / 2 - 18, cy - 19, tw + 36, 38, 19);
  ctx.fillStyle = `rgba(8,10,20,${0.66 * alpha})`;
  ctx.fill();

  ctx.globalAlpha = alpha;
  ctx.fillStyle = '#f1f5ff';
  ctx.shadowColor = 'rgba(0,0,0,0.85)';
  ctx.shadowBlur = 8;
  ctx.fillText(cur.text, W / 2, cy + 1);

  if (next) {
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 0.5 * alpha;
    let ntext = next.text;
    ctx.font = `600 14px ${uiFont()}`;
    while (ctx.measureText(ntext).width > maxW && ntext.length > 4) ntext = ntext.slice(0, -2);
    if (ntext !== next.text) ntext += '…';
    ctx.fillStyle = '#a7b0cc';
    ctx.fillText(ntext, W / 2, cy + 34);
  }
  ctx.restore();
}

/* --------------------------------------------------------------------------
   Main loop
   -------------------------------------------------------------------------- */
function loop(now) {
  requestAnimationFrame(loop);
  const dt = state.lastFrame ? Math.min(0.05, (now - state.lastFrame) / 1000) : 0;
  state.lastFrame = now;
  update(dt);
  draw(now);
}

/* --------------------------------------------------------------------------
   UI wiring
   -------------------------------------------------------------------------- */
function setLandingMsg(text) {
  $('landingMsg').textContent = text || '';
}

function showLanding() {
  landingEl.classList.remove('hidden');
}

async function handleGenerate(e) {
  e.preventDefault();
  const raw = $('urlInput').value.trim();
  if (!raw) {
    setLandingMsg('Paste a YouTube or Spotify link first.');
    return;
  }
  const videoId = extractVideoId(raw);
  const source = detectSource(raw);
  if (!source) {
    setLandingMsg('That does not look like a YouTube, YouTube Music, or Spotify link.');
    return;
  }

  const btn = $('generateBtn');
  if (btn.disabled) return;
  setLandingMsg('');
  btn.disabled = true;
  btn.textContent = 'Analyzing…';

  try {
    stopBufferAudio();
    if (!API_BASE) {
      throw new Error('Link analysis needs the backend server. Demo Track, local MP3/WAV files and themes work without it.');
    }
    let res;
    try {
      res = await fetch(API_BASE + '/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: raw, lanes: state.lanes }),
      });
    } catch (netErr) {
      throw new Error('Could not reach the backend at ' + API_BASE + '. Is the FastAPI server running?');
    }

    let data = null;
    try { data = await res.json(); } catch (jsonErr) { data = null; }
    if (!res.ok) {
      const detail = data && (data.detail || data.message);
      throw new Error(typeof detail === 'string' && detail ? detail : `Server error (${res.status}).`);
    }
    if (!data || !Array.isArray(data.notes) || data.notes.length === 0) {
      throw new Error('The beatmap has no notes. Try another track.');
    }

    // The backend uses the lane count we sent; sync the UI to it just in case.
    const usedLanes = Math.max(LANES_MIN, Math.min(LANES_MAX, Number(data.lanes) || state.lanes));
    if (usedLanes !== state.lanes) {
      state.lanes = usedLanes;
      rebuildKeyMap();
      updateLanePicker();
      renderLegend();
      computeLayout();
    }

    await startYouTube(
      data.videoId || videoId,
      data.title || 'YouTube Track',
      data.notes,
      data.duration || 0,
      data.audioUrl || null,
      data.lyrics || null
    );
  } catch (err) {
    setLandingMsg((err && err.message) || 'Something went wrong.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate & Play';
  }
}

async function handleDemo() {
  const btn = $('demoBtn');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Building demo…';
  setLandingMsg('');
  try {
    getCtx(); // unlock audio inside the user gesture
    const demo = await buildDemo(state.lanes);
    startBufferPlayback(demo.buffer, demo.notes, 'Demo Track — Synth Pulse', 'demo');
  } catch (err) {
    setLandingMsg('Could not start the demo: ' + ((err && err.message) || err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Demo Track';
  }
}

async function handleFile(file) {
  if (!file) return;
  const btn = $('uploadBtn');
  if (btn.disabled) return;
  setLandingMsg('');
  btn.disabled = true;
  btn.textContent = 'Analyzing audio…';
  try {
    const ac = getCtx();
    const arrayBuf = await file.arrayBuffer();
    const audioBuf = await ac.decodeAudioData(arrayBuf);
    if (audioBuf.duration < 2) throw new Error('that audio file is too short.');
    const notes = analyzeBuffer(audioBuf, state.lanes);
    if (notes.length < 4) throw new Error('not enough clear beats were found.');
    const title = file.name.replace(/\.[^.]+$/, '') || 'Local Track';
    startBufferPlayback(audioBuf, notes, title, 'local');
  } catch (err) {
    setLandingMsg('Could not load that audio file: ' + ((err && err.message) || 'unknown error'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Upload Local MP3 / WAV';
    $('fileInput').value = '';
  }
}

function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function onKeyDown(e) {
  if (e.code === 'Escape') {
    // Esc closes the theme menu first. Otherwise it pauses the run.
    // It does not resume; use the Resume button.
    if (themesOpen()) { closeThemes(); return; }
    if (state.mode !== 'idle' && !state.finished && !state.paused) setPaused(true);
    return;
  }
  if (isTypingTarget(e.target)) return;
  if (state.paused || e.repeat) return;

  const lane = keyMap[e.code];
  if (lane === undefined) return;

  if (state.mode !== 'idle') e.preventDefault();
  if (keysDown.has(e.code)) return;
  keysDown.add(e.code);
  press(lane);
}

function onKeyUp(e) {
  if (!keysDown.has(e.code)) return;
  keysDown.delete(e.code);
  const lane = keyMap[e.code];
  if (lane === undefined) return;
  if (isLaneHeld(lane)) return;  // another key for this lane is still down
  release(lane);
}

function onCanvasMouseDown(e) {
  e.preventDefault();
  if (state.paused) return;
  try { canvas.focus({ preventScroll: true }); } catch (err) { /* noop */ }
  const code = e.button === 0 ? 'Mouse0' : e.button === 2 ? 'Mouse2' : null;
  if (!code || keysDown.has(code)) return;
  keysDown.add(code);
  press(code === 'Mouse0' ? 0 : state.lanes - 1);
}

function onWindowMouseUp(e) {
  const code = e.button === 0 ? 'Mouse0' : e.button === 2 ? 'Mouse2' : null;
  if (!code || !keysDown.has(code)) return;
  keysDown.delete(code);
  const lane = code === 'Mouse0' ? 0 : state.lanes - 1;
  if (isLaneHeld(lane)) return;
  release(lane);
}

// Lost focus: keys never send keyup, so end any held tile.
function onWindowBlur() {
  if (state.paused) return;
  keysDown.clear();
  for (let lane = 0; lane < state.lanes; lane++) {
    if (state.holding[lane]) release(lane);
  }
}

function buildLanePicker() {
  const wrap = $('laneOptions');
  wrap.innerHTML = '';
  for (let n = LANES_MIN; n <= LANES_MAX; n++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lane-opt';
    btn.dataset.lanes = String(n);
    btn.textContent = String(n);
    btn.setAttribute('aria-label', n + ' tiles');
    btn.addEventListener('click', () => setLanes(n));
    wrap.appendChild(btn);
  }
  updateLanePicker();
}

function updateLanePicker() {
  document.querySelectorAll('.lane-opt').forEach((btn) => {
    const on = Number(btn.dataset.lanes) === state.lanes;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function setLanes(n) {
  const lanes = Math.max(LANES_MIN, Math.min(LANES_MAX, n | 0));
  if (lanes === state.lanes) return;
  state.lanes = lanes;
  rebuildKeyMap();
  computeLayout();
  updateLanePicker();
  renderLegend();
}

function renderLegend() {
  const el = $('legend');
  if (!el) return;
  const lanes = state.lanes;
  el.innerHTML = '';
  el.classList.toggle('compact', lanes > 2);
  el.style.gridTemplateColumns = lanes === 2 ? '' : 'repeat(auto-fit, minmax(118px, 1fr))';

  for (let i = 0; i < lanes; i++) {
    const c = laneColor(i, lanes);
    const item = document.createElement('div');
    item.className = 'legend-item';
    item.style.borderColor = hexA(c, 0.42);
    item.style.boxShadow = `inset 0 0 22px ${hexA(c, 0.08)}`;

    const name = document.createElement('span');
    name.className = 'lane-name';
    name.style.color = c;
    name.textContent = lanes === 2 ? (i === 0 ? 'LEFT LANE' : 'RIGHT LANE') : 'LANE ' + (i + 1);

    const keys = document.createElement('span');
    keys.className = 'keys';
    for (const label of laneKeyLabels(i, lanes)) {
      const k = document.createElement('kbd');
      k.textContent = label;
      k.style.borderColor = hexA(c, 0.5);
      keys.appendChild(k);
    }
    if (lanes === 2) {
      const or = document.createElement('span');
      or.className = 'or';
      or.textContent = 'or';
      keys.appendChild(or);
      const mouse = document.createElement('span');
      mouse.className = 'mouse';
      mouse.textContent = i === 0 ? 'Left Click' : 'Right Click';
      keys.appendChild(mouse);
    } else if (i === 0 || i === lanes - 1) {
      const mouse = document.createElement('span');
      mouse.className = 'or';
      mouse.textContent = i === 0 ? 'L-Click' : 'R-Click';
      keys.appendChild(mouse);
    }

    item.appendChild(name);
    item.appendChild(keys);
    el.appendChild(item);
  }
}

function init() {
  resize();
  buildLanePicker();
  rebuildKeyMap();
  buildThemeGrid();
  loadTheme();
  applyTheme();
  updatePhotoUI();
  if (window.ResizeObserver) {
    new ResizeObserver(resize).observe($('stage'));
  }
  window.addEventListener('resize', resize);

  $('urlForm').addEventListener('submit', handleGenerate);
  $('demoBtn').addEventListener('click', handleDemo);
  $('uploadBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFile(file);
  });
  $('againBtn').addEventListener('click', playAgain);
  $('newSongBtn').addEventListener('click', quitToMenu);
  $('quitBtn').addEventListener('click', quitToMenu);
  $('pauseBtn').addEventListener('click', () => setPaused(true));
  $('resumeBtn').addEventListener('click', () => setPaused(false));
  $('pauseExitBtn').addEventListener('click', quitToMenu);

  // Themes menu: open from the start screen or the pause icon.
  $('themesBtn').addEventListener('click', openThemes);
  $('pauseThemesBtn').addEventListener('click', openThemes);
  $('themeCloseBtn').addEventListener('click', closeThemes);
  $('photoUploadBtn').addEventListener('click', () => $('photoInput').click());
  $('photoInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) handlePhotoFile(file);
  });
  $('photoClearBtn').addEventListener('click', clearPhoto);
  $('photoDim').addEventListener('input', (e) => {
    themeState.dim = Number(e.target.value) || 0;
    $('photoDimVal').textContent = themeState.dim + '%';
    saveTheme();
  });
  $('photoBlur').addEventListener('input', (e) => {
    themeState.blur = Number(e.target.value) || 0;
    $('photoBlurVal').textContent = themeState.blur + ' px';
    refreshPhotoCache();
    saveTheme();
  });

  $('speedSlider').addEventListener('input', (e) => {
    state.scrollSpeed = Number(e.target.value);
    $('speedVal').textContent = String(state.scrollSpeed);
  });
  $('offsetSlider').addEventListener('input', (e) => {
    state.offsetMs = Number(e.target.value);
    $('offsetVal').textContent = state.offsetMs + ' ms';
  });

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('mouseup', onWindowMouseUp);
  window.addEventListener('blur', onWindowBlur);

  canvas.addEventListener('mousedown', onCanvasMouseDown);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  // Also block the context menu when right-clicking on lane key caps / overlays' parent.
  $('stage').addEventListener('contextmenu', (e) => e.preventDefault());

  updateHUD();
  requestAnimationFrame(loop);
}

init();
