'use strict';

/* Inkwell — a handwritten notebook for iPad + Apple Pencil.
   Strokes are vector points in page space (1240 × 1754), so notes stay crisp
   at any size and can be re-rendered for undo, export and thumbnails. */

const PAGE_W = 1240;
const PAGE_H = 1754;
const PAPER_BG = '#fdfaf3';
const COLORS = ['#1b1a18', '#1f5fd0', '#c9352c', '#17845a', '#e08329', '#7a3cc4', '#d0437f', '#e8b52e'];
const DB_NAME = 'inkwell';
const STORE = 'notes';
const FALLBACK_KEY = 'inkwell.notes.fallback';
const PENCIL_ONLY_KEY = 'inkwell.pencilOnly';
const HINT_SEEN_KEY = 'inkwell.hintSeen';

/* ── Small helpers ─────────────────────────────────────────── */
const $ = (sel) => document.querySelector(sel);

function lsGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
}
function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function formatDate(ts) {
  if (!ts) return 'New';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return 'Today, ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

/* ── Elements ──────────────────────────────────────────────── */
const libraryEl = $('#library');
const editorEl = $('#editor');
const gridEl = $('#noteGrid');
const emptyState = $('#emptyState');
const canvas = $('#page');
const wrap = $('#canvasWrap');
const titleInput = $('#titleInput');
const colorsEl = $('#colors');
const sizesEl = $('#sizes');
const undoBtn = $('#undoBtn');
const redoBtn = $('#redoBtn');
const hintEl = $('#hint');
const sheet = $('#sheet');
const sheetBackdrop = $('#sheetBackdrop');
const paperSeg = $('#paperSeg');
const pencilToggle = $('#pencilToggle');
const ctx = canvas.getContext('2d');

const state = {
  notes: [],
  currentId: null,
  tool: 'pen',
  color: COLORS[0],
  size: 7,
  paper: 'lined',
  pencilOnly: lsGet(PENCIL_ONLY_KEY) !== '0',
  undo: [],
  redo: [],
  gestureBase: null,
  gestureChanged: false,
  pointerId: null,
  live: null,
  renderScale: 1,
  saveTimer: null
};

/* ── Storage (IndexedDB, with a localStorage fallback) ─────── */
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
    req.onblocked = () => reject(new Error('indexedDB blocked'));
  }).catch(() => {
    useFallback = true;
    return null;
  });
  return dbPromise;
}

function readFallback() {
  try { return JSON.parse(lsGet(FALLBACK_KEY) || '[]'); } catch (e) { return []; }
}
function writeFallback(notes) {
  lsSet(FALLBACK_KEY, JSON.stringify(notes));
}

function idbAll(db) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}
function idbPut(db, note) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(note);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
function idbDelete(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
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
  writeFallback(all);
}

async function removeNote(id) {
  state.notes = state.notes.filter((n) => n.id !== id);
  const db = await openDB();
  if (db && !useFallback) {
    try { await idbDelete(db, id); return; } catch (e) { useFallback = true; }
  }
  writeFallback(readFallback().filter((n) => n.id !== id));
}

/* ── Note access ───────────────────────────────────────────── */
function currentNote() {
  return state.notes.find((n) => n.id === state.currentId) || null;
}

function createNote() {
  const note = {
    id: newId(),
    title: 'Untitled note',
    paper: 'lined',
    strokes: [],
    thumb: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  state.notes.push(note);
  persistNote(note);
  openNote(note.id);
}

function openNote(id) {
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;
  clearTimeout(state.saveTimer);
  state.currentId = id;
  state.undo = [];
  state.redo = [];
  state.live = null;
  state.pointerId = null;
  state.gestureBase = null;
  state.paper = note.paper || 'lined';
  titleInput.value = note.title || '';
  libraryEl.classList.add('hidden');
  editorEl.classList.remove('hidden');
  syncPaper();
  syncUndoRedo();
  requestAnimationFrame(() => {
    fitCanvas();
    maybeHint();
  });
  // rAF can be delayed while the tab is in the background; a timer guarantees
  // the page is sized once the editor is laid out.
  setTimeout(fitCanvas, 80);
}

function closeNote() {
  const note = currentNote();
  if (note) {
    clearTimeout(state.saveTimer);
    try { note.thumb = makeThumb(note); } catch (e) { /* non-fatal */ }
    persistNote(note);
  }
  state.currentId = null;
  state.live = null;
  state.pointerId = null;
  editorEl.classList.add('hidden');
  libraryEl.classList.remove('hidden');
  closeSheet();
  renderLibrary();
}

/* ── Rendering ─────────────────────────────────────────────── */
function drawPaper(g, paper) {
  g.save();
  g.fillStyle = PAPER_BG;
  g.fillRect(0, 0, PAGE_W, PAGE_H);

  const step = 56;
  if (paper === 'lined') {
    g.strokeStyle = 'rgba(88, 124, 178, 0.26)';
    g.lineWidth = 1.3;
    g.beginPath();
    for (let y = 140; y < PAGE_H - 50; y += step) {
      g.moveTo(56, y);
      g.lineTo(PAGE_W - 56, y);
    }
    g.stroke();
    g.strokeStyle = 'rgba(196, 108, 96, 0.32)';
    g.beginPath();
    g.moveTo(104, 60);
    g.lineTo(104, PAGE_H - 40);
    g.stroke();
  } else if (paper === 'grid') {
    g.strokeStyle = 'rgba(88, 124, 178, 0.18)';
    g.lineWidth = 1.1;
    g.beginPath();
    for (let x = step; x < PAGE_W; x += step) {
      g.moveTo(x, 0);
      g.lineTo(x, PAGE_H);
    }
    for (let y = step; y < PAGE_H; y += step) {
      g.moveTo(0, y);
      g.lineTo(PAGE_W, y);
    }
    g.stroke();
  } else {
    g.fillStyle = 'rgba(110, 116, 126, 0.30)';
    for (let x = step; x < PAGE_W; x += step) {
      for (let y = step; y < PAGE_H; y += step) {
        g.beginPath();
        g.arc(x, y, 1.6, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
  g.restore();
}

function pointWidth(stroke, p) {
  const base = stroke.size;
  if (stroke.tool === 'highlighter') return base * 3;
  const pr = p && typeof p.p === 'number' ? p.p : 0.5;
  return Math.max(base * 0.3, base * (0.36 + 0.94 * pr));
}

function drawDot(g, stroke, pt) {
  const w = pointWidth(stroke, pt);
  g.beginPath();
  g.arc(pt.x, pt.y, Math.max(w / 2, 0.7), 0, Math.PI * 2);
  g.fill();
}

function drawSegment(g, a, b, c, stroke) {
  const m1x = (a.x + b.x) / 2, m1y = (a.y + b.y) / 2;
  const m2x = (b.x + c.x) / 2, m2y = (b.y + c.y) / 2;
  g.lineWidth = pointWidth(stroke, b);
  g.beginPath();
  g.moveTo(m1x, m1y);
  g.quadraticCurveTo(b.x, b.y, m2x, m2y);
  g.stroke();
}

function drawLine(g, a, b, stroke) {
  g.lineWidth = pointWidth(stroke, b);
  g.beginPath();
  g.moveTo(a.x, a.y);
  g.lineTo(b.x, b.y);
  g.stroke();
}

function renderStroke(g, stroke, fromIndex) {
  const pts = stroke.points;
  if (!pts || !pts.length) return;
  g.save();
  g.strokeStyle = stroke.color;
  g.fillStyle = stroke.color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (stroke.tool === 'highlighter') {
    g.globalAlpha = 0.3;
    g.globalCompositeOperation = 'multiply';
  }
  if (pts.length === 1) {
    drawDot(g, stroke, pts[0]);
  } else if (pts.length === 2) {
    drawLine(g, pts[0], pts[1], stroke);
  } else {
    const start = Math.max(1, fromIndex || 1);
    for (let i = start; i < pts.length - 1; i++) {
      drawSegment(g, pts[i - 1], pts[i], pts[i + 1], stroke);
    }
  }
  g.restore();
}

function redraw() {
  const note = currentNote();
  if (!note) return;
  const s = state.renderScale;
  ctx.setTransform(s, 0, 0, s, 0, 0);
  ctx.clearRect(0, 0, PAGE_W, PAGE_H);
  drawPaper(ctx, note.paper);
  for (const stroke of note.strokes) renderStroke(ctx, stroke, 1);
  if (state.live) renderStroke(ctx, state.live, 1);
}

function fitCanvas() {
  if (editorEl.classList.contains('hidden')) return;
  // clientWidth/Height include the wrapper's padding (which reserves room for
  // the floating toolbar), so subtract it to get the real drawing area.
  const cs = getComputedStyle(wrap);
  const availW = wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 4;
  const availH = wrap.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 4;
  if (availW <= 20 || availH <= 20) return;

  const scale = Math.min(availW / PAGE_W, availH / PAGE_H);
  const cssW = Math.max(160, Math.floor(PAGE_W * scale));
  const cssH = Math.max(226, Math.floor(PAGE_H * scale));
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.round(cssW * dpr);
  const bh = Math.round(cssH * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  state.renderScale = bw / PAGE_W;
  redraw();
}

function makeThumb(note) {
  const w = 320;
  const h = Math.round((w * PAGE_H) / PAGE_W);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  g.setTransform(w / PAGE_W, 0, 0, w / PAGE_W, 0, 0);
  drawPaper(g, note.paper);
  for (const stroke of note.strokes) renderStroke(g, stroke, 1);
  return c.toDataURL('image/jpeg', 0.72);
}

/* ── Pointer input ─────────────────────────────────────────── */
function pagePoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left) * (PAGE_W / rect.width),
    y: (e.clientY - rect.top) * (PAGE_H / rect.height),
    p: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5
  };
}

function eventList(e) {
  try {
    if (typeof e.getCoalescedEvents === 'function') {
      const list = e.getCoalescedEvents();
      if (list && list.length) return list;
    }
  } catch (err) { /* not supported */ }
  return [e];
}

function extendLive(e) {
  const p = pagePoint(e);
  const pts = state.live.points;
  const last = pts[pts.length - 1];
  if (Math.hypot(p.x - last.x, p.y - last.y) < 0.9) return;
  pts.push(p);
  const n = pts.length;
  if (n === 2) drawLine(ctx, pts[0], pts[1], state.live);
  else drawSegment(ctx, pts[n - 3], pts[n - 2], pts[n - 1], state.live);
}

function segDist(pt, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return Math.hypot(pt.x - cx, pt.y - cy);
}

function strokeHit(stroke, pt, radius) {
  const pts = stroke.points;
  if (!pts || !pts.length) return false;
  const half = pointWidth(stroke, pts[0]) / 2 + radius;
  if (pts.length === 1) return Math.hypot(pts[0].x - pt.x, pts[0].y - pt.y) <= half;
  for (let i = 1; i < pts.length; i++) {
    if (segDist(pt, pts[i - 1], pts[i]) <= half + stroke.size * 0.25) return true;
  }
  return false;
}

function eraseAt(note, pt) {
  const radius = state.size * 1.8 + 6;
  let changed = false;
  for (let i = note.strokes.length - 1; i >= 0; i--) {
    if (strokeHit(note.strokes[i], pt, radius)) {
      note.strokes.splice(i, 1);
      changed = true;
    }
  }
  if (changed) redraw();
  return changed;
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.live || state.pointerId !== null) return;
  if (e.pointerType === 'touch' && state.pencilOnly) {
    if (!state.hintShownAt || Date.now() - state.hintShownAt > 6000) {
      state.hintShownAt = Date.now();
      showHint('Apple Pencil only is on — change it in the ⋯ menu to draw with a finger.');
    }
    return;
  }
  if (e.pointerType !== 'pen' && e.pointerType !== 'mouse' && e.pointerType !== 'touch') return;

  const note = currentNote();
  if (!note) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }

  state.pointerId = e.pointerId;
  state.gestureBase = note.strokes.slice();
  state.gestureChanged = false;

  const pt = pagePoint(e);
  if (state.tool === 'eraser') {
    state.gestureChanged = eraseAt(note, pt) || state.gestureChanged;
  } else {
    state.live = {
      tool: state.tool,
      color: state.color,
      size: state.size,
      points: [pt]
    };
    ctx.save();
    ctx.strokeStyle = state.live.color;
    ctx.fillStyle = state.live.color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (state.tool === 'highlighter') {
      ctx.globalAlpha = 0.3;
      ctx.globalCompositeOperation = 'multiply';
    }
    drawDot(ctx, state.live, pt);
    ctx.restore();
  }
}, { passive: false });

canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== state.pointerId) return;
  const note = currentNote();
  if (!note) return;
  e.preventDefault();

  if (state.live) {
    for (const ev of eventList(e)) extendLive(ev);
  } else if (state.tool === 'eraser') {
    for (const ev of eventList(e)) {
      if (eraseAt(note, pagePoint(ev))) state.gestureChanged = true;
    }
  }
}, { passive: false });

function endStroke(e) {
  if (e.pointerId !== state.pointerId) return;
  const note = currentNote();
  state.pointerId = null;

  if (state.live) {
    if (note && state.live.points.length > 0) {
      note.strokes.push(state.live);
      note.updatedAt = Date.now();
      pushUndo();
      scheduleSave();
    }
    state.live = null;
    redraw();
  } else if (note && state.gestureChanged) {
    note.updatedAt = Date.now();
    pushUndo();
    scheduleSave();
    redraw();
  }

  state.gestureBase = null;
  state.gestureChanged = false;
}

canvas.addEventListener('pointerup', endStroke);
canvas.addEventListener('pointercancel', endStroke);
canvas.addEventListener('pointerleave', (e) => {
  if (state.pointerId === e.pointerId && e.pointerType === 'mouse' && e.buttons === 0) endStroke(e);
});

/* ── History & saving ──────────────────────────────────────── */
function pushUndo() {
  if (state.gestureBase) {
    state.undo.push(state.gestureBase);
    if (state.undo.length > 60) state.undo.shift();
    state.redo.length = 0;
    state.gestureBase = null;
  }
  syncUndoRedo();
}

function syncUndoRedo() {
  undoBtn.disabled = state.undo.length === 0;
  redoBtn.disabled = state.redo.length === 0;
}

function undo() {
  const note = currentNote();
  if (!note || !state.undo.length) return;
  state.redo.push(note.strokes.slice());
  note.strokes = state.undo.pop();
  note.updatedAt = Date.now();
  redraw();
  scheduleSave();
  syncUndoRedo();
}

function redo() {
  const note = currentNote();
  if (!note || !state.redo.length) return;
  state.undo.push(note.strokes.slice());
  note.strokes = state.redo.pop();
  note.updatedAt = Date.now();
  redraw();
  scheduleSave();
  syncUndoRedo();
}

function scheduleSave() {
  if (!currentNote()) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveCurrent, 600);
}

function saveCurrent() {
  const note = currentNote();
  if (!note) return;
  note.updatedAt = note.updatedAt || Date.now();
  persistNote(note).catch((err) => console.warn('save failed', err));
}

/* ── Library UI ────────────────────────────────────────────── */
function renderLibrary() {
  const notes = state.notes.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  emptyState.hidden = notes.length > 0;
  gridEl.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const note of notes) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML =
      '<button class="card-open" type="button" data-open="' + note.id + '">' +
        '<div class="thumb">' +
          (note.thumb
            ? '<img alt="" src="' + note.thumb + '">'
            : '<div class="thumb-blank"></div>') +
        '</div>' +
        '<div class="card-title">' + escapeHtml(note.title || 'Untitled note') + '</div>' +
        '<div class="card-meta">' + formatDate(note.updatedAt) + '</div>' +
      '</button>' +
      '<button class="card-del" type="button" data-delete="' + note.id + '" aria-label="Delete note">&times;</button>';
    frag.appendChild(card);
  }
  gridEl.appendChild(frag);
}

gridEl.addEventListener('click', (e) => {
  const del = e.target.closest('[data-delete]');
  if (del) {
    e.stopPropagation();
    const note = state.notes.find((n) => n.id === del.getAttribute('data-delete'));
    if (!note) return;
    if (!confirm('Delete "' + (note.title || 'Untitled note') + '"? This cannot be undone.')) return;
    removeNote(note.id).then(renderLibrary);
    return;
  }
  const open = e.target.closest('[data-open]');
  if (open) openNote(open.getAttribute('data-open'));
});

/* ── Editor UI ─────────────────────────────────────────────── */
COLORS.forEach((color) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch';
  b.dataset.color = color;
  b.style.background = color;
  b.setAttribute('aria-label', 'Ink colour ' + color);
  colorsEl.appendChild(b);
});

function syncSwatches() {
  colorsEl.querySelectorAll('.swatch').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.color === state.color ? 'true' : 'false');
  });
}

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.tool === tool ? 'true' : 'false');
  });
}

function syncSizes() {
  sizesEl.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', Number(b.dataset.size) === state.size ? 'true' : 'false');
  });
}

function syncPaper() {
  paperSeg.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.paper === state.paper ? 'true' : 'false');
  });
}

document.getElementById('toolbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tool) {
    setTool(b.dataset.tool);
  } else if (b.dataset.color) {
    state.color = b.dataset.color;
    syncSwatches();
    if (state.tool === 'eraser') setTool('pen');
  } else if (b.dataset.size) {
    state.size = Number(b.dataset.size);
    syncSizes();
    if (state.tool === 'eraser') setTool('pen');
  }
});

undoBtn.addEventListener('click', undo);
redoBtn.addEventListener('click', redo);
document.getElementById('backBtn').addEventListener('click', closeNote);
document.getElementById('newBtn').addEventListener('click', createNote);
document.getElementById('newBtn2').addEventListener('click', createNote);

titleInput.addEventListener('input', () => {
  const note = currentNote();
  if (!note) return;
  note.title = titleInput.value;
  note.updatedAt = Date.now();
  scheduleSave();
});
titleInput.addEventListener('change', saveCurrent);
titleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === 'Escape') titleInput.blur();
});

/* ── Options sheet ─────────────────────────────────────────── */
function openSheet() {
  syncPaper();
  pencilToggle.checked = state.pencilOnly;
  sheet.inert = false;
  sheetBackdrop.hidden = false;
  sheet.classList.add('open');
}
function closeSheet() {
  sheet.classList.remove('open');
  sheet.inert = true;
  setTimeout(() => { sheetBackdrop.hidden = true; }, 260);
}
document.getElementById('menuBtn').addEventListener('click', openSheet);
document.getElementById('menuClose').addEventListener('click', closeSheet);
sheetBackdrop.addEventListener('click', closeSheet);

paperSeg.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-paper]');
  const note = currentNote();
  if (!b || !note) return;
  note.paper = b.dataset.paper;
  note.updatedAt = Date.now();
  state.paper = note.paper;
  syncPaper();
  redraw();
  scheduleSave();
});

pencilToggle.addEventListener('change', () => {
  state.pencilOnly = pencilToggle.checked;
  lsSet(PENCIL_ONLY_KEY, state.pencilOnly ? '1' : '0');
  showHint(state.pencilOnly
    ? 'Apple Pencil only: fingers and palms are ignored.'
    : 'Fingers can draw too.');
});

function exportPng() {
  const note = currentNote();
  if (!note) return;
  const c = document.createElement('canvas');
  c.width = PAGE_W;
  c.height = PAGE_H;
  const g = c.getContext('2d');
  drawPaper(g, note.paper);
  for (const stroke of note.strokes) renderStroke(g, stroke, 1);

  c.toBlob((blob) => {
    if (!blob) { showHint('Could not export the page.'); return; }
    const name = (note.title || 'note')
      .replace(/[^\w\s-]+/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .toLowerCase() || 'note';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showHint('Saving PNG to Files…');
  }, 'image/png');
}

document.getElementById('exportBtn').addEventListener('click', exportPng);

document.getElementById('clearBtn').addEventListener('click', () => {
  const note = currentNote();
  if (!note || !note.strokes.length) { showHint('The page is already empty.'); return; }
  if (!confirm('Clear all ink on this page?')) return;
  state.gestureBase = note.strokes.slice();
  note.strokes = [];
  note.updatedAt = Date.now();
  pushUndo();
  redraw();
  scheduleSave();
  closeSheet();
  showHint('Page cleared — you can undo this.');
});

document.getElementById('deleteBtn').addEventListener('click', () => {
  const note = currentNote();
  if (!note) return;
  if (!confirm('Delete this note? This cannot be undone.')) return;
  closeSheet();
  state.currentId = null;
  editorEl.classList.add('hidden');
  libraryEl.classList.remove('hidden');
  removeNote(note.id).then(renderLibrary);
});

/* ── Hint toast ────────────────────────────────────────────── */
let hintTimer = null;
function showHint(message, ms) {
  hintEl.textContent = message;
  hintEl.classList.add('show');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hintEl.classList.remove('show'), ms || 2800);
}

function maybeHint() {
  if (lsGet(HINT_SEEN_KEY) === '1') return;
  lsSet(HINT_SEEN_KEY, '1');
  setTimeout(() => {
    if (state.pencilOnly) {
      showHint('Draw with your Apple Pencil. Fingers are ignored — change that in ⋯.', 5000);
    }
  }, 400);
}

/* ── Lifecycle ─────────────────────────────────────────────── */
let resizeTimer = null;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(fitCanvas, 120);
}
window.addEventListener('resize', onResize);

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => {
    if (state.currentId) fitCanvas();
  }).observe(wrap);
}
window.addEventListener('orientationchange', onResize);
if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveCurrent();
});

window.addEventListener('pagehide', () => {
  const note = currentNote();
  if (!note) return;
  try { note.thumb = makeThumb(note); } catch (e) { /* ignore */ }
  persistNote(note);
});

// Safari: stop page pinch-zoom / double-tap zoom while writing.
['gesturestart', 'gesturechange', 'gestureend'].forEach((evt) => {
  document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
});

/* ── Boot ──────────────────────────────────────────────────── */
(async function boot() {
  syncSwatches();
  syncSizes();
  setTool('pen');
  try {
    state.notes = await loadNotes();
  } catch (err) {
    console.warn('Could not load notes', err);
    state.notes = [];
  }
  renderLibrary();
})();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache unavailable */ });
  });
}
