// A painted wall or slope, planned.
//
// Painting says what to capture; this decides HOW, in one place: whether the
// paint is a wall (js/facade.js), a hillside (js/slope.js) or neither, which
// height grid it is planned on, and how its stations join the rest of the
// flight. It used to be spread through app.js -- a `state.face` kept beside
// `state.paint` and set in three places, the grid choice, the Polish ground
// loader, the re-base -- and the replan loops that made the 3D view jump hid
// in that tangle (2026-11-17).
//
// A wall or slope replaces every other pass with its own plus the
// establishing ring: a wall wants the drone in front of it, not round and
// over the building it belongs to, and a hillside wants it the same distance
// off at the foot as at the top. With no grid, or paint that is neither -- a
// roof, flat ground -- the painted outline and its orbit stand, as before.

import { facadeFrom, facadeStations } from './facade.js';
import { slopeStations } from './slope.js';
import { bareGroundAt, groundAt, floorAbs, parseAsciiGrid, nmtRequestFor, withBare } from './terrain.js';
import { planMission } from './planner.js';
import { inPoland, toPuwg92 } from './puwg92.js';

// m from the wall's outermost point; asked for on 2026-11-13.
export const FACADE_STANDOFF = 10;
// m off a slope's surface (canopy included). Chosen, not measured for image
// quality: twice the wall's, because a 120 x 70 m slope at 30 degrees is 1,032
// stations at 10 m and 286 at 20 m (test/run.mjs), and DJI Fly takes 200.
export const SLOPE_STANDOFF = 20;
// m/s: stations stand 10-20 m off a surface.
const STATION_SPEED = 3;

// Which way the paint faces decides whether it is a wall, so the answer is a
// function of the cells -- cached, because every replan and every candidate
// of the clearance search asks.
const faces = new WeakMap();
export function wallOf(cells) {
  if (!cells?.length) return null;
  if (!faces.has(cells)) faces.set(cells, facadeFrom(cells));
  return faces.get(cells);
}

// The first grid with ground under the paint. Each source keeps its last grid
// after you move on, and Portugal's, checked first, made a Polish wall plan
// nothing.
export function gridUnder(cells, grids) {
  const at = cells?.[0];
  if (!at) return null;
  return grids.find((g) => g && groundAt(g, at.lat, at.lon) !== null) ?? null;
}

// The wall's or slope's stations on grid `g`, or null. `pass` is what the
// planner flies; `takeoff(lat, lon)` is where the flight check puts altitude 0
// for a flight starting there -- the survey view says so itself (scene3d
// takeoffLift), a terrain grid's is the bare ground, as checkTerrain reads it.
export function stationsFor(cells, g, { cam, clearance, sideOverlap, frontOverlap, speed }) {
  if (!cells?.length || !g) return null;
  const opts = {
    sideOverlap, frontOverlap, cam, speed: Math.min(speed, STATION_SPEED),
    ground: (lat, lon) => bareGroundAt(g, lat, lon),
    surface: (lat, lon) => groundAt(g, lat, lon),
    floor: (lat, lon) => floorAbs(g, lat, lon, clearance),
  };
  const wall = wallOf(cells);
  let st;
  let pass;
  if (wall) {
    st = facadeStations(wall, { ...opts, standoff: FACADE_STANDOFF });
    pass = st && { name: 'Facade', detail: `${st.cols} columns, camera facing the wall`, pts: st.pts };
  } else {
    st = slopeStations(cells, { ...opts, standoff: SLOPE_STANDOFF });
    pass = st && { name: 'Slope', detail: `${st.lines} lines ${SLOPE_STANDOFF} m off a ${Math.round(st.slope)}° slope, camera facing it`, pts: st.pts };
  }
  if (!st) return null;
  return { ...st, pass, takeoff: g.takeoff ?? ((lat, lon) => bareGroundAt(g, lat, lon)) };
}

// planMission with the painted pass in it, or the plain plan when there is
// none. Returns { mission, stations }.
//
// The wall, plus the establishing ring -- never the wall alone. Measured in
// simulation 2026-11-14 (sim3dgs facade_ab2: a dressed 60 m wall, 26 shared
// views, n = 3 each), wall LPIPS, lower is better:
//     facade alone, 158 frames          0.589 +- 0.035, cameras off by 0.20 m
//     7 orbit rings, 148 frames         0.544 +- 0.030
//     facade + establishing ring, 173   0.417 +- 0.001, cameras off by 0.003 m
// The facade pass has no long baseline and never sees the street or the roof,
// so it drifts; 15 frames of the outer ring tie it down. One scene, flat
// ground, synthetic -- but the ranking held in all three repeats. The slope
// gets the ring on that evidence alone; it has none of its own yet.
export function planWithPaint(site, p, cam, stations) {
  if (!stations) return { mission: planMission(site, p, cam), stations: null };
  const q = { ...p, nadir: false, oblique: false, orbit: false, transect: false, surround: false,
    context: false, establish: true, painted: stations.pass };
  const m = planMission(site, q, cam);
  // The stations' altitudes are above the ground at THEIR first station; the
  // aircraft's are above wherever it takes off, which is the plan's first
  // waypoint -- the establishing ring's, which flies first. At Lagos on
  // 2026-11-14 those grounds were 37.4 and 38.5 m, and the whole facade flew
  // 1.1 m off the heights it was floored and checked at. So re-base on the
  // real takeoff and plan again (well under a millisecond). Rounded UP, as
  // facade.js rounds: never under the floor it was built on.
  const first = (m.exported ?? m.waypoints)?.[0];
  const home = first && stations.takeoff(first.lat, first.lon);
  if (home === null || home === undefined || Math.abs(home - stations.datum) < 0.05) return { mission: m, stations };
  const shift = stations.datum - home;
  const pts = stations.pass.pts.map((w) => ({ ...w, alt: Math.ceil((w.alt + shift) * 10) / 10 }));
  return { mission: planMission(site, { ...q, painted: { ...stations.pass, pts } }, cam), stations };
}

// Poland's grid for painting: the survey view's own heights as the surface
// (scene3d surfaceGrid), GUGiK's NMT as the bare earth (terrain.js withBare).
// Portugal's DGT is both in one file; this assembles the same thing from two.
// Rebuilt when the view's heights are. `update(view)` resolves true when a
// new grid arrived, so the caller replans. It is asked on every replan, so it
// compares the heights' version before copying them (350k cells at
// Cybulskiego), and a fetch already in flight is shared, not started again.
export function createPolandGround({ service, headers, fetch = globalThis.fetch?.bind(globalThis) }) {
  let current = null;   // { key, grid }
  let pending = null;   // { key, job }
  let tried = null;     // the last heights version asked about, answered or not
  async function build(surface) {
    // GUGiK's NMT is Poland's: anywhere else the request is a PUWG92 box 27
    // degrees off its meridian, and the stroke's plan waited ~50 s on it.
    if (!surface || !inPoland(surface.home.lat, surface.home.lon)) return false;
    const req = nmtRequestFor(surface, service());
    if (!req) return false;
    try {
      const r = await fetch(req.url, { headers: headers() });
      if (!r.ok) return false;
      const grid = withBare(surface, { ...parseAsciiGrid(await r.text()), toGrid: toPuwg92 });
      if (!grid) return false;
      current = { key: surface.key, grid };
      return true;
    } catch {
      // No bare earth, no wall or slope plan: the outline and its orbit stand.
      return false;
    }
  }
  return {
    grid: () => current?.grid ?? null,
    update(view) {
      if (!view?.surfaceGrid) return Promise.resolve(false);
      // Once per version: outside Poland, or with the service down, the
      // answer for these heights will not change until they do.
      const key = `${view.heightsVersion()}`;
      if (pending?.key === key) return pending.job;
      if (tried === key) return Promise.resolve(false);
      tried = key;
      const job = build(view.surfaceGrid()).finally(() => { if (pending?.job === job) pending = null; });
      pending = { key, job };
      return job;
    },
  };
}
