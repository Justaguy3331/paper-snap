/* Paper Snap: finds a sheet of paper in the camera view and takes the photo
   by itself once the page is held still and the picture is sharp. */
'use strict';
{
const $ = id => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d');

/* ---------- settings ---------- */
const DEF = { flatten: true, original: false, sound: true, sharp: 5, hold: 8, bw: false, auto: true };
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

/* ---------- camera ---------- */
let stream = null, running = false;
async function startCamera() {
  $('startErr').textContent = '';
  if (!navigator.mediaDevices?.getUserMedia) {
    $('startErr').textContent = 'This browser cannot open the camera. Open this page in Safari over https.';
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
    });
  } catch (e) {
    $('startErr').textContent = e.name === 'NotAllowedError'
      ? 'Camera access was blocked. In Settings → Safari → Camera, choose Allow, then try again.'
      : 'Could not open the camera (' + e.name + ').';
    return;
  }
  // ask for continuous focus where supported
  try {
    const tr = stream.getVideoTracks()[0], caps = tr.getCapabilities?.() || {};
    if (caps.focusMode?.includes('continuous')) await tr.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch {}
  video.srcObject = stream;
  await video.play().catch(() => {});
  $('start').hidden = true;
  running = true;
  resetTrack();
  loop();
}
function stopCamera() {
  running = false;
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
}
document.addEventListener('visibilitychange', () => {
  // only work while the camera screen is actually open
  if (document.hidden) { if (stream) { stopCamera(); wasRunning = true; } }
  else if (wasRunning && $('gallery').hidden && $('viewer').hidden && $('settings').hidden) { wasRunning = false; startCamera(); }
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
  const o = new Uint8Array(g.length);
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

/* Find the paper in a grayscale image. Returns {quad, area, reason}. */
function findPaper(gray, w, h) {
  const g = boxBlur(gray, w, h), th = otsu(g), n = w * h;
  // the paper must be clearly brighter than the background
  let sHi = 0, cHi = 0, sLo = 0, cLo = 0;
  for (let i = 0; i < n; i++) { if (g[i] > th) { sHi += g[i]; cHi++; } else { sLo += g[i]; cLo++; } }
  if (!cHi || !cLo) return { reason: 'none' };
  const mHi = sHi / cHi, mLo = sLo / cLo;
  if (mHi - mLo < 28 || mHi < 90) return { reason: 'contrast' };
  // close small dark gaps (text) inside the paper: dilate then erode the bright mask
  let m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = g[i] > th ? 1 : 0;
  m = morph(morph(m, w, h, 1), w, h, 0);
  // largest bright connected region
  const lab = new Int32Array(n), stack = new Int32Array(n);
  let best = 0, bestLab = 0, cur = 0, touchBest = 0;
  for (let i = 0; i < n; i++) {
    if (!m[i] || lab[i]) continue;
    cur++; let sp = 0, cnt = 0, touch = 0; stack[sp++] = i; lab[i] = cur;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0; cnt++;
      if (x === 0) touch |= 1; if (x === w - 1) touch |= 2; if (y === 0) touch |= 4; if (y === h - 1) touch |= 8;
      if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && m[p - w] && !lab[p - w]) { lab[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && m[p + w] && !lab[p + w]) { lab[p + w] = cur; stack[sp++] = p + w; }
    }
    if (cnt > best) { best = cnt; bestLab = cur; touchBest = touch; }
  }
  if (best < n * 0.08) return { reason: 'small' };
  const sides = [1, 2, 4, 8].filter(b => touchBest & b).length;
  if (sides >= 3 && best > n * 0.8) return { reason: 'close' };
  // boundary pixels of that region
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; if (lab[p] !== bestLab) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[p - 1] !== bestLab || lab[p + 1] !== bestLab || lab[p - w] !== bestLab || lab[p + w] !== bestLab) pts.push([x + 0.5, y + 0.5]);
  }
  const hl = hull(pts); if (hl.length < 4) return { reason: 'none' };
  const quad = quadFromHull(hl); if (!quad) return { reason: 'none' };
  const qa = polyArea(quad), ha = polyArea(hl);
  if (qa < n * 0.1) return { reason: 'small' };
  if (ha / qa > 1.12 || best / qa < 0.75) return { reason: 'shape' };   // not a four-cornered sheet
  if (minAngle(quad) < 45) return { reason: 'angle' };
  if (sides >= 2) return { quad, area: qa / n, reason: 'edge' };        // sheet runs off the frame
  return { quad, area: qa / n, reason: 'ok' };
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
let smooth = null, prev = null, stableFrames = 0, peak = 0, armed = true, lostFrames = 0, capturedQuad = null, busy = false, lastT = 0, stableSince = 0;
function resetTrack() { smooth = prev = null; stableFrames = 0; peak = 0; lostFrames = 0; stableSince = 0; }

function sharpNeed() { return 8 * 1.45 ** (opt.sharp - 1); }   // slider 1..10 → about 8..230

function loop() {
  if (!running) return;
  requestAnimationFrame(loop);
  const now = performance.now();
  if (now - lastT < 66 || busy || !video.videoWidth) return;   // ~15 analyses per second
  lastT = now;
  analyse(now);
}

function analyse(now) {
  const vw = video.videoWidth, vh = video.videoHeight, ah = Math.round(AW * vh / vw);
  if (acv.width !== AW || acv.height !== ah) { acv.width = AW; acv.height = ah; }
  actx.drawImage(video, 0, 0, AW, ah);
  const gray = toGray(actx.getImageData(0, 0, AW, ah).data, AW * ah);
  const r = findPaper(gray, AW, ah);

  if (!r.quad) {
    lostFrames++;
    if (lostFrames > 4) { smooth = null; stableFrames = 0; peak = 0; }
    if (!armed && lostFrames > 6) { armed = true; capturedQuad = null; }
    drawOverlay(null);
    setMeter(0);
    if (!armed) return setStatus('Saved ✓  Show the next page', 'ok');
    return setStatus({ close: 'Move back a little', small: 'Move closer to the paper', shape: 'Looking for a sheet of paper…', angle: 'Hold the phone more straight above it' }[r.reason] || 'Looking for a sheet of paper…');
  }
  lostFrames = 0;
  const q = r.quad;
  // movement since last frame, as a share of the frame width
  const move = prev ? Math.max(...q.map((p, i) => Math.hypot(p[0] - prev[i][0], p[1] - prev[i][1]))) / AW : 1;
  prev = q;
  smooth = smooth ? smooth.map((p, i) => [p[0] * 0.5 + q[i][0] * 0.5, p[1] * 0.5 + q[i][1] * 0.5]) : q.map(p => p.slice());

  if (!armed) {
    // wait until a different page (or the same page moved a lot) is shown
    const d = capturedQuad ? Math.max(...q.map((p, i) => Math.hypot(p[0] - capturedQuad[i][0], p[1] - capturedQuad[i][1]))) / AW : 1;
    if (d > 0.18) { armed = true; capturedQuad = null; resetTrack(); }
    else { drawOverlay(smooth, 'done'); setMeter(1); return setStatus('Saved ✓  Show the next page', 'ok'); }
  }

  if (r.reason === 'edge') { drawOverlay(smooth, 'warn'); setMeter(0); stableFrames = 0; return setStatus('Fit the whole page in view', 'warn'); }

  const still = move < 0.012;
  stableFrames = still ? stableFrames + 1 : 0;
  if (stableFrames === 1) stableSince = now;
  const sc = vw / AW, cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4 * sc, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4 * sc;
  const sh = stableFrames ? sharpness(cx, cy) : 0;
  if (stableFrames <= 1) peak = 0;
  peak = Math.max(peak, sh);
  const need = sharpNeed(), hold = opt.hold;
  const sharpOK = sh >= need && sh >= peak * 0.85;
  // after 3 s held still, accept the sharpest the camera manages, if near the target
  const lateOK = now - stableSince > 3000 && sh >= need * 0.6 && sh >= peak * 0.9;
  const prog = Math.min(1, stableFrames / hold) * 0.6 + Math.min(1, sh / need) * 0.4;
  setMeter(prog);
  if (!still) { drawOverlay(smooth, 'seen'); return setStatus('Hold still…'); }
  if (stableFrames < hold) { drawOverlay(smooth, 'seen'); return setStatus('Hold still…'); }
  if (!(sharpOK || lateOK)) { drawOverlay(smooth, 'seen'); return setStatus('Focusing…', 'warn'); }
  drawOverlay(smooth, 'go');
  if (opt.auto) capture(q.map(p => [p[0] * sc, p[1] * sc]));
  else setStatus('Ready: tap the button', 'ok');
}

/* map analysis coords → screen coords (video uses object-fit: cover) */
function drawOverlay(q, mode) {
  const W = overlay.clientWidth, H = overlay.clientHeight, dpr = devicePixelRatio || 1;
  if (overlay.width !== W * dpr || overlay.height !== H * dpr) { overlay.width = W * dpr; overlay.height = H * dpr; }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  if (!q) return;
  const vw = video.videoWidth, vh = video.videoHeight, s = Math.max(W / vw, H / vh), ox = (W - vw * s) / 2, oy = (H - vh * s) / 2, k = vw / AW;
  const pts = q.map(p => [ox + p[0] * k * s, oy + p[1] * k * s]);
  const col = { go: '#2ee06a', done: '#2ee06a', warn: '#ffd400', seen: '#ffd400' }[mode] || '#ffd400';
  octx.beginPath(); pts.forEach((p, i) => i ? octx.lineTo(...p) : octx.moveTo(...p)); octx.closePath();
  octx.fillStyle = col + '33'; octx.fill();
  octx.lineWidth = 4; octx.lineJoin = 'round'; octx.strokeStyle = col; octx.stroke();
  for (const p of pts) { octx.beginPath(); octx.arc(p[0], p[1], 7, 0, 7); octx.fillStyle = col; octx.fill(); }
}

/* ---------- capture ---------- */
async function capture(roughQuad) {
  if (busy) return;
  busy = true;
  const vw = video.videoWidth, vh = video.videoHeight;
  const full = document.createElement('canvas'); full.width = vw; full.height = vh;
  const fctx = full.getContext('2d', { willReadFrequently: true });
  fctx.drawImage(video, 0, 0, vw, vh);
  click(); flash();
  setStatus('Saving…', 'ok');
  try {
    let quad = roughQuad;
    if (opt.flatten) {
      // re-detect the corners on a sharper, larger copy of the frame
      const RW = 640, rh = Math.round(RW * vh / vw), rc = document.createElement('canvas');
      rc.width = RW; rc.height = rh;
      const rctx = rc.getContext('2d', { willReadFrequently: true }); rctx.drawImage(full, 0, 0, RW, rh);
      const r = findPaper(toGray(rctx.getImageData(0, 0, RW, rh).data, RW * rh), RW, rh);
      if (r.quad && r.reason === 'ok') quad = r.quad.map(p => [p[0] * vw / RW, p[1] * vw / RW]);
    }
    let out = full;
    if (opt.flatten && quad) out = warp(fctx, vw, vh, quad);
    if (opt.bw) out = toDocument(out);
    const blob = await new Promise(r => out.toBlob(r, 'image/jpeg', 0.92));
    const thumb = await makeThumb(out);
    const rec = { t: Date.now(), blob, thumb, w: out.width, h: out.height };
    await addShot(rec);
    if (opt.original && out !== full) {
      const ob = await new Promise(r => full.toBlob(r, 'image/jpeg', 0.9));
      await addShot({ t: Date.now(), blob: ob, thumb: await makeThumb(full), w: vw, h: vh, original: true });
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
  const inset = 0.004;                  // trim a hair of background at the edges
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
    try { await navigator.share({ files }); } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed'); }
  } else {
    // fallback: open the image so it can be long-pressed and saved
    for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); }
  }
}
function showPanel(id) {
  stopCamera();
  for (const p of ['gallery', 'viewer', 'settings']) $(p).hidden = p !== id && !(id === 'viewer' && p === 'gallery');
}
function backToCamera() {
  for (const p of ['gallery', 'viewer', 'settings']) $(p).hidden = true;
  startCamera();
}

/* ---------- wire up ---------- */
$('startBtn').onclick = () => { click(); startCamera(); };
$('shutter').onclick = () => {
  if (!stream) return;
  const sc = video.videoWidth / AW;
  capture(smooth ? smooth.map(p => [p[0] * sc, p[1] * sc]) : null);
};
function paintAuto() { $('autoBtn').classList.toggle('on', opt.auto); $('autoBtn').setAttribute('aria-pressed', opt.auto); $('autoBtn').textContent = opt.auto ? 'Auto' : 'Manual'; }
$('autoBtn').onclick = () => { opt.auto = !opt.auto; saveOpt(); paintAuto(); toast(opt.auto ? 'Takes the photo by itself' : 'Tap the round button to take photos'); };
$('galleryBtn').onclick = async () => { await refreshBar(); renderGrid(); showPanel('gallery'); };
$('closeGallery').onclick = backToCamera;
$('closeViewer').onclick = () => { $('viewer').hidden = true; };
$('shareOne').onclick = () => current && share([fileOf(current)]);
$('deleteOne').onclick = async () => {
  if (!current) return;
  if ($('deleteOne').dataset.confirm !== '1') { $('deleteOne').dataset.confirm = '1'; $('deleteOne').textContent = 'Tap to confirm'; setTimeout(() => { $('deleteOne').dataset.confirm = ''; $('deleteOne').textContent = 'Delete'; }, 2500); return; }
  $('deleteOne').dataset.confirm = ''; $('deleteOne').textContent = 'Delete';
  await delShot(current.id); await refreshBar(); renderGrid(); $('viewer').hidden = true;
};
$('shareAll').onclick = () => shots.length ? share(shots.map(fileOf)) : toast('No photos yet');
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

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// expose for testing
window.__ps = { findPaper, toGray, homography, sharpness };
}
