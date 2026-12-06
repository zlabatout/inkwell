'use strict';

/* Inkwell — handwritten notebook for iPad + Apple Pencil.
   A note holds pages; strokes are vector points in page space (1240 × 1754)
   so ink stays crisp at any zoom, when resized by the lasso, and on export. */

const PW = 1240;
const PH = 1754;
const GAP = 56;
const PAPER_BG = '#fdfaf3';

const DB_NAME = 'inkwell';
const STORE = 'notes';
const FALLBACK_KEY = 'inkwell.notes.fallback';
const LS_PENCIL = 'inkwell.pencilOnly';
const LS_THEME = 'inkwell.theme';
const LS_STYLE = 'inkwell.style';
const LS_HINT = 'inkwell.hintSeen';

/* ── Helpers ───────────────────────────────────────────────── */
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const deep = (v) => JSON.parse(JSON.stringify(v));

function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatDate(ts) {
  if (!ts) return 'New';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return 'Today, ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  });
}

function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
function hsvHex(h, s, v) {
  return '#' + hsvToRgb(h, s, v).map((n) => n.toString(16).padStart(2, '0')).join('');
}
function hexToHsv(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return { h: 0, s: 0, v: 0 };
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return { h: (h + 360) % 360, s: max ? d / max : 0, v: max };
}

/* ── Elements ─────────────────────────────────────────────── */
const libraryEl = $('#library');
const editorEl = $('#editor');
const gridEl = $('#noteGrid');
const emptyState = $('#emptyState');
const canvas = $('#page');
const wrap = $('#canvasWrap');
const titleInput = $('#titleInput');
const hintEl = $('#hint');
const toolOpts = $('#toolOpts');
const pageLabel = $('#pageLabel');
const cueEl = $('#addPageCue');
const zoomBadge = $('#zoomBadge');
const ctx = canvas.getContext('2d');

const overlay = document.createElement('canvas');
overlay.style.position = 'absolute';
overlay.style.pointerEvents = 'none';
overlay.style.zIndex = '2';
canvas.parentNode.appendChild(overlay);
const octx = overlay.getContext('2d');

/* ── State ────────────────────────────────────────────────── */
const S = {
  notes: [],
  currentId: null,
  tool: 'pen',
  style: {
    pen: { h: 220, s: 0.05, v: 0.11, w: 6, a: 1 },
    highlighter: { h: 47, s: 0.72, v: 1, w: 26, a: 0.35 },
    eraser: { mode: 'circle', size: 34 },
    laser: { seconds: 1.4, size: 7 },
    lasso: { mode: 'free' }
  },
  pencilOnly: lsGet(LS_PENCIL) !== '0',
  theme: lsGet(LS_THEME) === 'dark' ? 'dark' : 'light',
  cam: { x: 0, y: 0, scale: 1 },
  view: { w: 300, h: 400, dpr: 1, fit: 0.2 },
  pageIndex: 0,
  undo: [],
  redo: [],
  actionBefore: null,
  live: null,
  sel: null,
  laserStrokes: [],
  laserDrawing: false,
  laserFadeAt: 0,
  penId: null,
  strokeT0: 0,
  strokePage: 0,
  lastTap: null,
  eraseTapPt: null,
  camAnim: 0,
  pointers: new Map(),
  gesture: null,
  fingerNav: null,
  lassoDrag: null,
  eraserRing: null,
  laserRAF: 0,
  saveTimer: null,
  renderQueued: false
};

/* ── Storage ──────────────────────────────────────────────── */
let dbPromise = null;
let useFallback = false;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('indexedDB unavailable'));
  }).catch(() => { useFallback = true; return null; });
  return dbPromise;
}
function readFallback() { try { return JSON.parse(lsGet(FALLBACK_KEY) || '[]'); } catch (e) { return []; } }

function idbAll(db) {
  return new Promise((res, rej) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    r.onsuccess = () => res(r.result || []);
    r.onerror = () => rej(r.error);
  });
}
function idbPut(db, note) {
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(note);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
function idbDelete(db, id) {
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
async function loadNotes() {
  const db = await openDB();
  if (db && !useFallback) {
    try { return await idbAll(db); } catch (e) { useFallback = true; }
  }
  return readFallback();
}
async function persistNote(note) {
  const db = await openDB();
  if (db && !useFallback) {
    try { await idbPut(db, note); return; } catch (e) { useFallback = true; }
  }
  const all = readFallback().filter((n) => n.id !== note.id);
  all.push(note);
  lsSet(FALLBACK_KEY, JSON.stringify(all));
}
async function removeNote(id) {
  S.notes = S.notes.filter((n) => n.id !== id);
  const db = await openDB();
  if (db && !useFallback) {
    try { await idbDelete(db, id); return; } catch (e) { useFallback = true; }
  }
  lsSet(FALLBACK_KEY, JSON.stringify(readFallback().filter((n) => n.id !== id)));
}

/* ── Model ────────────────────────────────────────────────── */
function migrate(note) {
  if (!Array.isArray(note.pages)) {
    const strokes = (note.strokes || []).map((s) => ({
      id: newId(), tool: 'pen', color: s.color || '#1b1a18', size: s.size || 6, alpha: 1, points: s.points || []
    }));
    note.pages = [{ id: newId(), strokes }];
    delete note.strokes;
  }
  note.pages.forEach((p) => {
    p.id = p.id || newId();
    p.strokes = (p.strokes || []).map((s) => ({
      id: s.id || newId(),
      tool: s.tool === 'highlighter' ? 'highlighter' : 'pen',
      color: s.color || '#1b1a18',
      size: s.size || 6,
      alpha: typeof s.alpha === 'number' ? s.alpha : (s.tool === 'highlighter' ? 0.35 : 1),
      points: (s.points || []).map((q) => ({ x: q.x, y: q.y, p: typeof q.p === 'number' ? q.p : 0.5 }))
    }));
  });
  if (!note.pages.length) note.pages.push({ id: newId(), strokes: [] });
  return note;
}
function cur() { return S.notes.find((n) => n.id === S.currentId) || null; }
function curPage() { const n = cur(); return n ? n.pages[clamp(S.pageIndex, 0, n.pages.length - 1)] : null; }
function pageTop(i) { return i * (PH + GAP); }
function worldHeight(n) { return n * (PH + GAP) - GAP; }

function makePage() { return { id: newId(), strokes: [] }; }

function createNote() {
  const note = {
    id: newId(), title: 'Untitled note', paper: 'lined',
    pages: [makePage()], thumb: null, createdAt: Date.now(), updatedAt: Date.now()
  };
  S.notes.push(note);
  persistNote(note);
  openNote(note.id);
}

function openNote(id) {
  const note = S.notes.find((n) => n.id === id);
  if (!note) return;
  clearTimeout(S.saveTimer);
  S.currentId = id;
  S.undo = [];
  S.redo = [];
  S.live = null;
  S.sel = null;
  S.lastTap = null;
  S.pageIndex = 0;
  S.laserStrokes = [];
  S.laserDrawing = false;
  S.laserFadeAt = 0;
  titleInput.value = note.title || '';
  libraryEl.classList.add('hidden');
  editorEl.classList.remove('hidden');
  syncPaper();
  syncHistory();
  layoutCanvas();
  fitPage(0);
  requestAnimationFrame(() => { layoutCanvas(); fitPage(0); });
  setTimeout(() => { layoutCanvas(); fitPage(0); }, 90);
  maybeHint();
}

function closeNote() {
  const note = cur();
  if (note) {
    clearTimeout(S.saveTimer);
    try { note.thumb = makeThumb(note); } catch (e) { /* non-fatal */ }
    persistNote(note);
  }
  S.currentId = null;
  S.live = null;
  S.sel = null;
  S.lastTap = null;
  editorEl.classList.add('hidden');
  syncSelBar();
  libraryEl.classList.remove('hidden');
  closeSheet();
  closeStyle();
  renderLibrary();
}

/* ── Camera & canvas layout ───────────────────────────────── */
let selBarShown = false;
function syncSelBar() {
  const el = $('#selBar');
  if (!el) return;
  const want = !!S.sel && !editorEl.classList.contains('hidden');
  if (want === selBarShown) return;
  selBarShown = want;
  el.hidden = !want;
  el.classList.toggle('hidden', !want);
}
function layoutCanvas() {
  if (editorEl.classList.contains('hidden')) return;
  const cs = getComputedStyle(wrap);
  const w = Math.max(120, wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  const h = Math.max(160, wrap.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  S.view.w = w; S.view.h = h; S.view.dpr = dpr;

  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);

  overlay.style.left = canvas.offsetLeft + 'px';
  overlay.style.top = canvas.offsetTop + 'px';
  overlay.style.width = w + 'px';
  overlay.style.height = h + 'px';
  overlay.width = Math.round(w * dpr);
  overlay.height = Math.round(h * dpr);

  S.view.fit = w / PW;
  scheduleRedraw();
}

function clampCam() {
  const n = cur();
  if (!n) return;
  const totalH = worldHeight(n.pages.length);
  const minScale = S.view.w / PW * 0.55;
  S.cam.scale = clamp(S.cam.scale, minScale, 6);
  const visH = S.view.h / S.cam.scale;
  const visW = S.view.w / S.cam.scale;
  S.cam.x = clamp(S.cam.x, -visW * 0.25, Math.max(0, PW - visW) + visW * 0.25);
  S.cam.y = clamp(S.cam.y, -60, Math.max(0, totalH - visH) + 60);
}

function fitPage(i) {
  const n = cur();
  if (!n) return;
  S.pageIndex = clamp(i, 0, n.pages.length - 1);
  S.cam.scale = S.view.w / PW;
  S.cam.x = 0;
  S.cam.y = pageTop(S.pageIndex) - 8;
  clampCam();
  updatePageLabel();
  scheduleRedraw();
}

function zoomAt(screenX, screenY, factor) {
  const before = toWorld(screenX, screenY);
  S.cam.scale = clamp(S.cam.scale * factor, S.view.w / PW * 0.55, 6);
  const after = toWorld(screenX, screenY);
  S.cam.x += before.x - after.x;
  S.cam.y += before.y - after.y;
  clampCam();
  showZoom();
  scheduleRedraw();
}

function toWorld(cx, cy) {
  const r = canvas.getBoundingClientRect();
  return { x: (cx - r.left) / S.cam.scale + S.cam.x, y: (cy - r.top) / S.cam.scale + S.cam.y };
}
function pageAtWorldY(y) {
  const n = cur();
  if (!n) return 0;
  return clamp(Math.floor(y / (PH + GAP)), 0, n.pages.length - 1);
}

let zoomTimer = 0;
function showZoom() {
  zoomBadge.hidden = false;
  zoomBadge.textContent = Math.round((S.cam.scale / S.view.fit) * 100) + '%';
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => { zoomBadge.hidden = true; }, 1100);
}

function updatePageLabel() {
  const n = cur();
  pageLabel.textContent = n ? (S.pageIndex + 1) + ' / ' + n.pages.length : '1 / 1';
}

/* ── Rendering ────────────────────────────────────────────── */
function paperPalette(dark) {
  return dark
    ? { bg: '#363940', rule: 'rgba(255, 255, 255, 0.15)', margin: 'rgba(232, 142, 130, 0.30)', grid: 'rgba(255, 255, 255, 0.10)', dot: 'rgba(255, 255, 255, 0.20)' }
    : { bg: PAPER_BG, rule: 'rgba(88, 124, 178, 0.26)', margin: 'rgba(196, 108, 96, 0.32)', grid: 'rgba(88, 124, 178, 0.18)', dot: 'rgba(110, 116, 126, 0.30)' };
}

function drawPaper(g, paper, dark) {
  const isDark = dark === undefined ? S.theme === 'dark' : !!dark;
  const pal = paperPalette(isDark);
  g.fillStyle = pal.bg;
  g.fillRect(0, 0, PW, PH);
  const step = 56;
  if (paper === 'lined') {
    g.strokeStyle = pal.rule;
    g.lineWidth = 1.3;
    g.beginPath();
    for (let y = 140; y < PH - 50; y += step) { g.moveTo(56, y); g.lineTo(PW - 56, y); }
    g.stroke();
    g.strokeStyle = pal.margin;
    g.beginPath(); g.moveTo(104, 60); g.lineTo(104, PH - 40); g.stroke();
  } else if (paper === 'grid') {
    g.strokeStyle = pal.grid;
    g.lineWidth = 1.1;
    g.beginPath();
    for (let x = step; x < PW; x += step) { g.moveTo(x, 0); g.lineTo(x, PH); }
    for (let y = step; y < PH; y += step) { g.moveTo(0, y); g.lineTo(PW, y); }
    g.stroke();
  } else {
    g.fillStyle = pal.dot;
    for (let x = step; x < PW; x += step) {
      for (let y = step; y < PH; y += step) { g.beginPath(); g.arc(x, y, 1.6, 0, Math.PI * 2); g.fill(); }
    }
  }
}

/* Ink colours are stored as chosen; on dark paper the near-black ones are shown
   light so handwriting stays readable. */
function displayInk(color) {
  if (S.theme !== 'dark') return color;
  const hsv = hexToHsv(color);
  if (hsv.v >= 0.62) return color;
  return hsvHex(hsv.h, Math.min(1, hsv.s * 0.7), 0.92);
}

function pointWidth(stroke, p) {
  const base = stroke.size;
  if (stroke.tool === 'highlighter') return base;
  const pr = p && typeof p.p === 'number' ? p.p : 0.5;
  return Math.max(base * 0.4, base * (0.45 + 0.72 * pr));
}
function drawDot(g, stroke, pt) {
  const w = pointWidth(stroke, pt);
  g.beginPath();
  g.arc(pt.x, pt.y, Math.max(w / 2, 0.7), 0, Math.PI * 2);
  g.fill();
}
function drawSegment(g, a, b, c, stroke) {
  // Averaged pressure keeps the width changing gradually instead of per sample.
  g.lineWidth = pointWidth(stroke, { p: ((a.p || 0.5) + (b.p || 0.5) + (c.p || 0.5)) / 3 });
  g.beginPath();
  g.moveTo((a.x + b.x) / 2, (a.y + b.y) / 2);
  g.quadraticCurveTo(b.x, b.y, (b.x + c.x) / 2, (b.y + c.y) / 2);
  g.stroke();
}
function drawLine(g, a, b, stroke) {
  g.lineWidth = pointWidth(stroke, b);
  g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
}

function renderStroke(g, stroke) {
  const pts = stroke.points;
  if (!pts || !pts.length) return;
  const color = displayInk(stroke.color);
  const alpha = typeof stroke.alpha === 'number' ? stroke.alpha : 1;
  g.save();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (stroke.tool === 'highlighter') {
    // One path per stroke: overlapping segments would multiply into visible blobs.
    g.globalAlpha = alpha;
    g.globalCompositeOperation = S.theme === 'dark' ? 'source-over' : 'multiply';
    g.lineWidth = stroke.size;
    if (pts.length === 1) {
      g.beginPath();
      g.arc(pts[0].x, pts[0].y, Math.max(stroke.size / 2, 0.7), 0, Math.PI * 2);
      g.fill();
    } else {
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      if (pts.length === 2) {
        g.lineTo(pts[1].x, pts[1].y);
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const b = pts[i], c = pts[i + 1];
          g.quadraticCurveTo(b.x, b.y, (b.x + c.x) / 2, (b.y + c.y) / 2);
        }
        const last = pts[pts.length - 1];
        g.lineTo(last.x, last.y);
      }
      g.stroke();
    }
    g.restore();
    return;
  }
  g.globalAlpha = alpha;
  if (pts.length === 1) drawDot(g, stroke, pts[0]);
  else if (pts.length === 2) drawLine(g, pts[0], pts[1], stroke);
  else for (let i = 1; i < pts.length - 1; i++) drawSegment(g, pts[i - 1], pts[i], pts[i + 1], stroke);
  g.restore();
}

function drawPage(g, page, index, paper) {
  g.save();
  g.translate(0, pageTop(index));
  drawPaper(g, paper);
  for (const s of page.strokes) if (s.tool === 'highlighter') renderStroke(g, s);
  for (const s of page.strokes) if (s.tool !== 'highlighter') renderStroke(g, s);
  g.restore();
}

function applyCam(g) {
  const dpr = S.view.dpr;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.scale(S.cam.scale, S.cam.scale);
  g.translate(-S.cam.x, -S.cam.y);
}

function scheduleRedraw() {
  if (S.renderQueued) return;
  S.renderQueued = true;
  requestAnimationFrame(() => { S.renderQueued = false; redraw(); });
}

function redraw() {
  const note = cur();
  if (!note) return;
  const { w, h, dpr } = S.view;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  applyCam(ctx);

  const top = S.cam.y;
  const bottom = S.cam.y + h / S.cam.scale;
  for (let i = 0; i < note.pages.length; i++) {
    const y0 = pageTop(i);
    if (y0 > bottom + 40 || y0 + PH < top - 40) continue;
    drawPage(ctx, note.pages[i], i, note.paper || 'lined');
  }
  drawOverlay();
}

function drawOverlay() {
  const { w, h, dpr } = S.view;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, w, h);

  // Laser trail — full width, one opacity for every trail, fading only once the
  // Pencil lifts so separate strokes fade together instead of point by point.
  if (S.laserStrokes.length) {
    const life = S.style.laser.seconds * 1000;
    const a = S.laserFadeAt ? clamp(1 - (performance.now() - S.laserFadeAt) / life, 0, 1) : 1;
    octx.save();
    octx.globalAlpha = a * 0.92;
    octx.strokeStyle = '#e2432f';
    octx.fillStyle = '#e2432f';
    octx.lineCap = 'round';
    octx.lineJoin = 'round';
    const lw = clamp(S.style.laser.size, 1.5, 40);
    octx.lineWidth = lw;
    octx.shadowColor = 'rgba(226, 67, 47, 0.9)';
    octx.shadowBlur = clamp(lw * 1.1, 3, 18);
    for (const trail of S.laserStrokes) {
      if (!trail.length) continue;
      if (trail.length === 1) {
        octx.beginPath();
        octx.arc(trail[0].x, trail[0].y, Math.max(1.2, lw / 2), 0, Math.PI * 2);
        octx.fill();
        continue;
      }
      octx.beginPath();
      octx.moveTo(trail[0].x, trail[0].y);
      for (let i = 1; i < trail.length; i++) octx.lineTo(trail[i].x, trail[i].y);
      octx.stroke();
    }
    octx.restore();
  }

  // Wet ink: the whole path is redrawn on every move, so the line stays smooth
  // instead of carrying the seams of segment-by-segment drawing.
  if (S.live) {
    octx.save();
    applyCam(octx);
    renderStroke(octx, S.live);
    octx.restore();
  }

  // Eraser ring
  if (S.eraserRing) {
    const r = (S.tool === 'eraser' && S.style.eraser.mode === 'circle')
      ? S.style.eraser.size * S.cam.scale : 14;
    octx.save();
    octx.strokeStyle = S.theme === 'dark' ? 'rgba(255,255,255,0.82)' : 'rgba(20,20,20,0.55)';
    octx.lineWidth = 1.4;
    octx.beginPath(); octx.arc(S.eraserRing.x, S.eraserRing.y, Math.max(3, r), 0, Math.PI * 2); octx.stroke();
    octx.restore();
  }

  // Lasso path while drawing it
  if (S.lassoDrag && S.lassoDrag.path && S.lassoDrag.path.length > 1) {
    octx.save();
    octx.strokeStyle = 'rgba(184,80,58,0.9)';
    octx.lineWidth = 1.6;
    octx.setLineDash([6, 5]);
    octx.beginPath();
    const p0 = S.lassoDrag.path[0];
    octx.moveTo(p0.sx, p0.sy);
    for (const p of S.lassoDrag.path) octx.lineTo(p.sx, p.sy);
    octx.stroke();
    octx.restore();
  }
  if (S.lassoDrag && S.lassoDrag.rect) {
    const r = S.lassoDrag.rect;
    octx.save();
    octx.strokeStyle = 'rgba(184,80,58,0.9)';
    octx.fillStyle = 'rgba(184,80,58,0.10)';
    octx.lineWidth = 1.6;
    octx.setLineDash([6, 5]);
    octx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    octx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    octx.restore();
  }

  // Selection box + handles (screen space)
  if (S.sel) {
    const b = selScreenRect();
    if (b) {
      octx.save();
      octx.strokeStyle = 'rgba(184,80,58,0.95)';
      octx.lineWidth = 1.6;
      octx.setLineDash([7, 5]);
      octx.strokeRect(b.x, b.y, b.w, b.h);
      octx.setLineDash([]);
      octx.fillStyle = '#fffdf7';
      for (const hpt of handlePoints(b)) {
        octx.beginPath();
        octx.rect(hpt.x - 9, hpt.y - 9, 18, 18);
        octx.fill();
        octx.stroke();
      }
      octx.restore();
    }
  }
  syncSelBar();
}

/* ── Thumbnails ───────────────────────────────────────────── */
function renderPageToCanvas(page, paper, width, dark) {
  const c = document.createElement('canvas');
  const scale = width / PW;
  c.width = Math.round(width);
  c.height = Math.round(PH * scale);
  const g = c.getContext('2d');
  g.setTransform(scale, 0, 0, scale, 0, 0);
  drawPaper(g, paper, dark);
  for (const s of page.strokes) if (s.tool === 'highlighter') renderStroke(g, s);
  for (const s of page.strokes) if (s.tool !== 'highlighter') renderStroke(g, s);
  return c;
}
function makeThumb(note) {
  try {
    return renderPageToCanvas(note.pages[0], note.paper || 'lined', 320).toDataURL('image/jpeg', 0.7);
  } catch (e) { return null; }
}

/* ── History ──────────────────────────────────────────────── */
function snapshot() { const n = cur(); return n ? deep(n.pages) : null; }
function beginAction() { S.actionBefore = snapshot(); }
function endAction() {
  if (!S.actionBefore) return;
  S.undo.push(S.actionBefore);
  if (S.undo.length > 80) S.undo.shift();
  S.redo.length = 0;
  S.actionBefore = null;
  syncHistory();
}
function syncHistory() {
  const hasU = S.undo.length > 0, hasR = S.redo.length > 0;
  ['#undoBtn', '#redoBtn'].forEach((id) => { const b = $(id); if (b) b.disabled = !hasU; });
  ['#undoBtn2', '#redoBtn2'].forEach((id) => { const b = $(id); if (b) b.disabled = !hasU; });
  const r1 = $('#redoBtn'), r2 = $('#redoBtn2');
  if (r1) r1.disabled = !hasR;
  if (r2) r2.disabled = !hasR;
}
function undo() {
  const n = cur();
  if (!n || !S.undo.length) return;
  S.redo.push(deep(n.pages));
  n.pages = S.undo.pop();
  n.updatedAt = Date.now();
  S.sel = null;
  S.lastTap = null;
  S.pageIndex = clamp(S.pageIndex, 0, n.pages.length - 1);
  updatePageLabel();
  redraw();
  scheduleSave();
  syncHistory();
}
function redo() {
  const n = cur();
  if (!n || !S.redo.length) return;
  S.undo.push(deep(n.pages));
  n.pages = S.redo.pop();
  n.updatedAt = Date.now();
  S.sel = null;
  S.lastTap = null;
  S.pageIndex = clamp(S.pageIndex, 0, n.pages.length - 1);
  updatePageLabel();
  redraw();
  scheduleSave();
  syncHistory();
}

function scheduleSave() {
  if (!cur()) return;
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(saveNow, 600);
}
function saveNow() {
  const n = cur();
  if (!n) return;
  persistNote(n).catch((err) => console.warn('save failed', err));
}

/* ── Ink maths ────────────────────────────────────────────── */
function segDist(pt, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}
function strokeHit(stroke, pt, radius) {
  const pts = stroke.points;
  if (!pts || !pts.length) return false;
  const half = pointWidth(stroke, pts[0]) / 2 + radius;
  if (pts.length === 1) return Math.hypot(pts[0].x - pt.x, pts[0].y - pt.y) <= half;
  for (let i = 1; i < pts.length; i++) if (segDist(pt, pts[i - 1], pts[i]) <= half) return true;
  return false;
}
function eraseWhole(page, pt, radius) {
  let changed = false;
  for (let i = page.strokes.length - 1; i >= 0; i--) {
    if (strokeHit(page.strokes[i], pt, radius)) { page.strokes.splice(i, 1); changed = true; }
  }
  return changed;
}
function eraseArea(page, pt, radius) {
  let changed = false;
  const out = [];
  for (const s of page.strokes) {
    const pieces = [];
    let run = [];
    for (const p of s.points) {
      if (Math.hypot(p.x - pt.x, p.y - pt.y) <= radius) {
        changed = true;
        if (run.length > 1) pieces.push(run);
        run = [];
      } else run.push(p);
    }
    if (run.length > 1) pieces.push(run);
    if (!changed) { out.push(s); continue; }
    if (!pieces.length && s.points.length === 1) continue;
    if (pieces.length === 1 && pieces[0].length === s.points.length) { out.push(s); continue; }
    for (const pc of pieces) out.push({ ...s, id: newId(), points: pc });
  }
  if (changed) page.strokes = out;
  return changed;
}

function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if (((yi > pt.y) !== (yj > pt.y)) && (pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

/* ── Selection (lasso) ────────────────────────────────────── */
function selScreenRect() {
  if (!S.sel) return null;
  const b = S.sel.bounds;
  const x = (0 - S.cam.x) * S.cam.scale;
  const y = 0;
  const off = pageTop(S.sel.page) - S.cam.y;
  return {
    x: (b.x - S.cam.x) * S.cam.scale,
    y: (b.y + off) * S.cam.scale,
    w: b.w * S.cam.scale,
    h: b.h * S.cam.scale
  };
}
function handlePoints(b) {
  return [
    { x: b.x, y: b.y, nw: true, nh: true },
    { x: b.x + b.w, y: b.y, nw: false, nh: true },
    { x: b.x, y: b.y + b.h, nw: true, nh: false },
    { x: b.x + b.w, y: b.y + b.h, nw: false, nh: false }
  ];
}
function boundsOf(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (const p of s.points) {
    const w = pointWidth(s, p) / 2;
    x0 = Math.min(x0, p.x - w); y0 = Math.min(y0, p.y - w);
    x1 = Math.max(x1, p.x + w); y1 = Math.max(y1, p.y + w);
  }
  if (!isFinite(x0)) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function selectByPolygon(pageIndex, poly) {
  const page = cur().pages[pageIndex];
  const ids = new Set();
  for (const s of page.strokes) {
    let inside = 0;
    for (const p of s.points) if (pointInPoly(p, poly)) inside++;
    if (inside >= Math.max(1, s.points.length * 0.5)) ids.add(s.id);
  }
  applySelection(pageIndex, ids);
}
function selectByRect(pageIndex, rect) {
  const page = cur().pages[pageIndex];
  const ids = new Set();
  for (const s of page.strokes) {
    let inside = 0;
    for (const p of s.points) {
      if (p.x >= rect.x0 && p.x <= rect.x1 && p.y >= rect.y0 && p.y <= rect.y1) inside++;
    }
    if (inside >= Math.max(1, s.points.length * 0.5)) ids.add(s.id);
  }
  applySelection(pageIndex, ids);
}
function applySelection(pageIndex, ids) {
  if (!ids.size) { S.sel = null; drawOverlay(); return; }
  const page = cur().pages[pageIndex];
  const strokes = page.strokes.filter((s) => ids.has(s.id));
  const b = boundsOf(strokes);
  S.sel = { page: pageIndex, ids, bounds: b, origin: deep(strokes) };
  drawOverlay();
}

/* ── Pointer input ────────────────────────────────────────── */
function evPoint(e) {
  const r = canvas.getBoundingClientRect();
  return {
    sx: e.clientX - r.left,
    sy: e.clientY - r.top,
    x: (e.clientX - r.left) / S.cam.scale + S.cam.x,
    y: (e.clientY - r.top) / S.cam.scale + S.cam.y,
    p: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5
  };
}
function coalesced(e) {
  try {
    if (typeof e.getCoalescedEvents === 'function') {
      const list = e.getCoalescedEvents();
      if (list && list.length) return list;
    }
  } catch (err) { /* unsupported */ }
  return [e];
}

canvas.addEventListener('pointerdown', (e) => {
  closeToolOpts();
  if (e.pointerType === 'touch') {
    S.pointers.set(e.pointerId, {
      x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY,
      st: performance.now(), moved: 0
    });
    if (S.pointers.size >= 2) { startGesture(); return; }
    if (!S.pencilOnly) { startDraw(e); return; }
    startFingerNav(e);
    return;
  }
  e.preventDefault();
  if (S.tool === 'lasso') { lassoDown(e); return; }
  startDraw(e);
}, { passive: false });

canvas.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') {
    const p = S.pointers.get(e.pointerId);
    if (p) {
      p.moved = Math.max(p.moved, Math.hypot(e.clientX - p.sx, e.clientY - p.sy));
      p.x = e.clientX; p.y = e.clientY;
    }
    if (S.gesture) { moveGesture(); return; }
    if (S.fingerNav) { moveFingerNav(e); return; }
    return;
  }
  e.preventDefault();
  if (S.lassoDrag) { moveLasso(e); return; }
  if (S.live && S.penId === e.pointerId) { extendLive(e); return; }
  if (S.erasing && S.penId === e.pointerId) { continueErase(e); return; }
  if (S.tool === 'laser' && S.penId === e.pointerId) { addLaser(e); return; }
}, { passive: false });

canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

function endPointer(e) {
  if (e.pointerType === 'touch') {
    S.pointers.delete(e.pointerId);
    if (S.pointers.size === 0 && S.gesture) { endGesture(); return; }
    if (S.pointers.size === 0 && S.fingerNav) { endFingerNav(); return; }
    return;
  }
  if (S.lassoDrag) { endLasso(); S.penId = null; try { canvas.releasePointerCapture(e.pointerId); } catch (err) {} return; }
  if (S.penId !== e.pointerId) return;
  if (S.live) finishStroke();
  else if (S.erasing) finishErase();
  else if (S.tool === 'laser') finishLaser();
  S.penId = null;
  try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
}

/* ── Drawing ──────────────────────────────────────────────── */
function activeColor() {
  if (S.tool === 'highlighter') {
    const st = S.style.highlighter;
    return hsvHex(st.h, st.s, st.v);
  }
  const st = S.style.pen;
  return hsvHex(st.h, st.s, st.v);
}

function startDraw(e) {
  const note = cur();
  if (!note) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  S.penId = e.pointerId;
  stopFling();
  const pt = evPoint(e);
  S.strokeT0 = performance.now();
  S.eraseTapPt = pt;
  if (S.tool !== 'laser') beginAction();
  S.pageIndex = pageAtWorldY(pt.y);
  S.strokePage = S.pageIndex;
  updatePageLabel();

  if (S.tool === 'laser') { S.laserDrawing = false; S.laserFadeAt = 0; addLaser(e); return; }

  if (S.tool === 'eraser') {
    S.erasing = true;
    S.eraserRing = { x: pt.sx, y: pt.sy };
    const page = note.pages[clamp(pageAtWorldY(pt.y), 0, note.pages.length - 1)];
    S.eraserPage = page;
    const r = S.style.eraser.mode === 'circle' ? S.style.eraser.size : 16;
    const changed = S.style.eraser.mode === 'circle'
      ? eraseArea(page, pt, r) : eraseWhole(page, pt, r);
    S.erased = changed;
    redraw();
    return;
  }

  const st = S.style[S.tool === 'highlighter' ? 'highlighter' : 'pen'];
  S.live = {
    id: newId(),
    tool: S.tool === 'highlighter' ? 'highlighter' : 'pen',
    color: activeColor(),
    size: st.w,
    alpha: S.tool === 'highlighter' ? S.style.highlighter.a : 1,
    points: [pt]
  };
  drawOverlay();
}

function extendLive(e) {
  const pts = S.live.points;
  let added = false;
  for (const ev of coalesced(e)) {
    const raw = evPoint(ev);
    const last = pts[pts.length - 1];
    const dx = raw.x - last.x, dy = raw.y - last.y;
    const d = Math.hypot(dx, dy);
    if (d < 0.6) continue;
    // Fast Pencil moves leave gaps between samples: fill them in so the curve
    // stays round, and low-pass the pressure so the width does not jump.
    const steps = d > 10 ? Math.min(10, Math.ceil(d / 7)) : 1;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      pts.push({
        x: last.x + dx * t,
        y: last.y + dy * t,
        p: last.p + (raw.p - last.p) * t
      });
    }
    added = true;
  }
  if (added) drawOverlay();
}

function finishStroke() {
  const note = cur();
  const stroke = S.live;
  const before = S.actionBefore;
  S.live = null;
  if (!note || !stroke) return;
  const page = note.pages[clamp(S.strokePage, 0, note.pages.length - 1)];

  page.strokes.push(stroke);
  note.updatedAt = Date.now();
  endAction();

  // A quick double tap on the page swaps pen and eraser. The dot each tap leaves
  // is taken back, so the gesture never marks the paper.
  const now = performance.now();
  const pts = stroke.points;
  let spread = 0;
  for (const p of pts) spread = Math.max(spread, Math.hypot(p.x - pts[0].x, p.y - pts[0].y));
  const isTap = now - S.strokeT0 < 320 && spread < 9;
  if (stroke.tool === 'pen' && isTap) {
    const lt = S.lastTap;
    if (lt && lt.tool === 'pen' && now - lt.t < 420 &&
        Math.hypot(lt.x - pts[0].x, lt.y - pts[0].y) < 34) {
      S.lastTap = null;
      if (lt.pages) note.pages = deep(lt.pages);
      S.undo.pop();
      S.undo.pop();
      syncHistory();
      togglePenEraser();
      scheduleSave();
      redraw();
      return;
    }
    S.lastTap = { t: now, tool: 'pen', x: pts[0].x, y: pts[0].y, pages: before ? deep(before) : null };
  } else {
    S.lastTap = null;
  }

  redraw();
  scheduleSave();
}

function togglePenEraser() {
  const next = S.tool === 'pen' ? 'eraser' : 'pen';
  setTool(next);
  showHint(next === 'eraser' ? 'Double tap — eraser' : 'Double tap — pen');
}

function continueErase(e) {
  const pt = evPoint(e);
  S.eraserRing = { x: pt.sx, y: pt.sy };
  const page = S.eraserPage;
  if (page) {
    const r = S.style.eraser.mode === 'circle' ? S.style.eraser.size : 16;
    const changed = S.style.eraser.mode === 'circle'
      ? eraseArea(page, pt, r) : eraseWhole(page, pt, r);
    S.erased = S.erased || changed;
  }
  redraw();
}
function finishErase() {
  S.erasing = false;
  S.eraserRing = null;
  const erased = S.erased;
  S.erased = false;
  if (erased) {
    endAction();
    scheduleSave();
  } else {
    S.actionBefore = null;
    // An empty eraser tap counts toward the double tap that brings the pen back.
    const now = performance.now();
    const pt = S.eraseTapPt;
    if (pt && now - S.strokeT0 < 320) {
      const lt = S.lastTap;
      if (lt && lt.tool === 'eraser' && now - lt.t < 420 &&
          Math.hypot(lt.x - pt.x, lt.y - pt.y) < 34) {
        S.lastTap = null;
        togglePenEraser();
      } else {
        S.lastTap = { t: now, tool: 'eraser', x: pt.x, y: pt.y, pages: null };
      }
    }
  }
  redraw();
}

/* ── Laser ────────────────────────────────────────────────── */
function addLaser(e) {
  const r = canvas.getBoundingClientRect();
  const pt = { x: e.clientX - r.left, y: e.clientY - r.top };
  if (!S.laserDrawing) {
    S.laserStrokes.push([pt]);
    S.laserDrawing = true;
  } else {
    S.laserStrokes[S.laserStrokes.length - 1].push(pt);
  }
  S.laserFadeAt = 0; // drawing again holds the whole trail at full strength
  if (!S.laserRAF) S.laserRAF = requestAnimationFrame(laserTick);
  drawOverlay();
}
function finishLaser() {
  if (!S.laserStrokes.length) { S.laserDrawing = false; return; }
  S.laserDrawing = false;
  S.laserFadeAt = performance.now();
  if (!S.laserRAF) S.laserRAF = requestAnimationFrame(laserTick);
}
function laserTick() {
  S.laserRAF = 0;
  const life = S.style.laser.seconds * 1000;
  if (S.laserFadeAt && performance.now() - S.laserFadeAt >= life) {
    S.laserStrokes = [];
    S.laserFadeAt = 0;
    drawOverlay();
    return;
  }
  drawOverlay();
  if (S.laserStrokes.length) S.laserRAF = requestAnimationFrame(laserTick);
}

/* ── Lasso ────────────────────────────────────────────────── */
function lassoDown(e) {
  const note = cur();
  if (!note) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  S.penId = e.pointerId;
  const pt = evPoint(e);

  // grab a handle of the current selection
  if (S.sel) {
    const b = selScreenRect();
    if (b) {
      const handles = handlePoints(b);
      for (const h of handles) {
        if (Math.hypot(h.x - pt.sx, h.y - pt.sy) < 26) {
          beginAction();
          const b0 = boundsOf(S.sel.origin);
          const ax = h.nw ? b0.x + b0.w : b0.x;
          const ay = h.nh ? b0.y + b0.h : b0.y;
          S.lassoDrag = {
            mode: 'resize', corner: h, before: deep(S.sel.origin),
            ax, ay, d0: Math.max(1, Math.hypot(pt.x - ax, pt.y - ay))
          };
          return;
        }
      }
      if (pt.sx >= b.x && pt.sx <= b.x + b.w && pt.sy >= b.y && pt.sy <= b.y + b.h) {
        beginAction();
        S.lassoDrag = { mode: 'move', start: pt, before: deep(S.sel.origin) };
        return;
      }
    }
    S.sel = null;
  }

  S.lassoDrag = { mode: S.style.lasso.mode, path: [], rect: null, start: pt, page: pageAtWorldY(pt.y) };
  if (S.style.lasso.mode === 'rect') {
    S.lassoDrag.rect = { x0: pt.sx, y0: pt.sy, x1: pt.sx, y1: pt.sy };
  } else {
    S.lassoDrag.path.push(pt);
  }
  drawOverlay();
}

function moveLasso(e) {
  const pt = evPoint(e);
  const d = S.lassoDrag;
  if (d.mode === 'move') {
    const dx = pt.x - d.start.x;
    const dy = pt.y - d.start.y;
    applyTransformToSelection(d.before, 0, 0, 1, 1, dx, dy);
    redraw();
    return;
  }
  if (d.mode === 'resize') {
    // Uniform scale: the selected handwriting keeps its shape and proportions.
    const s = clamp(Math.hypot(pt.x - d.ax, pt.y - d.ay) / d.d0, 0.1, 12);
    applyTransformToSelection(d.before, d.ax, d.ay, s, s, 0, 0);
    redraw();
    return;
  }
  if (d.mode === 'rect') {
    d.rect.x1 = pt.sx; d.rect.y1 = pt.sy;
  } else {
    const last = d.path[d.path.length - 1];
    if (!last || Math.hypot(pt.sx - last.sx, pt.sy - last.sy) > 3) d.path.push(pt);
  }
  drawOverlay();
}

function applyTransformToSelection(originStrokes, ax, ay, sx, sy, tx, ty) {
  const page = cur().pages[S.sel.page];
  const map = new Map(originStrokes.map((s) => [s.id, s]));
  for (const s of page.strokes) {
    const o = map.get(s.id);
    if (!o) continue;
    s.points = o.points.map((p) => ({
      x: ax + (p.x - ax) * sx + tx,
      y: ay + (p.y - ay) * sy + ty,
      p: p.p
    }));
    if (sx !== 1 || sy !== 1) s.size = Math.max(0.8, o.size * sx);
  }
  const strokes = page.strokes.filter((s) => S.sel.ids.has(s.id));
  S.sel.bounds = boundsOf(strokes) || S.sel.bounds;
}

function endLasso() {
  const d = S.lassoDrag;
  S.lassoDrag = null;
  const note = cur();
  if (!d || !note) return;

  if (d.mode === 'move' || d.mode === 'resize') {
    endAction();
    const selPage = note.pages[S.sel.page];
    S.sel.origin = deep(selPage.strokes.filter((s) => S.sel.ids.has(s.id)));
    S.sel.bounds = boundsOf(selPage.strokes.filter((s) => S.sel.ids.has(s.id))) || S.sel.bounds;
    scheduleSave();
    redraw();
    return;
  }
  if (d.mode === 'rect' && d.rect) {
    const a = toWorld(canvas.getBoundingClientRect().left + Math.min(d.rect.x0, d.rect.x1),
      canvas.getBoundingClientRect().top + Math.min(d.rect.y0, d.rect.y1));
    const b = toWorld(canvas.getBoundingClientRect().left + Math.max(d.rect.x0, d.rect.x1),
      canvas.getBoundingClientRect().top + Math.max(d.rect.y0, d.rect.y1));
    const page = pageAtWorldY(a.y);
    const top = pageTop(page);
    selectByRect(page, { x0: a.x, x1: b.x, y0: a.y - top, y1: b.y - top });
  } else if (d.path && d.path.length > 2) {
    const page = pageAtWorldY(d.path[0].y);
    const top = pageTop(page);
    const poly = d.path.map((p) => ({ x: p.x, y: p.y - top }));
    selectByPolygon(page, poly);
  }
  redraw();
}

/* ── Multi-touch gestures ─────────────────────────────────── */
function startGesture() {
  // A palm touching down next to the Pencil must never throw the word away.
  if (S.live) { finishStroke(); return; }
  if (S.fingerNav) { S.fingerNav = null; }
  const pts = [...S.pointers.values()];
  const a = pts[0], b = pts[1];
  S.gesture = {
    d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    scale0: S.cam.scale,
    mx: (a.x + b.x) / 2,
    my: (a.y + b.y) / 2,
    cx: S.cam.x,
    cy: S.cam.y,
    maxFingers: S.pointers.size,
    moved: 0,
    t0: performance.now()
  };
  redraw();
}

function moveGesture() {
  const g = S.gesture;
  if (!g) return;
  const pts = [...S.pointers.values()];
  g.maxFingers = Math.max(g.maxFingers, pts.length);
  if (pts.length < 2) return;
  const a = pts[0], b = pts[1];
  const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  g.moved = Math.max(g.moved, Math.hypot(mx - g.mx, my - g.my), Math.abs(d - g.d0));

  const r = canvas.getBoundingClientRect();
  const worldX = (g.mx - r.left) / g.scale0 + g.cx;
  const worldY = (g.my - r.top) / g.scale0 + g.cy;
  const scale = clamp(g.scale0 * (d / g.d0), S.view.w / PW * 0.55, 6);
  S.cam.scale = scale;
  S.cam.x = worldX - (mx - r.left) / scale;
  S.cam.y = worldY - (my - r.top) / scale;
  clampCam();
  showZoom();
  scheduleRedraw();
}

function endGesture() {
  const g = S.gesture;
  if (!g) return;
  S.gesture = null;
  const quick = performance.now() - g.t0 < 340 && g.moved < 14;
  if (quick && g.maxFingers === 2) undo();
  else if (quick && g.maxFingers === 3) redo();
  else {
    S.pageIndex = pageAtWorldY(S.cam.y + 10);
    updatePageLabel();
  }
}

function camTargetForPage(i) {
  const n = cur();
  if (!n) return -60;
  const totalH = worldHeight(n.pages.length);
  const maxY = Math.max(0, totalH - S.view.h / S.cam.scale) + 60;
  return clamp(pageTop(i) - 8, -60, Math.max(-60, maxY));
}

function animateCameraTo(y, ms) {
  cancelAnimationFrame(S.camAnim);
  const y0 = S.cam.y;
  const t0 = performance.now();
  const dur = ms || 380;
  const step = (now) => {
    const k = clamp((now - t0) / dur, 0, 1);
    const ease = 1 - Math.pow(1 - k, 3);
    S.cam.y = y0 + (y - y0) * ease;
    clampCam();
    redraw();
    if (k < 1) S.camAnim = requestAnimationFrame(step);
  };
  S.camAnim = requestAnimationFrame(step);
}

/* one-finger pan with glide (momentum), and a deliberate pull for a new page */
let fling = null;
let flingRAF = 0;

function stopFling() {
  fling = null;
  if (flingRAF) { cancelAnimationFrame(flingRAF); flingRAF = 0; }
}
function startFling(vx, vy) {
  fling = { vx, vy, last: performance.now() };
  if (!flingRAF) flingRAF = requestAnimationFrame(flingTick);
}
function flingTick(now) {
  flingRAF = 0;
  if (!fling) return;
  const dt = Math.min(64, now - fling.last);
  fling.last = now;
  const bx = S.cam.x, by = S.cam.y;
  S.cam.x -= (fling.vx * dt) / S.cam.scale;
  S.cam.y -= (fling.vy * dt) / S.cam.scale;
  clampCam();
  const hitEdge = Math.abs(S.cam.x - bx) < 0.05 && Math.abs(S.cam.y - by) < 0.05;
  scheduleRedraw();
  const decay = Math.exp(-dt / 300);
  fling.vx *= decay;
  fling.vy *= decay;
  if (hitEdge || Math.hypot(fling.vx, fling.vy) < 0.03) { fling = null; return; }
  flingRAF = requestAnimationFrame(flingTick);
}

function startFingerNav(e) {
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  stopFling();
  cancelAnimationFrame(S.camAnim);
  const rect = canvas.getBoundingClientRect();
  S.fingerNav = {
    id: e.pointerId,
    sx: e.clientX, sy: e.clientY,
    cx: S.cam.x, cy: S.cam.y,
    atBottom: atBottomOfDoc(),
    nearBottom: (e.clientY - rect.top) > S.view.h * 0.45,
    pulled: 0,
    samples: [{ t: performance.now(), x: e.clientX, y: e.clientY }]
  };
}
function atBottomOfDoc() {
  const n = cur();
  if (!n) return false;
  const totalH = worldHeight(n.pages.length);
  const visH = S.view.h / S.cam.scale;
  return S.cam.y + visH >= totalH - 8;
}
function moveFingerNav(e) {
  const f = S.fingerNav;
  if (!f) return;
  const dx = e.clientX - f.sx;
  const dy = e.clientY - f.sy;
  const now = performance.now();
  f.samples.push({ t: now, x: e.clientX, y: e.clientY });
  while (f.samples.length > 2 && now - f.samples[0].t > 120) f.samples.shift();

  if (f.atBottom && f.nearBottom && dy < -6 && Math.abs(dy) > Math.abs(dx) * 1.4) {
    const raw = -dy;
    // Deliberate pull: the first stretch follows the finger, then it resists, so
    // a stray swipe can never add a page by accident.
    const eff = raw < 80 ? raw : 80 + (raw - 80) * 0.45;
    f.pulled = Math.max(f.pulled, eff);
    cueEl.classList.toggle('show', f.pulled > 26);
    cueEl.textContent = f.pulled > 130 ? '↑ Release to add a page' : '↑ Pull further for a new page';
    if (f.pulled > 175) {
      cueEl.classList.remove('show');
      f.pulled = 0;
      f.atBottom = false;
      addPage(true, true);
    }
    return;
  }
  if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
    S.cam.x = f.cx - dx / S.cam.scale;
    S.cam.y = f.cy - dy / S.cam.scale;
    clampCam();
    scheduleRedraw();
  }
}
function endFingerNav() {
  cueEl.classList.remove('show');
  cueEl.textContent = '↑ Pull up for a new page';
  const f = S.fingerNav;
  S.fingerNav = null;
  if (f && f.samples.length > 1) {
    const s = f.samples;
    const first = s[0], last = s[s.length - 1];
    const dt = Math.max(1, last.t - first.t);
    // A flick carries on: how fast it keeps going follows the glide speed.
    startFling((last.x - first.x) / dt, (last.y - first.y) / dt);
  }
  S.pageIndex = pageAtWorldY(S.cam.y + 10);
  updatePageLabel();
}

/* ── Tool switching ───────────────────────────────────────── */
function setTool(tool) {
  S.tool = tool;
  document.querySelectorAll('.tool').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.tool === tool ? 'true' : 'false');
  });
  if (tool !== 'lasso') S.sel = null;
  closeToolOpts();
  syncColorDot();
  drawOverlay();
}
function syncColorDot() {
  const dot = $('#colorDot');
  dot.style.background = activeColor();
  const st = S.style[S.tool === 'highlighter' ? 'highlighter' : 'pen'];
  $('#sizeDot').style.width = clamp(st.w * 0.85, 6, 24) + 'px';
  $('#sizeDot').style.height = clamp(st.w * 0.85, 6, 24) + 'px';
}

function syncToolOpts() {
  const t = S.tool;
  let html = '';
  if (t === 'highlighter') {
    const st = S.style.highlighter;
    html += `<label class="slider-row"><span>Width</span>
      <input type="range" min="6" max="48" step="1" value="${st.w}" data-opt="w">
      <output>${Math.round(st.w)}</output></label>
      <label class="slider-row"><span>Opacity</span>
      <input type="range" min="2" max="100" step="1" value="${Math.round(st.a * 100)}" data-opt="a">
      <output>${Math.round(st.a * 100)}%</output></label>
      <button type="button" class="opt-btn" data-opt="colour">Colour</button>`;
  } else if (t === 'eraser') {
    html += `<div class="seg">
        <button type="button" data-eraser="stroke" aria-pressed="${S.style.eraser.mode === 'stroke'}">Whole stroke</button>
        <button type="button" data-eraser="circle" aria-pressed="${S.style.eraser.mode === 'circle'}">Circle</button>
      </div>
      <label class="slider-row"><span>Size</span>
        <input type="range" min="8" max="120" step="2" value="${S.style.eraser.size}" data-opt="esize">
        <output>${Math.round(S.style.eraser.size)}</output></label>`;
  } else if (t === 'laser') {
    html += `<label class="slider-row"><span>Width</span>
        <input type="range" min="2" max="30" step="1" value="${S.style.laser.size}" data-opt="lsize">
        <output>${Math.round(S.style.laser.size)}</output></label>
      <label class="slider-row"><span>Fade</span>
        <input type="range" min="0.1" max="15" step="0.1" value="${S.style.laser.seconds}" data-opt="laser">
        <output>${S.style.laser.seconds.toFixed(1)}s</output></label>`;
  } else if (t === 'lasso') {
    html += `<div class="seg">
        <button type="button" data-lasso="free" aria-pressed="${S.style.lasso.mode === 'free'}">Freeform</button>
        <button type="button" data-lasso="rect" aria-pressed="${S.style.lasso.mode === 'rect'}">Rectangle</button>
      </div>`;
  }
  toolOpts.innerHTML = html;
}

function openToolOpts() {
  syncToolOpts();
  toolOpts.classList.add('open');
}
function closeToolOpts() {
  toolOpts.classList.remove('open');
  toolOpts.innerHTML = '';
}
function toggleToolOpts() {
  if (toolOpts.classList.contains('open')) closeToolOpts();
  else openToolOpts();
}

toolOpts.addEventListener('input', (e) => {
  const el = e.target;
  const opt = el.dataset.opt;
  if (!opt) return;
  const v = Number(el.value);
  if (opt === 'w') { S.style[S.tool === 'highlighter' ? 'highlighter' : 'pen'].w = v; }
  else if (opt === 'a') { S.style.highlighter.a = v / 100; }
  else if (opt === 'esize') { S.style.eraser.size = v; }
  else if (opt === 'lsize') { S.style.laser.size = v; }
  else if (opt === 'laser') { S.style.laser.seconds = v; }
  const out = el.parentElement.querySelector('output');
  if (out) {
    if (opt === 'a') out.textContent = v + '%';
    else if (opt === 'laser') out.textContent = v.toFixed(1) + 's';
    else out.textContent = Math.round(v);
  }
  syncColorDot();
  lsSet(LS_STYLE, JSON.stringify(S.style));
});

toolOpts.addEventListener('click', (e) => {
  if (e.target.closest('[data-opt="colour"]')) { closeToolOpts(); openStyle(); return; }
  const eb = e.target.closest('[data-eraser]');
  if (eb) { S.style.eraser.mode = eb.dataset.eraser; syncToolOpts(); return; }
  const lb = e.target.closest('[data-lasso]');
  if (lb) { S.style.lasso.mode = lb.dataset.lasso; syncToolOpts(); return; }
  const sa = e.target.closest('[data-selact]');
  if (sa) { selectionAction(sa.dataset.selact); return; }
});

function selectionAction(kind) {
  const note = cur();
  if (!note || !S.sel) return;
  const page = note.pages[S.sel.page];
  const picked = page.strokes.filter((s) => S.sel.ids.has(s.id));
  beginAction();
  if (kind === 'dup') {
    const copies = picked.map((s) => ({ ...deep(s), id: newId(), points: s.points.map((p) => ({ ...p, x: p.x + 40, y: p.y + 40 })) }));
    page.strokes.push(...copies);
    applySelection(S.sel.page, new Set(copies.map((s) => s.id)));
  } else if (kind === 'del') {
    page.strokes = page.strokes.filter((s) => !S.sel.ids.has(s.id));
    S.sel = null;
  }
  endAction();
  redraw();
  scheduleSave();
  syncToolOpts();
}

/* ── Pages ────────────────────────────────────────────────── */
function addPage(afterCurrent, animate) {
  const note = cur();
  if (!note) return;
  beginAction();
  const at = afterCurrent ? S.pageIndex + 1 : note.pages.length;
  note.pages.splice(at, 0, makePage());
  note.updatedAt = Date.now();
  endAction();
  S.pageIndex = at;
  scheduleSave();
  updatePageLabel();
  const target = camTargetForPage(at);
  if (animate) animateCameraTo(target, 460);
  else { S.cam.y = target; clampCam(); redraw(); }
}

/* ── Library ──────────────────────────────────────────────── */
function renderLibrary() {
  const notes = S.notes.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  emptyState.hidden = notes.length > 0;
  gridEl.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const note of notes) {
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.noteId = note.id;
    card.innerHTML =
      '<button class="card-open" type="button" data-open="' + note.id + '">' +
        '<div class="thumb">' +
          (note.thumb ? '<img alt="" src="' + note.thumb + '">' : '<div class="thumb-blank"></div>') +
        '</div>' +
        '<div class="card-title">' + esc(note.title || 'Untitled note') + '</div>' +
        '<div class="card-meta">' + (note.pages ? note.pages.length + (note.pages.length === 1 ? ' page · ' : ' pages · ') : '') + formatDate(note.updatedAt) + '</div>' +
      '</button>';
    frag.appendChild(card);
  }
  gridEl.appendChild(frag);
}

/* Long-press a note for its actions (download, delete). */
let cardPress = null;
let cardSuppress = false;

gridEl.addEventListener('pointerdown', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.noteId;
  if (!id) return;
  clearTimeout(cardPress && cardPress.timer);
  cardSuppress = false;
  cardPress = {
    id, x: e.clientX, y: e.clientY, moved: false,
    timer: setTimeout(() => {
      if (!cardPress || cardPress.moved) return;
      cardSuppress = true;
      if (navigator.vibrate) { try { navigator.vibrate(8); } catch (err) { /* ignore */ } }
      openNoteMenu(cardPress.id);
    }, 420)
  };
});

gridEl.addEventListener('pointermove', (e) => {
  if (!cardPress) return;
  if (Math.hypot(e.clientX - cardPress.x, e.clientY - cardPress.y) > 12) {
    cardPress.moved = true;
    clearTimeout(cardPress.timer);
  }
});

['pointerup', 'pointercancel'].forEach((evt) => {
  gridEl.addEventListener(evt, () => {
    if (cardPress) clearTimeout(cardPress.timer);
    cardPress = null;
  });
});

gridEl.addEventListener('click', (e) => {
  if (cardSuppress) { cardSuppress = false; e.preventDefault(); return; }
  const open = e.target.closest('[data-open]');
  if (open) openNote(open.getAttribute('data-open'));
});

/* ── Note actions menu + confirm dialog ───────────────────── */
let noteMenuId = null;

function openNoteMenu(id) {
  const note = S.notes.find((n) => n.id === id);
  if (!note) return;
  noteMenuId = id;
  $('#noteMenuName').textContent = note.title || 'Untitled note';
  const sheet = $('#noteMenu');
  const bd = $('#noteMenuBackdrop');
  sheet.inert = false;
  bd.hidden = false; bd.classList.remove('hidden');
  requestAnimationFrame(() => sheet.classList.add('open'));
}

function closeNoteMenu() {
  const sheet = $('#noteMenu');
  sheet.classList.remove('open');
  sheet.inert = true;
  const bd = $('#noteMenuBackdrop');
  bd.classList.add('hidden');
  setTimeout(() => { bd.hidden = true; }, 260);
}

let confirmResolve = null;
function askConfirm(title, text, okLabel) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmYes').textContent = okLabel || 'Delete';
    const m = $('#confirmDialog'), bd = $('#confirmBackdrop');
    m.inert = false;
    m.hidden = false; m.classList.remove('hidden');
    bd.hidden = false; bd.classList.remove('hidden');
    requestAnimationFrame(() => m.classList.add('open'));
  });
}

function closeConfirm(result) {
  const m = $('#confirmDialog'), bd = $('#confirmBackdrop');
  m.classList.remove('open');
  m.inert = true;
  bd.classList.add('hidden');
  setTimeout(() => { m.hidden = true; bd.hidden = true; }, 200);
  const r = confirmResolve;
  confirmResolve = null;
  if (typeof r === 'function') r(result);
}

function downloadNote(note) {
  const pages = note.pages && note.pages.length ? note.pages : [makePage()];
  const gap = 32;
  const totalH = pages.length * PH + (pages.length - 1) * gap;
  const c = document.createElement('canvas');
  c.width = PW;
  c.height = totalH;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, PW, totalH);
  pages.forEach((p, i) => {
    g.drawImage(renderPageToCanvas(p, note.paper || 'lined', PW, false), 0, i * (PH + gap));
  });
  c.toBlob((blob) => {
    if (!blob) { showHint('Could not export this note.'); return; }
    const base = (note.title || 'note').replace(/[^\w\s-]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'note';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = base + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showHint('Saving PNG to Files…');
  }, 'image/png');
}

async function deleteNoteWithConfirm(id) {
  const note = S.notes.find((n) => n.id === id);
  if (!note) return;
  const ok = await askConfirm('Delete this note?', '"' + (note.title || 'Untitled note') + '" and all its pages will be removed. This cannot be undone.', 'Delete');
  if (!ok) return;
  await removeNote(id);
  renderLibrary();
  showHint('Note deleted');
}

$('#noteMenuBackdrop').addEventListener('click', closeNoteMenu);
$('#noteCancel').addEventListener('click', closeNoteMenu);
$('#noteDownload').addEventListener('click', () => {
  const note = S.notes.find((n) => n.id === noteMenuId);
  closeNoteMenu();
  if (note) downloadNote(note);
});
$('#noteDelete').addEventListener('click', () => {
  const id = noteMenuId;
  closeNoteMenu();
  setTimeout(() => deleteNoteWithConfirm(id), 240);
});
$('#confirmYes').addEventListener('click', () => closeConfirm(true));
$('#confirmNo').addEventListener('click', () => closeConfirm(false));
$('#confirmBackdrop').addEventListener('click', () => closeConfirm(false));

/* ── Colour picker ────────────────────────────────────────── */
const wheel = $('#wheel');
const sv = $('#sv');
const wctx = wheel.getContext('2d');
const sctx = sv.getContext('2d');
let pickerTarget = 'pen';

function drawWheel() {
  const size = wheel.width;
  const c = size / 2;
  const outer = c - 6;
  const inner = outer - 30;
  const img = wctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - c, dy = y - c;
      const r = Math.hypot(dx, dy);
      const i = (y * size + x) * 4;
      if (r > outer || r < inner - 1) { img.data[i + 3] = 0; continue; }
      const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
      const [R, G, B] = hsvToRgb(h, 1, 1);
      img.data[i] = R; img.data[i + 1] = G; img.data[i + 2] = B;
      img.data[i + 3] = r > outer - 1 ? 0 : (r < inner ? Math.round(255 * (r - inner + 1)) : 255);
    }
  }
  wctx.putImageData(img, 0, 0);
}

function drawSV(h) {
  const w = sv.width, hh = sv.height;
  sctx.clearRect(0, 0, w, hh);
  sctx.fillStyle = hsvHex(h, 1, 1);
  sctx.fillRect(0, 0, w, hh);
  const gw = sctx.createLinearGradient(0, 0, w, 0);
  gw.addColorStop(0, 'rgba(255,255,255,1)');
  gw.addColorStop(1, 'rgba(255,255,255,0)');
  sctx.fillStyle = gw;
  sctx.fillRect(0, 0, w, hh);
  const gb = sctx.createLinearGradient(0, 0, 0, hh);
  gb.addColorStop(0, 'rgba(0,0,0,0)');
  gb.addColorStop(1, 'rgba(0,0,0,1)');
  sctx.fillStyle = gb;
  sctx.fillRect(0, 0, w, hh);
}

function pickerState() {
  return S.style[S.tool === 'highlighter' ? 'highlighter' : 'pen'];
}

function syncPicker() {
  const st = pickerState();
  pickerTarget = S.tool === 'highlighter' ? 'highlighter' : 'pen';
  drawSV(st.h);
  $('#pickPreview').style.background = hsvHex(st.h, st.s, st.v);
  $('#widthRange').value = st.w;
  $('#widthOut').textContent = st.w;
  $('#opacityRange').value = Math.round(st.a * 100);
  $('#opacityOut').textContent = Math.round(st.a * 100) + '%';
  $('#laserRange').value = S.style.laser.seconds;
  $('#laserOut').textContent = S.style.laser.seconds.toFixed(1) + 's';
  $('#opacityRow').hidden = pickerTarget !== 'highlighter';
  $('#laserRow').hidden = true;
}

function pickFromWheel(e) {
  const r = wheel.getBoundingClientRect();
  const cx = (e.clientX - r.left) * (wheel.width / r.width);
  const cy = (e.clientY - r.top) * (wheel.height / r.height);
  const c = wheel.width / 2;
  const h = ((Math.atan2(cy - c, cx - c) * 180) / Math.PI + 360) % 360;
  const st = pickerState();
  st.h = h;
  drawSV(h);
  $('#pickPreview').style.background = hsvHex(st.h, st.s, st.v);
  syncColorDot();
  lsSet(LS_STYLE, JSON.stringify(S.style));
}
function pickFromSV(e) {
  const r = sv.getBoundingClientRect();
  const x = clamp((e.clientX - r.left) / r.width, 0, 1);
  const y = clamp((e.clientY - r.top) / r.height, 0, 1);
  const st = pickerState();
  st.s = x;
  st.v = 1 - y;
  $('#pickPreview').style.background = hsvHex(st.h, st.s, st.v);
  syncColorDot();
  lsSet(LS_STYLE, JSON.stringify(S.style));
}

let wheelDrag = false, svDrag = false;
wheel.addEventListener('pointerdown', (e) => { wheelDrag = true; wheel.setPointerCapture(e.pointerId); pickFromWheel(e); e.preventDefault(); });
wheel.addEventListener('pointermove', (e) => { if (wheelDrag) pickFromWheel(e); });
wheel.addEventListener('pointerup', () => { wheelDrag = false; });
sv.addEventListener('pointerdown', (e) => { svDrag = true; sv.setPointerCapture(e.pointerId); pickFromSV(e); e.preventDefault(); });
sv.addEventListener('pointermove', (e) => { if (svDrag) pickFromSV(e); });
sv.addEventListener('pointerup', () => { svDrag = false; });

['#widthRange', '#opacityRange', '#laserRange'].forEach((sel) => {
  $(sel).addEventListener('input', (e) => {
    const v = Number(e.target.value);
    const st = pickerState();
    if (sel === '#widthRange') { st.w = v; $('#widthOut').textContent = v; }
    else if (sel === '#opacityRange') { st.a = v / 100; $('#opacityOut').textContent = v + '%'; }
    else { S.style.laser.seconds = v; $('#laserOut').textContent = v.toFixed(1) + 's'; }
    syncColorDot();
    syncToolOpts();
    lsSet(LS_STYLE, JSON.stringify(S.style));
  });
});

const PRESETS = ['#1b1a18', '#2f6fe0', '#c9352c', '#17845a', '#e08329', '#7a3cc4', '#d0437f', '#e8b52e', '#0f9aa8', '#ffffff'];
function renderPresets() {
  const box = $('#presets');
  box.innerHTML = '';
  for (const hex of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.background = hex;
    b.setAttribute('aria-label', 'Colour ' + hex);
    b.addEventListener('click', () => {
      const hsv = hexToHsv(hex);
      const st = pickerState();
      st.h = hsv.h; st.s = hsv.s; st.v = hsv.v;
      drawSV(st.h);
      $('#pickPreview').style.background = hex;
      syncColorDot();
      lsSet(LS_STYLE, JSON.stringify(S.style));
    });
    box.appendChild(b);
  }
}

function openStyle() {
  syncPicker();
  renderPresets();
  const sheet = $('#styleSheet');
  sheet.inert = false;
  $('#styleBackdrop').hidden = false;
  $('#styleBackdrop').classList.remove('hidden');
  requestAnimationFrame(() => sheet.classList.add('open'));
}
function closeStyle() {
  const sheet = $('#styleSheet');
  sheet.classList.remove('open');
  sheet.inert = true;
  const bd = $('#styleBackdrop');
  bd.classList.add('hidden');
  setTimeout(() => { bd.hidden = true; }, 260);
}

/* ── Options sheet ────────────────────────────────────────── */
function openSheet() {
  syncPaper();
  $('#pencilToggle').checked = S.pencilOnly;
  document.querySelectorAll('[data-theme-opt]').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.themeOpt === S.theme ? 'true' : 'false');
  });
  const sheet = $('#sheet');
  sheet.inert = false;
  const bd = $('#sheetBackdrop');
  bd.hidden = false; bd.classList.remove('hidden');
  requestAnimationFrame(() => sheet.classList.add('open'));
}
function closeSheet() {
  const sheet = $('#sheet');
  sheet.classList.remove('open');
  sheet.inert = true;
  const bd = $('#sheetBackdrop');
  bd.classList.add('hidden');
  setTimeout(() => { bd.hidden = true; }, 260);
}

function syncPaper() {
  const note = cur();
  const paper = note ? (note.paper || 'lined') : 'lined';
  document.querySelectorAll('#paperSeg button').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.paper === paper ? 'true' : 'false');
  });
}

/* ── Overview grid ────────────────────────────────────────── */
const ov = $('#overview');
const ovGrid = $('#ovGrid');
let ovSelected = new Set();
let ovSelecting = false;
let ovColumns = 3;
let ovDrag = null;

function openOverview() {
  const note = cur();
  if (!note) return;
  ovSelected = new Set();
  ovSelecting = false;
  ov.hidden = false;
  ov.classList.remove('hidden');
  renderOverview();
}
function closeOverview() {
  ov.classList.add('hidden');
  ov.hidden = true;
}

function renderOverview() {
  const note = cur();
  if (!note) return;
  ovGrid.style.gridTemplateColumns = `repeat(${ovColumns}, 1fr)`;
  ovGrid.innerHTML = '';
  note.pages.forEach((page, i) => {
    const cell = document.createElement('div');
    cell.className = 'ov-page' + (ovSelected.has(page.id) ? ' selected' : '') + (i === S.pageIndex ? ' current' : '');
    cell.dataset.pageId = page.id;
    cell.dataset.index = String(i);
    const c = renderPageToCanvas(page, note.paper || 'lined', 240);
    const img = document.createElement('canvas');
    img.width = c.width; img.height = c.height;
    img.getContext('2d').drawImage(c, 0, 0);
    cell.appendChild(img);
    const num = document.createElement('span');
    num.className = 'ov-num';
    num.textContent = String(i + 1);
    cell.appendChild(num);
    const chk = document.createElement('span');
    chk.className = 'ov-check';
    cell.appendChild(chk);
    ovGrid.appendChild(cell);
  });
  $('#ovCount').textContent = note.pages.length + (note.pages.length === 1 ? ' page' : ' pages');
  $('#ovSelect').setAttribute('aria-pressed', ovSelecting ? 'true' : 'false');
  $('#ovSelect').textContent = ovSelecting ? 'Done' : 'Select';
  const has = ovSelected.size > 0;
  $('#ovDup').disabled = !has;
  $('#ovCopy').disabled = !has;
  $('#ovDel').disabled = !has;
  $('#ovPaste').disabled = !pageClipboard.length;
}

function ovPageCells() { return [...ovGrid.querySelectorAll('.ov-page')]; }

ovGrid.addEventListener('pointerdown', (e) => {
  const cell = e.target.closest('.ov-page');
  if (!cell) return;
  const id = cell.dataset.pageId;
  const idx = Number(cell.dataset.index);
  ovDrag = { id, idx, cell, sx: e.clientX, sy: e.clientY, moved: false, lifting: false, history: false, timer: 0 };
  // Long-press picks the page up; from there it follows the finger.
  ovDrag.timer = setTimeout(() => {
    if (!ovDrag || ovDrag.moved) return;
    ovDrag.lifting = true;
    ovDrag.cell.classList.add('dragging');
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch (err) { /* ignore */ } }
    showHint('Move the page, then let go');
  }, 260);
});

ovGrid.addEventListener('pointermove', (e) => {
  if (!ovDrag) return;
  if (!ovDrag.lifting) {
    if (Math.hypot(e.clientX - ovDrag.sx, e.clientY - ovDrag.sy) > 10) {
      ovDrag.moved = true;
      clearTimeout(ovDrag.timer);
    }
    return;
  }
  const note = cur();
  if (!note) return;
  const over = document.elementFromPoint(e.clientX, e.clientY);
  const cell = over && over.closest('.ov-page');
  if (!cell) return;
  const to = Number(cell.dataset.index);
  if (Number.isNaN(to) || to === ovDrag.idx) return;
  if (!ovDrag.history) { beginAction(); ovDrag.history = true; }
  const [p] = note.pages.splice(ovDrag.idx, 1);
  note.pages.splice(to, 0, p);
  note.updatedAt = Date.now();
  ovDrag.idx = to;
  ovDrag.moved = true;
  S.pageIndex = to;
  renderOverview();
  const moved = ovGrid.querySelector('[data-page-id="' + ovDrag.id + '"]');
  if (moved) { ovDrag.cell = moved; moved.classList.add('dragging'); }
  updatePageLabel();
  redraw();
});

ovGrid.addEventListener('pointercancel', () => {
  if (!ovDrag) return;
  clearTimeout(ovDrag.timer);
  if (ovDrag.history) endAction();
  ovDrag = null;
  renderOverview();
});

ovGrid.addEventListener('pointerup', (e) => {
  if (!ovDrag) return;
  const d = ovDrag;
  clearTimeout(d.timer);
  ovDrag = null;
  if (d.cell) d.cell.classList.remove('dragging');

  if (d.history) { endAction(); scheduleSave(); showHint('Page moved'); return; }
  if (d.lifting) { renderOverview(); return; }
  if (d.moved) { renderOverview(); return; }

  const note = cur();
  if (!note) return;
  if (ovSelecting) {
    if (ovSelected.has(d.id)) ovSelected.delete(d.id); else ovSelected.add(d.id);
    renderOverview();
  } else {
    S.pageIndex = d.idx;
    closeOverview();
    fitPage(d.idx);
  }
});

function movePage(from, to) {
  const note = cur();
  if (!note || from === to) return;
  beginAction();
  const [p] = note.pages.splice(from, 1);
  note.pages.splice(to, 0, p);
  note.updatedAt = Date.now();
  endAction();
  S.pageIndex = to;
  updatePageLabel();
  scheduleSave();
  renderOverview();
  redraw();
}

let pageClipboard = [];

function selectedIndexes() {
  const note = cur();
  if (!note) return [];
  return note.pages.map((p, i) => (ovSelected.has(p.id) ? i : -1)).filter((i) => i >= 0);
}

$('#ovSelect').addEventListener('click', () => {
  ovSelecting = !ovSelecting;
  if (!ovSelecting) ovSelected = new Set();
  renderOverview();
});
$('#ovClose').addEventListener('click', closeOverview);
$('#ovAdd').addEventListener('click', () => {
  const note = cur();
  if (!note) return;
  const at = selectedIndexes().length ? Math.max(...selectedIndexes()) + 1 : note.pages.length;
  beginAction();
  note.pages.splice(at, 0, makePage());
  note.updatedAt = Date.now();
  endAction();
  S.pageIndex = at;
  scheduleSave();
  renderOverview();
  updatePageLabel();
  redraw();
});
$('#ovDup').addEventListener('click', () => {
  const note = cur();
  const idxs = selectedIndexes();
  if (!note || !idxs.length) return;
  beginAction();
  const copies = idxs.map((i) => ({ ...deep(note.pages[i]), id: newId() }));
  note.pages.splice(Math.max(...idxs) + 1, 0, ...copies);
  note.updatedAt = Date.now();
  endAction();
  scheduleSave();
  renderOverview();
  redraw();
});
$('#ovCopy').addEventListener('click', () => {
  const note = cur();
  const idxs = selectedIndexes();
  if (!note || !idxs.length) return;
  pageClipboard = idxs.map((i) => deep(note.pages[i]));
  showHint(pageClipboard.length + (pageClipboard.length === 1 ? ' page copied' : ' pages copied'));
  renderOverview();
});
$('#ovPaste').addEventListener('click', () => {
  const note = cur();
  if (!note || !pageClipboard.length) return;
  beginAction();
  const at = selectedIndexes().length ? Math.max(...selectedIndexes()) + 1 : note.pages.length;
  const copies = pageClipboard.map((p) => ({ ...deep(p), id: newId() }));
  note.pages.splice(at, 0, ...copies);
  note.updatedAt = Date.now();
  endAction();
  S.pageIndex = at;
  scheduleSave();
  renderOverview();
  updatePageLabel();
  redraw();
});
$('#ovDel').addEventListener('click', () => {
  const note = cur();
  const idxs = selectedIndexes();
  if (!note || !idxs.length) return;
  if (note.pages.length - idxs.length < 1) { showHint('A notebook needs at least one page.'); return; }
  beginAction();
  note.pages = note.pages.filter((p) => !ovSelected.has(p.id));
  note.updatedAt = Date.now();
  endAction();
  ovSelected = new Set();
  S.pageIndex = clamp(S.pageIndex, 0, note.pages.length - 1);
  scheduleSave();
  renderOverview();
  updatePageLabel();
  redraw();
});

// Pinch on the overview changes the column count (2 – 7).
let ovPinch = null;
ovGrid.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) {
    const [a, b] = e.touches;
    ovPinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), cols: ovColumns };
  }
}, { passive: true });
ovGrid.addEventListener('touchmove', (e) => {
  if (!ovPinch || e.touches.length !== 2) return;
  const [a, b] = e.touches;
  const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const ratio = d / ovPinch.d;
  const next = clamp(Math.round(ovPinch.cols * (1 / Math.max(0.4, ratio))), 2, 7);
  if ((ratio > 1.18 || ratio < 0.85) && next !== ovColumns) {
    ovColumns = next;
    ovGrid.style.gridTemplateColumns = `repeat(${ovColumns}, 1fr)`;
  }
  if (e.cancelable) e.preventDefault();
}, { passive: false });
ovGrid.addEventListener('touchend', () => { if (ovPinch) setTimeout(() => { ovPinch = null; }, 60); });

/* ── Theme ────────────────────────────────────────────────── */
function applyTheme(theme) {
  S.theme = theme;
  document.documentElement.dataset.theme = theme;
  lsSet(LS_THEME, theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#23252a' : '#efe9dd');
  if (cur()) { redraw(); scheduleSave(); }
  document.querySelectorAll('[data-theme-opt]').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.themeOpt === theme ? 'true' : 'false');
  });
}

/* ── UI wiring ────────────────────────────────────────────── */
document.getElementById('toolbar').addEventListener('click', (e) => {
  const t = e.target.closest('[data-tool]');
  if (t) {
    const tool = t.dataset.tool;
    if (S.tool === tool) {
      // Tapping the tool that is already on opens its own settings, so the pen
      // colour is reached from the toolbar without hunting for the dot.
      if (tool === 'pen') { closeToolOpts(); openStyle(); }
      else toggleToolOpts();
    } else {
      closeToolOpts();
      setTool(tool);
    }
    return;
  }
  if (e.target.closest('#colorBtn')) { closeToolOpts(); openStyle(); return; }
  if (e.target.closest('#sizeBtn')) { closeToolOpts(); openStyle(); return; }
});

$('#selBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-selact]');
  if (b) selectionAction(b.dataset.selact);
});

$('#undoBtn').addEventListener('click', undo);
$('#redoBtn').addEventListener('click', redo);
$('#undoBtn2').addEventListener('click', undo);
$('#redoBtn2').addEventListener('click', redo);
$('#backBtn').addEventListener('click', closeNote);
$('#newBtn').addEventListener('click', createNote);
$('#newBtn2').addEventListener('click', createNote);
$('#themeBtn').addEventListener('click', () => applyTheme(S.theme === 'dark' ? 'light' : 'dark'));
$('#overviewBtn').addEventListener('click', openOverview);
$('#menuBtn').addEventListener('click', openSheet);
$('#menuClose').addEventListener('click', closeSheet);
$('#sheetBackdrop').addEventListener('click', closeSheet);
$('#styleClose').addEventListener('click', closeStyle);
$('#styleBackdrop').addEventListener('click', closeStyle);
$('#addPageBtn').addEventListener('click', () => { closeSheet(); addPage(true, true); });

titleInput.addEventListener('input', () => {
  const note = cur();
  if (!note) return;
  note.title = titleInput.value;
  note.updatedAt = Date.now();
  scheduleSave();
});
titleInput.addEventListener('change', saveNow);
titleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === 'Escape') titleInput.blur();
});

document.querySelector('#paperSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-paper]');
  const note = cur();
  if (!b || !note) return;
  beginAction();
  note.paper = b.dataset.paper;
  note.updatedAt = Date.now();
  endAction();
  syncPaper();
  redraw();
  scheduleSave();
});

document.querySelector('#themeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme-opt]');
  if (b) applyTheme(b.dataset.themeOpt);
});

$('#pencilToggle').addEventListener('change', (e) => {
  S.pencilOnly = e.target.checked;
  lsSet(LS_PENCIL, S.pencilOnly ? '1' : '0');
  showHint(S.pencilOnly
    ? 'Apple Pencil only — fingers pan, pinch and add pages.'
    : 'Fingers draw too. Two-finger pinch still zooms.');
});

function exportPng() {
  const note = cur();
  if (!note) return;
  const page = note.pages[clamp(S.pageIndex, 0, note.pages.length - 1)];
  const c = renderPageToCanvas(page, note.paper || 'lined', PW, false);
  c.toBlob((blob) => {
    if (!blob) { showHint('Could not export the page.'); return; }
    const base = (note.title || 'note').replace(/[^\w\s-]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'note';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = base + '-p' + (S.pageIndex + 1) + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showHint('Saving PNG to Files…');
  }, 'image/png');
}
$('#exportBtn').addEventListener('click', exportPng);

$('#clearBtn').addEventListener('click', async () => {
  const note = cur();
  const page = note && note.pages[S.pageIndex];
  if (!page || !page.strokes.length) { showHint('This page is already empty.'); return; }
  closeSheet();
  const ok = await askConfirm('Clear this page?', 'All ink on page ' + (S.pageIndex + 1) + ' will be removed. You can still undo it.', 'Clear');
  if (!ok) return;
  beginAction();
  page.strokes = [];
  note.updatedAt = Date.now();
  endAction();
  S.sel = null;
  redraw();
  scheduleSave();
  showHint('Page cleared — you can undo this.');
});

$('#deleteBtn').addEventListener('click', async () => {
  const note = cur();
  if (!note) return;
  closeSheet();
  const ok = await askConfirm('Delete this note?', '"' + (note.title || 'Untitled note') + '" and all its pages will be removed. This cannot be undone.', 'Delete');
  if (!ok) return;
  S.currentId = null;
  editorEl.classList.add('hidden');
  libraryEl.classList.remove('hidden');
  await removeNote(note.id);
  renderLibrary();
});

/* ── Hint toast ───────────────────────────────────────────── */
let hintTimer = 0;
function showHint(msg, ms) {
  hintEl.textContent = msg;
  hintEl.classList.add('show');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hintEl.classList.remove('show'), ms || 2600);
}
function maybeHint() {
  if (lsGet(LS_HINT) === '1') return;
  lsSet(LS_HINT, '1');
  setTimeout(() => showHint('Two fingers undo, three redo. Long-press a page in the grid to move it.', 6000), 700);
}

/* ── Lifecycle ────────────────────────────────────────────── */
let resizeTimer = 0;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!S.currentId) return;
    const keepY = S.cam.y;
    layoutCanvas();
    S.cam.y = keepY;
    clampCam();
    redraw();
  }, 120);
}
window.addEventListener('resize', onResize);
window.addEventListener('orientationchange', onResize);
if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => { if (S.currentId) onResize(); }).observe(wrap);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveNow();
});
window.addEventListener('pagehide', () => {
  const n = cur();
  if (!n) return;
  try { n.thumb = makeThumb(n); } catch (e) { /* ignore */ }
  persistNote(n);
});

['gesturestart', 'gesturechange', 'gestureend'].forEach((evt) => {
  document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
});

// Never let iOS start a text selection or the long-press callout on the canvas.
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('input, textarea')) e.preventDefault();
});
document.addEventListener('selectstart', (e) => {
  if (!e.target.closest('input, textarea')) e.preventDefault();
});

/* ── Boot ─────────────────────────────────────────────────── */
(async function boot() {
  try {
    const saved = lsGet(LS_STYLE);
    if (saved) {
      const parsed = JSON.parse(saved);
      Object.assign(S.style.pen, parsed.pen || {});
      Object.assign(S.style.highlighter, parsed.highlighter || {});
      Object.assign(S.style.eraser, parsed.eraser || {});
      Object.assign(S.style.laser, parsed.laser || {});
      Object.assign(S.style.lasso, parsed.lasso || {});
    }
  } catch (e) { /* ignore */ }

  // The first build had one fixed, very thick laser; start from a thin one.
  if (S.style.laser.size === 22) S.style.laser.size = 7;

  // Ask the browser to keep this notebook's storage permanently (iPadOS evicts
  // storage of sites that never ask).
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => { /* best effort */ });
  }

  applyTheme(S.theme);
  drawWheel();
  setTool('pen');
  syncColorDot();
  try {
    S.notes = (await loadNotes()).map(migrate);
  } catch (err) {
    console.warn('Could not load notes', err);
    S.notes = [];
  }
  renderLibrary();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache unavailable */ });
    });
  }
})();
