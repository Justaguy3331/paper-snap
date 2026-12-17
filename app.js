/* Paper Snap: finds a sheet of paper in the camera view and takes the photo
   by itself once the page is held still and the picture is sharp. */
'use strict';
{
const $ = id => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d');

/* ---------- settings ---------- */
const APP_VERSION = 12;
const DEF = { flatten: true, original: false, sound: true, sharp: 5, hold: 2, cool: 3, bw: false, auto: true, locked: false, zoom: null, mode: 'page', v: APP_VERSION };
let opt = { ...DEF };
try { opt = { ...DEF, ...JSON.parse(localStorage.getItem('ps-opt') || '{}') }; } catch {}
// version 5 made capture faster: shorten a hold time saved by an older version
if ((opt.v || 0) < 5) { opt.hold = Math.min(opt.hold, 4); opt.v = 5; }
// version 11 is less strict about holding still
if ((opt.v || 0) < 11) { opt.hold = Math.min(opt.hold, 2); opt.v = 11; }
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

/* ---------- lock: keeps the zoom and the mode as they are ---------- */
let lockToastAt = 0;
function lockedNote() {
  if (!opt.locked) return false;
  const now = Date.now();
  if (now - lockToastAt > 1500) { lockToastAt = now; toast('Locked: tap the lock at the top right to change zoom or mode', 1800); }
  const b = $('lockBtn'); b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge');
  return true;
}
function paintLock() {
  const b = $('lockBtn');
  b.classList.toggle('on', opt.locked);
  b.setAttribute('aria-pressed', opt.locked);
  b.setAttribute('aria-label', opt.locked ? 'Unlock zoom and mode' : 'Lock zoom and mode');
  $('lockShackle').setAttribute('d', opt.locked ? 'M8 11V7a4 4 0 0 1 8 0v4' : 'M8 11V7a4 4 0 0 1 7.75-1.4');
  $('above').classList.toggle('locked', opt.locked);
}
$('lockBtn').onclick = () => {
  opt.locked = !opt.locked; saveOpt(); paintLock();
  toast(opt.locked ? 'Zoom and mode locked' : 'Zoom and mode unlocked', 1400);
};

/* ---------- camera and zoom ---------- */
let stream = null, running = false, starting = false;
let cams = null;                         // {uw, wide}: device ids of the ultra-wide (0.5×) and main (1×) cameras
let dz = 1;                              // digital zoom used when the camera has no zoom control
const isFront = l => /front|vorder|facetime|avant|frontal|anteriore/i.test(l);
const isVirtual = l => /dual|triple|tripl/i.test(l);
// older versions saved a lens name instead of a zoom number
if (opt.zoom == null) opt.zoom = { '0.5': 0.5, '0.6': 0.6, '1×': 1, '2': 2 }[opt.lens] || 1;
const MAXZ = 6;

async function findCams() {
  let list = [];
  try { list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.label); } catch {}
  const back = list.filter(d => !isFront(d.label));
  // iPhone 16 lists "Back Camera", "Back Ultra Wide Camera" and "Back Dual Wide Camera" (names are translated)
  const uw = back.find(d => /ultra/i.test(d.label) && !isVirtual(d.label)) || back.find(d => isVirtual(d.label));
  const wide = back.find(d => !/ultra|tele/i.test(d.label) && !isVirtual(d.label));
  cams = { uw: uw?.deviceId || null, wide: wide?.deviceId || null };
}
const minZoom = () => cams?.uw ? 0.5 : 1;
const devFor = z => cams ? (z < 1 && cams.uw ? cams.uw : cams.wide) : (opt.lensDev || null);
const curDev = () => stream?.getVideoTracks()[0]?.getSettings().deviceId || null;
const onUltraWide = () => !!cams?.uw && curDev() === cams.uw;

/* zoom presets like the iPhone camera; the active one shows the exact zoom */
const fmtZ = z => z < 1 ? (Math.round(z * 10) / 10).toString() : (Math.round(z * 10) / 10) + '×';
function renderZoom() {
  const box = $('lenses'); box.textContent = '';
  const presets = (cams?.uw ? [0.5] : []).concat([1, 2]);
  const z = opt.zoom, active = presets.filter(p => p <= z + 0.001).pop() ?? presets[0];
  for (const p of presets) {
    const b = document.createElement('button');
    b.textContent = p === active ? fmtZ(z) : (p < 1 ? '0.5' : p + '');
    b.className = p === active ? 'on' : '';
    b.setAttribute('aria-label', 'Zoom ' + p + 'x');
    b.onclick = () => { if (!lockedNote()) setZoom(p, true); };
    box.append(b);
  }
}

/* set the zoom; while pinching (final=false) the camera is never switched, only on release */
let zoomBusy = false, zoomWant = null;
async function setZoom(z, final) {
  z = Math.max(minZoom(), Math.min(MAXZ, z));
  opt.zoom = z; renderZoom();
  const want = devFor(z);
  if (final) saveOpt();
  if (want && want !== curDev()) {
    if (!final) { applyZoomSoon(); return; }        // keep the current camera until the fingers let go
    opt.lensDev = want; saveOpt();
    stopCamera(); await startCamera();
    return;
  }
  applyZoomSoon();
}
function applyZoomSoon() {
  zoomWant = opt.zoom;
  if (zoomBusy) return;
  zoomBusy = true;
  requestAnimationFrame(async () => {
    const tr = stream?.getVideoTracks()[0];
    const z = zoomWant;
    if (tr && tr.readyState === 'live') { await applyZoom(tr, z); resetTrack(); }
    zoomBusy = false;
    if (zoomWant !== z) applyZoomSoon();
  });
}
async function applyZoom(tr, z) {
  // on the ultra-wide camera its own 1.0 is 0.5×; the main camera can't go below 1×
  const rel = Math.max(1, z / (onUltraWide() ? 0.5 : 1));
  dz = 1;
  const caps = tr.getCapabilities?.() || {};
  try {
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      // the camera's own zoom where it can; the rest by cropping the picture
      const target = Math.min(caps.zoom.max, caps.zoom.min * rel);
      await tr.applyConstraints({ advanced: [{ zoom: target }] });
      dz = rel * caps.zoom.min / target;
    } else dz = rel;
  } catch { dz = rel; }
  video.style.transform = dz > 1.001 ? `scale(${dz})` : '';
}

/* two-finger pinch on the camera picture */
{
  let pinch = null;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const cam = $('cam');
  cam.addEventListener('touchstart', e => {
    if (e.touches.length === 2) { e.preventDefault(); if (!lockedNote()) pinch = { d0: dist(e.touches), z0: opt.zoom }; }
  }, { passive: false });
  cam.addEventListener('touchmove', e => {
    if (!pinch || e.touches.length < 2) return;
    e.preventDefault();
    setZoom(pinch.z0 * dist(e.touches) / pinch.d0, false);
    toast(fmtZ(opt.zoom).replace(/×?$/, '×'), 700);
  }, { passive: false });
  const end = e => { if (pinch && e.touches.length < 2) { pinch = null; setZoom(opt.zoom, true); } };
  cam.addEventListener('touchend', end);
  cam.addEventListener('touchcancel', end);
  // stop Safari from zooming the whole page instead
  for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, e => e.preventDefault(), { passive: false });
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
  const dev = devFor(opt.zoom);
  const base = { width: { ideal: 3840 }, height: { ideal: 2160 } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: dev ? { ...base, deviceId: { exact: dev } } : { ...base, facingMode: { ideal: 'environment' } }
    });
  } catch (e) {
    if (dev && e.name !== 'NotAllowedError') { opt.lensDev = null; cams = null; opt.zoom = 1; saveOpt(); return openCamera(); }
    opt.granted = false; saveOpt();
    $('startErr').textContent = e.name === 'NotAllowedError'
      ? 'Camera access was blocked. In Settings → Safari → Camera, choose Allow, then try again.'
      : 'Could not open the camera (' + e.name + ').';
    $('start').hidden = false;
    return;
  }
  opt.granted = true;
  const tr = stream.getVideoTracks()[0];
  if (!cams) {
    await findCams();
    opt.zoom = Math.max(minZoom(), opt.zoom);
    const want = devFor(opt.zoom);
    if (want && want !== tr.getSettings().deviceId) { opt.lensDev = want; saveOpt(); stopCamera(); return openCamera(); }
  }
  opt.lensDev = tr.getSettings().deviceId || opt.lensDev; saveOpt();
  renderZoom();
  await applyZoom(tr, opt.zoom);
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

const { findPaper, toGray, polyArea } = PaperDetect;   // detect.js

/* Sharpness: variance of the Laplacian on a full-resolution patch where the writing is.
   Big letters (phone held close to the page) are judged at a smaller size, where they look like
   normal print: a slightly soft edge on a huge letter still reads perfectly, and the plain paper
   inside and between big letters would otherwise make even a crisp picture look blurry.
   lh: letter height in the 320 px wide analysis picture (0 = unknown). */
const pcv2 = document.createElement('canvas'), pctx2 = pcv2.getContext('2d', { willReadFrequently: true });
pcv2.width = pcv2.height = PATCH * 2;
function sharpness(cx, cy, lh = 0) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const f = Math.max(1, Math.min(lh / 7, Math.min(vw, vh) / PATCH)), R = Math.round(PATCH * f);
  const sx = Math.max(0, Math.min(vw - R, Math.round(cx - R / 2)));
  const sy = Math.max(0, Math.min(vh - R, Math.round(cy - R / 2)));
  let g;
  if (f < 1.1) {
    pctx.drawImage(video, sx, sy, PATCH, PATCH, 0, 0, PATCH, PATCH);
    g = toGray(pctx.getImageData(0, 0, PATCH, PATCH).data, PATCH * PATCH);
  } else {
    // shrink smoothly (to twice the size, then average 2×2), so camera noise is averaged away too
    const P2 = PATCH * 2;
    pctx2.imageSmoothingEnabled = true; pctx2.imageSmoothingQuality = 'high';
    pctx2.drawImage(video, sx, sy, R, R, 0, 0, P2, P2);
    const g2 = toGray(pctx2.getImageData(0, 0, P2, P2).data, P2 * P2);
    g = new Uint8Array(PATCH * PATCH);
    for (let y = 0; y < PATCH; y++) for (let x = 0; x < PATCH; x++) {
      const p = 2 * y * P2 + 2 * x;
      g[y * PATCH + x] = (g2[p] + g2[p + 1] + g2[p + P2] + g2[p + P2 + 1] + 2) >> 2;
    }
  }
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
/* a pause after each photo, so it never takes a burst of pictures */
let coolUntil = 0;
const coolLeft = now => Math.max(0, coolUntil - now);
function coolStatus(now) { setStatus('Saved ✓  Next photo in ' + Math.ceil(coolLeft(now) / 1000) + ' s', 'ok'); }

function sharpNeed() { return 8 * 1.45 ** (opt.sharp - 1); }   // slider 1..10 → about 8..230

const STEP = 40;                         // ms between looks at the camera picture
let gen = 0;
function loop(g = ++gen) {
  if (!running || g !== gen) return;
  requestAnimationFrame(() => loop(g));
  const now = performance.now();
  if (now - lastT < STEP || busy || !video.videoWidth) return;   // up to 25 analyses per second
  lastT = now;
  analyse(now);
}

function analyse(now) {
  if (opt.mode === 'letters') return analyseLetters(now);
  const F = frameRect(), ah = Math.round(AW * F.fh / F.fw);
  if (acv.width !== AW || acv.height !== ah) { acv.width = AW; acv.height = ah; }
  actx.drawImage(video, F.fx, F.fy, F.fw, F.fh, 0, 0, AW, ah);
  const px = actx.getImageData(0, 0, AW, ah).data;
  const r = findPaper(toGray(px, AW * ah), AW, ah, px);

  if (!r.quad) {
    lostFrames++;
    if (lostFrames > 3) { smooth = null; stableFrames = 0; peak = 0; }
    if (!armed && lostFrames > 6) { armed = true; capturedQuad = null; lastPartialId = null; }
    if (lostFrames < 3) return;                      // ignore a single missed frame
    drawOverlay(null);
    setMeter(0);
    if (!armed) return setStatus('Saved ✓  Show the next page', 'ok');
    return setStatus({ close: 'Move back a little', small: 'Move closer to the paper', notext: 'No text found on the paper' }[r.reason] || 'No paper detected');
  }
  lostFrames = 0;
  const q = r.quad;
  // movement against the recent (smoothed) outline, as a share of the frame width
  const move = smooth ? Math.max(...q.map((p, i) => Math.hypot(p[0] - smooth[i][0], p[1] - smooth[i][1]))) / AW : 1;
  prev = q;
  smooth = smooth ? smooth.map((p, i) => [p[0] * 0.5 + q[i][0] * 0.5, p[1] * 0.5 + q[i][1] * 0.5]) : q.map(p => p.slice());
  const partial = r.reason === 'partial';

  if (!armed) {
    // wait until a different page (or the same page moved a lot) is shown
    const same = capturedQuad && samePage(q, capturedQuad);
    // after a "what's visible" photo, a clean view of the whole page replaces it
    if (!same) lastPartialId = null;      // a different page: keep the earlier photo
    if (!same || (lastPartialId && !partial)) { armed = true; capturedQuad = null; resetTrack(); }
    else { drawOverlay(smooth, 'done'); setMeter(1); return coolLeft(now) ? coolStatus(now) : setStatus('Saved ✓  Show the next page', 'ok'); }
  }

  const still = move < 0.04;                 // a little hand shake is fine; blur is caught by the sharpness check
  stableFrames = still ? stableFrames + 1 : 0;
  if (stableFrames === 1) stableSince = now;
  // sharpness is measured where the writing is, at full camera resolution
  const sc = F.fw / AW, tx = r.text || [(q[0][0] + q[2][0]) / 2, (q[0][1] + q[2][1]) / 2];
  const sh = stableFrames ? sharpness(F.fx + tx[0] * sc, F.fy + tx[1] * sc) : 0;
  if (stableFrames <= 1) peak = 0;
  peak = Math.max(peak, sh);
  // as soon as the text is sharp and the phone is still, take it (also when only part of the page shows)
  const need = sharpNeed(), hold = opt.hold;
  const sharpOK = sh >= need && sh >= peak * 0.8;
  // after a moment held still, accept the sharpest the camera manages, if near the target
  const lateOK = now - stableSince > 800 && sh >= need * 0.6 && sh >= peak * 0.9;
  const prog = Math.min(1, stableFrames / hold) * 0.6 + Math.min(1, sh / need) * 0.4;
  setMeter(prog);
  const mode = partial ? 'part' : 'seen';
  const hint = partial ? (r.why === 'edge' ? 'Page cut off: taking what\'s visible' : 'Page covered: taking what\'s visible') : 'Hold still…';
  if (stableFrames < hold) { drawOverlay(smooth, mode); return setStatus(hint, partial ? 'warn' : ''); }
  if (!(sharpOK || lateOK)) { drawOverlay(smooth, mode); return setStatus('Focusing…', 'warn'); }
  if (opt.auto && coolLeft(now)) { drawOverlay(smooth, mode); return coolStatus(now); }
  drawOverlay(smooth, 'go');
  if (opt.auto) capture(q.map(p => [p[0] * sc, p[1] * sc]), partial);
  else setStatus('Ready: tap the button', 'ok');
}

/* ---------- Letters mode: wait for sharp letters anywhere, then take the whole picture ---------- */
const TW = 320;                          // analysis width for letters (they need more detail than a page outline)
const tcv = document.createElement('canvas'), tctx = tcv.getContext('2d', { willReadFrequently: true });
let snapPrev = null, snapShot = null, noTextFrames = 0, textFrames = 0;
/* the picture in coarse blocks, to tell whether the phone or the scene moved. Single pixels would
   call a tiny hand shake over small print a big change, so only blocks are compared */
function blocks(g, w, h, b) {
  const bw = (w / b) | 0, bh = (h / b) | 0, d = new Float32Array(bw * bh);
  for (let y = 0; y < bh * b; y++) { const r = y * w, o = ((y / b) | 0) * bw; for (let x = 0; x < bw * b; x++) d[o + ((x / b) | 0)] += g[r + x]; }
  for (let i = 0; i < d.length; i++) d[i] /= b * b;
  return { d, w: bw, h: bh };
}
function bdiff(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return 255;
  let s = 0;
  for (let i = 0; i < a.d.length; i++) s += Math.abs(a.d[i] - b.d[i]);
  return s / a.d.length;
}
/* Is this still the text that was just photographed? Compares 16 px blocks, letting the picture
   shift up to 16 px in any direction (a shaky hand), and ignoring overall brightness changes. */
const SB = 16, SM = 16;
function sceneSnap(g, w, h) {
  const W1 = w + 1, I = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) { let r = 0; for (let x = 0; x < w; x++) { r += g[y * w + x]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + r; } }
  const nx = ((w - 2 * SM) / SB) | 0, ny = ((h - 2 * SM) / SB) | 0;
  const grid = (ox, oy) => {
    const d = new Float32Array(nx * ny); let m = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x0 = SM + ox + i * SB, y0 = SM + oy + j * SB, x1 = x0 + SB, y1 = y0 + SB;
      m += d[j * nx + i] = (I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0]) / (SB * SB);
    }
    m /= d.length; for (let k = 0; k < d.length; k++) d[k] -= m;
    return d;
  };
  return { w, h, grid };
}
function sameScene(snap0, now) {
  if (!snap0 || snap0.w !== now.w || snap0.h !== now.h) return false;
  const ref = snap0.ref || (snap0.ref = snap0.grid(0, 0));
  let best = 255;
  for (let oy = -SM; oy <= SM; oy += 4) for (let ox = -SM; ox <= SM; ox += 4) {
    const d = now.grid(ox, oy); let s = 0;
    for (let k = 0; k < d.length; k++) s += Math.abs(d[k] - ref[k]);
    if (s / d.length < best) best = s / d.length;
  }
  return best < 7;
}

function analyseLetters(now) {
  const F = frameRect(), th = Math.round(TW * F.fh / F.fw);
  if (tcv.width !== TW || tcv.height !== th) { tcv.width = TW; tcv.height = th; }
  tctx.drawImage(video, F.fx, F.fy, F.fw, F.fh, 0, 0, TW, th);
  const gray = toGray(tctx.getImageData(0, 0, TW, th).data, TW * th);
  const r = PaperDetect.findText(gray, TW, th), b8 = blocks(gray, TW, th, 8), mv = bdiff(b8, snapPrev);
  snapPrev = b8;
  noTextFrames = r.found ? 0 : noTextFrames + 1;
  textFrames = r.found ? textFrames + 1 : 0;
  if (!armed) {
    // after a photo, wait for something new: the picture changed a lot, or the letters went away
    if (noTextFrames > 6 || !sameScene(snapShot, sceneSnap(gray, TW, th))) { armed = true; snapShot = null; resetTrack(); }
    else { drawCells(r); setMeter(1); return coolLeft(now) ? coolStatus(now) : setStatus('Saved ✓  Show the next text', 'ok'); }
  }
  if (!r.found) {
    stableFrames = 0; peak = 0;
    if (noTextFrames > 2) { drawCells(null); setMeter(0); setStatus('Looking for letters…'); }
    return;
  }
  // a few sharp letters are enough: no waiting, take it the moment they are crisp
  const still = mv < 12;                     // a little hand shake is fine; blur is caught by the sharpness check
  stableFrames = still ? stableFrames + 1 : 0;
  if (stableFrames === 1) stableSince = now;
  const sc = F.fw / TW, sh = still ? sharpness(F.fx + r.at[0] * sc, F.fy + r.at[1] * sc, r.lh) : 0;
  peak = Math.max(peak, sh);
  const need = sharpNeed() * 0.8;
  const sharpOK = sh >= need;
  const lateOK = now - stableSince > 350 && sh >= need * 0.7;
  setMeter(Math.min(1, sh / need));
  drawCells(r);
  if (!still || textFrames < 2) return setStatus('Letters found: hold still…');   // seen twice in a row, not by chance
  if (!(sharpOK || lateOK)) {
    // the camera can't focus closer than about 10–15 cm
    if (now - stableSince > 1500) return setStatus('Too close? Move back a little', 'warn');
    return setStatus('Focusing on the letters…', 'warn');
  }
  if (opt.auto && coolLeft(now)) return coolStatus(now);
  if (opt.auto) { snapShot = sceneSnap(gray, TW, th); capture(null, false, true); }
  else setStatus('Ready: tap the button', 'ok');
}
/* mark where letters were found */
function drawCells(r) {
  const W = overlay.clientWidth, H = overlay.clientHeight, dpr = devicePixelRatio || 1;
  if (overlay.width !== W * dpr || overlay.height !== H * dpr) { overlay.width = W * dpr; overlay.height = H * dpr; }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  if (!r || !r.found) return;
  const F = frameRect(), s = Math.min(W / F.vw, H / F.vh) * dz, ox = (W - F.vw * s) / 2, oy = (H - F.vh * s) / 2, k = F.fw / TW;
  octx.strokeStyle = '#ffd400'; octx.lineWidth = 1.5;
  for (const [x, y, bw, bh] of r.boxes) octx.strokeRect(ox + (F.fx + x * k) * s, oy + (F.fy + y * k) * s, bw * k * s, bh * k * s);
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
let lastPartialId = null;
/* roughly the same sheet in the same place: centre moved little and size similar */
function samePage(a, b) {
  const c = q => [q.reduce((s, p) => s + p[0], 0) / 4, q.reduce((s, p) => s + p[1], 0) / 4];
  const [ax, ay] = c(a), [bx, by] = c(b), r = polyArea(a) / (polyArea(b) || 1);
  return Math.hypot(ax - bx, ay - by) / AW < 0.15 && r > 0.6 && r < 1.67;
}               // last photo that was only part of a page
async function capture(roughQuad, partial = false, whole = false, manual = false) {
  if (busy) return;
  busy = true;
  const F = frameRect(), vw = Math.round(F.fw), vh = Math.round(F.fh);
  const full = document.createElement('canvas'); full.width = vw; full.height = vh;
  const fctx = full.getContext('2d', { willReadFrequently: true });
  fctx.drawImage(video, F.fx, F.fy, F.fw, F.fh, 0, 0, vw, vh);
  if (whole && !manual) {
    // Letters mode: check the frame actually taken still shows letters, else don't save it
    const th = Math.round(TW * vh / vw), c2 = document.createElement('canvas'); c2.width = TW; c2.height = th;
    const x2 = c2.getContext('2d', { willReadFrequently: true }); x2.drawImage(full, 0, 0, TW, th);
    if (!PaperDetect.findText(toGray(x2.getImageData(0, 0, TW, th).data, TW * th), TW, th).found) { busy = false; textFrames = 0; return; }
  }
  click(); flash();
  coolUntil = performance.now() + (opt.cool || 0) * 1000;
  setStatus('Saving…', 'ok');
  try {
    let quad = roughQuad;
    if (opt.flatten && !whole) {
      // re-detect the corners on a sharper, larger copy of the frame
      const RW = 320, rh = Math.round(RW * vh / vw), rc = document.createElement('canvas');
      rc.width = RW; rc.height = rh;
      const rctx = rc.getContext('2d', { willReadFrequently: true }); rctx.drawImage(full, 0, 0, RW, rh);
      const px = rctx.getImageData(0, 0, RW, rh).data;
      const r = findPaper(toGray(px, RW * rh), RW, rh);
      // use the sharper outline only if it agrees with what the live view saw
      if (r.quad) {
        const q2 = r.quad.map(p => [p[0] * vw / RW, p[1] * vw / RW]);
        const ratio = quad ? polyArea(q2) / polyArea(quad) : 1;
        if (ratio > 0.9 && ratio < 1.15) quad = q2;
      }
    }
    let out = full;
    if (opt.flatten && quad && !whole) out = warp(fctx, vw, vh, quad);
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
  if (opt.mode === 'letters') return capture(null, false, true, true);
  capture(smooth ? smooth.map(p => [p[0] * sc, p[1] * sc]) : null);
};
function paintModes() { document.querySelectorAll('#modes button').forEach(b => { const on = b.dataset.mode === opt.mode; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); }); }
document.querySelectorAll('#modes button').forEach(b => b.onclick = () => {
  if (opt.mode === b.dataset.mode || lockedNote()) return;
  opt.mode = b.dataset.mode; saveOpt(); paintModes();
  armed = true; lastPartialId = null; capturedQuad = null; snapShot = null; resetTrack(); drawOverlay(null);
  toast(opt.mode === 'letters' ? 'Letters: takes the whole picture once the text is sharp' : 'Page: finds the sheet and straightens it', 2200);
});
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
  $('holdVal').textContent = (opt.hold * STEP / 1000).toFixed(1) + ' s';
  $('coolVal').textContent = opt.cool ? opt.cool + ' s' : 'none';
}
bind('optFlatten', 'flatten'); bind('optOriginal', 'original'); bind('optSound', 'sound'); bind('optBW', 'bw');
bind('optSharp', 'sharp', true); bind('optHold', 'hold', true); bind('optCool', 'cool', true);
paintLabels(); paintAuto(); paintModes(); paintLock(); refreshBar();
// camera was allowed before: open it straight away instead of showing the start button
if (opt.granted) { $('start').hidden = true; startCamera(); }
addEventListener('touchstart', () => { try { audio ||= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {} }, { once: true, passive: true });

/* reload by itself when a newer version is online (Safari can keep an old copy open for a long time) */
async function checkUpdate() {
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const { v } = await r.json();
    if (v > APP_VERSION && !busy) location.reload();
  } catch {}
}
checkUpdate();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
$('verLine').textContent = 'Version ' + APP_VERSION;

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// expose for testing
window.__ps = { findPaper, toGray, homography, sharpness };
}
