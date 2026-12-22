import { decodeImageBlob, SUPPORTED_EXTENSIONS } from './decoders/index.js';
import { WebGLImageRenderer } from './renderer.js';

const $ = (id) => document.getElementById(id);

const glCanvas = $('glCanvas');
const viewport = $('viewport');
const emptyState = $('emptyState');
const dropOverlay = $('dropOverlay');
const channelHud = $('channelHud');
const toastEl = $('toast');

const renderer = new WebGLImageRenderer(glCanvas);

const state = {
  files: [],        // Array of { name, path, ext, size, mtime, blob? }
  filteredFiles: [],
  currentIndex: -1,
  currentDir: '',
  currentImage: null, // decoded { width, height, data, isFloat, formatLabel, hasAlpha, bitDepth }
  histData: null,

  // Viewport transform
  panX: 0,
  panY: 0,
  zoom: 1,
  autoFit: true,
  dpr: window.devicePixelRatio || 1,
  rotate: 0, // 0, 1, 2, 3
  flipH: false,
  flipV: false,
  tile: 1,

  // Channel & shader options
  channels: { r: true, g: true, b: true, a: true },
  colorizeSingle: false,
  invert: false,
  exposure: 0,
  gamma: 1,
  bgMode: 0,
  pixelGrid: false,
  nearest: false,

  // Gallery grid mode
  galleryOpen: false,
  galleryExt: 'ALL',
  gallerySearch: '',
  gallerySort: 'name',
  galleryThumbSize: 190,

  // UI visibility
  histMask: { r: true, g: true, b: true, a: true },
  sortBy: 'name',
  filterText: '',
  lastHex: '#000000FF'
};

let loadToken = 0;
let hudTimer = null;
let toastTimer = null;
const thumbCache = new Map();

function showToast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

function showChannelHud(text) {
  channelHud.textContent = text;
  channelHud.classList.remove('hidden');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => channelHud.classList.add('hidden'), 1400);
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resizeCanvas(syncRender = false) {
  const rect = viewport.getBoundingClientRect();
  state.dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * state.dpr));
  const h = Math.max(1, Math.round(rect.height * state.dpr));
  if (glCanvas.width !== w || glCanvas.height !== h) {
    glCanvas.width = w;
    glCanvas.height = h;
    if (syncRender) {
      renderer.render(state);
      return;
    }
  }
  if (!syncRender) requestRender();
  else renderer.render(state);
}

let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderer.render(state);
  });
}

function updateZoomUI() {
  const pct = `${Math.round(state.zoom * 100)}%`;
  $('zoomLabel').textContent = pct;
}

const zoomAnim = {
  active: false,
  rafId: 0,
  lastTs: 0,
  targetZoom: 1,
  targetPanX: 0,
  targetPanY: 0
};
let fsZoomGraceUntil = 0;

function stopZoomAnim() {
  zoomAnim.active = false;
  if (zoomAnim.rafId) {
    cancelAnimationFrame(zoomAnim.rafId);
    zoomAnim.rafId = 0;
  }
}

function stepZoomAnim(ts) {
  if (!zoomAnim.active) return;
  const dt = zoomAnim.lastTs ? Math.min(0.05, (ts - zoomAnim.lastTs) / 1000) : 1 / 60;
  zoomAnim.lastTs = ts;
  const alpha = 1 - Math.exp(-dt * 26);

  state.zoom += (zoomAnim.targetZoom - state.zoom) * alpha;
  state.panX += (zoomAnim.targetPanX - state.panX) * alpha;
  state.panY += (zoomAnim.targetPanY - state.panY) * alpha;

  const done =
    Math.abs(zoomAnim.targetZoom - state.zoom) <= zoomAnim.targetZoom * 0.0015 &&
    Math.abs(zoomAnim.targetPanX - state.panX) <= 0.15 &&
    Math.abs(zoomAnim.targetPanY - state.panY) <= 0.15;

  if (done) {
    state.zoom = zoomAnim.targetZoom;
    state.panX = zoomAnim.targetPanX;
    state.panY = zoomAnim.targetPanY;
    zoomAnim.active = false;
    zoomAnim.rafId = 0;
  } else {
    zoomAnim.rafId = requestAnimationFrame(stepZoomAnim);
  }

  updateZoomUI();
  renderer.render(state);
}

let lastVpW = 0;
let lastVpH = 0;

function calcContainScale(vpW, vpH) {
  if (!state.currentImage || vpW < 10 || vpH < 10) return 0;
  const rot90 = state.rotate === 1 || state.rotate === 3;
  const iw = rot90 ? state.currentImage.height : state.currentImage.width;
  const ih = rot90 ? state.currentImage.width : state.currentImage.height;
  const availW = Math.max(40, vpW - 24);
  const availH = Math.max(40, vpH - 24);
  return Math.max(0.001, Math.min(availW / iw, availH / ih));
}

function syncViewportResize(syncRender = false) {
  resizeCanvas(false);
  if (!state.currentImage || state.galleryOpen) {
    if (syncRender) renderer.render(state);
    return;
  }
  const rect = viewport.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  if (lastVpW >= 10 && lastVpH >= 10) {
    const prevFit = calcContainScale(lastVpW, lastVpH);
    const nextFit = calcContainScale(rect.width, rect.height);
    if (prevFit > 0 && nextFit > 0) {
      const ratio = nextFit / prevFit;
      if (Math.abs(ratio - 1) > 1e-4) {
        state.zoom = Math.min(64, Math.max(0.02, state.zoom * ratio));
        state.panX *= ratio;
        state.panY *= ratio;
        if (zoomAnim.active) {
          zoomAnim.startZoom = Math.min(64, Math.max(0.02, zoomAnim.startZoom * ratio));
          zoomAnim.targetZoom = Math.min(64, Math.max(0.02, zoomAnim.targetZoom * ratio));
          zoomAnim.startPanX *= ratio;
          zoomAnim.targetPanX *= ratio;
          zoomAnim.startPanY *= ratio;
          zoomAnim.targetPanY *= ratio;
        }
        updateZoomUI();
      }
    }
  } else if (state.autoFit) {
    fitToScreen(syncRender);
    return;
  }

  lastVpW = rect.width;
  lastVpH = rect.height;
  if (syncRender) renderer.render(state);
  else requestRender();
}

function fitToScreen(syncRender = false) {
  if (!state.currentImage) return;
  const rect = viewport.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const rot90 = state.rotate === 1 || state.rotate === 3;
  const iw = rot90 ? state.currentImage.height : state.currentImage.width;
  const ih = rot90 ? state.currentImage.width : state.currentImage.height;
  const pad = 24;
  const availW = Math.max(40, rect.width - pad);
  const availH = Math.max(40, rect.height - pad);
  const fitZoom = Math.max(0.02, Math.min(availW / iw, availH / ih, 1.0));
  state.autoFit = true;
  lastVpW = rect.width;
  lastVpH = rect.height;

  if (performance.now() < fsZoomGraceUntil && zoomAnim.active) {
    zoomAnim.targetZoom = fitZoom;
    zoomAnim.targetPanX = 0;
    zoomAnim.targetPanY = 0;
    return;
  }

  stopZoomAnim();
  state.zoom = fitZoom;
  state.panX = 0;
  state.panY = 0;
  updateZoomUI();
  if (syncRender) renderer.render(state);
  else requestRender();
}

function zoomAt(factor, clientX, clientY, smooth = false) {
  const rect = viewport.getBoundingClientRect();
  const mx = clientX - (rect.left + rect.width / 2);
  const my = clientY - (rect.top + rect.height / 2);

  if (!smooth) {
    stopZoomAnim();
    const oldZoom = state.zoom;
    const newZoom = Math.min(64, Math.max(0.02, oldZoom * factor));
    const ratio = newZoom / oldZoom;

    state.panX = mx - (mx - state.panX) * ratio;
    state.panY = my - (my - state.panY) * ratio;
    state.zoom = newZoom;
    state.autoFit = false;
    updateZoomUI();
    requestRender();
    return;
  }

  const baseZoom = zoomAnim.active ? zoomAnim.targetZoom : state.zoom;
  const basePanX = zoomAnim.active ? zoomAnim.targetPanX : state.panX;
  const basePanY = zoomAnim.active ? zoomAnim.targetPanY : state.panY;

  const newZoom = Math.min(64, Math.max(0.02, baseZoom * factor));
  const ratio = newZoom / baseZoom;

  zoomAnim.targetZoom = newZoom;
  zoomAnim.targetPanX = mx - (mx - basePanX) * ratio;
  zoomAnim.targetPanY = my - (my - basePanY) * ratio;
  state.autoFit = false;

  if (!zoomAnim.active) {
    zoomAnim.active = true;
    zoomAnim.lastTs = 0;
    zoomAnim.rafId = requestAnimationFrame(stepZoomAnim);
  }
}

function setChannelPreset(preset) {
  if (preset === 'RGBA') state.channels = { r: true, g: true, b: true, a: true };
  else if (preset === 'RGB') state.channels = { r: true, g: true, b: true, a: false };
  else if (preset === 'R') state.channels = { r: true, g: false, b: false, a: false };
  else if (preset === 'G') state.channels = { r: false, g: true, b: false, a: false };
  else if (preset === 'B') state.channels = { r: false, g: false, b: true, a: false };
  else if (preset === 'A') state.channels = { r: false, g: false, b: false, a: true };
  syncChannelUI(true);
  requestRender();
}

function getChannelLabel() {
  const { r, g, b, a } = state.channels;
  if (r && g && b && a) return 'RGBA';
  if (r && g && b && !a) return 'RGB (忽略Alpha)';
  const letters = [];
  if (r) letters.push('R');
  if (g) letters.push('G');
  if (b) letters.push('B');
  if (a) letters.push('A');
  const joined = letters.join('+') || '无';
  if (letters.length === 1) {
    if (letters[0] === 'A') return 'A (Alpha 灰度)';
    return `${joined} (${state.colorizeSingle ? '彩色' : '灰度'})`;
  }
  return joined;
}

function syncChannelUI(announce = false) {
  const { r, g, b, a } = state.channels;

  let matched = '';
  if (r && g && b && a) matched = 'RGBA';
  else if (r && g && b && !a) matched = 'RGB';
  else if (r && !g && !b && !a) matched = 'R';
  else if (!r && g && !b && !a) matched = 'G';
  else if (!r && !g && b && !a) matched = 'B';
  else if (!r && !g && !b && a) matched = 'A';

  document.querySelectorAll('.channel-presets .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === matched);
  });

  const label = getChannelLabel();
  if (announce && state.currentImage) {
    showChannelHud(`通道: ${label}`);
  }
}

function ensureDecodedData(decoded) {
  if (!decoded) return null;
  if (!decoded.data && typeof decoded.ensureData === 'function') {
    decoded.ensureData();
  }
  return decoded.data;
}

function computeHistogramAndAlpha(decoded) {
  const data = ensureDecodedData(decoded);
  if (!data) {
    return {
      binsR: new Uint32Array(256),
      binsG: new Uint32Array(256),
      binsB: new Uint32Array(256),
      binsA: new Uint32Array(256),
      minA: 255, maxA: 255, avgA: 255,
      alphaDesc: decoded.hasAlpha ? '待检查' : '无独立 Alpha'
    };
  }
  const { width, height, isFloat, hasAlpha } = decoded;
  const total = width * height;
  const stride = Math.max(1, Math.floor(total / 250000)); // Fast sampling for huge textures

  const binsR = new Uint32Array(256);
  const binsG = new Uint32Array(256);
  const binsB = new Uint32Array(256);
  const binsA = new Uint32Array(256);

  let minA = 255, maxA = 0, sumA = 0, samples = 0;

  for (let i = 0; i < total; i += stride) {
    const p = i * 4;
    const r = isFloat ? Math.max(0, Math.min(255, Math.round(data[p] * 255))) : data[p];
    const g = isFloat ? Math.max(0, Math.min(255, Math.round(data[p + 1] * 255))) : data[p + 1];
    const b = isFloat ? Math.max(0, Math.min(255, Math.round(data[p + 2] * 255))) : data[p + 2];
    const a = isFloat ? Math.max(0, Math.min(255, Math.round(data[p + 3] * 255))) : data[p + 3];

    binsR[r]++;
    binsG[g]++;
    binsB[b]++;
    binsA[a]++;

    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    sumA += a;
    samples++;
  }

  let alphaDesc = '无独立 Alpha';
  if (hasAlpha) {
    if (minA === 255 && maxA === 255) alphaDesc = '全不透明 (255)';
    else if (minA === 0 && maxA === 0) alphaDesc = '全零 (Alpha=0)';
    else alphaDesc = `有效 (${minA} ~ ${maxA})`;
  }

  return { binsR, binsG, binsB, binsA, minA, maxA, avgA: Math.round(sumA / Math.max(1, samples)), alphaDesc };
}

function drawHistogram() {
  const canvas = $('histCanvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (!state.histData) return;

  const { binsR, binsG, binsB, binsA, minA, maxA, avgA } = state.histData;
  const active = [];
  if (state.histMask.r) active.push({ bins: binsR, color: 'rgba(255, 92, 92, 0.72)' });
  if (state.histMask.g) active.push({ bins: binsG, color: 'rgba(76, 217, 123, 0.72)' });
  if (state.histMask.b) active.push({ bins: binsB, color: 'rgba(78, 161, 255, 0.72)' });
  if (state.histMask.a) active.push({ bins: binsA, color: 'rgba(220, 226, 238, 0.55)' });

  let peak = 1;
  for (const ch of active) {
    for (let i = 1; i < 255; i++) {
      if (ch.bins[i] > peak) peak = ch.bins[i];
    }
    // Include endpoints clamped slightly so solid backgrounds don't crush details
    const edgeMax = Math.max(ch.bins[0], ch.bins[255]);
    if (peak < edgeMax * 0.1) peak = edgeMax;
  }

  ctx.globalCompositeOperation = 'lighter';
  for (const ch of active) {
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * w;
      const norm = Math.min(1, Math.log1p(ch.bins[i]) / Math.log1p(peak));
      const y = h - norm * (h - 6);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = ch.color;
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';

  $('histStats').textContent = `Alpha Min:${minA}  Max:${maxA}  Avg:${avgA}`;
}

function screenToImageCoord(clientX, clientY) {
  if (!state.currentImage) return null;
  const rect = viewport.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;

  const targetImg = state.currentImage;
  const centerX = rect.width * 0.5 + state.panX;
  const centerY = rect.height * 0.5 + state.panY;

  const rot90 = state.rotate === 1 || state.rotate === 3;
  const iw = targetImg.width;
  const ih = targetImg.height;
  const effW = rot90 ? ih : iw;
  const effH = rot90 ? iw : ih;

  const relX = (sx - centerX) / state.zoom;
  const relY = (sy - centerY) / state.zoom;
  const u = relX / effW + 0.5;
  const v = relY / effH + 0.5;
  if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;

  const tu = (u * state.tile) % 1;
  const tv = (v * state.tile) % 1;
  const fu = (tu - 0.5) * (state.flipH ? -1 : 1);
  const fv = (tv - 0.5) * (state.flipV ? -1 : 1);

  let ru = fu, rv = fv;
  if (state.rotate === 1) { ru = fv; rv = -fu; }
  else if (state.rotate === 2) { ru = -fu; rv = -fv; }
  else if (state.rotate === 3) { ru = -fv; rv = fu; }

  const ix = Math.max(0, Math.min(iw - 1, Math.floor((ru + 0.5) * iw)));
  const iy = Math.max(0, Math.min(ih - 1, Math.floor((rv + 0.5) * ih)));
  return { x: ix, y: iy, image: targetImg };
}

function updatePixelInspector(clientX, clientY) {
  if ($('inspectorPanel').classList.contains('collapsed')) return;
  const coord = screenToImageCoord(clientX, clientY);
  if (!coord || !coord.image) {
    return;
  }

  const data = ensureDecodedData(coord.image);
  if (!data) return;
  const { width, isFloat } = coord.image;
  const idx = (coord.y * width + coord.x) * 4;

  let r, g, b, a, fr, fg, fb, fa;
  if (isFloat) {
    fr = data[idx]; fg = data[idx + 1]; fb = data[idx + 2]; fa = data[idx + 3];
    r = Math.max(0, Math.min(255, Math.round(fr * 255)));
    g = Math.max(0, Math.min(255, Math.round(fg * 255)));
    b = Math.max(0, Math.min(255, Math.round(fb * 255)));
    a = Math.max(0, Math.min(255, Math.round(fa * 255)));
  } else {
    r = data[idx]; g = data[idx + 1]; b = data[idx + 2]; a = data[idx + 3];
    fr = r / 255; fg = g / 255; fb = b / 255; fa = a / 255;
  }

  const toHex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
  const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}${toHex(a)}`;
  state.lastHex = hex;

  $('pxCoord').textContent = `X: ${coord.x}, Y: ${coord.y}`;
  $('pxHex').textContent = `${hex}  (${r}, ${g}, ${b}, ${a})`;
  $('pxSwatch').style.backgroundColor = `rgba(${r}, ${g}, ${b}, ${fa.toFixed(3)})`;
}

async function fetchFileBlob(item, signal) {
  if (item.blob) return item.blob;
  const resp = await fetch(`/api/file?path=${encodeURIComponent(item.path)}`, signal ? { signal } : undefined);
  if (!resp.ok) throw new Error(`读取文件失败 (${resp.status})`);
  return await resp.blob();
}

const MAX_IMAGE_CACHE = 10;
const decodedCache = new Map(); // key -> { decoded, item }
const pendingLoads = new Map(); // key -> Promise<decoded>
let activeFetchCtrl = null;
let prefetchTimer = 0;

function getItemKey(item) {
  return item ? (item.path || item.name) : '';
}

function cacheSet(key, decoded, item) {
  if (!key || !decoded) return;
  if (decodedCache.has(key)) {
    decodedCache.delete(key);
  }
  decodedCache.set(key, { decoded, item });
  while (decodedCache.size > MAX_IMAGE_CACHE) {
    const oldestKey = decodedCache.keys().next().value;
    const evicted = decodedCache.get(oldestKey);
    decodedCache.delete(oldestKey);
    if (evicted?.decoded && evicted.decoded !== state.currentImage) {
      evicted.decoded.dispose?.();
    }
  }
}

function clearDecodedCache() {
  for (const { decoded } of decodedCache.values()) {
    if (decoded !== state.currentImage) {
      decoded.dispose?.();
    }
  }
  decodedCache.clear();
  pendingLoads.clear();
}

async function loadOrDecodeItem(item, signal) {
  const key = getItemKey(item);
  const hit = decodedCache.get(key);
  if (hit) {
    // Refresh LRU position
    decodedCache.delete(key);
    decodedCache.set(key, hit);
    return hit.decoded;
  }

  let inflight = pendingLoads.get(key);
  if (!inflight) {
    inflight = (async () => {
      const blob = await fetchFileBlob(item, signal);
      if (!item.size && blob.size) item.size = blob.size;
      const decoded = await decodeImageBlob(blob, item.name);
      cacheSet(key, decoded, item);
      return decoded;
    })().finally(() => {
      pendingLoads.delete(key);
    });
    pendingLoads.set(key, inflight);
  }
  return await inflight;
}

function schedulePrefetch(centerIdx) {
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    const len = state.filteredFiles.length;
    if (len <= 1) return;
    const offsets = [1, -1, 2];
    for (const off of offsets) {
      const ni = ((centerIdx + off) % len + len) % len;
      const neighbor = state.filteredFiles[ni];
      const key = getItemKey(neighbor);
      if (!neighbor || decodedCache.has(key) || pendingLoads.has(key)) continue;
      loadOrDecodeItem(neighbor).catch(() => {});
    }
  }, 40);
}

function openIndex(idx) {
  if (idx < 0 || idx >= state.filteredFiles.length) return;
  const token = ++loadToken;
  state.currentIndex = idx;
  const item = state.filteredFiles[idx];
  const key = getItemKey(item);

  updateFilmstripActive();
  $('statusIndex').textContent = `${idx + 1} / ${state.filteredFiles.length}`;

  // Synchronous 0ms path if cached!
  const hit = decodedCache.get(key);
  if (hit) {
    decodedCache.delete(key);
    decodedCache.set(key, hit);
    if (activeFetchCtrl) {
      activeFetchCtrl.abort();
      activeFetchCtrl = null;
    }
    applyDecodedImage(hit.decoded, item);
    schedulePrefetch(idx);
    return;
  }

  $('statusFile').textContent = item.name;
  if (activeFetchCtrl) {
    activeFetchCtrl.abort();
  }
  const ctrl = new AbortController();
  activeFetchCtrl = ctrl;

  loadOrDecodeItem(item, ctrl.signal)
    .then((decoded) => {
      if (token !== loadToken) return;
      if (activeFetchCtrl === ctrl) activeFetchCtrl = null;
      applyDecodedImage(decoded, item);
      schedulePrefetch(idx);
    })
    .catch((err) => {
      if (err?.name === 'AbortError' || token !== loadToken) return;
      showToast(`无法解码 ${item.name}: ${err.message}`, true);
    });
}

function applyDecodedImage(decoded, item) {
  state.currentImage = decoded;
  state.rotate = 0;
  state.flipH = false;
  state.flipV = false;
  renderer.setImage(decoded);

  emptyState.classList.add('hidden');
  $('btnPrev').classList.toggle('hidden', state.filteredFiles.length <= 1);
  $('btnNext').classList.toggle('hidden', state.filteredFiles.length <= 1);

  $('statusFile').textContent = `${item.name} (${decoded.width}×${decoded.height})`;
  document.title = 'Image I';

  if (state.autoFit) {
    fitToScreen();
  } else {
    // Keep user's zoom & pan when switching images
    const vpRect = viewport.getBoundingClientRect();
    if (vpRect.width >= 10 && vpRect.height >= 10) {
      lastVpW = vpRect.width;
      lastVpH = vpRect.height;
    }
    updateZoomUI();
    requestRender();
  }

  // Defer inspector metadata/histogram when inspector is collapsed for instant first frame
  state.histPendingItem = item;
  if (!$('inspectorPanel').classList.contains('collapsed')) {
    refreshInspectorNow();
  } else {
    state.histDirty = true;
  }
}

function refreshInspectorNow() {
  if (!state.currentImage) return;
  const decoded = state.currentImage;
  const item = state.histPendingItem || state.filteredFiles[state.currentIndex];
  const hist = computeHistogramAndAlpha(decoded);
  state.histData = hist;
  state.histDirty = false;
  drawHistogram();

  if (item) {
    $('infoName').textContent = item.name;
    $('infoName').title = item.path || item.name;
    $('infoSize').textContent = formatBytes(item.size);
  }
  $('infoFormat').textContent = decoded.formatLabel;
  $('infoDim').textContent = `${decoded.width} × ${decoded.height}`;
  $('infoAlpha').textContent = hist.alphaDesc;
}

function applySortAndFilter(preservePath = '') {
  const q = state.filterText.trim().toLowerCase();
  let list = state.files.filter((f) => !q || f.name.toLowerCase().includes(q));

  list.sort((a, b) => {
    if (state.sortBy === 'mtime') return (b.mtime || 0) - (a.mtime || 0);
    if (state.sortBy === 'size') return (b.size || 0) - (a.size || 0);
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  state.filteredFiles = list;
  if ($('filmstripPanel').classList.contains('collapsed')) {
    state.filmstripDirty = true;
  } else {
    state.filmstripDirty = false;
    renderFilmstrip();
  }
  if (state.galleryOpen) renderGallery();

  if (preservePath) {
    const idx = list.findIndex((f) => (f.path || f.name) === preservePath);
    if (idx >= 0) {
      openIndex(idx);
      return;
    }
  }
  if (list.length > 0) openIndex(0);
  else {
    state.currentIndex = -1;
    state.currentImage = null;
    renderer.clear();
    emptyState.classList.remove('hidden');
    $('statusIndex').textContent = '0 / 0';
  }
}

const thumbQueue = [];
let thumbActive = 0;
const THUMB_CONCURRENCY = 4;

function enqueueThumb(el) {
  thumbQueue.push(el);
  drainThumbQueue();
}

function drainThumbQueue() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length > 0) {
    const el = thumbQueue.shift();
    if (!el.isConnected) continue;
    thumbActive++;
    loadThumbnailForElement(el).finally(() => {
      thumbActive--;
      drainThumbQueue();
    });
  }
}

function onThumbIntersect(entries) {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const el = entry.target;
    if (el.dataset.loaded) continue;
    el.dataset.loaded = '1';
    const cached = thumbCache.get(el.dataset.key);
    if (cached) {
      const img = document.createElement('img');
      img.src = cached;
      el.prepend(img);
    } else {
      enqueueThumb(el);
    }
  }
}

const thumbObserver = new IntersectionObserver(onThumbIntersect, {
  root: $('filmstripList'),
  rootMargin: '120px'
});

const galleryThumbObserver = new IntersectionObserver(onThumbIntersect, {
  root: $('galleryGrid'),
  rootMargin: '160px'
});

async function loadThumbnailForElement(el) {
  const key = el.dataset.key;
  const item = state.files.find((f) => (f.path || f.name) === key)
    || state.filteredFiles.find((f) => (f.path || f.name) === key);
  if (!item) return;

  try {
    let dataUrl = thumbCache.get(key);
    if (!dataUrl) {
      const blob = await fetchFileBlob(item);
      const ext = item.name.split('.').pop().toLowerCase();
      if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif'].includes(ext)) {
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        const scale = Math.min(360 / bmp.width, 360 / bmp.height, 1);
        c.width = Math.max(1, Math.round(bmp.width * scale));
        c.height = Math.max(1, Math.round(bmp.height * scale));
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close();
        dataUrl = c.toDataURL('image/png');
      } else {
        const dec = await decodeImageBlob(blob, item.name);
        const c = document.createElement('canvas');
        c.width = dec.width;
        c.height = dec.height;
        const ctx = c.getContext('2d');
        const decData = ensureDecodedData(dec);
        const imgData = ctx.createImageData(dec.width, dec.height);
        if (dec.isFloat) {
          for (let i = 0; i < decData.length; i++) {
            imgData.data[i] = Math.max(0, Math.min(255, Math.round(decData[i] * 255)));
          }
        } else {
          imgData.data.set(decData);
        }
        ctx.putImageData(imgData, 0, 0);
        const thumbC = document.createElement('canvas');
        const scale = Math.min(360 / dec.width, 360 / dec.height, 1);
        thumbC.width = Math.max(1, Math.round(dec.width * scale));
        thumbC.height = Math.max(1, Math.round(dec.height * scale));
        thumbC.getContext('2d').drawImage(c, 0, 0, thumbC.width, thumbC.height);
        dataUrl = thumbC.toDataURL('image/png');
      }
      thumbCache.set(key, dataUrl);
    }
    const img = document.createElement('img');
    img.src = dataUrl;
    el.prepend(img);
  } catch {
    // Ignore thumbnail error
  }
}

function renderFilmstrip() {
  const listEl = $('filmstripList');
  listEl.innerHTML = '';
  const frag = document.createDocumentFragment();
  state.filteredFiles.forEach((item, i) => {
    const key = item.path || item.name;
    const div = document.createElement('div');
    div.className = 'thumb-item' + (i === state.currentIndex ? ' active' : '');
    div.dataset.key = key;
    div.title = item.name;
    const nameSpan = document.createElement('span');
    nameSpan.className = 'thumb-name';
    nameSpan.textContent = item.name;
    div.appendChild(nameSpan);
    div.addEventListener('click', () => openIndex(i));
    frag.appendChild(div);
    thumbObserver.observe(div);
  });
  listEl.appendChild(frag);
}

function updateFilmstripActive() {
  const items = $('filmstripList').children;
  for (let i = 0; i < items.length; i++) {
    const el = items[i];
    const isAct = i === state.currentIndex;
    el.classList.toggle('active', isAct);
    if (isAct) {
      el.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' });
    }
  }
}

function toggleGallery(forceOpen) {
  state.galleryOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.galleryOpen;
  document.body.classList.toggle('is-gallery', state.galleryOpen);
  $('galleryOverlay').classList.toggle('hidden', !state.galleryOpen);
  $('btnGallery').classList.toggle('active', state.galleryOpen);
  if (state.galleryOpen) {
    renderGallery();
  } else {
    requestAnimationFrame(() => syncViewportResize(true));
  }
}

function renderGallery() {
  const extBox = $('galleryExtPills');
  const exts = Array.from(new Set(state.files.map((f) => f.ext))).sort();
  extBox.innerHTML = '';
  const allExts = ['ALL', ...exts];
  for (const ext of allExts) {
    const btn = document.createElement('button');
    btn.className = 'ext-pill' + (state.galleryExt === ext ? ' active' : '');
    btn.textContent = ext === 'ALL' ? `全部 (${state.files.length})` : ext;
    btn.onclick = () => {
      state.galleryExt = ext;
      renderGallery();
    };
    extBox.appendChild(btn);
  }

  const q = state.gallerySearch.trim().toLowerCase();
  let list = state.files.filter((f) => {
    if (state.galleryExt !== 'ALL' && f.ext !== state.galleryExt) return false;
    if (q && !(f.relPath || f.name).toLowerCase().includes(q)) return false;
    return true;
  });

  list.sort((a, b) => {
    if (state.gallerySort === 'mtime') return (b.mtime || 0) - (a.mtime || 0);
    if (state.gallerySort === 'size') return (b.size || 0) - (a.size || 0);
    return (a.relPath || a.name).localeCompare(b.relPath || b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  $('galleryCount').textContent = `${list.length} 项`;
  const grid = $('galleryGrid');
  grid.style.setProperty('--card-size', `${state.galleryThumbSize}px`);
  grid.innerHTML = '';

  const curItem = state.filteredFiles[state.currentIndex];
  const curKey = curItem ? (curItem.path || curItem.name) : '';

  const frag = document.createDocumentFragment();
  for (const item of list) {
    const key = item.path || item.name;
    const card = document.createElement('div');
    card.className = 'gallery-card' + (key === curKey ? ' active' : '');
    card.title = item.relPath || item.name;

    const thumbBox = document.createElement('div');
    thumbBox.className = 'gallery-thumb-box';
    thumbBox.dataset.key = key;

    const extTag = document.createElement('span');
    extTag.className = 'gallery-ext-tag';
    extTag.textContent = item.ext;
    thumbBox.appendChild(extTag);

    const meta = document.createElement('div');
    meta.className = 'gallery-card-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'gallery-card-name';
    nameEl.textContent = item.name;
    const subEl = document.createElement('div');
    subEl.className = 'gallery-card-sub';
    subEl.textContent = formatBytes(item.size);
    meta.append(nameEl, subEl);

    card.append(thumbBox, meta);
    card.onclick = () => {
      toggleGallery(false);
      const idx = state.filteredFiles.findIndex((f) => (f.path || f.name) === key);
      if (idx >= 0) openIndex(idx);
      else {
        state.filterText = '';
        $('filterInput').value = '';
        applySortAndFilter(key);
      }
    };

    frag.appendChild(card);
    galleryThumbObserver.observe(thumbBox);
  }
  grid.appendChild(frag);
}

async function loadFromServerState(serverState, options = {}) {
  if (!serverState || (!serverState.dir && !serverState.file)) return;
  const dir = serverState.dir;
  const isFolderOpen = Boolean(options.openGallery || (dir && !serverState.file));

  if (dir !== state.currentDir || isFolderOpen) {
    clearDecodedCache();
    thumbCache.clear();
    state.autoFit = true;
  }
  state.currentDir = dir;
  $('folderPathLabel').textContent = dir || '拖拽文件';
  const resp = await fetch(`/api/list?dir=${encodeURIComponent(dir)}&recursive=${isFolderOpen ? '1' : '0'}`);
  const data = await resp.json();
  state.files = data.files || [];

  if (isFolderOpen) {
    state.galleryExt = 'ALL';
    state.gallerySearch = '';
    $('gallerySearch').value = '';
    state.filterText = '';
    $('filterInput').value = '';
    if (state.files.length === 0) {
      applySortAndFilter('');
      toggleGallery(false);
      showToast('该文件夹及子文件夹中未找到支持的图片文件', true);
      return;
    }
    applySortAndFilter('');
    toggleGallery(true);
    return;
  }

  applySortAndFilter(serverState.file || '');
}

async function openFileDialog() {
  const resp = await fetch('/api/dialog/open-file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initialDir: state.currentDir })
  });
  const res = await resp.json();
  if (res.path && res.state) {
    await loadFromServerState(res.state);
  }
}

async function openFolderDialog() {
  const resp = await fetch('/api/dialog/open-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initialDir: state.currentDir })
  });
  const res = await resp.json();
  if (res.path && res.state) {
    await loadFromServerState(res.state, { openGallery: true });
  }
}

// Drag & Drop support (supports both individual files and folders!)
async function collectDroppedFiles(dataTransfer) {
  const results = [];
  async function traverseEntry(entry, relPrefix = '') {
    if (entry.isFile) {
      const file = await new Promise((res) => entry.file(res));
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (SUPPORTED_EXTENSIONS.has(ext)) {
        results.push({
          name: file.name,
          relPath: relPrefix ? `${relPrefix}/${file.name}` : file.name,
          path: '',
          ext: ext.toUpperCase(),
          size: file.size,
          mtime: file.lastModified,
          blob: file
        });
      }
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const allEntries = [];
      while (true) {
        const batch = await new Promise((res) => reader.readEntries(res));
        if (!batch || batch.length === 0) break;
        allEntries.push(...batch);
      }
      const nextPrefix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      for (const child of allEntries) await traverseEntry(child, nextPrefix);
    }
  }

  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = items.map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length > 0) {
    for (const entry of entries) await traverseEntry(entry);
  } else {
    for (const file of Array.from(dataTransfer.files || [])) {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (SUPPORTED_EXTENSIONS.has(ext)) {
        results.push({
          name: file.name,
          path: '',
          ext: ext.toUpperCase(),
          size: file.size,
          mtime: file.lastModified,
          blob: file
        });
      }
    }
  }
  return results;
}

// Event Listeners
const viewportResizeObserver = new ResizeObserver(() => {
  syncViewportResize(true);
});
viewportResizeObserver.observe(viewport);
window.addEventListener('resize', resizeCanvas);

let isPanning = false;
let panStartX = 0;
let panStartY = 0;

viewport.addEventListener('mousedown', (e) => {
  if (e.target !== viewport && e.target !== glCanvas) return;
  if (e.button === 0 || e.button === 1) {
    stopZoomAnim();
    isPanning = true;
    state.autoFit = false;
    panStartX = e.clientX - state.panX;
    panStartY = e.clientY - state.panY;
    viewport.classList.add('panning');
  }
});

window.addEventListener('mousemove', (e) => {
  if (isPanning) {
    state.panX = e.clientX - panStartX;
    state.panY = e.clientY - panStartY;
    requestRender();
  }
  updatePixelInspector(e.clientX, e.clientY);
});

window.addEventListener('mouseup', () => {
  if (isPanning) {
    isPanning = false;
    viewport.classList.remove('panning');
  }
});

let isCtrlDown = false;
window.addEventListener('keydown', (e) => {
  if (e.key === 'Control' || e.ctrlKey) isCtrlDown = true;
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'Control' || !e.ctrlKey) isCtrlDown = false;
});
window.addEventListener('blur', () => {
  isCtrlDown = false;
});

window.addEventListener('wheel', (e) => {
  if (e.ctrlKey || isCtrlDown) e.preventDefault();
}, { passive: false });

viewport.addEventListener('wheel', (e) => {
  if (state.galleryOpen) {
    if (e.ctrlKey || isCtrlDown) {
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 32;
      const step = dy < 0 ? 15 : -15;
      state.galleryThumbSize = Math.min(380, Math.max(110, state.galleryThumbSize + step));
      $('galleryThumbSize').value = String(state.galleryThumbSize);
      $('galleryGrid').style.setProperty('--card-size', `${state.galleryThumbSize}px`);
    }
    return;
  }

  e.preventDefault();
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 32;
  else if (e.deltaMode === 2) dy *= 300;
  dy = Math.max(-180, Math.min(180, dy));
  const factor = Math.exp(-dy * 0.0022);
  zoomAt(factor, e.clientX, e.clientY, true);
}, { passive: false });

viewport.addEventListener('dblclick', (e) => {
  if (e.target !== viewport && e.target !== glCanvas) return;
  fitToScreen();
});

// Drag & drop events
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  dropOverlay.classList.remove('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.classList.add('hidden');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.add('hidden');
  const hasDroppedDir = Array.from(e.dataTransfer.items || []).some((it) => it.webkitGetAsEntry?.()?.isDirectory);
  const dropped = await collectDroppedFiles(e.dataTransfer);
  if (dropped.length === 0) {
    showToast('未检测到支持的图片文件', true);
    return;
  }
  clearDecodedCache();
  thumbCache.clear();
  state.autoFit = true;
  state.currentDir = '';
  $('folderPathLabel').textContent = `已拖入 ${dropped.length} 个文件`;
  state.files = dropped;
  applySortAndFilter();
  if (hasDroppedDir) {
    state.galleryExt = 'ALL';
    state.gallerySearch = '';
    $('gallerySearch').value = '';
    toggleGallery(true);
  }
});

// Clipboard paste (Ctrl+V)
window.addEventListener('paste', (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const imgItem = items.find((it) => it.type.startsWith('image/'));
  if (!imgItem) return;
  const blob = imgItem.getAsFile();
  if (!blob) return;
  const name = `clipboard_${Date.now()}.png`;
  state.files = [{ name, path: '', ext: 'PNG', size: blob.size, mtime: Date.now(), blob }];
  state.currentDir = '';
  $('folderPathLabel').textContent = '剪贴板图像';
  applySortAndFilter();
});

// Context menu & file actions
const contextMenu = $('contextMenu');
const brandMenu = $('brandMenu');
const hostSettings = { autoStart: false, resident: false };

function syncHostSettingsUI() {
  $('ctxAutoStart').classList.toggle('active', hostSettings.autoStart);
  $('ctxResident').classList.toggle('active', hostSettings.resident);
}

const brandMoreWrap = $('brandMoreWrap');
const brandMoreBtn = $('brandMoreBtn');
const brandMoreMenu = $('brandMoreMenu');
let moreCloseTimer = null;

function openBrandMoreMenu() {
  clearTimeout(moreCloseTimer);
  const bmRect = brandMenu.getBoundingClientRect();
  brandMoreMenu.classList.toggle('flip-left', bmRect.right + 172 > window.innerWidth);
  brandMoreMenu.classList.remove('hidden');
  brandMoreBtn.classList.add('sub-open');
  brandMoreBtn.setAttribute('aria-expanded', 'true');
}

function closeBrandMoreMenu() {
  clearTimeout(moreCloseTimer);
  brandMoreMenu.classList.add('hidden');
  brandMoreBtn.classList.remove('sub-open');
  brandMoreBtn.setAttribute('aria-expanded', 'false');
}

function hideContextMenu() {
  closeBrandMoreMenu();
  contextMenu.classList.add('hidden');
  brandMenu.classList.add('hidden');
}

function positionPopupMenu(menuEl, x, y) {
  menuEl.classList.remove('hidden');
  const rect = menuEl.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menuEl.style.left = `${Math.min(x, maxX)}px`;
  menuEl.style.top = `${Math.min(y, maxY)}px`;
}

function hasCurrentDiskFile() {
  return Boolean(state.filteredFiles[state.currentIndex]?.path);
}

function showContextMenu(x, y) {
  brandMenu.classList.add('hidden');
  const hasDiskFile = hasCurrentDiskFile();
  $('ctxCopyFile').disabled = !hasDiskFile;
  $('ctxReveal').disabled = !hasDiskFile;
  positionPopupMenu(contextMenu, x, y);
}

function showBrandMenu(x, y) {
  contextMenu.classList.add('hidden');
  const hasDiskFile = hasCurrentDiskFile();
  $('brandCopyFile').disabled = !hasDiskFile;
  $('brandReveal').disabled = !hasDiskFile;
  syncHostSettingsUI();
  positionPopupMenu(brandMenu, x, y);
}

async function copyCurrentFile() {
  const item = state.filteredFiles[state.currentIndex];
  if (!item?.path) {
    if (state.currentImage) {
      showToast('仅本地磁盘图片支持复制文件到剪贴板', true);
    }
    return;
  }
  if (window.chrome?.webview) {
    postHostMessage(`copyFile:${item.path}`);
    showToast(`已复制文件: ${item.name}`);
    return;
  }
  try {
    const resp = await fetch('/api/copy-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: item.path })
    });
    if (resp.ok) {
      showToast(`已复制文件: ${item.name}`);
    } else {
      showToast('复制文件失败', true);
    }
  } catch {
    showToast('复制文件失败', true);
  }
}

async function revealCurrentImage() {
  const item = state.filteredFiles[state.currentIndex];
  if (!item?.path) return;
  await fetch('/api/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: item.path })
  });
}

async function deleteCurrentImage() {
  const item = state.filteredFiles[state.currentIndex];
  if (!item?.path) {
    if (state.currentImage) {
      showToast('仅本地磁盘图片支持 Delete 删除到回收站', true);
    }
    return;
  }
  if (!confirm(`确定将 "${item.name}" 移到回收站吗？`)) return;
  const resp = await fetch('/api/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: item.path })
  });
  if (resp.ok) {
    showToast(`已移到回收站: ${item.name}`);
    const prevIdx = state.currentIndex;
    state.files = state.files.filter((f) => f.path !== item.path);
    applySortAndFilter();
    if (state.filteredFiles.length > 0) {
      openIndex(Math.min(prevIdx, state.filteredFiles.length - 1));
    }
  } else {
    showToast('删除失败', true);
  }
}

viewport.addEventListener('contextmenu', (e) => {
  if (e.target.closest('#galleryOverlay')) return;
  e.preventDefault();
  showContextMenu(e.clientX, e.clientY);
});

window.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#contextMenu') && !e.target.closest('#brandMenu') && !e.target.closest('#appBrandBtn')) {
    hideContextMenu();
  }
});
window.addEventListener('blur', hideContextMenu);

$('ctxOpenFolder').onclick = () => { hideContextMenu(); openFolderDialog(); };
$('ctxCopyFile').onclick = () => { hideContextMenu(); copyCurrentFile(); };
$('ctxReveal').onclick = () => { hideContextMenu(); revealCurrentImage(); };
$('brandOpenFolder').onclick = () => { hideContextMenu(); openFolderDialog(); };
$('brandCopyFile').onclick = () => { hideContextMenu(); copyCurrentFile(); };
$('brandReveal').onclick = () => { hideContextMenu(); revealCurrentImage(); };
$('brandShortcuts').onclick = () => { hideContextMenu(); openShortcutModal(); };

brandMoreWrap.addEventListener('mouseenter', openBrandMoreMenu);
brandMoreWrap.addEventListener('mouseleave', () => {
  moreCloseTimer = setTimeout(closeBrandMoreMenu, 120);
});
brandMoreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (brandMoreMenu.classList.contains('hidden')) openBrandMoreMenu();
  else closeBrandMoreMenu();
});
brandMenu.querySelectorAll(':scope > .ctx-item').forEach((item) => {
  item.addEventListener('mouseenter', closeBrandMoreMenu);
});

$('ctxAutoStart').onclick = () => {
  hideContextMenu();
  if (!window.chrome?.webview) {
    showToast('请通过 Image I.exe 打开以设置开机自动启动', true);
    return;
  }
  postHostMessage('toggleAutoStart');
};

$('ctxResident').onclick = () => {
  hideContextMenu();
  if (!window.chrome?.webview) {
    showToast('请通过 Image I.exe 打开以设置快速启动', true);
    return;
  }
  postHostMessage('toggleResident');
};

// macOS-style titlebar window controls (WebView2 native bridge)
function postHostMessage(msg) {
  window.chrome?.webview?.postMessage(msg);
}

const macTitlebar = $('macTitlebar');
const appBrandBtn = $('appBrandBtn');

appBrandBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const rect = appBrandBtn.getBoundingClientRect();
  if (!brandMenu.classList.contains('hidden')) {
    hideContextMenu();
  } else {
    showBrandMenu(rect.left, rect.bottom + 4);
  }
});

appBrandBtn.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const rect = appBrandBtn.getBoundingClientRect();
  showBrandMenu(rect.left, rect.bottom + 4);
});

macTitlebar.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  showBrandMenu(e.clientX, e.clientY);
});
let titleDragOrigin = null;
macTitlebar.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.target.closest('.mac-lights') || e.target.closest('#appBrandBtn')) return;
  if (e.detail >= 2) {
    titleDragOrigin = null;
    return;
  }
  titleDragOrigin = { x: e.screenX, y: e.screenY };
});
window.addEventListener('mousemove', (e) => {
  if (!titleDragOrigin) return;
  if (Math.hypot(e.screenX - titleDragOrigin.x, e.screenY - titleDragOrigin.y) >= 4) {
    titleDragOrigin = null;
    postHostMessage('drag');
  }
});
window.addEventListener('mouseup', () => {
  titleDragOrigin = null;
});
macTitlebar.addEventListener('dblclick', (e) => {
  if (e.target.closest('.mac-lights') || e.target.closest('#appBrandBtn')) return;
  titleDragOrigin = null;
  postHostMessage('toggleMaximize');
});
$('winClose').onclick = () => postHostMessage('close');
$('winMin').onclick = () => postHostMessage('minimize');
$('winMax').onclick = () => postHostMessage('toggleMaximize');

window.chrome?.webview?.addEventListener('message', (e) => {
  const data = e.data;
  if (!data) return;
  if (data.type === 'focused') {
    document.body.classList.toggle('window-unfocused', !data.value);
  } else if (data.type === 'hostSettings') {
    hostSettings.autoStart = Boolean(data.autoStart);
    hostSettings.resident = Boolean(data.resident);
    syncHostSettingsUI();
  } else if (data.type === 'fullscreen') {
    state.isFullscreen = Boolean(data.value);
    document.body.classList.toggle('is-fullscreen', state.isFullscreen);
    setTimeout(() => {
      syncViewportResize(true);
    }, 0);
  }
});

postHostMessage('getHostSettings');

// Toolbar & empty-state bindings
$('emptyOpenFolder').onclick = openFolderDialog;

document.querySelectorAll('.channel-presets .pill').forEach((btn) => {
  btn.addEventListener('click', () => setChannelPreset(btn.dataset.preset));
});

$('btnGallery').onclick = () => toggleGallery();
$('btnCloseGallery').onclick = () => toggleGallery(false);
$('gallerySearch').oninput = (e) => {
  state.gallerySearch = e.target.value;
  renderGallery();
};
$('gallerySort').onchange = (e) => {
  state.gallerySort = e.target.value;
  renderGallery();
};
$('galleryThumbSize').oninput = (e) => {
  state.galleryThumbSize = Number(e.target.value);
  $('galleryGrid').style.setProperty('--card-size', `${state.galleryThumbSize}px`);
};

function zoomByCenter(factor) {
  const rect = viewport.getBoundingClientRect();
  zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2, true);
}
$('btnFit').onclick = fitToScreen;
$('btnActual').onclick = () => {
  stopZoomAnim();
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  state.autoFit = false;
  updateZoomUI();
  requestRender();
};
$('zoomLabel').onclick = () => {
  if (Math.abs(state.zoom - 1) < 0.01) fitToScreen();
  else $('btnActual').click();
};

$('btnRotL').onclick = () => { state.rotate = (state.rotate + 3) % 4; requestRender(); };
$('btnRotR').onclick = () => { state.rotate = (state.rotate + 1) % 4; requestRender(); };
$('btnFlipH').onclick = () => {
  state.flipH = !state.flipH;
  $('btnFlipH').classList.toggle('active', state.flipH);
  requestRender();
};
$('btnFlipV').onclick = () => {
  state.flipV = !state.flipV;
  $('btnFlipV').classList.toggle('active', state.flipV);
  requestRender();
};
$('btnTile').onclick = () => {
  state.tile = state.tile === 1 ? 2 : state.tile === 2 ? 3 : 1;
  $('btnTile').textContent = `${state.tile}×${state.tile}`;
  $('btnTile').classList.toggle('active', state.tile > 1);
  requestRender();
};

$('btnFilmstrip').onclick = () => {
  const collapsed = $('filmstripPanel').classList.toggle('collapsed');
  $('btnFilmstrip').classList.toggle('active', !collapsed);
  if (!collapsed && state.filmstripDirty) {
    state.filmstripDirty = false;
    renderFilmstrip();
  }
  setTimeout(resizeCanvas, 0);
};
$('btnInspector').onclick = () => {
  const collapsed = $('inspectorPanel').classList.toggle('collapsed');
  $('btnInspector').classList.toggle('active', !collapsed);
  if (!collapsed && state.histDirty && state.currentImage) {
    refreshInspectorNow();
  }
  setTimeout(resizeCanvas, 0);
};
function cycleSpaceMode() {
  if (window.chrome?.webview) {
    postHostMessage('spaceCycle');
    return;
  }
  toggleFullscreenMode();
}

function toggleFullscreenMode() {
  if (window.chrome?.webview) {
    postHostMessage('toggleFullscreen');
    return;
  }
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.()?.catch(() => {});
  } else {
    document.exitFullscreen?.()?.catch(() => {});
  }
}

document.addEventListener('fullscreenchange', () => {
  const fs = Boolean(document.fullscreenElement);
  state.isFullscreen = fs;
  document.body.classList.toggle('is-fullscreen', fs);
  setTimeout(() => {
    resizeCanvas(true);
    if (state.currentImage && state.autoFit) fitToScreen(true);
  }, 0);
});

$('btnPrev').onclick = (e) => {
  e.currentTarget?.blur();
  if (state.filteredFiles.length === 0) return;
  openIndex((state.currentIndex - 1 + state.filteredFiles.length) % state.filteredFiles.length);
};
$('btnNext').onclick = (e) => {
  e.currentTarget?.blur();
  if (state.filteredFiles.length === 0) return;
  openIndex((state.currentIndex + 1) % state.filteredFiles.length);
};

$('btnCopyHex').onclick = async () => {
  await navigator.clipboard.writeText(state.lastHex);
  showToast(`已复制 ${state.lastHex}`);
};

document.querySelectorAll('.hist-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    const ch = btn.dataset.h;
    state.histMask[ch] = !state.histMask[ch];
    btn.classList.toggle('active', state.histMask[ch]);
    drawHistogram();
  });
});

$('filterInput').oninput = (e) => {
  state.filterText = e.target.value;
  const cur = state.filteredFiles[state.currentIndex];
  applySortAndFilter(cur ? (cur.path || cur.name) : '');
};
$('sortSelect').onchange = (e) => {
  state.sortBy = e.target.value;
  const cur = state.filteredFiles[state.currentIndex];
  applySortAndFilter(cur ? (cur.path || cur.name) : '');
};

// Customizable Keyboard Shortcuts
const SHORTCUT_STORAGE_KEY = 'image_i_shortcuts_v1';
const SHORTCUT_DEFS = [
  { id: 'openFolder', group: '文件与导航', label: '打开文件夹', defaultKey: 'Ctrl+Shift+O', run: () => openFolderDialog() },
  { id: 'copyFile', group: '文件与导航', label: '复制文件', defaultKey: 'Ctrl+C', run: (e) => {
    const sel = window.getSelection()?.toString();
    if (sel) return false;
    copyCurrentFile();
    return true;
  } },
  { id: 'prevImage', group: '文件与导航', label: '上一张图片', defaultKey: 'ArrowLeft', run: () => $('btnPrev').click() },
  { id: 'nextImage', group: '文件与导航', label: '下一张图片', defaultKey: 'ArrowRight', run: () => $('btnNext').click() },
  { id: 'deleteImage', group: '文件与导航', label: '删除图片到回收站', defaultKey: 'Delete', run: () => deleteCurrentImage() },

  { id: 'spaceCycle', group: '视图与窗口', label: '切换窗口 / 最大化 / 全屏', defaultKey: 'Space', run: () => cycleSpaceMode() },
  { id: 'fullscreen', group: '视图与窗口', label: '切换全屏', defaultKey: 'F11', run: () => toggleFullscreenMode() },
  { id: 'fitScreen', group: '视图与窗口', label: '适应窗口', defaultKey: '0', run: () => fitToScreen() },
  { id: 'actualSize', group: '视图与窗口', label: '1:1 原始像素', defaultKey: 'Ctrl+1', run: () => $('btnActual').click() },
  { id: 'zoomIn', group: '视图与窗口', label: '放大视图', defaultKey: '=', run: () => zoomByCenter(1.25) },
  { id: 'zoomOut', group: '视图与窗口', label: '缩小视图', defaultKey: '-', run: () => zoomByCenter(1 / 1.25) },
  { id: 'gallery', group: '视图与窗口', label: '切换图库视图', defaultKey: 'L', run: () => $('btnGallery').click() },
  { id: 'filmstrip', group: '视图与窗口', label: '显示/隐藏胶片栏', defaultKey: 'F', run: () => $('btnFilmstrip').click() },
  { id: 'inspector', group: '视图与窗口', label: '显示/隐藏详情面板', defaultKey: 'Tab', run: () => $('btnInspector').click() },

  { id: 'chRGBA', group: '通道与图像', label: '完整 RGBA 通道', defaultKey: '1', run: () => setChannelPreset('RGBA') },
  { id: 'chRGB', group: '通道与图像', label: '仅 RGB 通道', defaultKey: '2', run: () => setChannelPreset('RGB') },
  { id: 'chR', group: '通道与图像', label: 'R 红通道', defaultKey: '3', run: () => setChannelPreset('R') },
  { id: 'chG', group: '通道与图像', label: 'G 绿通道', defaultKey: '4', run: () => setChannelPreset('G') },
  { id: 'chB', group: '通道与图像', label: 'B 蓝通道', defaultKey: '5', run: () => setChannelPreset('B') },
  { id: 'chA', group: '通道与图像', label: 'A 透明通道', defaultKey: '6', run: () => setChannelPreset('A') },
  { id: 'rotL', group: '通道与图像', label: '逆时针旋转 90°', defaultKey: '[', run: () => $('btnRotL').click() },
  { id: 'rotR', group: '通道与图像', label: '顺时针旋转 90°', defaultKey: ']', run: () => $('btnRotR').click() },
  { id: 'flipH', group: '通道与图像', label: '水平翻转', defaultKey: 'H', run: () => $('btnFlipH').click() },
  { id: 'flipV', group: '通道与图像', label: '垂直翻转', defaultKey: 'V', run: () => $('btnFlipV').click() },
  { id: 'tile', group: '通道与图像', label: '无缝平铺预览', defaultKey: 'T', run: () => $('btnTile').click() },
  { id: 'copyHex', group: '通道与图像', label: '复制当前像素 Hex', defaultKey: 'C', run: () => $('btnCopyHex').click() }
];

const SHORTCUT_DEF_MAP = new Map(SHORTCUT_DEFS.map((d) => [d.id, d]));

function loadShortcuts() {
  const map = {};
  for (const d of SHORTCUT_DEFS) map[d.id] = d.defaultKey;
  try {
    const raw = localStorage.getItem(SHORTCUT_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      for (const d of SHORTCUT_DEFS) {
        if (typeof saved[d.id] === 'string') map[d.id] = saved[d.id];
      }
    }
  } catch {
    // ignore storage errors
  }
  return map;
}

const shortcuts = loadShortcuts();

function saveShortcuts() {
  try {
    localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(shortcuts));
  } catch {
    // ignore storage errors
  }
}

function normalizeKeyFromEvent(e) {
  const modOnly = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS']);
  if (modOnly.has(e.key)) return '';
  let main = e.key;
  if (main === ' ') main = 'Space';
  else if (main.length === 1) main = main.toUpperCase();
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  const isLetter = /^[A-Z]$/.test(main);
  if (e.shiftKey && (main.length > 1 || isLetter)) parts.push('Shift');
  parts.push(main);
  return parts.join('+');
}

function formatShortcutLabel(combo) {
  if (!combo) return '未设置';
  return combo
    .replace('ArrowLeft', '←')
    .replace('ArrowRight', '→')
    .replace('ArrowUp', '↑')
    .replace('ArrowDown', '↓');
}

const BUTTON_SHORTCUT_TITLES = [
  ['btnFit', 'fitScreen', '适应窗口'],
  ['btnActual', 'actualSize', '1:1 原始像素'],
  ['btnRotL', 'rotL', '逆时针旋转 90°'],
  ['btnRotR', 'rotR', '顺时针旋转 90°'],
  ['btnFlipH', 'flipH', '水平翻转'],
  ['btnFlipV', 'flipV', '垂直翻转'],
  ['btnTile', 'tile', '无缝平铺预览 1x/2x/3x'],
  ['btnFilmstrip', 'filmstrip', '显示/隐藏缩略图栏'],
  ['btnInspector', 'inspector', '显示/隐藏 RGBA 详情'],
  ['btnGallery', 'gallery', '缩略图网格视图 / 图库模式'],
  ['btnPrev', 'prevImage', '上一张'],
  ['btnNext', 'nextImage', '下一张'],
  ['btnCopyHex', 'copyHex', '复制当前像素 Hex']
];

function syncShortcutLabels() {
  document.querySelectorAll('[data-shortcut-key]').forEach((el) => {
    const id = el.dataset.shortcutKey;
    el.textContent = shortcuts[id] ? formatShortcutLabel(shortcuts[id]) : '';
  });
  for (const [btnId, scId, baseTitle] of BUTTON_SHORTCUT_TITLES) {
    const el = $(btnId);
    if (!el) continue;
    const key = shortcuts[scId];
    el.title = key ? `${baseTitle} (${formatShortcutLabel(key)})` : baseTitle;
  }
}

syncShortcutLabels();

const shortcutModal = $('shortcutModal');
const shortcutListEl = $('shortcutList');
let recordingShortcutId = null;

function renderShortcutModal() {
  shortcutListEl.innerHTML = '';
  let lastGroup = '';
  for (const def of SHORTCUT_DEFS) {
    if (def.group !== lastGroup) {
      lastGroup = def.group;
      const hdr = document.createElement('div');
      hdr.className = 'shortcut-group-title';
      hdr.textContent = def.group;
      shortcutListEl.appendChild(hdr);
    }
    const row = document.createElement('div');
    row.className = 'shortcut-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'shortcut-name';
    nameEl.textContent = def.label;

    const actEl = document.createElement('div');
    actEl.className = 'shortcut-actions';

    const keyBtn = document.createElement('button');
    keyBtn.type = 'button';
    const curKey = shortcuts[def.id] || '';
    const isRec = recordingShortcutId === def.id;
    keyBtn.className = 'shortcut-key-btn'
      + (isRec ? ' recording' : '')
      + (!isRec && !curKey ? ' empty' : '');
    keyBtn.textContent = isRec ? '请按下新快捷键...' : formatShortcutLabel(curKey);
    keyBtn.onclick = () => {
      recordingShortcutId = isRec ? null : def.id;
      renderShortcutModal();
    };

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'shortcut-clear-btn';
    clearBtn.textContent = '清空';
    clearBtn.disabled = !curKey;
    clearBtn.onclick = () => {
      shortcuts[def.id] = '';
      if (recordingShortcutId === def.id) recordingShortcutId = null;
      saveShortcuts();
      syncShortcutLabels();
      renderShortcutModal();
    };

    actEl.appendChild(keyBtn);
    actEl.appendChild(clearBtn);
    row.appendChild(nameEl);
    row.appendChild(actEl);
    shortcutListEl.appendChild(row);
  }
}

function openShortcutModal() {
  recordingShortcutId = null;
  renderShortcutModal();
  shortcutModal.classList.remove('hidden');
}

function closeShortcutModal() {
  recordingShortcutId = null;
  shortcutModal.classList.add('hidden');
}

$('btnCloseShortcuts').onclick = closeShortcutModal;
$('btnDoneShortcuts').onclick = closeShortcutModal;
shortcutModal.addEventListener('mousedown', (e) => {
  if (e.target === shortcutModal) closeShortcutModal();
});
$('btnResetShortcuts').onclick = () => {
  for (const d of SHORTCUT_DEFS) shortcuts[d.id] = d.defaultKey;
  recordingShortcutId = null;
  saveShortcuts();
  syncShortcutLabels();
  renderShortcutModal();
  showToast('已恢复默认快捷键');
};

// Keyboard shortcuts (capture phase so Space/Tab work reliably)
window.addEventListener('keydown', (e) => {
  if (!shortcutModal.classList.contains('hidden')) {
    if (recordingShortcutId) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        recordingShortcutId = null;
        renderShortcutModal();
        return;
      }
      const combo = normalizeKeyFromEvent(e);
      if (!combo) return;
      for (const d of SHORTCUT_DEFS) {
        if (d.id !== recordingShortcutId && shortcuts[d.id] === combo) {
          shortcuts[d.id] = '';
          const curDef = SHORTCUT_DEF_MAP.get(recordingShortcutId);
          showToast(`快捷键 ${formatShortcutLabel(combo)} 已从「${d.label}」改绑为「${curDef ? curDef.label : ''}」`);
        }
      }
      shortcuts[recordingShortcutId] = combo;
      recordingShortcutId = null;
      saveShortcuts();
      syncShortcutLabels();
      renderShortcutModal();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeShortcutModal();
    }
    return;
  }

  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;

  if (e.key === 'Escape') {
    if (!contextMenu.classList.contains('hidden') || !brandMenu.classList.contains('hidden')) hideContextMenu();
    else if (state.galleryOpen) toggleGallery(false);
    else if (state.isFullscreen) {
      if (window.chrome?.webview) postHostMessage('exitFullscreen');
      else document.exitFullscreen?.()?.catch(() => {});
    }
    return;
  }

  const combo = normalizeKeyFromEvent(e);
  if (!combo) return;

  let matched = SHORTCUT_DEFS.find((d) => shortcuts[d.id] === combo);
  if (!matched && combo === '+' && shortcuts.zoomIn === '=') {
    matched = SHORTCUT_DEF_MAP.get('zoomIn');
  } else if (!matched && combo === 'PageUp' && shortcuts.prevImage === 'ArrowLeft') {
    matched = SHORTCUT_DEF_MAP.get('prevImage');
  } else if (!matched && combo === 'PageDown' && shortcuts.nextImage === 'ArrowRight') {
    matched = SHORTCUT_DEF_MAP.get('nextImage');
  }

  if (matched) {
    const handled = matched.run(e);
    if (handled !== false) e.preventDefault();
  }
}, true);

// SSE lifecycle & external open requests
const evtSource = new EventSource('/api/events');
evtSource.addEventListener('open', (e) => {
  try {
    const nextState = JSON.parse(e.data);
    loadFromServerState(nextState);
    postHostMessage('focus');
  } catch {
    // ignore
  }
});
evtSource.addEventListener('focus', () => {
  postHostMessage('focus');
});

window.addEventListener('beforeunload', () => {
  navigator.sendBeacon('/api/bye', '{}');
});

// Init: fast parallel startup when ?target= is supplied
resizeCanvas();
syncChannelUI(false);

async function bootstrapStartup() {
  const urlTarget = new URLSearchParams(location.search).get('target');
  if (urlTarget) {
    const clean = urlTarget.replace(/^"|"$/g, '');
    const sepIdx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
    const fileName = sepIdx >= 0 ? clean.slice(sepIdx + 1) : clean;
    const ext = (fileName.includes('.') ? fileName.split('.').pop() : '').toLowerCase();

    if (SUPPORTED_EXTENSIONS.has(ext) && sepIdx > 0) {
      const dirPath = clean.slice(0, sepIdx);
      const fastItem = { name: fileName, path: clean, ext: ext.toUpperCase(), size: 0, mtime: 0 };
      const token = ++loadToken;

      // Load target image and directory listing in parallel!
      const filePromise = loadOrDecodeItem(fastItem)
        .then((decoded) => {
          if (token !== loadToken) return;
          applyDecodedImage(decoded, fastItem);
          return decoded;
        })
        .catch(() => null);

      const listPromise = fetch(`/api/list?dir=${encodeURIComponent(dirPath)}`)
        .then((r) => r.json())
        .catch(() => null);

      const [decoded, listData] = await Promise.all([filePromise, listPromise]);
      if (listData && Array.isArray(listData.files)) {
        state.currentDir = listData.dir || dirPath;
        $('folderPathLabel').textContent = state.currentDir;
        state.files = listData.files;
        state.filteredFiles = [...listData.files];
        state.filmstripDirty = true;
        if (!$('filmstripPanel').classList.contains('collapsed')) {
          state.filmstripDirty = false;
          renderFilmstrip();
        }
        const foundIdx = state.filteredFiles.findIndex((f) => f.path.toLowerCase() === clean.toLowerCase());
        if (foundIdx >= 0) {
          state.currentIndex = foundIdx;
          const matchedItem = state.filteredFiles[foundIdx];
          state.histPendingItem = matchedItem;
          $('statusIndex').textContent = `${foundIdx + 1} / ${state.filteredFiles.length}`;
          $('btnPrev').classList.toggle('hidden', state.filteredFiles.length <= 1);
          $('btnNext').classList.toggle('hidden', state.filteredFiles.length <= 1);
          if (!$('inspectorPanel').classList.contains('collapsed') && state.currentImage) {
            refreshInspectorNow();
          }
          schedulePrefetch(foundIdx);
        } else if (!decoded && state.filteredFiles.length > 0) {
          openIndex(0);
        }
        return;
      }
    }
  }

  try {
    const s = await fetch('/api/state').then((r) => r.json());
    await loadFromServerState(s);
  } catch {
    // ignore
  }
}

bootstrapStartup();
