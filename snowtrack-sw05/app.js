// SnowTrack Ottawa, web version. Plain browser JavaScript; route logic lives in core.js
// (bundled from the same tested TypeScript as the native app).
import * as C from './core.js';
import GUIDES from './guides.js';
import BEAT from './beat.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const km = (m) => (m / 1000).toFixed(m < 10000 ? 2 : 1);
const dur = (ms) => {
  if (!isFinite(ms) || ms < 0) return '–';
  const m = Math.round(ms / 60000), h = Math.floor(m / 60);
  return h ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const PAPER_KM = BEAT.paperKm;
const TRUNK = BEAT.trunkMinLat == null ? [] : GUIDES.filter((g) => g.coords.some((c) => c[1] > BEAT.trunkMinLat)).flatMap((g) => g.coords);

// ---------------------------------------------------------------- storage (IndexedDB, on this phone only)
const idb = (() => {
  let p;
  const open = () =>
    (p ??= new Promise((res, rej) => {
      const r = indexedDB.open(BEAT.dbName, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req?.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    get: (k) => tx('readonly', (s) => s.get(k)).catch(() => undefined),
    set: (k, v) => tx('readwrite', (s) => s.put(v, k)).catch((e) => console.warn('save failed', e)),
  };
})();
try { navigator.storage?.persist?.(); } catch {}

// ---------------------------------------------------------------- state
const newShift = () => ({ id: uid(), status: 'idle', startedAt: null, activeMs: 0, resumedAt: null, completedAtStartM: 0, distanceM: 0, points: 0 });
const newStorm = () => ({ id: uid(), label: 'Snowfall ' + new Date().toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' }), startedAt: Date.now(), endedAt: null, completedM: 0, totalM: 0 });

const S = {
  settings: { ...C.DEFAULT_SETTINGS },
  route: null, prog: null, matcher: null, network: null, removed: [],
  shift: newShift(), storm: newStorm(), shifts: [], storms: [], undo: [], track: [],
  lastFix: null, matchStatus: '', nearest: null, notice: null, netStatus: 'none',
  showDone: true, following: true, editMode: false, drawing: false, draft: [], highlight: [],
  compass: null, wake: null, lastFixAt: 0, trackBuf: [], trackChunk: 0, online: navigator.onLine,
};

let saveT = null;
const bootAt = Date.now();
let lastSavedAt = 0;
// Throttle, not debounce: at most one save every 2 s, and always within 2 s of a change, even while
// GPS fixes keep arriving every second. (The old debounce kept being postponed and never saved.)
const saveSoon = () => { if (!saveT) saveT = setTimeout(saveNow, 2000); };
function saveNow() {
  clearTimeout(saveT); saveT = null;
  if (S.shift.status === 'active' && S.shift.resumedAt) { // bank worked time so a closed page never loses or inflates it
    const now = Date.now(); S.shift.activeMs += now - S.shift.resumedAt; S.shift.resumedAt = now;
  }
  idb.set('progress', { routeBuiltAt: S.route.builtAt, bins: C.serializeProgress(S.prog), savedAt: Date.now() });
  idb.set('undo', S.undo.slice(-300));
  idb.set('shift', S.shift);
  // The GPS track is appended in small chunks instead of rewriting the whole (growing) track every time.
  if (S.trackBuf.length) {
    idb.set(`trk-${S.shift.id}-${S.trackChunk++}`, S.trackBuf);
    idb.set('trackChunks', { shiftId: S.shift.id, n: S.trackChunk });
    S.trackBuf = [];
  }
  lastSavedAt = Date.now();
}
async function loadTrack(shiftId) {
  const meta = await idb.get('trackChunks');
  if (!meta || meta.shiftId !== shiftId) return { pts: [], n: 0 };
  const parts = await Promise.all(Array.from({ length: meta.n }, (_, i) => idb.get(`trk-${shiftId}-${i}`)));
  return { pts: parts.flatMap((x) => x ?? []), n: meta.n };
}
const saveSettings = () => idb.set('settings', S.settings);

function setRoute(r) {
  S.route = r;
  S.matcher = new C.Matcher(r);
  idb.set('route', r);
}

// ---------------------------------------------------------------- map
const STYLE_LIGHT = 'https://tiles.openfreemap.org/styles/liberty';
const STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark';
const STYLE_SAT = {
  version: 8,
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sources: { sat: { type: 'raster', tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' } },
  layers: [{ id: 'sat', type: 'raster', source: 'sat' }],
};
const isDark = () => S.settings.theme === 'dark' || (S.settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
const styleFor = () => (S.settings.mapType === 'satellite' ? STYLE_SAT : isDark() ? STYLE_DARK : STYLE_LIGHT);
const FC = (features) => ({ type: 'FeatureCollection', features });
const line = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });
const pt = (c, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: c } });

function bounds(segs) {
  let w = 180, s = 90, e = -180, n = -90;
  for (const g of segs) for (const [x, y] of g.coords) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
  return [[w, s], [e, n]];
}
const PAD = { top: 190, bottom: 240, left: 40, right: 80 };

let map;
function initMap() {
  map = new maplibregl.Map({
    container: 'map',
    style: styleFor(),
    bounds: bounds(S.route.segments),
    fitBoundsOptions: { padding: PAD },
    attributionControl: { compact: true },
    touchPitch: false,
    pitchWithRotate: false,
    maxPitch: 0,
  });
  map.on('style.load', addLayers);
  map.on('dragstart', () => { S.following = false; renderButtons(); });
  map.on('zoomstart', (e) => { if (e.originalEvent) userZoomed = true; });
  map.on('rotatestart', (e) => { if (e.originalEvent && !S.settings.headingUp) { S.following = false; renderButtons(); } });
  const el = map.getCanvasContainer();
  el.addEventListener('touchstart', () => { userTouching = true; clearTimeout(touchEndT); }, { passive: true });
  el.addEventListener('touchend', () => { clearTimeout(touchEndT); touchEndT = setTimeout(() => { userTouching = false; }, 1200); }, { passive: true });
  applyRotateMode();
  map.on('click', onMapClick);
  map.on('styleimagemissing', () => {});
}

function arrowImage() {
  // a pointer sitting just outside the blue dot, centred on the dot so it rotates around it
  const c = document.createElement('canvas'); c.width = c.height = 96;
  const x = c.getContext('2d');
  x.beginPath(); x.moveTo(48, 4); x.lineTo(62, 26); x.lineTo(48, 21); x.lineTo(34, 26); x.closePath();
  x.fillStyle = '#1A73E8'; x.fill(); x.lineWidth = 4; x.strokeStyle = '#fff'; x.lineJoin = 'round'; x.stroke();
  return x.getImageData(0, 0, 96, 96);
}

function addLayers() {
  if (map.getLayer('todo-line')) { renderRoute(); renderMe(); renderExtras(); return; }
  const dark = isDark() || S.settings.mapType === 'satellite';
  const casing = dark ? '#000' : '#fff';
  const w = ['interpolate', ['linear'], ['zoom'], 12, 3, 15, 7, 18, 13];
  const cw = ['interpolate', ['linear'], ['zoom'], 12, 5, 15, 11, 18, 19];
  const round = { 'line-cap': 'round', 'line-join': 'round' };
  if (!map.hasImage('arrow')) map.addImage('arrow', arrowImage(), { pixelRatio: 2 });
  for (const id of ['net', 'todo', 'done', 'hi', 'nearest', 'draft', 'me']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: FC([]) });
  map.addLayer({ id: 'net-line', type: 'line', source: 'net', layout: round, paint: { 'line-color': '#7A8699', 'line-width': 5, 'line-opacity': 0.6 } });
  map.addLayer({ id: 'hi-line', type: 'line', source: 'hi', layout: round, paint: { 'line-color': '#FFD60A', 'line-width': 18, 'line-opacity': 0.5, 'line-blur': 2 } });
  map.addLayer({ id: 'todo-casing', type: 'line', source: 'todo', layout: round, paint: { 'line-color': casing, 'line-width': cw, 'line-opacity': 0.9 } });
  map.addLayer({ id: 'todo-line', type: 'line', source: 'todo', layout: round, paint: { 'line-color': '#E5202E', 'line-width': w } });
  map.addLayer({ id: 'todo-confirm', type: 'line', source: 'todo', filter: ['==', ['get', 'confirm'], 1], paint: { 'line-color': '#FF9F1A', 'line-width': 3, 'line-dasharray': [1.2, 1.6] } });
  map.addLayer({ id: 'done-casing', type: 'line', source: 'done', layout: round, paint: { 'line-color': casing, 'line-width': cw, 'line-opacity': 0.9 } });
  map.addLayer({ id: 'done-line', type: 'line', source: 'done', layout: round, paint: { 'line-color': '#17B26A', 'line-width': w } });
  map.addLayer({ id: 'nearest-halo', type: 'circle', source: 'nearest', paint: { 'circle-radius': 17, 'circle-color': '#FFD60A', 'circle-opacity': 0.35 } });
  map.addLayer({ id: 'nearest-dot', type: 'circle', source: 'nearest', paint: { 'circle-radius': 7, 'circle-color': '#FFD60A', 'circle-stroke-color': '#000', 'circle-stroke-width': 2 } });
  map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': '#B42BFF', 'line-width': 6 } });
  map.addLayer({ id: 'draft-pt', type: 'circle', source: 'draft', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 7, 'circle-color': '#fff', 'circle-stroke-color': '#B42BFF', 'circle-stroke-width': 3 } });
  // live location: accuracy halo, blue dot, direction arrow
  map.addLayer({ id: 'me-acc', type: 'circle', source: 'me', paint: { 'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 0, 0, 22, ['get', 'acc22']], 'circle-color': '#1A73E8', 'circle-opacity': 0.13, 'circle-stroke-color': '#1A73E8', 'circle-stroke-opacity': 0.3, 'circle-stroke-width': 1 } });
  map.addLayer({ id: 'me-dot', type: 'circle', source: 'me', paint: { 'circle-radius': 9, 'circle-color': '#1A73E8', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
  map.addLayer({ id: 'me-arrow', type: 'symbol', source: 'me', filter: ['has', 'heading'], layout: { 'icon-image': 'arrow', 'icon-size': 1, 'icon-rotate': ['get', 'heading'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
  renderRoute(); renderMe(); renderExtras();
}

let routeQueued = false;
function renderRoute() {
  if (!map?.getSource('todo')) return;
  const { done, todo } = C.splitByStatus(S.route, S.prog);
  map.getSource('todo').setData(FC(todo.map((x) => line(x.coords, { segId: x.seg.id, confirm: x.seg.confidence === 'confirm' ? 1 : 0 }))));
  map.getSource('done').setData(FC(S.showDone ? done.map((x) => line(x.coords, { segId: x.seg.id })) : []));
  renderDash();
}
function queueRoute() {
  if (routeQueued) return;
  routeQueued = true;
  setTimeout(() => { routeQueued = false; renderRoute(); }, 700);
}
function renderExtras() {
  if (!map?.getSource('hi')) return;
  const hiIds = S.highlight.length ? S.highlight : S.shift.status !== 'idle' && S.nearest ? [S.nearest.segId] : [];
  const segs = [...S.route.segments, ...(S.network?.edges ?? [])];
  map.getSource('hi').setData(FC(segs.filter((s) => hiIds.includes(s.id)).map((s) => line(s.coords))));
  map.getSource('nearest').setData(FC(S.shift.status !== 'idle' && S.nearest ? [pt(S.nearest.point)] : []));
  map.getSource('net').setData(FC(S.editMode && !S.drawing && S.network ? S.network.edges.map((e) => line(e.coords, { edgeId: e.id })) : []));
  map.getSource('draft').setData(FC([...(S.draft.length > 1 ? [line(S.draft)] : []), ...S.draft.map((c) => pt(c))]));
}
function currentHeading() {
  const f = S.lastFix;
  if (f && f.speed != null && f.speed > 1.2 && f.heading != null && !isNaN(f.heading) && f.heading >= 0) return f.heading;
  if (S.matcher?.lastDirection != null && gpsAge() < 10000 && f?.speed > 0.3) return S.matcher.lastDirection;
  return S.compass;
}
function renderMe() {
  if (!map?.loaded?.() && !map?.getSource?.('me')) return;
  if (!map?.getSource('me') || !S.lastFix) return;
  const f = S.lastFix;
  const mPerPx22 = (156543.03392 * Math.cos((f.lat * Math.PI) / 180)) / 2 ** 22;
  const props = { acc22: f.accuracy / mPerPx22 };
  const h = currentHeading();
  if (h != null) props.heading = h;
  map.getSource('me').setData(FC([pt([f.lon, f.lat], props)]));
}

// ---------------------------------------------------------------- dashboard & controls
function totals() { return C.totals(S.route, S.prog); }
function activeMs() { return S.shift.activeMs + (S.shift.status === 'active' && S.shift.resumedAt ? Date.now() - S.shift.resumedAt : 0); }
function renderDash() {
  const t = totals();
  const pct = t.totalM ? (t.doneM / t.totalM) * 100 : 0;
  $('pct').textContent = pct.toFixed(pct < 10 ? 1 : 0) + '%';
  $('fill').style.width = Math.min(100, pct) + '%';
  $('km').innerHTML = `<b style="color:var(--green)">${km(t.doneM)}</b> of ${km(t.totalM)} km · <b style="color:var(--red)">${km(t.remainingM)}</b> left`;
  const st = S.shift.status;
  $('state').textContent = st === 'active' ? '● TRACKING' : st === 'paused' ? 'Ⅱ PAUSED' : 'NOT ON SHIFT';
  $('state').style.color = st === 'active' ? 'var(--green)' : 'var(--sub)';
  const a = activeMs();
  $('tWork').textContent = dur(a);
  const shiftDone = Math.max(0, t.doneM - S.shift.completedAtStartM);
  const pace = a > 600000 && shiftDone > 300 ? shiftDone / 1000 / (a / 3600000) : S.settings.paceKmh;
  $('tEta').textContent = dur((t.remainingM / 1000 / Math.max(0.5, pace)) * 3600000);
  const f = S.lastFix;
  $('tSpd').textContent = f?.speed != null && f.speed >= 0 ? (f.speed * 3.6).toFixed(1) + ' km/h' : '–';
  const acc = f ? Math.round(f.accuracy) : null;
  $('tAcc').textContent = acc == null ? '–' : '±' + acc + ' m';
  $('tAcc').style.color = acc == null ? '' : acc <= 10 ? 'var(--green)' : acc <= S.settings.maxAccuracyM ? '#F5A524' : 'var(--red)';
}

function renderButtons() {
  const st = S.shift.status, m = $('bMain');
  m.textContent = st === 'idle' ? '▶ Start Shift' : st === 'active' ? 'Ⅱ Pause Tracking' : '▶ Resume Tracking';
  m.className = 'f2 ' + (st === 'active' ? 'warn' : 'go');
  $('bFinish').disabled = st === 'idle';
  $('bFinish').className = 'f1' + (st === 'idle' ? '' : ' stop');
  $('bUndo').disabled = !S.undo.length;
  $('bRemain').textContent = S.showDone ? 'Remaining only' : 'Show all';
  $('bRemain').className = 'sm f15' + (S.showDone ? '' : ' pri');
  const flagged = S.route.segments.filter((s) => s.confidence === 'confirm').length;
  $('bMenu').textContent = '☰ Menu';
  $('bCentre').classList.toggle('on', S.following);
  $('bHead').textContent = S.settings.headingUp ? '➤' : 'N';
  $('bHead').classList.toggle('on', S.settings.headingUp);
  document.documentElement.classList.toggle('dark', isDark());
}

function renderBanners() {
  const b = [];
  if (S.netStatus === 'loading') b.push(['Downloading OpenStreetMap streets to snap your route…', 'var(--blue)']);
  if (S.netStatus === 'failed' && !S.network) b.push(['Route shown from your paper-map trace. Tap here when you have signal to snap it to real streets.', 'var(--orange)', 'net']);
  if (S.notice) b.push([S.notice, 'var(--blue)', 'clear']);
  if (GPS.state === 'denied') b.push(['Location is blocked for this website. iPhone: Settings → Privacy & Security → Location Services → Safari Websites → "While Using" + Precise Location. In Safari: aA → Website Settings → Location → Allow. Then tap here.', 'var(--red)', 'gps']);
  else if (!S.lastFix && Date.now() - bootAt > 8000) b.push(['Not getting your location yet. Open this page in Safari (not inside another app) and allow Location. Tap here to retry.', 'var(--red)', 'gps']);
  else if (S.shift.status === 'active' && gpsAge() > 20000) b.push([`TRACKING STOPPED: no GPS for ${Math.round(gpsAge() / 1000)} s. Reconnecting automatically… Tap here to restart GPS now. Keep the screen on.`, 'var(--red)', 'gps']);
  if (!S.online) b.push(['No internet. Tracking and saving still work; the map shows what was already downloaded.', 'var(--orange)']);
  if (S.shift.status !== 'active' && movingOnRoute()) b.push([S.shift.status === 'paused' ? 'You are moving on your route but tracking is PAUSED. Tap here to resume.' : 'You are moving on your route but no shift is running, so nothing turns green. Tap here to start your shift.', 'var(--orange)', 'start']);
  if (S.shift.status !== 'idle' && S.nearest && S.nearest.distanceM > 25) b.push([`Nearest unfinished: ${S.nearest.name.replace(' (part)', '')} · ${Math.round(S.nearest.distanceM)} m`, '#B88A00', 'nearest']);
  if (S.shift.status === 'active' && S.matchStatus === 'ambiguous') b.push(['Two route lines are close together here. Keep moving to confirm which one you are on.', 'var(--orange)']);
  const html = b.map(([t, c, a]) => `<div class="banner" style="border-left-color:${c}" ${a ? `data-b="${a}"` : ''}>${esc(t)}</div>`).join('');
  if (html !== lastBannerHtml) { $('banners').innerHTML = html; lastBannerHtml = html; }
}
let lastBannerHtml = '';
$('banners').addEventListener('click', (e) => {
  const a = e.target.closest('[data-b]')?.dataset.b;
  if (a === 'clear') { S.notice = null; renderBanners(); }
  if (a === 'net') downloadStreetData();
  if (a === 'gps') restartGPS('banner');
  if (a === 'start') $('bMain').click();
  if (a === 'nearest' && S.nearest) { S.following = false; renderButtons(); map.flyTo({ center: S.nearest.point, zoom: 17 }); }
});
let noticeT = null;
const notify = (t) => { S.notice = t; renderBanners(); clearTimeout(noticeT); noticeT = setTimeout(() => { if (S.notice === t) { S.notice = null; renderBanners(); } }, 15000); };

// ---------------------------------------------------------------- GPS
// iPhone Safari stops (and sometimes never resumes) a position watch after the page is hidden, the
// screen locks, or a timeout. So: one watch at a time, restarted when the page becomes visible again,
// on errors, and by a watchdog when updates stop; stale or out-of-order readings are rejected.
const GPS = { id: null, state: 'starting', startedAt: 0, restarts: 0, received: 0, used: 0, stale: 0, errors: 0, lastErr: '', lastRestartAt: 0, lastReason: '' };
const gpsAge = () => (S.lastFixAt ? Date.now() - S.lastFixAt : Infinity);
function startGPS() {
  if (!('geolocation' in navigator)) { GPS.state = 'unsupported'; notify('This browser has no GPS access.'); return; }
  if (GPS.id != null) navigator.geolocation.clearWatch(GPS.id);
  GPS.startedAt = Date.now();
  GPS.id = navigator.geolocation.watchPosition(onPos, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
}
function restartGPS(reason) {
  GPS.restarts++; GPS.lastRestartAt = Date.now(); GPS.lastReason = reason;
  startGPS();
  renderDiag();
}
function onGpsError(err) {
  GPS.errors++; GPS.lastErr = err.message || String(err.code);
  if (err.code === 1) { GPS.state = 'denied'; renderBanners(); renderDiag(); return; }
  // timeout / position unavailable: try again shortly (once), don't let the watch die silently
  if (Date.now() - GPS.lastRestartAt > 4000) setTimeout(() => restartGPS(err.code === 3 ? 'timeout' : 'unavailable'), 1500);
}
function gpsQuality() {
  if (GPS.state === 'denied') return 'denied';
  const age = gpsAge();
  if (age > 15000) return 'lost';
  if (age > 5000 || (S.lastFix && S.lastFix.accuracy > Math.min(25, S.settings.maxAccuracyM))) return 'weak';
  return 'good';
}
// Watchdog: every 2 s while the page is visible.
let lastQuality = 'good';
setInterval(() => {
  if (!S.booted || document.visibilityState !== 'visible') return;
  const age = gpsAge();
  if (age > 12000 && Date.now() - GPS.lastRestartAt > 12000 && Date.now() - GPS.startedAt > 10000) restartGPS('no updates for ' + Math.round(age / 1000) + ' s');
  const q = gpsQuality();
  if (S.shift.status === 'active' && q === 'lost' && lastQuality !== 'lost') alarm();
  lastQuality = q;
  renderDiag();
}, 2000);

// Audible warning when tracking stops during a shift (iPhone has no vibration API for websites).
let audio = null;
function unlockAudio() { try { audio ??= new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch {} }
function alarm() {
  try {
    if (!audio) return;
    const t0 = audio.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.0001, t0 + i * 0.35); g.gain.exponentialRampToValueAtTime(0.4, t0 + i * 0.35 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.35 + 0.25);
      o.start(t0 + i * 0.35); o.stop(t0 + i * 0.35 + 0.3);
    }
  } catch {}
}

// Recent raw positions (any shift state) for the "moving on your route but not tracking" hint.
const recent = [];
function movingOnRoute() {
  if (recent.length < 2 || gpsAge() > 10000) return false;
  const a = recent[0], b = recent[recent.length - 1];
  if (b.t - a.t < 15000) return false;
  const moved = C.dist([a.lon, a.lat], [b.lon, b.lat]);
  const near = S.matcher.distanceToRoute([b.lon, b.lat], 20);
  return moved > 25 && near != null;
}

let lastCam = null;
let userTouching = false, touchEndT = null, userZoomed = false;
function onPos(p) {
  if (!S.booted) return; // route not loaded yet
  GPS.received++;
  const c = p.coords;
  const now = Date.now();
  const ts = p.timestamp || now;
  // Reject cached/old readings (iOS hands out an old position when a watch restarts).
  if (now - ts > 10000) { GPS.stale++; return; }
  if (S.lastFix && ts <= S.lastFix.timestamp) { GPS.stale++; return; }
  const f = { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy ?? 999, speed: c.speed, heading: c.heading, timestamp: ts };
  GPS.state = 'ok'; GPS.used++;
  S.lastFix = f; S.lastFixAt = now;
  recent.push({ lat: f.lat, lon: f.lon, t: now });
  while (recent.length && now - recent[0].t > 60000) recent.shift();
  renderMe();
  followCamera(f);
  if (S.shift.status === 'active') {
    const prev = S.track[S.track.length - 1];
    if (f.accuracy <= 50) {
      if (prev) {
        const d = C.dist([prev.lon, prev.lat], [f.lon, f.lat]);
        if (d < 200 && f.timestamp - prev.timestamp < 120000) S.shift.distanceM += d;
      }
      S.track.push(f); S.trackBuf.push(f);
    }
    S.shift.points++;
    const res = S.matcher.process(f, S.settings, S.prog);
    S.matchStatus = res.status; S.matchAt = now;
    if (res.groups?.length) {
      recordUndo(res.groups, false, now);
      queueRoute(); renderButtons();
    }
    saveSoon();
  }
  updateNearest();
  renderDash(); renderBanners(); renderDiag();
}

/** One undo step = one continuous pass (possibly across several route pieces) or one manual change. */
function recordUndo(groups, manual, at) {
  const last = S.undo[S.undo.length - 1];
  // one undo step = up to 60 s of continuous tracking (so Undo never wipes a long stretch)
  if (!manual && last && last.batch && !last.manual && at - last.at < 20000 && at - (last.start ?? last.at) < 60000) {
    for (const g of groups) {
      const same = last.batch.find((x) => x.segId === g.segId);
      if (same) same.bins.push(...g.bins); else last.batch.push(g);
    }
    last.at = at;
  } else S.undo.push({ batch: groups, manual, at, start: at });
  if (S.undo.length > 400) S.undo.splice(0, S.undo.length - 400);
}

function followCamera(f) {
  if (!S.following || !map?.easeTo || userTouching || document.visibilityState !== 'visible') return;
  const h = S.settings.headingUp ? currentHeading() : 0;
  const bearing = h == null ? map.getBearing() : h;
  // skip tiny moves to save battery and keep the map steady
  if (lastCam && !(!userZoomed && map.getZoom() < 15.5) && C.dist(lastCam.c, [f.lon, f.lat]) < 1.5 && Math.abs(((bearing - lastCam.b + 540) % 360) - 180) < 8) return;
  const zoomIn = !userZoomed && map.getZoom() < 15.5; // bring the map in close unless you zoomed out yourself
  lastCam = { c: [f.lon, f.lat], b: bearing };
  map.easeTo({ center: [f.lon, f.lat], bearing, duration: zoomIn ? 800 : 900, easing: (t) => t, ...(zoomIn ? { zoom: 16.5 } : {}) });
}

let nearestAt = 0;
function updateNearest(force) {
  if (!S.lastFix || (!force && Date.now() - nearestAt < 5000)) return;
  nearestAt = Date.now();
  S.nearest = S.matcher.nearestUnfinished([S.lastFix.lon, S.lastFix.lat], S.prog);
  renderExtras();
}

function onOrient(e) {
  const h = e.webkitCompassHeading ?? (e.absolute && e.alpha != null ? 360 - e.alpha : null);
  if (h == null) return;
  S.compass = h;
  if (!orientT) orientT = setTimeout(() => { orientT = null; renderMe(); }, 250);
}
let orientT = null;
async function enableCompass() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return;
    }
    addEventListener('deviceorientation', onOrient, true);
  } catch {}
}

async function keepAwake(on) {
  try {
    if (on && S.settings.keepAwake && 'wakeLock' in navigator) { if (!S.wake) S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener?.('release', () => { S.wake = null; }); }
    if (!on && S.wake) { await S.wake.release(); S.wake = null; }
  } catch {}
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    restartGPS('page visible again');
    if (S.shift.status === 'active') {
      keepAwake(true);
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      if (away > 20000) notify(`Tracking was off for ${Math.round(away / 1000)} s while the screen was locked or another app was open (iPhone stops GPS for websites then). Anything you cleared during that time may still be red: tap it to correct. Tip: Auto-Lock → Never.`);
    }
  } else { hiddenAt = Date.now(); saveNow(); }
});
addEventListener('pagehide', saveNow);
addEventListener('pageshow', (e) => { if (e.persisted) restartGPS('page restored'); });
addEventListener('online', () => { S.online = true; renderBanners(); });
addEventListener('offline', () => { S.online = false; renderBanners(); });

// ---------------------------------------------------------------- GPS status indicator
const MATCH_TXT = {
  matched: 'On route ✓', 'no-direction': 'On route, waiting for movement', 'off-route': 'Off route', ambiguous: 'Two lines close: keep moving',
  'ignored-accuracy': 'GPS too inaccurate, skipped', 'ignored-jump': 'GPS jump ignored', 'ignored-duplicate': 'Duplicate reading',
};
function trackingText() {
  if (S.shift.status === 'idle') return 'Not tracking (no shift)';
  if (S.shift.status === 'paused') return 'Tracking paused';
  if (gpsQuality() === 'lost' || gpsQuality() === 'denied') return 'NOT TRACKING';
  return MATCH_TXT[S.matchStatus] ?? 'Tracking';
}
function renderDiag() {
  const el = $('diag');
  if (!el) return;
  const q = gpsQuality();
  const age = gpsAge();
  const ageTxt = age === Infinity ? 'no fix yet' : age < 1500 ? 'now' : Math.round(age / 1000) + ' s ago';
  const label = { good: 'GPS good', weak: 'GPS weak', lost: 'GPS lost', denied: 'GPS blocked' }[q];
  el.className = 'diag ' + q;
  const acc = S.lastFix ? '±' + Math.round(S.lastFix.accuracy) + ' m' : '';
  $('dTxt').textContent = [label, acc, ageTxt, trackingText()].filter(Boolean).join(' · ');
  if (sheetName === 'diag') drawSheet();
}
$('diag').addEventListener('click', (e) => { e.stopPropagation(); openSheet('diag'); });

// ---------------------------------------------------------------- shift controls
function startShift() {
  enableCompass(); unlockAudio();
  S.matcher.reset(); S.track = []; S.trackBuf = []; S.trackChunk = 0;
  S.shift = { ...newShift(), status: 'active', startedAt: Date.now(), resumedAt: Date.now(), completedAtStartM: totals().doneM };
  keepAwake(true); saveNow(); renderButtons(); renderDash();
  notify('Shift started. Keep SnowTrack open with the screen on: iPhone stops GPS for websites when the screen locks.');
  renderDash(); renderDiag(); renderBanners();
}
function pauseShift() {
  S.shift.status = 'paused';
  S.shift.activeMs += S.shift.resumedAt ? Date.now() - S.shift.resumedAt : 0;
  S.shift.resumedAt = null;
  keepAwake(false); saveNow(); renderButtons(); renderDash(); renderExtras();
  renderDash(); renderDiag(); renderBanners();
}
function resumeShift() {
  enableCompass(); unlockAudio(); S.matcher.reset();
  S.shift.status = 'active'; S.shift.resumedAt = Date.now();
  keepAwake(true); saveNow(); renderButtons();
  renderDash(); renderDiag(); renderBanners();
}
function finishShift() {
  if (!confirm('Finish shift?\n\nYour completed routes and GPS track are saved to History.')) return;
  const end = Date.now(), s = S.shift, t = totals();
  const rec = { id: s.id, stormId: S.storm.id, startedAt: s.startedAt ?? end, endedAt: end, activeMs: s.activeMs + (s.resumedAt ? end - s.resumedAt : 0), completedM: Math.max(0, t.doneM - s.completedAtStartM), routeCompletedM: t.doneM, totalM: t.totalM, distanceM: s.distanceM, trackFile: 'track-' + s.id };
  idb.set(rec.trackFile, S.track);
  S.shifts.unshift(rec); idb.set('shifts', S.shifts);
  S.track = []; S.trackBuf = []; S.trackChunk = 0; S.shift = newShift();
  keepAwake(false); saveNow(); renderButtons(); renderDash(); renderExtras();
  notify(`Shift saved: ${km(rec.completedM)} km completed in ${dur(rec.activeMs)}.`);
}
function newSnowfall() {
  if (!confirm('Start a new snowfall?\n\nCurrent progress is saved to History and every route turns red again.')) return;
  const t = totals();
  const done = { ...S.storm, endedAt: Date.now(), completedM: t.doneM, totalM: t.totalM, progressFile: 'storm-' + S.storm.id };
  idb.set(done.progressFile, { route: S.route, bins: C.serializeProgress(S.prog) });
  S.storms.unshift(done); idb.set('storms', S.storms);
  S.storm = newStorm(); idb.set('storm', S.storm);
  S.prog = C.emptyProgress(S.route); S.undo = []; S.matcher.reset();
  saveNow(); renderRoute(); renderButtons(); closeSheet();
  notify('New snowfall started. All routes are red again; the last snowfall is in History.');
}
function resetRoute() {
  if (!confirm('Reset route?\n\nAll completed sections for this snowfall turn red again. This cannot be undone.')) return;
  S.prog = C.emptyProgress(S.route); S.undo = []; S.matcher.reset();
  saveNow(); renderRoute(); renderButtons(); closeSheet();
}
function undoLast() {
  const g = S.undo.pop();
  if (!g) return;
  for (const grp of g.batch ?? [g]) C.revertGroup(S.prog, grp);
  S.matcher.reset();
  saveNow(); renderRoute(); renderButtons(); updateNearest(true);
}

// ---------------------------------------------------------------- street data (OpenStreetMap)
async function downloadStreetData(silent) {
  S.netStatus = 'loading'; renderBanners();
  const body = 'data=' + encodeURIComponent(C.buildQuery(TRUNK, BEAT.bbox ?? undefined));
  let net = null;
  for (const url of C.OVERPASS_ENDPOINTS) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const n = C.parseNetwork(await r.json(), url);
      if (n.edges.length < 50) throw new Error('too little data');
      net = n; break;
    } catch (e) { console.warn(url, e); }
  }
  if (!net) { S.netStatus = 'failed'; renderBanners(); if (!silent) notify('Could not download street data. Check your connection and try again.'); return; }
  S.network = net; idb.set('network', net);
  const old = S.route, oldP = S.prog;
  const manual = old.segments.filter((s) => s.kind === 'drawn' || s.confidence === 'manual' || (s.side && s.side !== 'unknown'));
  const keepBases = new Set(manual.map((s) => s.baseId).filter(Boolean));
  const fresh = C.resolveRoute(GUIDES, net);
  fresh.segments = fresh.segments.filter((s) => !S.removed.includes(s.edgeId ?? s.id) && !keepBases.has(s.id));
  for (const m of manual) if (!fresh.segments.some((s) => s.id === m.id)) fresh.segments.push(m);
  S.prog = C.remapProgress(old, oldP, fresh);
  setRoute(fresh);
  S.netStatus = 'ready';
  saveNow(); renderRoute(); renderExtras(); renderDash(); renderButtons(); renderBanners();
  if (!silent) notify('Street data updated from OpenStreetMap. Your progress was kept.');
}

// ---------------------------------------------------------------- route editing & manual marks
function commitRoute(next) {
  for (const s of next.segments) if (!S.prog.has(s.id)) S.prog.set(s.id, new Uint8Array(C.binsFor(s.lengthM)));
  for (const k of [...S.prog.keys()]) if (!next.segments.some((s) => s.id === k)) S.prog.delete(k);
  next.builtAt = S.route.builtAt;
  setRoute({ ...next });
  saveNow(); renderRoute(); renderButtons();
}
function removeSeg(id) {
  const seg = S.route.segments.find((s) => s.id === id);
  if (!seg) return;
  S.removed.push(seg.edgeId ?? seg.id); idb.set('removed', S.removed);
  commitRoute({ ...S.route, segments: S.route.segments.filter((s) => s.id !== id) });
}
const streetName = (n) => n.replace(/ – (north|south|east|west) side$/, '').replace(' (part)', '');
/** Track one side, both sides (independently), or the centre line, for a section or the whole street. */
function setSide(segId, side, wholeStreet) {
  const seg = S.route.segments.find((x) => x.id === segId);
  if (!seg) return segId;
  const bidOf = (x) => x.baseId ?? x.id;
  const targets = new Set(S.route.segments.filter((x) => (wholeStreet ? streetName(x.name) === streetName(seg.name) : bidOf(x) === bidOf(seg))).map(bidOf));
  const out = [], seen = new Set();
  let firstNew = segId;
  for (const x of S.route.segments) {
    const bid = bidOf(x);
    if (!targets.has(bid)) { out.push(x); continue; }
    if (seen.has(bid)) continue;
    seen.add(bid);
    const olds = S.route.segments.filter((o) => bidOf(o) === bid);
    const fresh = C.sideSegments(x, side, S.network);
    for (const f of fresh) {
      // carry progress over: same line if it already existed, otherwise any old line of this section (OR-ed)
      const srcs = olds.some((o) => o.id === f.id) ? olds.filter((o) => o.id === f.id) : olds;
      const nb = new Uint8Array(C.binsFor(f.lengthM));
      for (const src of srcs) {
        const sb = S.prog.get(src.id);
        if (!sb) continue;
        for (let i = 0; i < nb.length; i++) nb[i] |= sb[Math.min(sb.length - 1, Math.floor((i * sb.length) / nb.length))];
      }
      S.prog.set(f.id, nb);
      if (bid === bidOf(seg) && firstNew === segId) firstNew = f.id;
    }
    out.push(...fresh);
  }
  const ids = new Set(out.map((x) => x.id));
  S.undo = S.undo.filter((u) => (u.batch ?? [u]).every((g) => ids.has(g.segId)));
  commitRoute({ ...S.route, segments: out });
  updateNearest(true);
  return firstNew;
}
function updateSeg(id, patch) { commitRoute({ ...S.route, segments: S.route.segments.map((s) => (s.id === id ? { ...s, ...patch } : s)) }); }
function addEdge(edge) {
  S.removed = S.removed.filter((x) => x !== edge.id); idb.set('removed', S.removed);
  commitRoute({ ...S.route, segments: [...S.route.segments, { id: `${edge.id}#m${uid()}`, name: edge.name, kind: 'osm', edgeId: edge.id, highway: edge.highway, coords: edge.coords, lengthM: C.lineLength(edge.coords), confidence: 'manual', side: 'unknown' }] });
}
function markSeg(id, value, at) {
  const seg = S.route.segments.find((s) => s.id === id);
  if (!seg) return;
  let g;
  if (at) { const s = S.matcher.locateOn(id, at) ?? 0; g = C.manualMark(S.prog, seg, value, s - 25, s + 25); }
  else g = C.manualMark(S.prog, seg, value);
  if (g) recordUndo([g], true, Date.now());
  saveNow(); renderRoute(); renderButtons(); updateNearest(true);
}

// ---------------------------------------------------------------- map taps
function onMapClick(e) {
  const at = [e.lngLat.lng, e.lngLat.lat];
  if (S.drawing) { S.draft.push(at); renderExtras(); renderEdit(); return; }
  const box = [[e.point.x - 14, e.point.y - 14], [e.point.x + 14, e.point.y + 14]];
  const layers = ['done-line', 'todo-line', ...(S.editMode ? ['net-line'] : [])].filter((l) => map.getLayer(l));
  const f = map.queryRenderedFeatures(box, { layers });
  const seg = f.find((x) => x.properties.segId);
  if (seg) return openSegment(seg.properties.segId, at);
  const ed = f.find((x) => x.properties.edgeId);
  if (ed && S.editMode) {
    const edge = S.network.edges.find((x) => x.id === ed.properties.edgeId);
    if (edge && confirm(`Add to your route?\n\n${edge.name}`)) addEdge(edge);
  }
}

function fitSegs(segs) {
  if (!segs.length) return;
  S.following = false; renderButtons();
  map.fitBounds(bounds(segs), { padding: PAD, maxZoom: 18, duration: 700 });
}

// ---------------------------------------------------------------- sheets
let sheetName = null, sheetArg = null;
function openSheet(name, arg) { sheetName = name; sheetArg = arg; document.body.classList.add('open'); drawSheet(); }
function closeSheet() { sheetName = null; lastSheetHtml = ''; document.body.classList.remove('open'); }
let lastSheetHtml = '';
$('scrim').onclick = closeSheet;
const head = (t) => `<div class="grab"></div><div class="sh"><h2>${esc(t)}</h2><button class="x" data-a="close" aria-label="Close">✕</button></div>`;
const li = (label, val, act, extra = '') => `<div class="li ${extra}" data-a="${act}" role="button" tabindex="0"><b>${esc(label)}</b>${val ? `<span>${esc(val)}</span>` : ''}<span>›</span></div>`;
function segStatus(id) {
  const seg = S.route.segments.find((s) => s.id === id), bins = S.prog.get(id);
  if (!seg || !bins) return null;
  const n = bins.reduce((a, b) => a + b, 0);
  return { seg, frac: n / bins.length, doneM: (n / bins.length) * seg.lengthM };
}
function openSegment(id, at) { openSheet('seg', { id, at }); }

function drawSheet() {
  const el = $('sheet');
  const flagged = S.route.segments.filter((s) => s.confidence === 'confirm');
  const t = totals();
  let h = '';
  if (sheetName === 'menu') {
    h = head('SnowTrack · ' + BEAT.code) +
      li('Check flagged sections', flagged.length ? `${new Set(flagged.map((x) => streetName(x.name))).size} streets, ${km(flagged.reduce((a, x) => a + x.lengthM, 0))} km` : 'all done', 'review') +
      li('Find a street', '', 'search') +
      li('Edit route', 'add, remove, draw', 'edit') +
      li('Work history', `${S.shifts.length} shifts`, 'history') +
      li('Export', 'PDF · GPX · GeoJSON', 'export') +
      li('New snowfall', 'fresh route, keep history', 'snowfall') +
      li('Reset route', 'clear this snowfall', 'reset', 'danger') +
      li('Download offline map', 'whole beat', 'offline') +
      li(S.network ? 'Refresh street data' : 'Download street data', S.netStatus === 'loading' ? 'working…' : S.network ? new Date(S.network.fetchedAt).toLocaleDateString('en-CA') : 'not yet', 'net') +
      li('Settings', 'GPS tolerance, theme', 'settings') +
      `<p class="p">Beat ${esc(BEAT.code)} · ${km(t.totalM)} km assigned (paper map says ${PAPER_KM} km) · ${S.route.segments.length} sections · ${S.route.networkSource === 'photo-trace' ? 'traced from photo' : 'snapped to OpenStreetMap'}</p>` +
      `<p class="p">Tip: add this page to your Home Screen (Share → Add to Home Screen) so it opens full-screen like an app.</p>`;
  } else if (sheetName === 'seg') {
    const st = segStatus(sheetArg.id);
    if (!st) return closeSheet();
    let { seg, frac, doneM } = st;
    const col = frac >= 0.999 ? 'var(--green)' : frac > 0 ? 'var(--orange)' : 'var(--red)';
    const sides = ['unknown', 'north', 'south', 'east', 'west', 'both'];
    const paired = seg.baseId && S.route.segments.some((x) => x !== seg && x.baseId === seg.baseId);
    if (paired) seg = { ...seg, side: 'both' };
    h = head(seg.name) +
      `<div style="font-size:24px;font-weight:900;color:${col}">${frac >= 0.999 ? 'Completed' : frac > 0 ? Math.round(frac * 100) + '% done' : 'Not done'}</div>
       <p class="p">${km(doneM)} of ${km(seg.lengthM)} km · ${seg.kind === 'osm' ? 'snapped to OpenStreetMap' : seg.kind === 'drawn' ? 'drawn by you' : 'traced from paper map'}</p>` +
      (seg.confidence === 'confirm'
        ? `<div class="box"><b>Needs your confirmation</b><p class="p">${esc(seg.reason ?? 'Check this against your paper map.')}</p>
           <div class="row"><button class="sm go f1" data-a="confirmseg">Correct ✓</button><button class="sm stop f1" data-a="removeseg">Not on my route</button></div></div>` : '') +
      `<h3>Correct progress</h3>
       <div class="row"><button class="sm go f1" data-a="all1">All done</button><button class="sm stop f1" data-a="all0">All not done</button></div>
       <div class="row"><button class="sm f1" data-a="near1">Done near tap</button><button class="sm f1" data-a="near0">Undone near tap</button></div>
       <p class="p" style="font-size:13px">"Near tap" changes 25 m either side of where you tapped.</p>
       <h3>Sidewalk side to track</h3>
       <p class="p" style="font-size:13px">"Both" tracks each sidewalk separately (its own red/green line). "Centre" uses one line for the street. Applies to all of ${esc(streetName(seg.name))}.</p>
       <div class="chips">${sides.map((s) => `<button class="${seg.side === s ? 'on' : ''}" data-a="side" data-v="${s}">${s === 'unknown' ? 'Centre' : s === 'both' ? 'Both sides' : s}</button>`).join('')}</div>` +
      (S.editMode ? `<div class="row" style="margin-top:18px"><button class="stop f1" data-a="removeseg">Remove from my route</button></div>` : '');
  } else if (sheetName === 'search') {
    const q = (sheetArg?.q ?? '').toLowerCase().trim();
    const groups = new Map();
    for (const s of S.route.segments) { const k = s.name.replace(' (part)', ''); groups.set(k, [...(groups.get(k) ?? []), s]); }
    const rows = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).filter(([n]) => !q || n.toLowerCase().includes(q));
    const assigned = new Set(groups.keys());
    const others = q.length >= 2 && S.network ? [...new Set(S.network.edges.map((e) => e.name).filter((n) => !assigned.has(n) && n.toLowerCase().includes(q) && !/Sidewalk|Pathway|Unnamed|Service/.test(n)))].slice(0, 15) : [];
    h = head('Find a street') +
      `<input type="search" id="q" placeholder="Street name…" autocomplete="off" value="${esc(sheetArg?.q ?? '')}">` +
      rows.map(([n, segs]) => {
        const tot = segs.reduce((a, s) => a + s.lengthM, 0), dn = segs.reduce((a, s) => a + (segStatus(s.id)?.doneM ?? 0), 0);
        return li(n, `${Math.round((dn / Math.max(1, tot)) * 100)}% · ${km(tot)} km`, 'pick', '').replace('data-a="pick"', `data-a="pick" data-n="${esc(n)}"`);
      }).join('') +
      (others.length ? '<h3>Other streets (not on your route)</h3>' + others.map((n) => li(n, 'not assigned', 'pickother').replace('data-a="pickother"', `data-a="pickother" data-n="${esc(n)}"`)).join('') : '');
  } else if (sheetName === 'review') {
    h = head(`Check ${flagged.length} sections`) +
      `<p class="p">These red markings were hard to read on the photo of your paper map, or sit right next to another street or sidewalk. They show with an orange dashed line. Show one on the map, then confirm or remove it.</p>` +
      flagged.map((s) => `<div style="border-bottom:1px solid var(--line);padding:12px 0"><b style="font-size:17px">${esc(s.name)}</b><p class="p" style="font-size:13px">${km(s.lengthM)} km · ${esc(s.reason ?? '')}</p>
        <div class="row"><button class="sm f1" data-a="show" data-id="${esc(s.id)}">Show</button><button class="sm go f1" data-a="ok" data-id="${esc(s.id)}">Correct ✓</button><button class="sm stop f1" data-a="rm" data-id="${esc(s.id)}">Remove</button></div></div>`).join('') +
      (flagged.length ? '' : '<p class="p">Nothing left to check.</p>');
  } else if (sheetName === 'history') {
    const fmt = (ms) => new Date(ms).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    h = head('Work history') +
      `<h3>Current: ${esc(S.storm.label)}</h3><p class="p">${km(t.doneM)} of ${km(t.totalM)} km done · started ${fmt(S.storm.startedAt)}</p><h3>Shifts</h3>` +
      (S.shifts.length ? S.shifts.map((s) => li(`${fmt(s.startedAt)} → ${new Date(s.endedAt).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' })}`, `${km(s.completedM)} km · ${dur(s.activeMs)}`, 'trackgpx').replace('data-a="trackgpx"', `data-a="trackgpx" data-f="${esc(s.trackFile)}"`)).join('') + '<p class="p" style="font-size:13px">Tap a shift to export its GPS track (GPX).</p>' : '<p class="p">No finished shifts yet.</p>') +
      '<h3>Past snowfalls</h3>' +
      (S.storms.length ? S.storms.map((s) => `<div class="li"><b>${esc(s.label)}</b><span>${km(s.completedM)}/${km(s.totalM)} km</span></div>`).join('') : '<p class="p">None yet. Use "New snowfall" in the menu after a storm.</p>');
  } else if (sheetName === 'diag') {
    const f = S.lastFix, age = gpsAge();
    const row = (k, v) => `<span>${esc(k)}</span><b>${esc(v)}</b>`;
    h = head('GPS status') + `<div class="kv">` +
      row('GPS', { good: 'Connected', weak: 'Weak', lost: 'Disconnected', denied: 'Blocked by permission' }[gpsQuality()]) +
      row('Accuracy', f ? '±' + Math.round(f.accuracy) + ' m' : '–') +
      row('Last update', age === Infinity ? 'none yet' : (age / 1000).toFixed(1) + ' s ago') +
      row('Route tracking', trackingText()) +
      row('Speed', f?.speed != null && f.speed >= 0 ? (f.speed * 3.6).toFixed(1) + ' km/h' : '–') +
      row('Readings received / used', `${GPS.received} / ${GPS.used}`) +
      row('Old readings rejected', String(GPS.stale)) +
      row('GPS jumps ignored', String(S.matcher.stats.jumps)) +
      row('GPS restarts', `${GPS.restarts}${GPS.lastReason ? ' (last: ' + GPS.lastReason + ')' : ''}`) +
      row('GPS errors', `${GPS.errors}${GPS.lastErr ? ' (' + GPS.lastErr + ')' : ''}`) +
      row('Screen kept on', S.wake ? 'yes' : S.shift.status === 'active' ? 'no (set Auto-Lock → Never)' : '–') +
      row('Internet', S.online ? 'online' : 'offline (tracking still works)') +
      row('Progress saved', lastSavedAt ? Math.round((Date.now() - lastSavedAt) / 1000) + ' s ago' : 'on next change') +
      `</div><div class="row"><button class="pri f1" data-a="regps">Restart GPS</button></div>
      <p class="p">Restarting GPS keeps all your progress and your shift. iPhone only sends GPS to websites while SnowTrack is open on screen.</p>`;
  } else if (sheetName === 'export') {
    h = head('Export') + li('PDF report', 'map + street table', 'pdf') + li('GPX', 'completed sections + GPS track', 'gpx') + li('GeoJSON', 'whole route with status', 'geojson') +
      '<p class="p">On iPhone, PDF opens the print view: pinch out on the preview (or tap Share) and choose Save to Files.</p>';
  } else if (sheetName === 'settings') {
    const s = S.settings;
    const step = (k, label, help, unit, st, mn, mx) => `<div class="step"><div><b>${label}</b>${help ? `<small>${help}</small>` : ''}</div><button class="sm" data-a="dec" data-k="${k}" data-s="${st}" data-m="${mn}">−</button><output>${s[k]}${unit}</output><button class="sm" data-a="inc" data-k="${k}" data-s="${st}" data-m="${mx}">+</button></div>`;
    const chips = (k, opts) => `<div class="chips">${opts.map(([v, l]) => `<button class="${s[k] === v ? 'on' : ''}" data-a="set" data-k="${k}" data-v="${v}">${l}</button>`).join('')}</div>`;
    const tog = (k, label, help) => `<div class="step"><div><b>${label}</b>${help ? `<small>${help}</small>` : ''}</div><input class="tog" type="checkbox" data-a="tog" data-k="${k}" ${s[k] ? 'checked' : ''}></div>`;
    h = head('Settings') + '<h3>Route matching</h3>' +
      step('toleranceM', 'GPS tolerance', "How far from the line you can be and still count. Raise if your sidewalk isn't turning green; lower if nearby streets turn green.", ' m', 1, 5, 30) +
      step('maxAccuracyM', 'Ignore GPS worse than', 'Fixes less accurate than this are skipped.', ' m', 5, 10, 60) +
      tog('headingCheck', 'Direction check', 'Only count a street when you move along it, not across it.') +
      step('headingToleranceDeg', 'Direction tolerance', '', '°', 5, 15, 75) +
      step('paceKmh', 'Default work pace', 'Used for the time estimate until there is real data from this shift.', ' km/h', 0.5, 1, 20) +
      '<h3>Appearance</h3>' + chips('theme', [['system', 'Auto'], ['light', 'Light'], ['dark', 'Dark']]) + '<div style="height:10px"></div>' + chips('mapType', [['standard', 'Map'], ['satellite', 'Satellite']]) +
      tog('keepAwake', 'Keep screen on during shift', 'Needed: iPhone stops GPS for websites when the screen locks.') +
      '<h3>Privacy</h3><p class="p">Your progress and GPS history are stored only in this browser on this phone. They leave the phone only when you export a file. The page goes online only for map tiles and OpenStreetMap street data.</p>';
  }
  if (h !== lastSheetHtml) { el.innerHTML = h; lastSheetHtml = h; }
  const q = $('q');
  if (q) { q.oninput = () => { sheetArg = { q: q.value }; const pos = q.selectionStart; drawSheet(); const q2 = $('q'); q2.focus(); q2.setSelectionRange(pos, pos); }; }
}

$('sheet').addEventListener('click', (e) => {
  const b = e.target.closest('[data-a]');
  if (!b) return;
  const a = b.dataset.a, d = b.dataset;
  const segId = sheetArg?.id;
  const acts = {
    close: closeSheet,
    regps: () => { restartGPS('button'); notify('GPS restarted. Your progress is unchanged.'); },
    review: () => openSheet('review'), search: () => openSheet('search'), history: () => openSheet('history'),
    export: () => openSheet('export'), settings: () => openSheet('settings'),
    edit: () => { closeSheet(); S.editMode = true; renderEdit(); renderExtras(); },
    snowfall: newSnowfall, reset: resetRoute,
    offline: () => { closeSheet(); downloadOffline(); },
    net: () => { closeSheet(); downloadStreetData(); },
    confirmseg: () => { updateSeg(segId, { confidence: 'manual', reason: undefined }); drawSheet(); },
    removeseg: () => { if (confirm('Remove this section from your route?')) { removeSeg(segId); closeSheet(); } },
    all1: () => { markSeg(segId, 1); drawSheet(); }, all0: () => { markSeg(segId, 0); drawSheet(); },
    near1: () => { markSeg(segId, 1, sheetArg.at); drawSheet(); }, near0: () => { markSeg(segId, 0, sheetArg.at); drawSheet(); },
    side: () => {
      const cur = S.route.segments.find((x) => x.id === segId);
      const isBoth = cur && S.route.segments.some((x) => x !== cur && x.baseId && x.baseId === cur.baseId);
      const want = d.v;
      if ((want === 'both' && isBoth) || (want === cur?.side && !isBoth)) return;
      sheetArg.id = setSide(segId, want, true);
      notify(want === 'both' ? `${streetName(cur.name)}: both sidewalks are now tracked separately.` : want === 'unknown' ? `${streetName(cur.name)}: tracked as one centre line.` : `${streetName(cur.name)}: tracking the ${want} sidewalk.`);
      drawSheet();
    },
    pick: () => { const segs = S.route.segments.filter((s) => s.name.replace(' (part)', '') === d.n); closeSheet(); highlight(segs.map((s) => s.id)); fitSegs(segs); },
    pickother: () => { const segs = S.network.edges.filter((x) => x.name === d.n); closeSheet(); highlight(segs.map((s) => s.id)); fitSegs(segs); },
    show: () => { const s = S.route.segments.find((x) => x.id === d.id); closeSheet(); highlight([s.id]); fitSegs([s]); setTimeout(() => openSegment(s.id, s.coords[Math.floor(s.coords.length / 2)]), 1000); },
    ok: () => { updateSeg(d.id, { confidence: 'manual', reason: undefined }); drawSheet(); },
    rm: () => { removeSeg(d.id); drawSheet(); },
    trackgpx: async () => exportGPX({ ...S.route, segments: [] }, new Map(), (await idb.get(d.f)) ?? []),
    pdf: () => { closeSheet(); exportPDF(); }, gpx: () => exportGPX(S.route, S.prog, S.track), geojson: exportGeoJSON,
    dec: () => { S.settings[d.k] = Math.max(+d.m, +(S.settings[d.k] - +d.s).toFixed(1)); saveSettings(); drawSheet(); },
    inc: () => { S.settings[d.k] = Math.min(+d.m, +(S.settings[d.k] + +d.s).toFixed(1)); saveSettings(); drawSheet(); },
    set: () => { const old = styleFor(); S.settings[d.k] = d.v; saveSettings(); drawSheet(); applyStyle(old); },
    tog: () => { S.settings[d.k] = b.checked; saveSettings(); },
  };
  acts[a]?.();
});
$('sheet').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('.li')) e.target.click(); });

function highlight(ids) { S.highlight = ids; renderExtras(); setTimeout(() => { S.highlight = []; renderExtras(); }, 9000); }
function applyStyle(old) {
  renderButtons();
  const nu = styleFor();
  if (nu !== old) map.setStyle(nu, { diff: false });
}

// ---------------------------------------------------------------- edit bar
function renderEdit() {
  const bar = $('editbar');
  bar.classList.toggle('on', S.editMode);
  if (!S.editMode) return;
  $('editmsg').textContent = S.drawing ? `Drawing: tap the map to add points (${S.draft.length})` : S.network ? 'Edit route: tap a grey street to add it, tap a red one to change or remove it.' : 'Street data is not downloaded yet, so only drawing is available.';
  $('editbtns').innerHTML = S.drawing
    ? `<button class="sm f1" data-e="undo">Undo point</button><button class="sm go f1" data-e="save" ${S.draft.length < 2 ? 'disabled' : ''}>Save</button><button class="sm f1" data-e="cancel">Cancel</button>`
    : `<button class="sm f2" data-e="draw">Draw new section</button><button class="sm pri f1" data-e="done">Done</button>`;
}
$('editbtns').addEventListener('click', (e) => {
  const a = e.target.closest('[data-e]')?.dataset.e;
  if (a === 'draw') S.drawing = true;
  if (a === 'done') { S.editMode = false; S.drawing = false; S.draft = []; }
  if (a === 'undo') S.draft.pop();
  if (a === 'cancel') { S.drawing = false; S.draft = []; }
  if (a === 'save') {
    const name = prompt('Name this section (e.g. Pathway behind school)', 'Added section') || 'Added section';
    commitRoute({ ...S.route, segments: [...S.route.segments, { id: 'drawn-' + uid(), name, kind: 'drawn', coords: S.draft, lengthM: C.lineLength(S.draft), confidence: 'manual', side: 'unknown' }] });
    S.drawing = false; S.draft = [];
  }
  renderEdit(); renderExtras();
});

// ---------------------------------------------------------------- exports
function stamp() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`; }
async function deliver(name, text, type) {
  const file = new File([text], name, { type });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e?.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
function exportGeoJSON() {
  const { done, todo } = C.splitByStatus(S.route, S.prog);
  const f = (x, status) => ({ type: 'Feature', properties: { segId: x.seg.id, name: x.seg.name, status, confidence: x.seg.confidence, side: x.seg.side, reason: x.seg.reason ?? null }, geometry: { type: 'LineString', coordinates: x.coords } });
  deliver(`snowtrack-${BEAT.slug}-${stamp()}.geojson`, JSON.stringify({ type: 'FeatureCollection', features: [...done.map((d) => f(d, 'completed')), ...todo.map((d) => f(d, 'remaining'))] }), 'application/geo+json');
}
function exportGPX(route, prog, track) {
  const { done } = C.splitByStatus(route, prog);
  const trk = (n, pts) => `<trk><name>${esc(n)}</name><trkseg>${pts.map((c) => `<trkpt lat="${c[1].toFixed(7)}" lon="${c[0].toFixed(7)}"/>`).join('')}</trkseg></trk>`;
  let body = done.map((d) => trk('Completed: ' + d.seg.name, d.coords)).join('\n');
  if (track?.length > 1) body += `\n<trk><name>GPS track</name><trkseg>${track.map((f) => `<trkpt lat="${f.lat.toFixed(7)}" lon="${f.lon.toFixed(7)}"><time>${new Date(f.timestamp).toISOString()}</time></trkpt>`).join('')}</trkseg></trk>`;
  deliver(`snowtrack-${BEAT.slug}-${stamp()}.gpx`, `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="SnowTrack Ottawa" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>SnowTrack Ottawa – ${esc(BEAT.code)}</name><time>${new Date().toISOString()}</time></metadata>\n${body}\n</gpx>`, 'application/gpx+xml');
}
async function exportPDF() {
  busy('Preparing report…');
  fitSegs(S.route.segments);
  await new Promise((r) => map.once('idle', r));
  const img = await new Promise((r) => { map.once('render', () => { try { r(map.getCanvas().toDataURL('image/jpeg', 0.85)); } catch { r(null); } }); map.triggerRepaint(); });
  const t = totals();
  const by = new Map();
  for (const s of S.route.segments) {
    const k = s.name.replace(' (part)', ''), e = by.get(k) ?? { total: 0, done: 0, flag: false };
    e.total += s.lengthM; e.done += C.segmentDoneM(s, S.prog.get(s.id)); if (s.confidence === 'confirm') e.flag = true; by.set(k, e);
  }
  const rows = [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([n, e]) => `<tr><td>${esc(n)}${e.flag ? ' (check)' : ''}</td><td>${km(e.total)}</td><td>${km(e.done)}</td><td>${Math.round((e.done / Math.max(1, e.total)) * 100)}%</td></tr>`).join('');
  const sh = S.shifts.slice(0, 30).map((s) => `<tr><td>${new Date(s.startedAt).toLocaleString('en-CA')}</td><td>${new Date(s.endedAt).toLocaleTimeString('en-CA')}</td><td>${Math.round(s.activeMs / 60000)} min</td><td>${km(s.completedM)}</td></tr>`).join('');
  let p = $('print');
  if (!p) { p = document.createElement('div'); p.id = 'print'; document.body.appendChild(p); }
  p.innerHTML = `<style>@media screen{#print{display:none}}@media print{body>*:not(#print){display:none!important}html,body{overflow:visible;height:auto;background:#fff;color:#111}#print{display:block;padding:10px;font:12px -apple-system,Arial}#print table{width:100%;border-collapse:collapse}#print td,#print th{border-bottom:1px solid #ddd;padding:4px;text-align:left}#print img{width:100%;border:1px solid #ccc}}</style>
    <h1 style="font-size:20px;margin:0">SnowTrack Ottawa — Rideau Valley Beat ${esc(BEAT.code)}</h1>
    <p>${esc(S.storm.label)} · ${new Date().toLocaleString('en-CA')}</p>
    <p><b>Assigned ${km(t.totalM)} km · Completed ${km(t.doneM)} km · Remaining ${km(t.remainingM)} km · ${Math.round((t.doneM / Math.max(1, t.totalM)) * 100)}%</b></p>
    ${img ? `<img src="${img}">` : ''}
    <h3>Streets and pathways</h3><table><tr><th>Name</th><th>Assigned km</th><th>Done km</th><th>%</th></tr>${rows}</table>
    ${sh ? `<h3>Shifts</h3><table><tr><th>Start</th><th>End</th><th>Active</th><th>Completed km</th></tr>${sh}</table>` : ''}
    <p>Map data © OpenStreetMap contributors (ODbL).</p>`;
  busy(null);
  setTimeout(() => window.print(), 300);
}

// ---------------------------------------------------------------- offline map
function busy(t) { $('busy').classList.toggle('on', !!t); $('busyT').textContent = t ?? ''; }
async function downloadOffline() {
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) { notify('Offline map needs the page to be reloaded once first. Reload, then try again.'); return; }
  const [[w, s], [e, n]] = bounds(S.route.segments);
  const pad = 0.006;
  const tile = (lon, lat, z) => {
    const x = Math.floor(((lon + 180) / 360) * 2 ** z);
    const r = (lat * Math.PI) / 180;
    const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
    return [x, y];
  };
  try {
    busy('Preparing offline map…');
    const urls = new Set();
    for (const style of [STYLE_LIGHT, STYLE_DARK]) {
      const st = await (await fetch(style)).json();
      urls.add(style);
      if (st.sprite) for (const sfx of ['.json', '.png', '@2x.json', '@2x.png']) urls.add((typeof st.sprite === 'string' ? st.sprite : st.sprite[0].url) + sfx);
      const fonts = new Set();
      for (const l of st.layers) for (const f of l.layout?.['text-font'] ?? []) if (typeof f === 'string') fonts.add(f);
      for (const f of fonts) for (const r of ['0-255', '256-511', '8192-8447']) urls.add(st.glyphs.replace('{fontstack}', encodeURIComponent(f)).replace('{range}', r));
      for (const src of Object.values(st.sources)) {
        if (src.type !== 'vector' || !src.url) continue;
        const tj = await (await fetch(src.url)).json();
        urls.add(src.url);
        for (let z = 10; z <= Math.min(16, tj.maxzoom ?? 14); z++) {
          const [x0, y0] = tile(w - pad, n + pad, z), [x1, y1] = tile(e + pad, s - pad, z);
          for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) urls.add(tj.tiles[0].replace('{z}', z).replace('{x}', x).replace('{y}', y));
        }
      }
    }
    const list = [...urls];
    let done = 0, fail = 0;
    const worker = async () => { while (list.length) { const u = list.pop(); try { const r = await fetch(u); if (!r.ok) fail++; } catch { fail++; } busy(`Saving offline map… ${++done} of ${urls.size}`); } };
    await Promise.all([worker(), worker(), worker(), worker()]);
    busy(null);
    notify(fail ? `Offline map saved with ${fail} missing pieces. Try again with better signal.` : 'Offline map saved for your whole beat (map and dark map). Satellite view still needs signal.');
  } catch (err) {
    busy(null);
    notify('Offline map download failed: ' + (err?.message ?? err));
  }
}

// ---------------------------------------------------------------- buttons
$('bMain').onclick = () => (S.shift.status === 'idle' ? startShift() : S.shift.status === 'active' ? pauseShift() : resumeShift());
$('bFinish').onclick = finishShift;
$('bUndo').onclick = undoLast;
$('bRemain').onclick = () => { S.showDone = !S.showDone; renderRoute(); renderButtons(); };
$('bMenu').onclick = () => openSheet('menu');
$('bSearch').onclick = () => openSheet('search', { q: '' });
$('bSat').onclick = () => { const old = styleFor(); S.settings.mapType = S.settings.mapType === 'satellite' ? 'standard' : 'satellite'; saveSettings(); applyStyle(old); };
$('bHead').onclick = () => { S.settings.headingUp = !S.settings.headingUp; saveSettings(); lastCam = null; if (!S.settings.headingUp) map.easeTo({ bearing: 0 }); else enableCompass(); S.following = true; applyRotateMode(); renderButtons(); if (S.lastFix) followCamera(S.lastFix); };
$('bCentre').onclick = () => {
  S.following = true; lastCam = null; userZoomed = false; renderButtons();
  if (gpsAge() > 10000) restartGPS('centre button');
  if (S.lastFix) map.easeTo({ center: [S.lastFix.lon, S.lastFix.lat], zoom: Math.max(map.getZoom(), 16.5), bearing: S.settings.headingUp ? currentHeading() ?? map.getBearing() : 0, duration: 500 });
  else notify('Waiting for your location…');
};
function applyRotateMode() {
  if (!map?.touchZoomRotate) return;
  // Heading-up turns the map for you, so finger-rotation is off; north-up allows it.
  if (S.settings.headingUp) { map.touchZoomRotate.disableRotation(); map.dragRotate.disable(); }
  else { map.touchZoomRotate.enableRotation(); map.dragRotate.enable(); }
}
$('dash').onclick = () => $('dash').classList.toggle('small');
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (S.settings.theme === 'system') { map.setStyle(styleFor(), { diff: false }); renderButtons(); } });

// ---------------------------------------------------------------- boot
async function boot() {
  const [settings, net, route, prog, undo, track, shift, storm, shifts, storms, removed] = await Promise.all(
    ['settings', 'network', 'route', 'progress', 'undo', 'track', 'shift', 'storm', 'shifts', 'storms', 'removed'].map((k) => idb.get(k)),
  );
  S.settings = { ...C.DEFAULT_SETTINGS, ...(settings ?? {}) };
  S.network = net ?? null; S.netStatus = net ? 'ready' : 'none';
  S.removed = removed ?? [];
  const r = route ?? (net ? C.resolveRoute(GUIDES, net) : C.guideOnlyRoute(GUIDES));
  setRoute(r);
  S.prog = C.deserializeProgress(r, prog && prog.routeBuiltAt === r.builtAt ? prog.bins : null);
  S.undo = (undo ?? []).filter((u) => u && (u.batch || u.segId));
  S.shift = shift ?? newShift();
  if (S.shift.status !== 'idle') {
    const t = await loadTrack(S.shift.id);
    S.track = t.pts.length ? t.pts : track ?? []; S.trackChunk = t.n;
  }
  if (S.shift.status === 'active') { // the page was closed or reloaded mid-shift: carry on
    S.shift.resumedAt = Date.now(); // time while the page was closed is not counted
    setTimeout(() => notify('SnowTrack reopened: your shift and progress were restored and tracking continues.'), 500);
  }
  S.storm = storm ?? newStorm(); idb.set('storm', S.storm);
  S.shifts = shifts ?? []; S.storms = storms ?? [];
  renderButtons(); renderDash();
  S.booted = true;
  try { initMap(); }
  catch (e) { notify('The map could not start on this device (it needs WebGL graphics). Turn off Low Power Mode or try updating iOS. Tracking still works.'); }
  startGPS();
  if (S.shift.status === 'active') keepAwake(true);
  $('boot').remove();
  if (!S.network) downloadStreetData(true);
  setInterval(() => { if (document.visibilityState !== 'visible') return; if (S.shift.status === 'active') renderDash(); renderBanners(); }, 1000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  renderBanners();
}
// test/diagnostic hook (read-only use in automated tests)
window.__snowtrack = { S, setSide: (...a) => setSide(...a), totals: () => totals(), onPos: (p) => onPos(p) };
boot().catch((e) => { $('boot').textContent = 'Could not start: ' + (e?.message ?? e); });
