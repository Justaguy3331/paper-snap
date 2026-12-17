/* Paper Snap: finds a sheet of paper in the camera view and takes the photo
   by itself once the page is held still and the picture is sharp. */
'use strict';
{
const $ = id => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d');

/* ---------- settings ---------- */
const DEF = { flatten: true, original: false, sound: true, sharp: 5, hold: 8, bw: false, auto: true, lens: '1×' };
let opt = { ...DEF };
try { opt = { ...DEF, ...JSON.parse(localStorage.getItem('ps-opt') || '{}') }; } catch {}
const saveOpt = () => { try { localStorage.setItem('ps-opt', JSON.stringify(opt)); } catch {} };

/* ---------- storage (IndexedDB) ---------- */
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('paper-snap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('shots', { keyPath: 'id', autoIncrement: true });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('shots', mode), s = t.objectStore('shots');
    const out = fn(s);
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = () => rej(t.error);
  });
}
const addShot = rec => tx('readwrite', s => s.add(rec));
const allShots = () => tx('readonly', s => s.getAll());
const delShot = id => tx('readwrite', s => s.delete(id));
const clearShots = () => tx('readwrite', s => s.clear());
const putShots = recs => tx('readwrite', s => recs.forEach(r => s.put(r)));

/* ---------- UI helpers ---------- */
let toastT;
function toast(msg, ms = 1800) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms);
}
function setStatus(text, cls = '') { const s = $('status'); s.textContent = text; s.className = cls; }
function setMeter(f) { $('meterFill').style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; }

let audio;
function click() {
  if (!opt.sound) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime, n = audio.createBufferSource(), g = audio.createGain();
    const b = audio.createBuffer(1, audio.sampleRate * 0.06, audio.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
    n.buffer = b; g.gain.setValueAtTime(0.6, t); n.connect(g).connect(audio.destination); n.start(t);
  } catch {}
}
function flash() { const f = $('flash'); f.classList.add('on'); requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('on'))); }

/* ---------- camera and lenses ---------- */
let stream = null, running = false, starting = false;
let lenses = null;                       // [{name, dev, rel}] built once labels are known
let dz = 1;                              // digital zoom used when the camera has no zoom control
const isFront = l => /front|vorder|facetime|avant|frontal|anteriore/i.test(l);
const isVirtual = l => /dual|triple|tripl/i.test(l);

async function buildLenses() {
  let cams = [];
  try { cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.label); } catch {}
  const back = cams.filter(d => !isFront(d.label));
  // iPhone 16 has "Back Camera", "Back Ultra Wide Camera" and "Back Dual Wide Camera" (names are translated)
  const uw = back.find(d => /ultra/i.test(d.label) && !isVirtual(d.label)) || back.find(d => isVirtual(d.label));
  const wide = back.find(d => !/ultra|tele/i.test(d.label) && !isVirtual(d.label));
  const L = [];
  if (uw) L.push({ name: '0.5', dev: uw.deviceId, rel: 1 }, { name: '0.6', dev: uw.deviceId, rel: 1.2 });
  L.push({ name: '1×', dev: wide?.deviceId || null, rel: 1 }, { name: '2', dev: wide?.deviceId || null, rel: 2 });
  lenses = L;
  renderLenses();
}
const REL = { '0.5': 1, '0.6': 1.2, '1×': 1, '2': 2 };
function currentLens() {
  // before the camera list is known, reuse the camera remembered from last time (saves a second permission prompt)
  if (!lenses) return { name: opt.lens, dev: opt.lensDev || null, rel: REL[opt.lens] || 1 };
  return lenses.find(l => l.name === opt.lens) || lenses.find(l => l.name === '1×');
}
function renderLenses() {
  const box = $('lenses'); box.textContent = '';
  for (const l of lenses || []) {
    const b = document.createElement('button');
    b.textContent = l.name; b.className = l.name === currentLens().name ? 'on' : '';
    b.setAttribute('aria-label', 'Zoom ' + l.name.replace('×', '') + 'x');
    b.onclick = () => { if (opt.lens === l.name) return; opt.lens = l.name; opt.lensDev = l.dev; saveOpt(); renderLenses(); switchLens(); };
    box.append(b);
  }
}
async function switchLens() {
  const tr = stream?.getVideoTracks()[0], lens = currentLens();
  // same camera, other zoom: no need to reopen the camera (and no new permission prompt)
  if (tr && tr.readyState === 'live' && (!lens.dev || lens.dev === tr.getSettings().deviceId)) { await applyZoom(tr, lens); resetTrack(); return; }
  stopCamera(); await startCamera();
}
async function applyZoom(tr, lens) {
  // use the camera's own zoom if it has one, otherwise crop the picture
  dz = 1;
  const caps = tr.getCapabilities?.() || {};
  try {
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      const z = Math.min(caps.zoom.max, caps.zoom.min * lens.rel);
      await tr.applyConstraints({ advanced: [{ zoom: z }] });
      dz = lens.rel * caps.zoom.min / z;   // any part the camera could not do
    } else dz = lens.rel;
  } catch { dz = lens.rel; }
  video.style.transform = dz > 1.001 ? `scale(${dz})` : '';
}

async function startCamera() {
  if (starting) return;
  starting = true;
  try { await openCamera(); } finally { starting = false; }
}
async function openCamera() {
  $('startErr').textContent = '';
  if (!navigator.mediaDevices?.getUserMedia) {
    $('startErr').textContent = 'This browser cannot open the camera. Open this page in Safari over https.';
    return;
  }
  const lens = currentLens();
  const base = { width: { ideal: 3840 }, height: { ideal: 2160 } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: lens.dev ? { ...base, deviceId: { exact: lens.dev } } : { ...base, facingMode: { ideal: 'environment' } }
    });
  } catch (e) {
    if (lens.dev && e.name !== 'NotAllowedError') { opt.lens = '1×'; opt.lensDev = null; saveOpt(); lenses = null; return openCamera(); }
    opt.granted = false; saveOpt();
    $('startErr').textContent = e.name === 'NotAllowedError'
      ? 'Camera access was blocked. In Settings → Safari → Camera, choose Allow, then try again.'
      : 'Could not open the camera (' + e.name + ').';
    $('start').hidden = false;
    return;
  }
  opt.granted = true; saveOpt();
  const tr = stream.getVideoTracks()[0];
  if (!lenses) {
    await buildLenses();
    const want = currentLens();
    if (want.dev !== opt.lensDev) { opt.lensDev = want.dev; saveOpt(); }
    if (want.dev && want.dev !== tr.getSettings().deviceId) { stopCamera(); return openCamera(); }
  }
  await applyZoom(tr, currentLens());
  try { if (tr.getCapabilities?.().focusMode?.includes('continuous')) await tr.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch {}
  video.srcObject = stream;
  await video.play().catch(() => {});
  $('start').hidden = true;
  running = true;
  resetTrack();
  loop();
}
/* the part of the video that counts as "the picture" (smaller than the video when digitally zoomed) */
function frameRect() {
  const vw = video.videoWidth, vh = video.videoHeight, fw = vw / dz, fh = vh / dz;
  return { vw, vh, fw, fh, fx: (vw - fw) / 2, fy: (vh - fh) / 2 };
}
function stopCamera() {
  running = false;
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
}
document.addEventListener('visibilitychange', () => {
  // only work while the camera screen is actually open
  if (document.hidden) { if (stream) { stopCamera(); wasRunning = true; } }   // stopping first avoids a new prompt on return
  else if (wasRunning) { wasRunning = false; if ($('gallery').hidden && $('viewer').hidden && $('settings').hidden) startCamera(); }
});
let wasRunning = false;

/* ---------- image analysis ---------- */
const AW = 200;                         // analysis width in px
const acv = document.createElement('canvas'), actx = acv.getContext('2d', { willReadFrequently: true });
const pcv = document.createElement('canvas'), pctx = pcv.getContext('2d', { willReadFrequently: true });
const PATCH = 360;                      // native-resolution patch for sharpness
pcv.width = pcv.height = PATCH;

function toGray(data, n) {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return g;
}
function boxBlur(g, w, h) {
  const o = g.slice();                  // border pixels keep their own value
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    o[i] = (g[i - w - 1] + g[i - w] + g[i - w + 1] + g[i - 1] + g[i] + g[i + 1] + g[i + w - 1] + g[i + w] + g[i + w + 1]) / 9;
  }
  return o;
}
function otsu(g) {
  const hist = new Uint32Array(256); for (const v of g) hist[v]++;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, th = 128; const n = g.length;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; th = t; }
  }
  return th;
}
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length > 1 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length > 1 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  up.pop(); lo.pop(); return lo.concat(up);
}
const polyArea = p => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return Math.abs(a) / 2; };

/* best 4-point quad on the hull (local search from the extreme points) */
function quadFromHull(h) {
  const n = h.length; if (n < 4) return null;
  const idx = [0, 0, 0, 0];
  const f = [p => -(p[0] + p[1]), p => p[0] - p[1], p => p[0] + p[1], p => p[1] - p[0]]; // TL, TR, BR, BL
  for (let k = 0; k < 4; k++) { let b = -Infinity; for (let i = 0; i < n; i++) { const v = f[k](h[i]); if (v > b) { b = v; idx[k] = i; } } }
  let area = polyArea(idx.map(i => h[i])), improved = true, guard = 0;
  while (improved && guard++ < 20) {
    improved = false;
    for (let k = 0; k < 4; k++) for (let i = 0; i < n; i++) {
      const t = idx.slice(); t[k] = i;
      if (new Set(t).size < 4) continue;
      const a = polyArea(t.map(j => h[j]));
      if (a > area + 1e-6) { area = a; idx[k] = i; improved = true; }
    }
  }
  return orderCorners(idx.map(i => h[i].slice()));
}
function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  q.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // start at top-left (smallest x+y)
  let s = 0; for (let i = 1; i < 4; i++) if (q[i][0] + q[i][1] < q[s][0] + q[s][1]) s = i;
  return [q[s], q[(s + 1) % 4], q[(s + 2) % 4], q[(s + 3) % 4]];
}
function minAngle(q) {
  let m = 180;
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
    m = Math.min(m, Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI);
  }
  return m;
}

/* Find the paper in a grayscale image.
   Returns {quad, area, reason}: reason "ok" is a whole, clean sheet; "partial" means part of it is
   covered or outside the picture, and quad is then the best outline of what is visible. */
function findPaper(gray, w, h, rgba) {
  const g = boxBlur(gray, w, h), n = w * h;
  let th = otsu(g);
  // the paper must be clearly brighter than the background
  let sHi = 0, cHi = 0, sLo = 0, cLo = 0;
  for (let i = 0; i < n; i++) { if (g[i] > th) { sHi += g[i]; cHi++; } else { sLo += g[i]; cLo++; } }
  if (!cHi || !cLo) return { reason: 'none' };
  const mHi = sHi / cHi, mLo = sLo / cLo;
  if (mHi - mLo < 28 || mHi < 90) return { reason: 'contrast' };
  let R = region(g, w, h, th);
  // a hand can merge with the paper. If the region holds two brightness levels and the darker one is
  // skin-coloured (not a grey shadow on the paper), keep only the brighter one (the paper)
  if (rgba) {
    const vals = new Uint8Array(R.best); let k = 0;
    for (let i = 0; i < n; i++) if (R.lab[i] === R.bestLab) vals[k++] = g[i];
    const t2 = otsu(vals); let a = 0, ca = 0, b2 = 0, cb = 0, za = 0, zb = 0;
    for (let i = 0; i < n; i++) {
      if (R.lab[i] !== R.bestLab) continue;
      const j = i * 4, mx = Math.max(rgba[j], rgba[j + 1], rgba[j + 2]), mn = Math.min(rgba[j], rgba[j + 1], rgba[j + 2]), z = (mx - mn) / (mx || 1);
      if (g[i] > t2) { a += g[i]; ca++; za += z; } else { b2 += g[i]; cb++; zb += z; }
    }
    const skin = cb && zb / cb > 0.18 && zb / cb - za / (ca || 1) > 0.08;
    if (skin && ca > n * 0.08 && cb > R.best * 0.08 && a / ca - b2 / (cb || 1) > 30) { th = t2; R = region(g, w, h, th); }
  }
  const { lab, bestLab, best, touch } = R;
  if (best < n * 0.08) return { reason: 'small' };
  const sides = [1, 2, 4, 8].filter(b => touch & b).length;
  if (sides >= 3 && best > n * 0.8 && cLo < n * 0.04) return { reason: 'close' };
  // boundary pixels of that region
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; if (lab[p] !== bestLab) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[p - 1] !== bestLab || lab[p + 1] !== bestLab || lab[p - w] !== bestLab || lab[p + w] !== bestLab) pts.push([x + 0.5, y + 0.5]);
  }
  const hl = hull(pts); if (hl.length < 4) return { reason: 'none' };
  const ha = polyArea(hl);
  if (ha < n * 0.1) return { reason: 'small' };
  if (best / ha < 0.7) return { reason: 'shape' };                     // not one solid sheet
  const quad = quadFromHull(hl); if (!quad) return { reason: 'none' };
  const qa = polyArea(quad);
  const clean = ha / qa < 1.04 && minAngle(quad) >= 45;      // outline is a real four-cornered sheet
  if (clean && !sides) return { quad, area: qa / n, reason: 'ok' };
  // partly covered or partly outside: use what is visible
  const why = sides ? 'edge' : 'covered';
  if (clean) return { quad, area: qa / n, reason: 'partial', why };
  const rect = minAreaRect(hl);
  return { quad: orderCorners(rect), area: ha / n, reason: 'partial', why };
}
/* label the largest bright connected region of g > th (after closing small dark gaps such as text) */
function region(g, w, h, th) {
  const n = w * h;
  let m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = g[i] > th ? 1 : 0;
  m = morph(morph(m, w, h, 1), w, h, 0);
  const lab = new Int32Array(n), stack = new Int32Array(n);
  let best = 0, bestLab = 0, cur = 0, touchBest = 0;
  for (let i = 0; i < n; i++) {
    if (!m[i] || lab[i]) continue;
    cur++; let sp = 0, cnt = 0, touch = 0; stack[sp++] = i; lab[i] = cur;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0; cnt++;
      if (x <= 1) touch |= 1; if (x >= w - 2) touch |= 2; if (y <= 1) touch |= 4; if (y >= h - 2) touch |= 8;
      if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && m[p - w] && !lab[p - w]) { lab[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && m[p + w] && !lab[p + w]) { lab[p + w] = cur; stack[sp++] = p + w; }
    }
    if (cnt > best) { best = cnt; bestLab = cur; touchBest = touch; }
  }
  return { lab, bestLab, best, touch: touchBest };
}
/* smallest rotated rectangle around a convex hull (one side always lies on a hull edge) */
function minAreaRect(h) {
  let bestA = Infinity, out = null;
  for (let i = 0; i < h.length; i++) {
    const p = h[i], q = h[(i + 1) % h.length], L = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (L < 1e-6) continue;
    const ux = (q[0] - p[0]) / L, uy = (q[1] - p[1]) / L;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const r of h) { const a = r[0] * ux + r[1] * uy, b = -r[0] * uy + r[1] * ux; a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b); }
    const A = (a1 - a0) * (b1 - b0);
    if (A < bestA) { bestA = A; out = [[a0, b0], [a1, b0], [a1, b1], [a0, b1]].map(([a, b]) => [a * ux - b * uy, a * uy + b * ux]); }
  }
  return out;
}
function morph(m, w, h, dilate) {
  const o = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let v = m[i];
    if (dilate) { if (!v) v = (x > 0 && m[i - 1]) || (x < w - 1 && m[i + 1]) || (y > 0 && m[i - w]) || (y < h - 1 && m[i + w]) ? 1 : 0; }
    else if (v) v = (x > 0 && !m[i - 1]) || (x < w - 1 && !m[i + 1]) || (y > 0 && !m[i - w]) || (y < h - 1 && !m[i + w]) ? 0 : 1;
    o[i] = v;
  }
  return o;
}

/* Sharpness: variance of the Laplacian on a full-resolution patch in the middle of the page. */
function sharpness(cx, cy) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const sx = Math.max(0, Math.min(vw - PATCH, Math.round(cx - PATCH / 2)));
  const sy = Math.max(0, Math.min(vh - PATCH, Math.round(cy - PATCH / 2)));
  pctx.drawImage(video, sx, sy, PATCH, PATCH, 0, 0, PATCH, PATCH);
  const d = pctx.getImageData(0, 0, PATCH, PATCH).data, g = toGray(d, PATCH * PATCH);
  let s = 0, s2 = 0, mean = 0, c = 0;
  for (let i = 0; i < g.length; i++) mean += g[i];
  mean /= g.length;
  for (let y = 1; y < PATCH - 1; y++) for (let x = 1; x < PATCH - 1; x++) {
    const i = y * PATCH + x, l = g[i - 1] + g[i + 1] + g[i - PATCH] + g[i + PATCH] - 4 * g[i];
    s += l; s2 += l * l; c++;
  }
  const v = s2 / c - (s / c) ** 2;
  return v / Math.max(0.25, (mean / 160) ** 2);   // roughly independent of exposure
}

/* ---------- tracking state ---------- */
let lastReason = null, smooth = null, prev = null, stableFrames = 0, peak = 0, armed = true, lostFrames = 0, capturedQuad = null, busy = false, lastT = 0, stableSince = 0;
function resetTrack() { lastReason = null; smooth = prev = null; stableFrames = 0; peak = 0; lostFrames = 0; stableSince = 0; }

function sharpNeed() { return 8 * 1.45 ** (opt.sharp - 1); }   // slider 1..10 → about 8..230

let gen = 0;
function loop(g = ++gen) {
  if (!running || g !== gen) return;
  requestAnimationFrame(() => loop(g));
  const now = performance.now();
  if (now - lastT < 66 || busy || !video.videoWidth) return;   // ~15 analyses per second
  lastT = now;
  analyse(now);
}

function analyse(now) {
  const F = frameRect(), ah = Math.round(AW * F.fh / F.fw);
  if (acv.width !== AW || acv.height !== ah) { acv.width = AW; acv.height = ah; }
  actx.drawImage(video, F.fx, F.fy, F.fw, F.fh, 0, 0, AW, ah);
  const px = actx.getImageData(0, 0, AW, ah).data;
  const r = findPaper(toGray(px, AW * ah), AW, ah, px);

  if (!r.quad) {
    lostFrames++;
    if (lostFrames > 4) { smooth = null; stableFrames = 0; peak = 0; lastReason = null; }
    if (!armed && lostFrames > 6) { armed = true; capturedQuad = null; lastPartialId = null; }
    drawOverlay(null);
    setMeter(0);
    if (!armed) return setStatus('Saved ✓  Show the next page', 'ok');
    return setStatus({ close: 'Move back a little', small: 'Move closer to the paper' }[r.reason] || 'Looking for a sheet of paper…');
  }
  lostFrames = 0;
  const q = r.quad;
  // movement since last frame, as a share of the frame width
  const move = prev ? Math.max(...q.map((p, i) => Math.hypot(p[0] - prev[i][0], p[1] - prev[i][1]))) / AW : 1;
  prev = q;
  smooth = smooth ? smooth.map((p, i) => [p[0] * 0.5 + q[i][0] * 0.5, p[1] * 0.5 + q[i][1] * 0.5]) : q.map(p => p.slice());
  const partial = r.reason === 'partial';

  if (!armed) {
    // wait until a different page (or the same page moved a lot) is shown
    const d = capturedQuad ? Math.max(...q.map((p, i) => Math.hypot(p[0] - capturedQuad[i][0], p[1] - capturedQuad[i][1]))) / AW : 1;
    // after a "what's visible" photo, a clean view of the whole page replaces it
    if (d > 0.18) lastPartialId = null;   // a different page: keep the earlier photo
    if (d > 0.18 || (lastPartialId && !partial)) { armed = true; capturedQuad = null; resetTrack(); }
    else { drawOverlay(smooth, 'done'); setMeter(1); return setStatus('Saved ✓  Show the next page', 'ok'); }
  }

  // switching between "whole page" and "part of page" restarts the hold, so a hand moving away is waited for
  const still = move < 0.012 && lastReason === r.reason;
  lastReason = r.reason;
  stableFrames = still ? stableFrames + 1 : 0;
  if (stableFrames === 1) stableSince = now;
  const sc = F.fw / AW, cx = F.fx + (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4 * sc, cy = F.fy + (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4 * sc;
  const sh = stableFrames ? sharpness(cx, cy) : 0;
  if (stableFrames <= 1) peak = 0;
  peak = Math.max(peak, sh);
  const need = sharpNeed(), hold = partial ? Math.round(opt.hold * 2) + 8 : opt.hold;   // give time to show the whole page first
  const sharpOK = sh >= need && sh >= peak * 0.85;
  // after 3 s held still, accept the sharpest the camera manages, if near the target
  const lateOK = now - stableSince > 3000 && sh >= need * 0.6 && sh >= peak * 0.9;
  const prog = Math.min(1, stableFrames / hold) * 0.6 + Math.min(1, sh / need) * 0.4;
  setMeter(prog);
  const mode = partial ? 'part' : 'seen';
  const hint = partial ? (r.why === 'edge' ? 'Page cut off: taking what\'s visible' : 'Page covered: taking what\'s visible') : 'Hold still…';
  if (stableFrames < hold) { drawOverlay(smooth, mode); return setStatus(hint, partial ? 'warn' : ''); }
  if (!(sharpOK || lateOK)) { drawOverlay(smooth, mode); return setStatus('Focusing…', 'warn'); }
  drawOverlay(smooth, 'go');
  if (opt.auto) capture(q.map(p => [p[0] * sc, p[1] * sc]), partial);
  else setStatus('Ready: tap the button', 'ok');
}

/* map analysis coords → screen coords (video uses object-fit: cover, scaled by the digital zoom) */
function drawOverlay(q, mode) {
  const W = overlay.clientWidth, H = overlay.clientHeight, dpr = devicePixelRatio || 1;
  if (overlay.width !== W * dpr || overlay.height !== H * dpr) { overlay.width = W * dpr; overlay.height = H * dpr; }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  if (!q) return;
  const F = frameRect(), s = Math.min(W / F.vw, H / F.vh) * dz, ox = (W - F.vw * s) / 2, oy = (H - F.vh * s) / 2, k = F.fw / AW;
  const pts = q.map(p => [ox + (F.fx + p[0] * k) * s, oy + (F.fy + p[1] * k) * s]);
  const col = { go: '#2ee06a', done: '#2ee06a', part: '#ff9f1a' }[mode] || '#ffd400';
  octx.beginPath(); pts.forEach((p, i) => i ? octx.lineTo(...p) : octx.moveTo(...p)); octx.closePath();
  octx.fillStyle = col + '33'; octx.fill();
  octx.lineWidth = 4; octx.lineJoin = 'round'; octx.strokeStyle = col;
  octx.setLineDash(mode === 'part' ? [12, 8] : []); octx.stroke(); octx.setLineDash([]);
  for (const p of pts) { octx.beginPath(); octx.arc(p[0], p[1], 7, 0, 7); octx.fillStyle = col; octx.fill(); }
}

/* ---------- capture ---------- */
let lastPartialId = null;               // last photo that was only part of a page
async function capture(roughQuad, partial = false) {
  if (busy) return;
  busy = true;
  const F = frameRect(), vw = Math.round(F.fw), vh = Math.round(F.fh);
  const full = document.createElement('canvas'); full.width = vw; full.height = vh;
  const fctx = full.getContext('2d', { willReadFrequently: true });
  fctx.drawImage(video, F.fx, F.fy, F.fw, F.fh, 0, 0, vw, vh);
  click(); flash();
  setStatus('Saving…', 'ok');
  try {
    let quad = roughQuad;
    if (opt.flatten) {
      // re-detect the corners on a sharper, larger copy of the frame
      const RW = 640, rh = Math.round(RW * vh / vw), rc = document.createElement('canvas');
      rc.width = RW; rc.height = rh;
      const rctx = rc.getContext('2d', { willReadFrequently: true }); rctx.drawImage(full, 0, 0, RW, rh);
      const px = rctx.getImageData(0, 0, RW, rh).data;
      const r = findPaper(toGray(px, RW * rh), RW, rh, px);
      // use the sharper outline only if it agrees with what the live view saw
      if (r.quad) {
        const q2 = r.quad.map(p => [p[0] * vw / RW, p[1] * vw / RW]);
        const ratio = quad ? polyArea(q2) / polyArea(quad) : 1;
        if (ratio > 0.9 && ratio < 1.15) quad = q2;
      }
    }
    let out = full;
    if (opt.flatten && quad) out = warp(fctx, vw, vh, quad);
    if (opt.bw) out = toDocument(out);
    const blob = await new Promise(r => out.toBlob(r, 'image/jpeg', 0.92));
    const thumb = await makeThumb(out);
    const rec = { t: Date.now(), blob, thumb, w: out.width, h: out.height, saved: false };
    const id = await addShot(rec);
    // the whole page after a partial photo of it: drop the partial one if it wasn't saved yet
    if (lastPartialId && !partial) {
      const old = shots.find(x => x.id === lastPartialId);
      if (old && old.saved === false) await delShot(lastPartialId);
    }
    lastPartialId = partial ? id : null;
    if (opt.original && out !== full) {
      const ob = await new Promise(r => full.toBlob(r, 'image/jpeg', 0.9));
      await addShot({ t: Date.now(), blob: ob, thumb: await makeThumb(full), w: vw, h: vh, original: true, saved: false });
    }
    await refreshBar();
    armed = false; capturedQuad = prev ? prev.map(p => p.slice()) : null;
  } catch (e) {
    toast('Could not save the photo: ' + (e.message || e));
  } finally {
    busy = false; resetTrack();
  }
}

/* perspective-correct the page into a flat rectangle */
function warp(ctx, vw, vh, q) {
  const inset = -0.008;                 // grow the outline a little, so no edge of the page is lost
  const c = q.map(p => p.slice()), cx = c.reduce((s, p) => s + p[0], 0) / 4, cy = c.reduce((s, p) => s + p[1], 0) / 4;
  c.forEach(p => { p[0] += (cx - p[0]) * inset * 2; p[1] += (cy - p[1]) * inset * 2; });
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let W = (d(c[0], c[1]) + d(c[3], c[2])) / 2, H = (d(c[0], c[3]) + d(c[1], c[2])) / 2;
  const cap = 3200, s = Math.min(1, cap / Math.max(W, H)); W = Math.round(W * s); H = Math.round(H * s);
  const Hm = homography([[0, 0], [W, 0], [W, H], [0, H]], c);
  const src = ctx.getImageData(0, 0, vw, vh).data;
  const oc = document.createElement('canvas'); oc.width = W; oc.height = H;
  const octx2 = oc.getContext('2d'), img = octx2.createImageData(W, H), o = img.data;
  const [a, b, cc, dd, e, f, g, h] = Hm;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const z = g * x + h * y + 1, sx = (a * x + b * y + cc) / z, sy = (dd * x + e * y + f) / z;
      const x0 = sx | 0, y0 = sy | 0, k = (y * W + x) * 4;
      if (x0 < 0 || y0 < 0 || x0 >= vw - 1 || y0 >= vh - 1) { o[k] = o[k + 1] = o[k + 2] = 255; o[k + 3] = 255; continue; }
      const fx = sx - x0, fy = sy - y0, i = (y0 * vw + x0) * 4, j = i + vw * 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      o[k] = src[i] * w00 + src[i + 4] * w10 + src[j] * w01 + src[j + 4] * w11;
      o[k + 1] = src[i + 1] * w00 + src[i + 5] * w10 + src[j + 1] * w01 + src[j + 5] * w11;
      o[k + 2] = src[i + 2] * w00 + src[i + 6] * w10 + src[j + 2] * w01 + src[j + 6] * w11;
      o[k + 3] = 255;
    }
  }
  octx2.putImageData(img, 0, 0);
  return oc;
}
/* solve the 8 unknowns of a homography mapping 4 points `from` → `to` */
function homography(from, to) {
  const A = [], B = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); B.push(v);
  }
  // Gaussian elimination
  for (let i = 0; i < 8; i++) {
    let p = i; for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [B[i], B[p]] = [B[p], B[i]];
    for (let r = 0; r < 8; r++) if (r !== i) {
      const fct = A[r][i] / A[i][i];
      for (let cI = i; cI < 8; cI++) A[r][cI] -= fct * A[i][cI];
      B[r] -= fct * B[i];
    }
  }
  return B.map((v, i) => v / A[i][i]);
}
/* clean black-and-white document look: divide by a blurred background, then stretch */
function toDocument(cv) {
  const W = cv.width, H = cv.height, ctx = cv.getContext('2d', { willReadFrequently: true });
  const sw = Math.max(8, Math.round(W / 24)), sh = Math.max(8, Math.round(H / 24));
  const bg = document.createElement('canvas'); bg.width = sw; bg.height = sh;
  const bctx = bg.getContext('2d', { willReadFrequently: true });
  bctx.filter = 'blur(2px)'; bctx.drawImage(cv, 0, 0, sw, sh);
  const big = document.createElement('canvas'); big.width = W; big.height = H;
  const gctx = big.getContext('2d', { willReadFrequently: true });
  gctx.imageSmoothingQuality = 'high'; gctx.drawImage(bg, 0, 0, W, H);
  const bd = gctx.getImageData(0, 0, W, H).data, im = ctx.getImageData(0, 0, W, H), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    const l = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11, b = bd[i] * 0.3 + bd[i + 1] * 0.59 + bd[i + 2] * 0.11 || 1;
    let v = Math.min(1, l / b); v = Math.max(0, Math.min(255, (v - 0.55) / 0.35 * 255));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(im, 0, 0);
  return cv;
}
async function makeThumb(cv) {
  const s = 240 / Math.max(cv.width, cv.height), t = document.createElement('canvas');
  t.width = Math.round(cv.width * s); t.height = Math.round(cv.height * s);
  t.getContext('2d').drawImage(cv, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', 0.7);
}

/* ---------- gallery ---------- */
let shots = [], current = null;
async function refreshBar() {
  try { shots = (await allShots()).sort((a, b) => b.id - a.id); } catch { shots = []; }
  $('count').textContent = shots.length;
  $('count').hidden = !shots.length;
  if (shots[0]) $('lastThumb').src = shots[0].thumb; else $('lastThumb').removeAttribute('src');
  const un = unsaved().length;
  $('saveBtn').hidden = !un;
  $('saveBtn').textContent = un === 1 ? 'Save 1 photo to Photos' : `Save ${un} photos to Photos`;
}
const unsaved = () => shots.filter(s => s.saved === false);
/* iPhone web apps cannot write to Photos on their own: the share sheet's "Save Image" does it in one tap */
async function saveToPhotos(list) {
  if (!list.length) return toast('Nothing new to save');
  if (await share(list.map(fileOf))) {
    list.forEach(r => r.saved = true);
    try { await putShots(list); } catch {}
    await refreshBar();
  }
}
function renderGrid() {
  const g = $('grid'); g.textContent = '';
  if (!shots.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = 'No photos yet.'; g.append(p); return; }
  for (const s of shots) {
    const b = document.createElement('button'), im = document.createElement('img');
    im.src = s.thumb; im.alt = 'Photo from ' + new Date(s.t).toLocaleString();
    b.append(im); b.onclick = () => openViewer(s); g.append(b);
  }
}
let viewURL;
function openViewer(s) {
  current = s;
  if (viewURL) URL.revokeObjectURL(viewURL);
  viewURL = URL.createObjectURL(s.blob);
  $('viewImg').src = viewURL;
  $('viewer').hidden = false;
}
const fileOf = s => new File([s.blob], 'page-' + new Date(s.t).toISOString().replace(/[:.]/g, '-') + '.jpg', { type: 'image/jpeg' });
async function share(files) {
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return true; } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed: ' + e.message); return false; }
  }
  // fallback (computers): download the files
  for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); }
  return true;
}
function showPanel(id) {
  running = false;                      // pause; keep the camera open so iPhone doesn't ask again
  for (const p of ['gallery', 'viewer', 'settings']) $(p).hidden = p !== id && !(id === 'viewer' && p === 'gallery');
}
function backToCamera() {
  for (const p of ['gallery', 'viewer', 'settings']) $(p).hidden = true;
  if (stream?.getVideoTracks()[0]?.readyState === 'live') { running = true; resetTrack(); loop(); }
  else startCamera();
}

/* ---------- wire up ---------- */
$('startBtn').onclick = () => { click(); startCamera(); };
$('shutter').onclick = () => {
  if (!stream) return;
  const sc = frameRect().fw / AW;
  capture(smooth ? smooth.map(p => [p[0] * sc, p[1] * sc]) : null);
};
function paintAuto() { $('autoBtn').classList.toggle('on', opt.auto); $('autoBtn').setAttribute('aria-pressed', opt.auto); $('autoBtn').textContent = opt.auto ? 'Auto' : 'Manual'; }
$('autoBtn').onclick = () => { opt.auto = !opt.auto; saveOpt(); paintAuto(); toast(opt.auto ? 'Takes the photo by itself' : 'Tap the round button to take photos'); };
$('galleryBtn').onclick = async () => { await refreshBar(); renderGrid(); showPanel('gallery'); };
$('closeGallery').onclick = backToCamera;
$('closeViewer').onclick = () => { $('viewer').hidden = true; };
$('shareOne').onclick = () => current && saveToPhotos([current]);
$('saveBtn').onclick = () => saveToPhotos(unsaved());
$('deleteOne').onclick = async () => {
  if (!current) return;
  if ($('deleteOne').dataset.confirm !== '1') { $('deleteOne').dataset.confirm = '1'; $('deleteOne').textContent = 'Tap to confirm'; setTimeout(() => { $('deleteOne').dataset.confirm = ''; $('deleteOne').textContent = 'Delete'; }, 2500); return; }
  $('deleteOne').dataset.confirm = ''; $('deleteOne').textContent = 'Delete';
  await delShot(current.id); await refreshBar(); renderGrid(); $('viewer').hidden = true;
};
$('shareAll').onclick = () => shots.length ? saveToPhotos(shots.slice()) : toast('No photos yet');
$('clearAll').onclick = async () => {
  const b = $('clearAll');
  if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Tap again to delete all'; setTimeout(() => { b.dataset.confirm = ''; b.textContent = 'Delete all'; }, 2500); return; }
  b.dataset.confirm = ''; b.textContent = 'Delete all';
  await clearShots(); await refreshBar(); renderGrid();
};
$('settingsBtn').onclick = () => { $('settings').hidden = false; };
$('closeSettings').onclick = () => { $('settings').hidden = true; };

const bind = (id, key, isNum) => {
  const el = $(id);
  if (el.type === 'checkbox') el.checked = !!opt[key]; else el.value = opt[key];
  el.oninput = () => { opt[key] = el.type === 'checkbox' ? el.checked : (isNum ? +el.value : el.value); saveOpt(); paintLabels(); };
};
function paintLabels() {
  $('sharpVal').textContent = opt.sharp <= 3 ? 'relaxed' : opt.sharp <= 7 ? 'normal' : 'very sharp';
  $('holdVal').textContent = (opt.hold / 15).toFixed(1) + ' s';
}
bind('optFlatten', 'flatten'); bind('optOriginal', 'original'); bind('optSound', 'sound'); bind('optBW', 'bw');
bind('optSharp', 'sharp', true); bind('optHold', 'hold', true);
paintLabels(); paintAuto(); refreshBar();
// camera was allowed before: open it straight away instead of showing the start button
if (opt.granted) { $('start').hidden = true; startCamera(); }
addEventListener('touchstart', () => { try { audio ||= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {} }, { once: true, passive: true });

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// expose for testing
window.__ps = { findPaper, toGray, homography, sharpness, minAreaRect };
}
