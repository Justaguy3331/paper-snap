/* Paper Snap page detection.
   Finds the sheet of paper as one large, bright, smooth area. Lighting can change slowly across the
   page (lamp on one side, shadow on the other) without breaking it up, because neighbouring pixels
   only need to be similar, not equally bright. The outline is then turned into four straight sides;
   corners hidden under objects or outside the picture are rebuilt where those sides meet. */
'use strict';
var PaperDetect = (() => {

function toGray(data, n) {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return g;
}

/* 3x3 max (dilate) or min (erode) filter on a grey image, done as two 1-D passes */
function rank3(g, w, h, max) {
  const t = new Uint8Array(g.length), o = new Uint8Array(g.length);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      let a = g[r + x]; const l = g[r + (x ? x - 1 : 0)], q = g[r + (x < w - 1 ? x + 1 : x)];
      if (max) { if (l > a) a = l; if (q > a) a = q; } else { if (l < a) a = l; if (q < a) a = q; }
      t[r + x] = a;
    }
  }
  for (let y = 0; y < h; y++) {
    const u = (y ? y - 1 : 0) * w, d = (y < h - 1 ? y + 1 : y) * w, r = y * w;
    for (let x = 0; x < w; x++) {
      let a = t[r + x]; const l = t[u + x], q = t[d + x];
      if (max) { if (l > a) a = l; if (q > a) a = q; } else { if (l < a) a = l; if (q < a) a = q; }
      o[r + x] = a;
    }
  }
  return o;
}
function rank5(g, w, h, max) {
  // 5×5 max (or min) in two passes: the same as a 3×3 one applied twice
  const t = new Uint8Array(g.length), o = new Uint8Array(g.length), W = w - 1, H = h - 1;
  const s = max ? 1 : -1, b = max ? 0 : 255;       // min(a, b) = 255 - max(255 - a, 255 - b)
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      let m = s * g[r + (x > 1 ? x - 2 : 0)], v = s * g[r + (x ? x - 1 : 0)];
      if (v > m) m = v; v = s * g[r + x]; if (v > m) m = v;
      v = s * g[r + (x < W ? x + 1 : W)]; if (v > m) m = v;
      v = s * g[r + (x < W - 1 ? x + 2 : W)]; if (v > m) m = v;
      t[r + x] = s * m;
    }
  }
  for (let y = 0; y < h; y++) {
    const r = y * w, u2 = (y > 1 ? y - 2 : 0) * w, u1 = (y ? y - 1 : 0) * w, d1 = (y < H ? y + 1 : H) * w, d2 = (y < H - 1 ? y + 2 : H) * w;
    for (let x = 0; x < w; x++) {
      let m = s * t[u2 + x], v = s * t[u1 + x];
      if (v > m) m = v; v = s * t[r + x]; if (v > m) m = v;
      v = s * t[d1 + x]; if (v > m) m = v;
      v = s * t[d2 + x]; if (v > m) m = v;
      o[r + x] = s * m;
    }
  }
  return o;
}
function blur(g, w, h) {
  const o = g.slice();
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    o[i] = (g[i - w - 1] + g[i - w] + g[i - w + 1] + g[i - 1] + g[i] + g[i + 1] + g[i + w - 1] + g[i + w] + g[i + w + 1]) / 9;
  }
  return o;
}
/* remove text, lines and other thin dark marks so the page becomes one smooth area */
function clean(g, w, h) {
  const k = Math.max(2, Math.round(w / 110));
  let c = g;
  for (let i = 0; i < k; i++) c = rank3(c, w, h, true);
  for (let i = 0; i < k; i++) c = rank3(c, w, h, false);
  return blur(c, w, h);
}

/* largest connected area of pixels brighter than t: its pixel count, which picture edges it touches, its outline */
function largest(g, w, h, t, lab, stack) {
  const n = w * h; lab.fill(0);
  let cur = 0, best = 0, bestId = 0, bestTouch = 0;
  for (let i = 0; i < n; i++) {
    if (lab[i] || g[i] <= t) continue;
    cur++; let sp = 0, cnt = 0, touch = 0; stack[sp++] = i; lab[i] = cur;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0; cnt++;
      if (x <= 1) touch |= 1; if (x >= w - 2) touch |= 2; if (y <= 1) touch |= 4; if (y >= h - 2) touch |= 8;
      if (x > 0 && !lab[p - 1] && g[p - 1] > t) { lab[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && !lab[p + 1] && g[p + 1] > t) { lab[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && !lab[p - w] && g[p - w] > t) { lab[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && !lab[p + w] && g[p + w] > t) { lab[p + w] = cur; stack[sp++] = p + w; }
    }
    if (cnt > best) { best = cnt; bestId = cur; bestTouch = touch; }
  }
  if (!bestId) return null;
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; if (lab[p] !== bestId) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[p - 1] !== bestId || lab[p + 1] !== bestId || lab[p - w] !== bestId || lab[p + w] !== bestId) pts.push([x + 0.5, y + 0.5]);
  }
  return { cnt: best, touch: bestTouch, pts };
}

/* ---- geometry ---- */
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length > 1 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length > 1 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  up.pop(); lo.pop(); return lo.concat(up);
}
const polyArea = p => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return Math.abs(a) / 2; };
function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  q = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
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
function isConvex(q) {
  let sgn = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]);
    if (Math.abs(c) < 1e-9) return false;
    if (!sgn) sgn = Math.sign(c); else if (Math.sign(c) !== sgn) return false;
  }
  return true;
}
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
/* Douglas-Peucker on a closed polygon */
function simplify(poly, eps) {
  const n = poly.length; if (n <= 4) return poly.slice();
  // start from the two points farthest apart
  let a = 0, b = 0, best = -1;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const d = (poly[i][0] - poly[j][0]) ** 2 + (poly[i][1] - poly[j][1]) ** 2; if (d > best) { best = d; a = i; b = j; } }
  const keep = new Uint8Array(n); keep[a] = keep[b] = 1;
  const rec = (i, j) => {                         // indices along the ring from i to j
    const P = poly[i % n], Q = poly[j % n], L = Math.hypot(Q[0] - P[0], Q[1] - P[1]) || 1;
    let far = -1, fd = 0;
    for (let k = i + 1; k < j; k++) {
      const R = poly[k % n], d = Math.abs((Q[0] - P[0]) * (P[1] - R[1]) - (P[0] - R[0]) * (Q[1] - P[1])) / L;
      if (d > fd) { fd = d; far = k; }
    }
    if (fd > eps) { keep[far % n] = 1; rec(i, far); rec(far, j); }
  };
  rec(a, b); rec(b, a + n);
  return poly.filter((_, i) => keep[i]);
}
function intersect(p1, p2, p3, p4) {
  const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]);
  if (Math.abs(d) < 1e-9) return null;
  const a = p1[0] * p2[1] - p1[1] * p2[0], b = p3[0] * p4[1] - p3[1] * p4[0];
  return [(a * (p3[0] - p4[0]) - (p1[0] - p2[0]) * b) / d, (a * (p3[1] - p4[1]) - (p1[1] - p2[1]) * b) / d];
}
/* four straight sides from a simplified outline: keep the 4 longest edges, meet them at the corners */
function quadFromSides(poly) {
  if (poly.length < 4) return null;
  const edges = poly.map((p, i) => ({ i, p, q: poly[(i + 1) % poly.length], len: Math.hypot(poly[(i + 1) % poly.length][0] - p[0], poly[(i + 1) % poly.length][1] - p[1]) }));
  const top = edges.slice().sort((a, b) => b.len - a.len).slice(0, 4).sort((a, b) => a.i - b.i);
  const q = [];
  for (let k = 0; k < 4; k++) {
    const e1 = top[k], e2 = top[(k + 1) % 4], c = intersect(e1.p, e1.q, e2.p, e2.q);
    if (!c) return null;
    q.push(c);
  }
  return q;
}

/* ---- main ---- */
/* outline → four sides. Returns {quad, rebuilt} */
function fitQuad(hl, ha, w, h) {
  let perim = 0; for (let i = 0; i < hl.length; i++) perim += Math.hypot(hl[(i + 1) % hl.length][0] - hl[i][0], hl[(i + 1) % hl.length][1] - hl[i][1]);
  const poly = simplify(hl, Math.max(1.2, perim * 0.012));
  let quad = quadFromSides(poly), rebuilt = poly.length > 4;
  const inside = c => c[0] > -0.35 * w && c[0] < 1.35 * w && c[1] > -0.35 * h && c[1] < 1.35 * h;
  const good = q => q && q.every(inside) && isConvex(q) && minAngle(q) >= 35 && polyArea(q) >= ha * 0.96 && polyArea(q) <= ha * 1.6;
  if (!good(quad)) { quad = minAreaRect(hl); rebuilt = true; }
  return { quad: orderCorners(quad), rebuilt };
}

/* How strongly the outline sits on a real border: along each side, the page just inside should be
   clearly brighter than what is just outside. Sides on the picture's edge are skipped. Returns 0..1 */
function edgeContrast(g, w, h, q) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const d = Math.max(2, w / 70);
  let sum = 0, cnt = 0, good = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let nx = -(b[1] - a[1]) / L, ny = (b[0] - a[0]) / L;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny; }   // point inward
    for (let k = 1; k < 20; k++) {
      const f = k / 20, x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
      const xi = Math.round(x + nx * d), yi = Math.round(y + ny * d), xo = Math.round(x - nx * d), yo = Math.round(y - ny * d);
      if (xo < 0 || yo < 0 || xo >= w || yo >= h || xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
      const step = g[yi * w + xi] - g[yo * w + xo];
      sum += Math.max(-40, Math.min(60, step)); cnt++;
      if (step > 15) good++;
    }
  }
  if (cnt < 12) return 0.5;                                       // almost all sides on the picture edge
  return Math.max(0, Math.min(1, (good / cnt) * 0.7 + (sum / cnt / 40) * 0.3));
}

/* Move each side of a rough outline onto the strongest nearby border (bright inside, darker outside).
   Each side is a line through two points; each point is slid along the side's normal and kept where
   the border contrast is highest. Corners are where neighbouring sides meet. */
function refineQuad(g, w, h, quad) {
  const R = Math.round(w * 0.1), d = Math.max(2, Math.round(w / 80));
  const lines = quad.map((p, i) => [p.slice(), quad[(i + 1) % 4].slice()]);
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4, cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  const corners = L => L.map((l, i) => intersect(L[(i + 3) % 4][0], L[(i + 3) % 4][1], l[0], l[1]));
  function sideScore(L, i) {
    const c = corners(L), a = c[i], b = c[(i + 1) % 4];
    if (!a || !b) return -1e9;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    if ((cx - (a[0] + b[0]) / 2) * nx + (cy - (a[1] + b[1]) / 2) * ny < 0) { nx = -nx; ny = -ny; }
    let sum = 0, cnt = 0;
    const N = 24;
    for (let k = 1; k < N; k++) {
      const f = k / N, x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
      const xi = Math.round(x + nx * d), yi = Math.round(y + ny * d), xo = Math.round(x - nx * d), yo = Math.round(y - ny * d);
      if (xo < 0 || yo < 0 || xo >= w || yo >= h || xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
      const st = g[yi * w + xi] - g[yo * w + xo];
      sum += st > 60 ? 60 : st < -30 ? -30 : st; cnt++;
    }
    return cnt < N * 0.3 ? null : sum / (N - 1);
  }
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) {
      const base = sideScore(lines, i);
      if (base === null) continue;                              // side lies on the picture edge
      for (let e = 0; e < 2; e++) {
        const [p0, p1] = lines[i], len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
        const nx = -(p1[1] - p0[1]) / len, ny = (p1[0] - p0[0]) / len, orig = lines[i][e].slice();
        let bestO = 0, bestS = base;
        for (let o = -R; o <= R; o++) {
          if (!o) continue;
          lines[i][e] = [orig[0] + nx * o, orig[1] + ny * o];
          const sc = sideScore(lines, i);
          if (sc !== null && sc > bestS + 0.01) { bestS = sc; bestO = o; }
        }
        lines[i][e] = [orig[0] + nx * bestO, orig[1] + ny * bestO];
      }
    }
  }
  const c = corners(lines);
  return c.every(Boolean) ? orderCorners(c) : quad;
}

/* Text on the page: small marks clearly darker than the clean page around them.
   Returns the share of the page covered by such marks and where most of them are. */
function textIn(raw, g, w, h, q) {
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (const [x, y] of q) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(w - 1, Math.ceil(x1)); y1 = Math.min(h - 1, Math.ceil(y1));
  // shrink the outline a little so the page border itself is not counted as text
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const Q = q.map(([x, y]) => [cx + (x - cx) * 0.92, cy + (y - cy) * 0.92]);
  let inside = 0, marks = 0, sx = 0, sy = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    let ok = true;
    for (let i = 0; i < 4 && ok; i++) { const a = Q[i], b = Q[(i + 1) % 4]; if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) ok = false; }
    if (!ok) continue;
    inside++;
    const p = y * w + x;
    if (g[p] - raw[p] > 14 && g[p] > 90) { marks++; sx += x; sy += y; }
  }
  return { frac: inside ? marks / inside : 0, at: marks ? [sx / marks, sy / marks] : [cx, cy] };
}

/* average colourfulness (0 grey .. 1 pure colour) of the middle of the outline */
function colourOf(rgba, w, h, q) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  let sum = 0, n = 0;
  for (let i = 0; i < 4; i++) for (let k = 1; k <= 5; k++) for (let j = 1; j <= 5; j++) {
    // sample a grid spread over the outline, pulled 30% towards the centre
    const a = q[i], b = q[(i + 1) % 4], f = k / 6, x0 = a[0] + (b[0] - a[0]) * f, y0 = a[1] + (b[1] - a[1]) * f;
    const x = Math.round(cx + (x0 - cx) * j / 7), y = Math.round(cy + (y0 - cy) * j / 7);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const p = (y * w + x) * 4, mx = Math.max(rgba[p], rgba[p + 1], rgba[p + 2]), mn = Math.min(rgba[p], rgba[p + 1], rgba[p + 2]);
    if (mx < 60) continue;                     // text or shadow
    sum += (mx - mn) / mx; n++;
  }
  return n ? sum / n : 0;
}

/* The page is the bright area that looks most like a sheet. Lighting changes how bright the page is,
   so instead of one fixed brightness cut-off, several are tried and the one giving the biggest,
   most four-sided shape wins. */
function findPaper(gray, w, h, rgba) {
  const n = w * h, g = clean(gray, w, h);
  const hist = new Uint32Array(256); for (const v of g) hist[v]++;
  const pct = f => { let a = 0; for (let v = 0; v < 256; v++) { a += hist[v]; if (a >= n * f) return v; } return 255; };
  const lo = pct(0.08), hi = pct(0.97);
  if (hi - lo < 30) return { reason: 'contrast' };
  const lab = new Int32Array(n), stack = new Int32Array(n), STEPS = 10, cands = [];
  for (let k = 1; k < STEPS; k++) {
    const t = lo + (hi - lo) * k / STEPS;
    const r = largest(g, w, h, t, lab, stack);
    if (!r || r.cnt < n * 0.04) continue;
    const hl = hull(r.pts); if (hl.length < 4) continue;
    const ha = polyArea(hl); if (ha < n * 0.05) continue;
    const fit = fitQuad(hl, ha, w, h), qa = polyArea(fit.quad);
    const sides = [1, 2, 4, 8].filter(b => r.touch & b).length;
    // a region spreading over most of the picture is the table or wall, not the page
    const spread = sides >= 3 || qa > n * 0.85 ? 0.3 : 1;
    cands.push({ t, fit, ha, cnt: r.cnt, sides, spread, pre: (qa / n) ** 0.6 * Math.min(1, r.cnt / qa) ** 2 * spread });
  }
  // snap the most promising outlines to the real borders, then keep the best:
  // big, filled, four-sided and sitting on a real border
  let best = null;
  for (const c of cands.sort((a, b) => b.pre - a.pre).slice(0, 4)) {
    let quad = refineQuad(g, w, h, c.fit.quad);
    if (!isConvex(quad) || minAngle(quad) < 35) quad = c.fit.quad;
    const qa = polyArea(quad), fill = Math.min(1, c.cnt / qa), ec = edgeContrast(g, w, h, quad);
    const score = (qa / n) ** 0.6 * fill ** 2 * ec ** 2 * c.spread;
    if (PaperDetect.debug) PaperDetect.debug.push({ t: Math.round(c.t), cnt: c.cnt, qa: Math.round(qa), fill: +fill.toFixed(2), ec: +ec.toFixed(2), sides: c.sides, score: +score.toFixed(4), q: quad.map(p => p.map(Math.round)) });
    if (!best || score > best.score) best = { quad, rebuilt: c.fit.rebuilt, qa, ha: c.ha, cnt: c.cnt, fill, sides: c.sides, score, ec };
  }
  if (!best || best.ec < 0.35 || best.fill < 0.6) return { reason: 'none' };
  if (best.sides >= 3 && best.cnt > n * 0.75) return { reason: 'close' };
  if (best.fill < 0.6) return { reason: 'shape' };                  // not a sheet
  // a real page has writing on it; a bright, empty or patterned area is not what we want to photograph
  const text = textIn(gray, g, w, h, best.quad);
  if (PaperDetect.debug) PaperDetect.debug.push({ text: +text.frac.toFixed(4), ec: +best.ec.toFixed(2), fill: +best.fill.toFixed(2) });
  if (text.frac < 0.004 || text.frac > 0.45) return { reason: 'notext', seen: best.quad };
  // paper is white-ish (a lamp can tint it, but not like a yellow sign or a coloured box)
  if (rgba && colourOf(rgba, w, h, best.quad) > 0.42) return { reason: 'none' };
  if (best.qa < n * 0.06) return { reason: 'small' };
  // a thin strip along the edge of the picture is not enough of a page
  {
    const q = best.quad, L = i => Math.hypot(q[(i + 1) % 4][0] - q[i][0], q[(i + 1) % 4][1] - q[i][1]);
    if (Math.min(L(0), L(1), L(2), L(3)) < Math.min(w, h) * 0.22) return { reason: 'small' };
  }
  const covered = best.rebuilt && best.qa > best.ha * 1.04;
  // cut off only if a corner of the page lies at or beyond the picture's edge (an object on the page
  // that reaches the edge doesn't count)
  const cut = best.quad.some(([x, y]) => x < 1.5 || y < 1.5 || x > w - 1.5 || y > h - 1.5);
  best.sides = cut ? 1 : 0;
  if (!cut && !covered) return { quad: best.quad, area: best.qa / n, reason: 'ok', text: text.at };
  return { quad: best.quad, area: best.qa / n, reason: 'partial', why: best.sides ? 'edge' : 'covered', text: text.at };
}

/* ---- letters anywhere in the picture (Letters mode) ----
   A letter (or a short word) is a small mark that differs sharply from what's right around it:
   dark on light (print) or light on dark (screens, signs). Marks alone are not enough, since a
   desk, fabric or a keyboard edge has marks too. Writing is recognised by its order: marks of
   similar height sitting side by side in a row, like letters on a line. */
function textAt(gray, w, h) {
  const n = w * h;
  const c = rank5(rank5(gray, w, h, true), w, h, false);         // closing: dark marks filled in
  const o = rank5(rank5(gray, w, h, false), w, h, true);         // opening: light marks removed
  const comps = [];
  const lab = new Uint8Array(n), stack = new Int32Array(n);
  // running sums over the picture, so the plain-background test of each mark costs the same
  // whatever its size: count of unmarked pixels, their brightness and brightness squared
  const W1 = w + 1, iN = new Float64Array(W1 * (h + 1)), iS = new Float64Array(W1 * (h + 1)), iQ = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let rn = 0, rs = 0, rq = 0;
    for (let x = 0; x < w; x++) {
      const p = y * w + x, v = gray[p];
      if (c[p] - v <= 12 && v - o[p] <= 12) { rn++; rs += v; rq += v * v; }
      const q = (y + 1) * W1 + x + 1;
      iN[q] = iN[q - W1] + rn; iS[q] = iS[q - W1] + rs; iQ[q] = iQ[q - W1] + rq;
    }
  }
  const box = (I, x0, y0, x1, y1) => I[(y1 + 1) * W1 + x1 + 1] - I[y0 * W1 + x1 + 1] - I[(y1 + 1) * W1 + x0] + I[y0 * W1 + x0];
  for (const dark of [true, false]) {
    const m = new Uint8Array(n);
    for (let p = 0; p < n; p++) m[p] = dark ? (c[p] - gray[p] > 22 ? 1 : 0) : (gray[p] - o[p] > 22 ? 1 : 0);
    lab.fill(0);
    for (let i = 0; i < n; i++) {
      if (!m[i] || lab[i]) continue;
      let sp = 0, cnt = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
      stack[sp++] = i; lab[i] = 1;
      while (sp) {
        const p = stack[--sp], x = p % w, y = (p / w) | 0; cnt++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Y = y + dy, q = Y * w + X;
          if (X >= 0 && Y >= 0 && X < w && Y < h && m[q] && !lab[q]) { lab[q] = 1; stack[sp++] = q; }
        }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1, fill = cnt / (bw * bh);
      // letter- or word-sized, not a dot, not a long line, not a big blob
      if (bh < 3 || bh > Math.min(w, h) * 0.2 || bw > w * 0.35 || cnt < 5) continue;
      const ar = bw / bh;
      if (ar < 0.12 || ar > 12 || fill < 0.12 || fill > 0.92) continue;
      // what's around the mark: letters sit on a plain background (paper, a screen), not on a texture
      const ex = Math.max(2, Math.round(bh * 0.8));
      const X0 = Math.max(0, x0 - ex), Y0 = Math.max(0, y0 - ex), X1 = Math.min(w - 1, x1 + ex), Y1 = Math.min(h - 1, y1 + ex);
      const tot = (X1 - X0 + 1) * (Y1 - Y0 + 1), sn = box(iN, X0, Y0, X1, Y1), s1 = box(iS, X0, Y0, X1, Y1), s2 = box(iQ, X0, Y0, X1, Y1), mk = tot - sn;
      const bgStd = sn > 4 ? Math.sqrt(Math.max(0, s2 / sn - (s1 / sn) ** 2)) : 99, markFrac = mk / tot;
      if (PaperDetect.stats) PaperDetect.stats.push([+bgStd.toFixed(1), +markFrac.toFixed(2)]);
      if (bgStd > 10 || markFrac > 0.7) continue;    // textured (rug, wood, fabric) or crowded with specks
      comps.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: bw, h: bh, x0, y0, dark, bgStd, markFrac });
    }
  }
  // neighbours: similar height, same kind, close by along a roughly horizontal or vertical line
  const G = 16, GW = Math.ceil(w / G) + 1, GH = Math.ceil(h / G) + 1, grid = [[], []];
  for (let k = 0; k < 2; k++) for (let c = 0; c < GW * GH; c++) grid[k].push([]);
  comps.forEach((cp, i) => grid[cp.dark ? 1 : 0][((cp.y / G) | 0) * GW + ((cp.x / G) | 0)].push(i));
  const linked = new Uint8Array(comps.length), middle = [], mid = new Map();   // mid: i → {dir, nb: [j, k]}
  const TAN30 = 0.5774;
  // from the middle of the picture outwards; a page full of small print has thousands of marks,
  // and a few hundred letters in rows are plenty of proof
  const order = comps.map((cp, i) => [(cp.x - w / 2) ** 2 + (cp.y - h / 2) ** 2, i]).sort((p, q) => p[0] - q[0]);
  for (const [, i] of order) {
    if (middle.length >= 300) break;
    const a = comps[i];
    const dirs = [], cells = grid[a.dark ? 1 : 0];
    // rows run sideways (within 30°), so only look a little up and down but further left and right
    const reach = a.w / 2 + a.h * 4 + G, gx0 = Math.max(0, ((a.x - reach) / G) | 0), gx1 = Math.min(GW - 1, ((a.x + reach) / G) | 0);
    const gy0 = Math.max(0, ((a.y - reach * 0.6) / G) | 0), gy1 = Math.min(GH - 1, ((a.y + reach * 0.6) / G) | 0);
    for (let yy = gy0; yy <= gy1; yy++) for (let xx = gx0; xx <= gx1; xx++) {
      for (const j of cells[yy * GW + xx]) {
        if (j === i) continue;
        const b = comps[j];
        const hr = a.h < b.h ? a.h / b.h : b.h / a.h;
        if (hr < 0.55) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        if (Math.abs(dy) > TAN30 * Math.abs(dx)) continue;   // rows of letters run sideways
        const d = Math.hypot(dx, dy), hm = a.h > b.h ? a.h : b.h;
        if (d > (a.w + b.w) / 2 + hm * 2.2 || d < 1) continue;
        dirs.push([dx / d, dy / d, j, d]);
      }
    }
    // a mark with neighbours on both sides is in the middle of a row of letters
    for (let p = 0; p < dirs.length; p++) for (let q = p + 1; q < dirs.length; q++) {
      // neighbours on opposite sides, nearly in a straight line, and at similar distances
      const P = dirs[p], Q = dirs[q], gapRatio = Math.min(P[3], Q[3]) / Math.max(P[3], Q[3]);
      if (P[0] * Q[0] + P[1] * Q[1] < -0.95 && gapRatio > 0.35) {
        middle.push(i); linked[i] = 1; linked[P[2]] = 1; linked[Q[2]] = 1;
        mid.set(i, { dir: [P[0], P[1]], nb: [P[2], Q[2]] });
        p = dirs.length; break;
      }
    }
  }
  const boxes = comps.filter((_, i) => linked[i]).map(cp => [cp.x0, cp.y0, cp.w, cp.h]);
  let sx = 0, sy = 0;
  for (const i of middle) { sx += comps[i].x; sy += comps[i].y; }
  // "a few letters": a little group of such rows-in-the-making close together. Random specks
  // sometimes line up by chance, but rarely several times in the same spot
  // a row of at least four: a middle mark whose neighbour is itself a middle mark of the same row
  let rows = 0;
  for (const [i, m] of mid) for (const j of m.nb) {
    const o = mid.get(j);
    if (o && Math.abs(o.dir[0] * m.dir[0] + o.dir[1] * m.dir[1]) > 0.94) { rows++; break; }
  }
  const found = rows >= 4;                  // a short word or more
  const hs = middle.map(i => comps[i].h).sort((a, b) => a - b), lh = hs.length ? hs[hs.length >> 1] : 0;
  return { found, boxes, rows, lh, at: middle.length ? [sx / middle.length, sy / middle.length] : null, count: middle.length };
}

/* letters of any size: look at full detail (small print), at half size (big letters, signs) and at a
   quarter (very big or soft letters, when the phone is held close to the page) */
function half(g, w, h) {
  const w2 = w >> 1, h2 = h >> 1, g2 = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const p = 2 * y * w + 2 * x;
    g2[y * w2 + x] = (g[p] + g[p + 1] + g[p + w] + g[p + w + 1]) >> 2;
  }
  return g2;
}
function findText(gray, w, h) {
  const res = [];
  let g = gray, gw = w, gh = h;
  for (let s = 1; s <= 4; s *= 2) {
    if (s > 1) { g = half(g, gw, gh); gw >>= 1; gh >>= 1; }
    const r = textAt(g, gw, gh);
    if (s === 4) r.found = r.rows >= 6;          // so coarse, chance patterns need more proof
    res.push({ ...r, s, at: r.at && [r.at[0] * s, r.at[1] * s], lh: r.lh * s,
      boxes: r.boxes.map(([x, y, bw, bh]) => [x * s, y * s, bw * s, bh * s]) });
  }
  const pool = res.some(r => r.found) ? res.filter(r => r.found) : res, best = pool.reduce((a, b) => (b.rows > a.rows ? b : a));
  return { found: res.some(r => r.found), rows: best.rows, at: best.at, lh: best.lh, scale: best.s,
    count: res.reduce((n, r) => n + r.count, 0), boxes: [].concat(...res.map(r => r.boxes)) };
}

return { findPaper, findText, toGray, polyArea, clean, debug: null, stats: null };
})();
