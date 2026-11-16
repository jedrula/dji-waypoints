// A painted hillside, flown parallel to it.
//
// Asked for on 2026-11-16: "if i paint a hill of a mountain the drone should
// fly kinda parallel to the mountain, otherwise the foot of the mountain gets
// photos from a very big distance". The grids fly one altitude, floored up to
// clear what is under them and never down, so over relief the shot distance
// is set by the highest ground: paint a slope with 40 m of fall and its foot
// is photographed from 40 m further away than its top.
//
// So: a lawnmower along the contours, every station a fixed distance off the
// surface along its normal, the camera looking back down that normal. A
// facade is the same idea, but a wall is not in a 2.5-D height grid -- it is
// one cell wide there -- which is why js/facade.js finds the wall line by
// walking out to the street instead, and why the two stay separate. This file
// takes what the grid CAN represent.
//
// When it applies is decided by the BARE ground, not the surface: a roof
// painted on flat ground has 15 m of surface relief and no slope, and it is
// still an object to orbit. The geometry is the surface (trees, roofs) --
// that is what the drone must stand off from and what is photographed.
//
// Not measured: there is no sloped scene in sim3dgs yet, so nothing says this
// reconstructs better than the grids. What is borrowed is the facade's
// measured lesson (app.js withFacade): a face-on pass alone drifts, the
// establishing ring ties it down, so the app flies the ring with this too.

import { frame, bearing } from './geo.js';
import { fov } from './camera.js';

const BIN = 2;   // m; the brush's own cell (scene3d PAINT_CELL)

// The painted cells -> stations, or null when this is not a slope, or there
// is no grid under it. `ground` / `surface` / `floor` as in js/facade.js:
// metres above sea level, null off the grid.
export function slopeStations(cells, { standoff = 20, sideOverlap = 0.7, frontOverlap = 0.8, speed = 3,
  cam, ground, surface, floor = null }) {
  if (!cells?.length) return null;
  const f = frame(cells[0].lat, cells[0].lon);
  const bins = new Map();
  for (const c of cells) {
    const p = f.toLocal(c.lat, c.lon);
    const k = `${Math.floor(p.x / BIN)},${Math.floor(p.y / BIN)}`;
    if (!bins.has(k)) bins.set(k, { x: (Math.floor(p.x / BIN) + 0.5) * BIN, y: (Math.floor(p.y / BIN) + 0.5) * BIN });
  }
  const painted = (x, y) => {
    const i = Math.floor(x / BIN);
    const j = Math.floor(y / BIN);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (bins.has(`${i + a},${j + b}`)) return true;
    return false;
  };
  const at = (x, y, fn) => { const g = f.toLatLon(x, y); return fn(g.lat, g.lon); };

  // A slope when the bare earth under the paint falls by at least the
  // standoff: below that, flying level puts the lowest point at most twice as
  // far as the highest, which is what the grids already do everywhere.
  const pts = [...bins.values()];
  const bare = pts.map((p) => at(p.x, p.y, ground)).filter((z) => z !== null);
  if (bare.length < pts.length / 2) return null;
  const relief = Math.max(...bare) - Math.min(...bare);
  if (relief < standoff) return null;

  const v = fov(cam);
  const frameW = 2 * standoff * Math.tan(v.h / 2);
  const frameH = 2 * standoff * Math.tan(v.v / 2);
  // The surface's normal, smoothed over half a frame: a crown or a parked car
  // under the brush should not swing the camera, the hillside should.
  const R = Math.max(2, frameH / 2);
  const normal = (x, y) => {
    const e1 = at(x + R, y, surface); const w1 = at(x - R, y, surface);
    const n1 = at(x, y + R, surface); const s1 = at(x, y - R, surface);
    if ([e1, w1, n1, s1].includes(null)) return null;
    const gx = (e1 - w1) / (2 * R);
    const gy = (n1 - s1) / (2 * R);
    const l = Math.hypot(gx, gy, 1);
    return { e: -gx / l, n: -gy / l, u: 1 / l };
  };

  // Which way is uphill, over everything painted: the lines run across it.
  let ue = 0; let un = 0; let uu = 0; let k = 0;
  for (const p of pts) {
    const n = normal(p.x, p.y);
    if (!n) continue;
    ue -= n.e; un -= n.n; uu += n.u; k++;
  }
  if (!k || Math.hypot(ue, un) < 1e-6) return null;
  const up = { e: ue / Math.hypot(ue, un), n: un / Math.hypot(ue, un) };   // uphill, horizontal
  const along = { e: -up.n, n: up.e };                                   // the contour
  const cosSlope = Math.min(1, uu / k);

  // Image width lies along the contour (the camera faces uphill), so the
  // stations along a line are spaced by the frame's width and the lines by its
  // height -- measured on the slope, hence the cosine in plan.
  const dAlong = Math.max(1, frameW * (1 - frontOverlap));
  const dUp = Math.max(1, frameH * (1 - sideOverlap) * cosSlope);
  const su = pts.map((p) => p.x * up.e + p.y * up.n);
  const sa = pts.map((p) => p.x * along.e + p.y * along.n);
  const u0 = Math.min(...su); const u1 = Math.max(...su);
  const a0 = Math.min(...sa); const a1 = Math.max(...sa);
  const nU = Math.max(1, Math.ceil((u1 - u0) / dUp) + 1);
  const nA = Math.max(1, Math.ceil((a1 - a0) / dAlong) + 1);
  const lerp = (lo, hi, n, i) => (n === 1 ? (lo + hi) / 2 : lo + ((hi - lo) * i) / (n - 1));
  const upHeading = (bearing(f.toLatLon(0, 0), f.toLatLon(up.e, up.n)) + 360) % 360;

  // Lines from the foot up, serpentine.
  const lines = [];
  for (let i = 0; i < nU; i++) {
    const u = lerp(u0, u1, nU, i);
    const line = [];
    for (let j = 0; j < nA; j++) {
      const a = lerp(a0, a1, nA, j);
      const x = u * up.e + a * along.e;
      const y = u * up.n + a * along.n;
      if (!painted(x, y)) continue;
      const z = at(x, y, surface);
      const n = normal(x, y);
      if (z === null || !n) continue;
      const cx = x + n.e * standoff;
      const cy = y + n.n * standoff;
      // Looking back down the normal. A normal leaning across the slope
      // turns the aircraft (the gimbal does not roll); one pointing nearly
      // straight up has no direction worth turning for, so it faces uphill
      // like the rest of the line.
      const h = Math.hypot(n.e, n.n);
      const heading = h >= 0.15 ? (Math.atan2(-n.e, -n.n) * 180 / Math.PI + 360) % 360 : upHeading;
      const pitch = Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch, -Math.asin(n.u) * 180 / Math.PI));
      line.push({ x: cx, y: cy, z: z + n.u * standoff, heading, pitch });
    }
    if (line.length) lines.push(i % 2 === 0 ? line : line.reverse());
  }
  if (!lines.length) return null;

  const g0 = f.toLatLon(lines[0][0].x, lines[0][0].y);
  const datum = ground(g0.lat, g0.lon);
  if (datum === null) return null;

  // Floored where each station stands and halfway to its neighbours, as the
  // facade is (js/facade.js: a hop between two stations was struck over what
  // stood between them). The floor only lifts -- up, away from the slope.
  const fl = (x, y) => { const v2 = at(x, y, (la, lo) => floor?.(la, lo)); return Number.isFinite(v2) ? v2 : -Infinity; };
  const out = [];
  for (const line of lines) {
    const own = line.map((s) => fl(s.x, s.y));
    const mid = line.slice(1).map((s, i) => fl((line[i].x + s.x) / 2, (line[i].y + s.y) / 2));
    line.forEach((s, i) => {
      const z = Math.max(s.z, own[i], i > 0 ? mid[i - 1] : -Infinity, i < mid.length ? mid[i] : -Infinity);
      const g = f.toLatLon(s.x, s.y);
      out.push({
        lat: g.lat, lon: g.lon, alt: +(Math.ceil((z - datum) * 10) / 10).toFixed(1),
        pitch: +s.pitch.toFixed(1), heading: { mode: 'smoothTransition', angle: s.heading > 180 ? s.heading - 360 : s.heading },
        pass: 'slope', lineStart: i === 0, speed,
      });
    });
  }
  return { pts: out, datum, relief, lines: lines.length, slope: Math.acos(cosSlope) * 180 / Math.PI, frameW, frameH };
}
